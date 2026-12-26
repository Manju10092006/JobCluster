'use strict';

/**
 * Durable email identity/challenge/outbox dependency. NOT a mounted auth route.
 * The caller supplies an explicitly approved MongoClient/database and distinct
 * keys. No network/provider configuration, JWT issuance or anonymous fallback.
 */
const {
  createHmac, randomBytes, randomUUID, createCipheriv, createDecipheriv, timingSafeEqual,
} = require('node:crypto');

const WINDOW_MS = 15 * 60_000;
const LIFE_MS = 10 * 60_000;
const LEASE_MS = 30_000;
const MAX_ATTEMPTS = 3;
const MAX_TX_ATTEMPTS = 3;
const MAX_COMMIT_ATTEMPTS = 3;
const COMMAND_MS = 4000;
const LIMITS = Object.freeze({
  start: Object.freeze({ global: 100, source: 20, email: 3 }),
  finish: Object.freeze({ global: 300, source: 50, email: 8 }),
});
const HEX = /^[0-9a-f]{64}$/;
const CODE = /^[0-9a-f]{32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAMES = Object.freeze({
  identities: 'jc_email_identities_v1',
  challenges: 'jc_email_challenges_v1',
  quotas: 'jc_email_quotas_v1',
  outbox: 'jc_email_outbox_v1',
});

class EmailStoreError extends Error {
  constructor(code) { super(code); this.name = 'EmailStoreError'; this.code = code; }
}

function normalizeEmail(value) {
  if (typeof value !== 'string') throw new EmailStoreError('invalid_request');
  const trimmed = value.trim();
  if (trimmed.length > 254) throw new EmailStoreError('invalid_request');
  const parts = trimmed.split('@');
  if (parts.length !== 2) throw new EmailStoreError('invalid_request');
  const [local, domainRaw] = parts;
  const domain = domainRaw.toLowerCase();
  // Conservative ASCII mailbox subset. No provider-specific dot/plus aliases,
  // and preserve local-part case; only domain case is universally insensitive.
  if (!local || local.length > 64 || !/^[A-Za-z0-9.-]+$/.test(domainRaw) ||
      !/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(local) ||
      !domain.includes('.') || domain.split('.').some(label =>
        !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new EmailStoreError('invalid_request');
  }
  return local + '@' + domain;
}

function validateSource(source) {
  // This value MUST be supplied by a trusted transport/perimeter, never the
  // request body or an untrusted forwarded header. Store only its HMAC.
  if (typeof source !== 'string' || !source.trim() || source.length > 128 ||
      /[\x00-\x1f\x7f]/.test(source)) throw new EmailStoreError('invalid_request');
}

function validateMode(mode) {
  if (mode !== 'signup' && mode !== 'signin') throw new EmailStoreError('invalid_request');
}

function label(error, name) {
  return Boolean(error?.hasErrorLabel?.(name));
}

class EmailIdentityStore {
  #client;
  #db;
  #lookup;
  #encryption;
  #clock;
  #ready = false;
  #identities;
  #challenges;
  #quotas;
  #outbox;

  constructor({ client, databaseName, lookupKey, outboxKey, enabled = false, clock = Date.now }) {
    if (enabled !== true || typeof client?.startSession !== 'function' ||
        typeof client?.db !== 'function' || typeof databaseName !== 'string' ||
        !/^[A-Za-z0-9_-]{1,63}$/.test(databaseName) || ['admin', 'config', 'local'].includes(databaseName.toLowerCase()) ||
        typeof lookupKey !== 'string' || !HEX.test(lookupKey) ||
        typeof outboxKey !== 'string' || !HEX.test(outboxKey) || lookupKey === outboxKey ||
        typeof clock !== 'function') throw new EmailStoreError('store_configuration');
    this.#client = client;
    try { this.#db = client.db(databaseName); }
    catch { throw new EmailStoreError('store_configuration'); }
    this.#lookup = Buffer.from(lookupKey, 'hex');
    this.#encryption = Buffer.from(outboxKey, 'hex');
    this.#clock = clock;
  }

  async initialize() {
    this.#ready = false;
    try {
      const hello = await this.#db.command({ hello: 1 }, { maxTimeMS: COMMAND_MS });
      // Multi-document transactions require replica set or mongos. Refuse
      // standalone Mongo rather than silently degrading to unsafe writes.
      if (!hello?.ok || (!hello.setName && hello.msg !== 'isdbgrid')) {
        throw new EmailStoreError('transactions_required');
      }
      this.#identities = this.#db.collection(NAMES.identities);
      this.#challenges = this.#db.collection(NAMES.challenges);
      this.#quotas = this.#db.collection(NAMES.quotas);
      this.#outbox = this.#db.collection(NAMES.outbox);
      await this.#identities.createIndex({ accountId: 1 }, { unique: true, name: 'account_id_unique', maxTimeMS: COMMAND_MS });
      for (const collection of [this.#challenges, this.#quotas, this.#outbox]) {
        await collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'expiry_ttl', maxTimeMS: COMMAND_MS });
      }
      await this.#outbox.createIndex({ challengeKey: 1 }, { name: 'challenge_generation', maxTimeMS: COMMAND_MS });
      await this.#outbox.createIndex({ state: 1, nextAttemptAt: 1, leaseUntil: 1, createdAt: 1 },
        { name: 'delivery_claim', maxTimeMS: COMMAND_MS });
      this.#ready = true;
    } catch (error) {
      if (error instanceof EmailStoreError) throw error;
      throw new EmailStoreError('store_unavailable');
    }
  }

  #requireReady() {
    if (!this.#ready) throw new EmailStoreError('store_unavailable');
  }

  #now() {
    const value = this.#clock();
    if (!Number.isSafeInteger(value) || value <= 0 || value > 8_640_000_000_000_000 - WINDOW_MS) {
      throw new EmailStoreError('store_configuration');
    }
    return value;
  }

  #hmac(domain, ...parts) {
    return createHmac('sha256', this.#lookup)
      .update(JSON.stringify(['jobcluster-email-identity-v1', domain, ...parts])).digest('hex');
  }

  #options(session) { return { session, maxTimeMS: COMMAND_MS }; }

  async #transaction(fn) {
    this.#requireReady();
    for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
      let session;
      let uncertain = false;
      try {
        session = this.#client.startSession();
        session.startTransaction({
          readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' },
          readPreference: 'primary', maxCommitTimeMS: COMMAND_MS,
        });
        const result = await fn(session);
        for (let commit = 0; commit < MAX_COMMIT_ATTEMPTS; commit++) {
          try {
            await session.commitTransaction();
            return result;
          } catch (error) {
            if (label(error, 'UnknownTransactionCommitResult')) { uncertain = true; continue; }
            if (uncertain) throw new EmailStoreError('commit_uncertain');
            throw error;
          }
        }
        throw new EmailStoreError('commit_uncertain');
      } catch (error) {
        if (uncertain || error?.code === 'commit_uncertain') {
          // The transaction may already have committed. Never re-run it or
          // claim success/failure; caller repeats only via normal new request.
          throw new EmailStoreError('commit_uncertain');
        }
        try { if (session?.inTransaction()) await session.abortTransaction(); } catch { /* fail closed */ }
        if (attempt + 1 < MAX_TX_ATTEMPTS && (label(error, 'TransientTransactionError') || error?.code === 11000)) continue;
        if (error instanceof EmailStoreError) throw error;
        throw new EmailStoreError('store_unavailable');
      } finally {
        try { await session?.endSession(); } catch { /* no raw diagnostics */ }
      }
    }
    throw new EmailStoreError('store_unavailable');
  }

  async #charge(action, mail, source, now, session) {
    const bucket = Math.floor(now / WINDOW_MS) * WINDOW_MS;
    const expiresAt = new Date(bucket + WINDOW_MS);
    const opts = this.#options(session);
    const counters = [];
    for (const [scope, value] of [['global', 'all'], ['source', source], ['email', mail]]) {
      const id = this.#hmac('quota', action, scope, value, bucket);
      const row = await this.#quotas.findOne({ _id: id }, opts);
      if (row && (!Number.isInteger(row.count) || row.count < 1)) {
        throw new EmailStoreError('store_integrity');
      }
      if (row && row.count >= LIMITS[action][scope]) return false;
      counters.push({ id, row });
    }
    // Read every quota before any mutation: an exhausted scope doesn't
    // partially consume other counters. Competing writes conflict/retry.
    for (const { id, row } of counters) {
      if (row) {
        const result = await this.#quotas.updateOne({ _id: id, count: row.count }, { $inc: { count: 1 } }, opts);
        if (result.matchedCount !== 1) throw new EmailStoreError('store_integrity');
      } else {
        await this.#quotas.insertOne({ _id: id, count: 1, expiresAt }, opts);
      }
    }
    return true;
  }

  #associated(row) {
    return Buffer.from(JSON.stringify(['jc-email-mail-v1', row._id, row.challengeKey,
      row.expiresAt.getTime()]), 'utf8');
  }

  #encrypt(row, payload) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#encryption, iv);
    cipher.setAAD(this.#associated(row));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64') };
  }

  #decrypt(row, challenge) {
    try {
      const envelope = row.envelope;
      if (!envelope || typeof envelope.ciphertext !== 'string' || envelope.ciphertext.length > 2048 ||
          typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string') throw Error();
      const iv = Buffer.from(envelope.iv, 'base64'), tag = Buffer.from(envelope.tag, 'base64');
      if (iv.length !== 12 || tag.length !== 16) throw Error();
      const decipher = createDecipheriv('aes-256-gcm', this.#encryption, iv);
      decipher.setAAD(this.#associated(row));
      decipher.setAuthTag(tag);
      const payload = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
        decipher.final()]).toString('utf8'));
      if (!payload || normalizeEmail(payload.email) !== payload.email ||
          typeof payload.code !== 'string' || !CODE.test(payload.code)) throw Error();
      validateMode(payload.mode);
      const mail = this.#hmac('identity', payload.email);
      if (this.#hmac('challenge-key', mail, payload.mode) !== row.challengeKey ||
          this.#hmac('code', mail, payload.mode, row._id, payload.code) !== challenge.digest) throw Error();
      return payload;
    } catch {
      throw new EmailStoreError('outbox_integrity');
    }
  }

  /** Public route must return identical accepted envelope for valid inputs. */
  async begin(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new EmailStoreError('invalid_request');
    const { email, mode, source } = input;
    const normalized = normalizeEmail(email);
    validateMode(mode);
    validateSource(source);
    const now = this.#now(), mail = this.#hmac('identity', normalized);
    const challengeKey = this.#hmac('challenge-key', mail, mode);
    const generation = randomUUID(), code = randomBytes(16).toString('hex');
    const expiresAt = new Date(now + LIFE_MS);
    const row = { _id: generation, challengeKey, expiresAt, createdAt: new Date(now),
      state: 'pending', attempts: 0, nextAttemptAt: new Date(now) };
    row.envelope = this.#encrypt(row, { email: normalized, mode, code });
    await this.#transaction(async session => {
      const opts = this.#options(session);
      if (!await this.#charge('start', mail, source, now, session)) return;
      const account = await this.#identities.findOne({ _id: mail }, opts);
      if (Boolean(account) !== (mode === 'signin')) return;
      await this.#challenges.replaceOne({ _id: challengeKey }, {
        _id: challengeKey, generation, digest: this.#hmac('code', mail, mode, generation, code),
        expiresAt,
      }, { ...opts, upsert: true });
      await this.#outbox.deleteMany({ challengeKey }, opts); // supersede older generations
      await this.#outbox.insertOne(row, opts);
    });
    // Never return code, account existence, queue state or delivery details.
    return { accepted: true };
  }

  /** Verify a code exactly once; returns an identity binding, NEVER a JWT. */
  async finish(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new EmailStoreError('invalid_request');
    const { email, mode, source, code } = input;
    const normalized = normalizeEmail(email);
    validateMode(mode);
    validateSource(source);
    const mail = this.#hmac('identity', normalized);
    const challengeKey = this.#hmac('challenge-key', mail, mode);
    const codeValue = typeof code === 'string' ? code.trim().toLowerCase() : '';
    const accountId = 'email-' + randomUUID();
    return this.#transaction(async session => {
      const now = this.#now();
      const opts = this.#options(session);
      if (!await this.#charge('finish', mail, source, now, session) || !CODE.test(codeValue)) return { verified: false };
      const challenge = await this.#challenges.findOne({ _id: challengeKey, expiresAt: { $gt: new Date(now) } }, opts);
      if (!challenge) return { verified: false };
      if (typeof challenge.digest !== 'string' || !HEX.test(challenge.digest) ||
          typeof challenge.generation !== 'string' || !UUID.test(challenge.generation)) {
        throw new EmailStoreError('store_integrity');
      }
      const expected = this.#hmac('code', mail, mode, challenge.generation, codeValue);
      if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(challenge.digest, 'hex'))) return { verified: false };
      let account = await this.#identities.findOne({ _id: mail }, opts);
      if (Boolean(account) !== (mode === 'signin')) return { verified: false };
      const consumeAt = this.#now();
      if (!(challenge.expiresAt instanceof Date) || challenge.expiresAt.getTime() <= consumeAt) {
        return { verified: false };
      }
      const deleted = await this.#challenges.deleteOne({
        _id: challengeKey, generation: challenge.generation, digest: challenge.digest,
        expiresAt: { $gt: new Date(consumeAt) },
      }, opts);
      if (deleted.deletedCount !== 1) throw new EmailStoreError('store_integrity');
      if (!account) {
        account = { _id: mail, accountId, verifiedAt: new Date(consumeAt) };
        await this.#identities.insertOne(account, opts);
      }
      if (typeof account.accountId !== 'string' || !account.accountId.startsWith('email-') ||
          !UUID.test(account.accountId.slice(6))) throw new EmailStoreError('store_integrity');
      await this.#outbox.deleteOne({ _id: challenge.generation }, opts);
      // The caller submitted the email and proved the current challenge.
      // This trusted internal result is not a public response or session.
      return { verified: true, accountId: account.accountId, email: normalized };
    });
  }

  /** INTERNAL worker only. Caller must have an approved delivery adapter. */
  async claimDelivery({ enabled = false } = {}) {
    if (enabled !== true) throw new EmailStoreError('delivery_disabled');
    const leaseId = randomUUID();
    const claimed = await this.#transaction(async session => {
      const now = this.#now();
      const opts = this.#options(session);
      const row = await this.#outbox.findOneAndUpdate({
        expiresAt: { $gt: new Date(now) }, attempts: { $lt: MAX_ATTEMPTS },
        nextAttemptAt: { $lte: new Date(now) },
        $or: [{ state: 'pending' }, { state: 'leased', leaseUntil: { $lte: new Date(now) } }],
      }, { $set: { state: 'leased', leaseId, leaseUntil: new Date(now + LEASE_MS) }, $inc: { attempts: 1 } },
      { ...opts, sort: { nextAttemptAt: 1, createdAt: 1 }, returnDocument: 'after', includeResultMetadata: false });
      if (!row) return null;
      const challenge = await this.#challenges.findOne({
        _id: row.challengeKey, generation: row._id, expiresAt: { $gt: new Date(now) },
      }, opts);
      if (!challenge) {
        await this.#outbox.deleteOne({ _id: row._id, leaseId }, opts);
        return null;
      }
      return { row, challenge };
    });
    if (!claimed || claimed.row.expiresAt <= new Date(this.#now()) ||
        claimed.row.leaseUntil <= new Date(this.#now())) return null;
    try {
      const payload = this.#decrypt(claimed.row, claimed.challenge);
      return { deliveryId: claimed.row._id, leaseId, email: payload.email, mode: payload.mode,
        code: payload.code, expiresAt: claimed.row.expiresAt, leaseUntil: claimed.row.leaseUntil };
    } catch (error) {
      await this.failDelivery({ deliveryId: claimed.row._id, leaseId, terminal: true });
      throw error;
    }
  }

  async acknowledgeDelivery({ deliveryId, leaseId }) {
    if (typeof deliveryId !== 'string' || !UUID.test(deliveryId) ||
        typeof leaseId !== 'string' || !UUID.test(leaseId)) throw new EmailStoreError('invalid_request');
    return this.#transaction(async session => {
      const now = this.#now();
      const result = await this.#outbox.deleteOne({ _id: deliveryId, state: 'leased', leaseId,
        leaseUntil: { $gt: new Date(now) } }, this.#options(session));
      return result.deletedCount === 1;
    });
  }

  async failDelivery({ deliveryId, leaseId, terminal = false }) {
    if (typeof deliveryId !== 'string' || !UUID.test(deliveryId) ||
        typeof leaseId !== 'string' || !UUID.test(leaseId) || typeof terminal !== 'boolean') {
      throw new EmailStoreError('invalid_request');
    }
    return this.#transaction(async session => {
      const now = this.#now();
      const opts = this.#options(session);
      const filter = { _id: deliveryId, state: 'leased', leaseId, leaseUntil: { $gt: new Date(now) } };
      const row = await this.#outbox.findOne(filter, opts);
      if (!row) return false;
      const retryAt = new Date(now + Math.min(5000 * (2 ** Math.max(0, row.attempts - 1)), 30_000));
      if (terminal || row.attempts >= MAX_ATTEMPTS || retryAt >= row.expiresAt) {
        await this.#outbox.deleteOne(filter, opts);
        // A late error from an old lease cannot invalidate a newer challenge.
        await this.#challenges.deleteOne({ _id: row.challengeKey, generation: deliveryId }, opts);
      } else {
        await this.#outbox.updateOne(filter, { $set: { state: 'pending', nextAttemptAt: retryAt },
          $unset: { leaseId: '', leaseUntil: '' } }, opts);
      }
      return true;
    });
  }
}

module.exports = { EmailIdentityStore, EmailStoreError, normalizeEmail, NAMES,
  WINDOW_MS, LIFE_MS, LEASE_MS, MAX_ATTEMPTS, LIMITS };
