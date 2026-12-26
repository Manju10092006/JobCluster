'use strict';

/**
 * One-shot delivery orchestration for the durable email outbox.
 * No provider adapter, credentials, routes, timers/loops on startup, or real mail.
 */
const { performance } = require('node:perf_hooks');
const { normalizeEmail } = require('./emailIdentityStore');

const MAX_SEND_MS = 10_000;
const LEASE_RESERVE_MS = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE = /^[0-9a-f]{32}$/;
const TIMEOUT = Symbol('transport_timeout');
const NOT_STARTED = Symbol('transport_not_started');

class EmailDeliveryError extends Error {
  constructor(code) { super(code); this.name = 'EmailDeliveryError'; this.code = code; }
}

function validClaim(claim) {
  try {
    return Boolean(claim && typeof claim === 'object' &&
      typeof claim.deliveryId === 'string' && UUID.test(claim.deliveryId) &&
      typeof claim.leaseId === 'string' && UUID.test(claim.leaseId) &&
      typeof claim.email === 'string' && normalizeEmail(claim.email) === claim.email &&
      typeof claim.code === 'string' && CODE.test(claim.code) &&
      (claim.mode === 'signup' || claim.mode === 'signin') &&
      claim.expiresAt instanceof Date && Number.isSafeInteger(claim.expiresAt.getTime()) &&
      claim.leaseUntil instanceof Date && Number.isSafeInteger(claim.leaseUntil.getTime()));
  } catch {
    return false;
  }
}

function classify(value) {
  // Only an explicit provider-adapter acknowledgement counts as acceptance.
  // A truthy value, HTTP-looking status or a raw provider response is not
  // evidence of acceptance. The approved adapter owns that interpretation.
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { kind: 'unknown' };
    const keys = Object.keys(value).sort().join(',');
    if (value.status === 'accepted' && keys === 'status') return { kind: 'accepted' };
    if (value.status === 'rejected' && keys === 'retryable,status' &&
        typeof value.retryable === 'boolean') return { kind: 'rejected', retryable: value.retryable };
  } catch { /* fail closed without exposing provider details */ }
  return { kind: 'unknown' };
}

class EmailDeliveryWorker {
  #store;
  #transport;
  #sendMs;
  #clock;
  #busy = false;

  constructor(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new EmailDeliveryError('delivery_configuration');
    }
    const { store, transport, enabled = false, approvedTransport = false,
      sendMs = MAX_SEND_MS, clock = Date.now } = options;
    // The caller must independently verify provider/sender/credentials and
    // explicitly approve that adapter. This class cannot verify a real
    // provider and never reads secret config or contacts one on construction.
    if (enabled !== true || approvedTransport !== true ||
        typeof store?.claimDelivery !== 'function' ||
        typeof store?.acknowledgeDelivery !== 'function' ||
        typeof store?.failDelivery !== 'function' ||
        typeof transport?.sendVerification !== 'function') {
      throw new EmailDeliveryError('delivery_disabled');
    }
    if (!Number.isInteger(sendMs) || sendMs < 1 || sendMs > MAX_SEND_MS ||
        typeof clock !== 'function') throw new EmailDeliveryError('delivery_configuration');
    this.#store = store;
    this.#transport = transport;
    this.#sendMs = sendMs;
    this.#clock = clock;
  }

  #remaining(claim) {
    try {
      const now = this.#clock();
      if (!Number.isSafeInteger(now) || now <= 0) return -1;
      return Math.min(claim.expiresAt.getTime(), claim.leaseUntil.getTime()) - now;
    } catch {
      return -1;
    }
  }

  /**
   * One claim and at most one transport attempt. No internal retry.
   * Result contains a fixed operational status only, never an email, code,
   * generation/lease identifiers, provider response or exception.
   */
  async runOnce() {
    if (this.#busy) return { status: 'busy' };
    this.#busy = true;
    let sending = null;
    let settled = false;
    let timer = null;
    try {
      let claim;
      try {
        claim = await this.#store.claimDelivery({ enabled: true });
      } catch {
        // Lease may have committed without acknowledgement; wait for normal
        // lease recovery, never dispatch based on an uncertain claim.
        return { status: 'claim_unavailable' };
      }
      if (claim === null) return { status: 'idle' };
      if (!validClaim(claim)) return { status: 'claim_unusable' };
      const budget = Math.min(this.#sendMs, this.#remaining(claim) - LEASE_RESERVE_MS);
      if (budget < 1) return { status: 'claim_unusable' };

      const controller = new AbortController();
      const payload = Object.freeze({
        to: claim.email, mode: claim.mode, code: claim.code,
        expiresAt: claim.expiresAt.toISOString(),
      });
      const context = Object.freeze({
        signal: controller.signal,
        idempotencyKey: claim.deliveryId, // stable across leases of this generation
      });
      const started = performance.now();
      sending = Promise.resolve()
        .then(() => {
          // A queued microtask may run late; never enter the adapter after
          // the original send budget or usable lease has already lapsed.
          if (controller.signal.aborted || performance.now() - started >= budget ||
              this.#remaining(claim) <= LEASE_RESERVE_MS) return NOT_STARTED;
          return this.#transport.sendVerification(payload, context);
        })
        .then(value => { settled = true; return value === NOT_STARTED ? NOT_STARTED : classify(value); },
          () => { settled = true; return { kind: 'unknown' }; });
      const deadline = new Promise(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(TIMEOUT); }, budget);
      });
      const result = await Promise.race([sending, deadline]);
      clearTimeout(timer);
      timer = null;
      if (result === NOT_STARTED) return { status: 'claim_unusable' };
      if (result === TIMEOUT || performance.now() - started >= budget) {
        controller.abort();
        // Actual remote acceptance may be unknown, including a late success.
        // Do not acknowledge or release the lease early; do not schedule a
        // second attempt here. After lease expiry the store may reclaim it.
        return { status: 'transport_unknown' };
      }
      if (result.kind === 'unknown') return { status: 'transport_unknown' };

      const accepted = result.kind === 'accepted';
      const unrecorded = accepted ? 'accepted_by_transport_unrecorded' : 'definite_rejection_unrecorded';
      // No store mutation beyond the original lease or code expiration.
      // Store itself additionally fences the exact lease ID/generation.
      if (this.#remaining(claim) <= 0) return { status: unrecorded };
      const fence = { deliveryId: claim.deliveryId, leaseId: claim.leaseId };
      try {
        const recorded = accepted
          ? await this.#store.acknowledgeDelivery(fence)
          : await this.#store.failDelivery({ ...fence, terminal: !result.retryable });
        if (recorded !== true) return { status: unrecorded };
        // "Rejection recorded" may mean terminal deletion, not necessarily a
        // retry. "Accepted" means provider accepted, never mailbox delivery.
        return { status: accepted ? 'accepted_by_transport_recorded' : 'definite_rejection_recorded' };
      } catch {
        // Do not retry a mutation on uncertain commit or emit raw failures.
        return { status: unrecorded };
      }
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (sending && !settled) {
        // Abort is cooperative: a hung adapter may still hold the plaintext.
        // Retain this instance's admission slot until its actual promise
        // settles; no accumulating unbounded detached sends. Both handlers
        // were attached immediately, so late rejection is observed.
        sending.then(() => { this.#busy = false; });
      } else {
        this.#busy = false;
      }
    }
  }
}

module.exports = { EmailDeliveryWorker, EmailDeliveryError, MAX_SEND_MS, LEASE_RESERVE_MS };
