'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes } = require('node:crypto');
const { EmailIdentityStore, EmailStoreError, normalizeEmail, NAMES,
  WINDOW_MS, LIFE_MS, LEASE_MS, MAX_ATTEMPTS, LIMITS } = require('../services/emailIdentityStore');

function labeled(name) {
  const error = new Error('synthetic-private-driver-detail');
  error.hasErrorLabel = value => value === name;
  return error;
}
const clone = value => structuredClone(value);
function matches(row, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return expected.some(part => matches(row, part));
    const actual = row[key];
    if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
      return Object.entries(expected).every(([op, value]) => {
        if (op === '$lt') return actual < value;
        if (op === '$lte') return actual <= value;
        if (op === '$gt') return actual > value;
        throw Error('fixture unexpected operator');
      });
    }
    return actual === expected;
  });
}
function updated(row, update) {
  const result = clone(row);
  for (const [key, value] of Object.entries(update.$set || {})) result[key] = clone(value);
  for (const [key, value] of Object.entries(update.$inc || {})) result[key] += value;
  for (const key of Object.keys(update.$unset || {})) delete result[key];
  return result;
}

/**
 * Transaction contract fixture, NOT a Mongo implementation or actual DB proof.
 * Every operation requires a session snapshot; commits are optimistic and
 * conflicting concurrent transactions retry. Enables deterministic failure
 * injection after writes and at commit acknowledgement without real data.
 */
class FixtureMongo {
  constructor({ replica = true } = {}) {
    this.replica = replica;
    this.tables = new Map();
    this.indexes = [];
    this.version = 0;
    this.commitAttempts = 0;
    this.unknownCommits = 0;
    this.failInsert = null;
  }

  db(name) {
    assert.equal(name, 'fixture_email');
    const client = this;
    return {
      command: async command => {
        assert.deepEqual(command, { hello: 1 });
        return client.replica ? { ok: 1, setName: 'fixture-rs' } : { ok: 1 };
      },
      collection(n) {
        if (!client.tables.has(n)) client.tables.set(n, new Map());
        function table(opts) {
          assert.ok(opts.session?.active, 'operation must run inside transaction');
          assert.ok(opts.maxTimeMS > 0);
          return opts.session.snapshot.get(n);
        }
        const find = (opts, filter) => [...table(opts).values()].find(row => matches(row, filter));
        return {
          async createIndex(keys, opts) { client.indexes.push({ n, keys, opts }); },
          async findOne(filter, opts) {
            const result = find(opts, filter);
            if (result && client.onRead) client.onRead(n, filter);
            return result ? clone(result) : null;
          },
          async insertOne(row, opts) {
            const data = table(opts);
            if (client.failInsert === n) throw new Error('synthetic-private-driver-detail');
            if (data.has(row._id)) { const err = Error('duplicate'); err.code = 11000; throw err; }
            data.set(row._id, clone(row));
            return { insertedId: row._id };
          },
          async replaceOne(filter, row, opts) {
            const data = table(opts), existing = find(opts, filter);
            if (!existing && !opts.upsert) return { matchedCount: 0 };
            data.set(row._id, clone(row)); return { matchedCount: existing ? 1 : 0, upsertedCount: existing ? 0 : 1 };
          },
          async updateOne(filter, update, opts) {
            const row = find(opts, filter);
            if (!row) return { matchedCount: 0 };
            table(opts).set(row._id, updated(row, update)); return { matchedCount: 1 };
          },
          async deleteOne(filter, opts) {
            const row = find(opts, filter);
            if (!row) return { deletedCount: 0 };
            table(opts).delete(row._id); return { deletedCount: 1 };
          },
          async deleteMany(filter, opts) {
            const data = table(opts), rows = [...data.values()].filter(row => matches(row, filter));
            for (const row of rows) data.delete(row._id);
            return { deletedCount: rows.length };
          },
          async findOneAndUpdate(filter, update, opts) {
            assert.equal(opts.returnDocument, 'after'); assert.equal(opts.includeResultMetadata, false);
            const rows = [...table(opts).values()].filter(row => matches(row, filter));
            rows.sort((a, b) => a.nextAttemptAt - b.nextAttemptAt || a.createdAt - b.createdAt);
            const row = rows[0];
            if (!row) return null;
            const next = updated(row, update); table(opts).set(row._id, next);
            return clone(next);
          },
        };
      },
    };
  }

  startSession() {
    const client = this;
    let committed = false;
    return {
      active: false,
      startTransaction(opts) {
        assert.equal(opts.readConcern.level, 'snapshot'); assert.equal(opts.writeConcern.w, 'majority');
        assert.equal(opts.readPreference, 'primary');
        this.active = true; this.version = client.version; this.snapshot = clone(client.tables);
      },
      inTransaction() { return this.active; },
      async commitTransaction() {
        client.commitAttempts++;
        if (!committed) {
          if (this.version !== client.version) throw labeled('TransientTransactionError');
          client.tables = this.snapshot; client.version++; committed = true; this.active = false;
        }
        if (client.unknownCommits > 0) {
          client.unknownCommits--;
          throw labeled('UnknownTransactionCommitResult');
        }
      },
      async abortTransaction() { this.active = false; },
      async endSession() { this.active = false; },
    };
  }

  rows(name) { return [...this.tables.get(name).values()]; }
}

function config(client, extra = {}) {
  return { client, databaseName: 'fixture_email', enabled: true,
    lookupKey: randomBytes(32).toString('hex'), outboxKey: randomBytes(32).toString('hex'), ...extra };
}

async function fixture(extra = {}) {
  const client = new FixtureMongo(extra);
  let now = 1_800_000_000_000;
  const options = config(client, { clock: () => now });
  const store = new EmailIdentityStore(options);
  await store.initialize();
  return { client, store, options, advance: ms => { now += ms; }, now: () => now };
}

const request = (email = 'Learner@example.test', mode = 'signup', source = 'synthetic-source') => ({
  email, mode, source,
});

test('strict explicit store configuration, conservative mailbox policy and transaction indexes', async () => {
  const client = new FixtureMongo();
  const opts = config(client);
  for (const invalid of [{ enabled: false }, { lookupKey: 'short' },
    { outboxKey: opts.lookupKey }, { databaseName: 'admin' }, { client: null }]) {
    assert.throws(() => new EmailIdentityStore({ ...opts, ...invalid }), /store_configuration/);
  }
  const store = new EmailIdentityStore(opts);
  await assert.rejects(store.begin(request()), /store_unavailable/);
  assert.equal(normalizeEmail(' Learner+alias@EXAMPLE.TEST '), 'Learner+alias@example.test');
  assert.notEqual(normalizeEmail('Learner@example.test'), normalizeEmail('learner@example.test'));
  for (const bad of ['a..b@example.test', 'a@localhost', 'a@exa_mple.test', 'a\nB@example.test', 'a@é.test', 'a@K.test', 'a@-abc.test']) {
    assert.throws(() => normalizeEmail(bad), /invalid_request/);
  }
  const standalone = new EmailIdentityStore(config(new FixtureMongo({ replica: false })));
  await assert.rejects(standalone.initialize(), /transactions_required/);
  await store.initialize();
  assert.ok(client.indexes.some(i => i.n === NAMES.identities && i.opts.unique === true));
  assert.equal(client.indexes.filter(i => i.opts.expireAfterSeconds === 0).length, 3);
  await assert.rejects(store.claimDelivery(), /delivery_disabled/);
  await assert.rejects(store.begin({ ...request(), source: [] }), /invalid_request/);
});

test('atomic verified identity, encrypted delivery, one-use concurrent consumption and stable signin ID', async () => {
  const { client, store, advance } = await fixture();
  assert.deepEqual(await store.begin(request('Learner@example.test', 'signin')), { accepted: true });
  assert.equal(client.rows(NAMES.outbox).length, 0, 'unknown signin creates no delivery');
  assert.deepEqual(await store.begin(request()), { accepted: true });
  const delivery = await store.claimDelivery({ enabled: true });
  assert.match(delivery.code, /^[0-9a-f]{32}$/);
  assert.equal(delivery.email, 'Learner@example.test');
  const storage = JSON.stringify([...client.tables].map(([name, table]) => [name, [...table.values()]]));
  assert.ok(!storage.includes(delivery.email) && !storage.includes(delivery.code));
  assert.equal(await store.acknowledgeDelivery(delivery), true);
  assert.equal(await store.acknowledgeDelivery(delivery), false);
  const wrong = await store.finish({ ...request('Other@example.test'), code: delivery.code });
  assert.deepEqual(wrong, { verified: false });
  const invalid = await store.finish({ ...request(), code: '0'.repeat(32) === delivery.code ? '1'.repeat(32) : '0'.repeat(32) });
  assert.deepEqual(invalid, { verified: false });
  const attempts = await Promise.all([store.finish({ ...request(), code: delivery.code }),
    store.finish({ ...request(), code: delivery.code })]);
  const success = attempts.filter(result => result.verified);
  assert.equal(success.length, 1);
  assert.match(success[0].accountId, /^email-/);
  assert.equal(client.rows(NAMES.identities).length, 1);
  assert.equal(client.rows(NAMES.challenges).length, 0);
  assert.deepEqual(await store.finish({ ...request(), code: delivery.code }), { verified: false });
  await store.begin(request()); // existing signup generic, no mail
  assert.equal(client.rows(NAMES.outbox).length, 0);
  advance(WINDOW_MS + 1);
  await store.begin(request('Learner@example.test', 'signin'));
  const sign = await store.claimDelivery({ enabled: true });
  const verified = await store.finish({ ...request('Learner@example.test', 'signin'), code: sign.code });
  assert.equal(verified.accountId, success[0].accountId);
  assert.equal(client.rows(NAMES.outbox).length, 0);
});

test('fixed-window quotas and exact expiry do not depend on background TTL cleanup', async () => {
  const { client, store, advance } = await fixture();
  for (let i = 0; i < LIMITS.start.email; i++) await store.begin(request());
  const generation = client.rows(NAMES.outbox)[0]._id;
  await store.begin(request());
  assert.equal(client.rows(NAMES.outbox)[0]._id, generation, 'quota blocks replacement');
  const mail = await store.claimDelivery({ enabled: true });
  for (let i = 0; i < LIMITS.finish.email; i++) {
    assert.deepEqual(await store.finish({ ...request(), code: 'invalid' }), { verified: false });
  }
  assert.deepEqual(await store.finish({ ...request(), code: mail.code }), { verified: false });
  advance(WINDOW_MS + 1);
  assert.deepEqual(await store.finish({ ...request(), code: mail.code }), { verified: false });
  assert.equal(await store.claimDelivery({ enabled: true }), null, 'expired row not claimable despite fixture no TTL cleanup');
  await store.begin(request());
  const fresh = await store.claimDelivery({ enabled: true });
  assert.equal((await store.finish({ ...request(), code: fresh.code })).verified, true);
});

test('challenge expiring during verification cannot create an identity', async () => {
  const { client, store, advance } = await fixture();
  await store.begin(request());
  const delivery = await store.claimDelivery({ enabled: true });
  client.onRead = name => {
    if (name === NAMES.challenges) { client.onRead = null; advance(LIFE_MS + 1); }
  };
  assert.deepEqual(await store.finish({ ...request(), code: delivery.code }), { verified: false });
  assert.equal(client.rows(NAMES.identities).length, 0);
});

test('global and trusted-source quotas cap new identities without charging other scopes on denial', async () => {
  const { client, store } = await fixture();
  for (let i = 0; i <= LIMITS.start.source; i++) await store.begin(request('user' + i + '@example.test'));
  assert.equal(client.rows(NAMES.outbox).length, LIMITS.start.source);
  for (let i = LIMITS.start.source; i < LIMITS.start.global; i++) {
    await store.begin(request('new' + i + '@example.test', 'signup', 'source-' + i));
  }
  assert.equal(client.rows(NAMES.outbox).length, LIMITS.start.global);
  await store.begin(request('extra@example.test', 'signup', 'extra-source'));
  assert.equal(client.rows(NAMES.outbox).length, LIMITS.start.global);
});

test('superseded generation, stale lease, bounded retries and terminal failure are fenced', async () => {
  const { client, store, advance } = await fixture();
  await store.begin(request());
  const old = await store.claimDelivery({ enabled: true });
  await store.begin(request());
  assert.equal(await store.acknowledgeDelivery(old), false);
  assert.equal(await store.failDelivery(old), false);
  const first = await store.claimDelivery({ enabled: true });
  assert.notEqual(first.deliveryId, old.deliveryId);
  assert.deepEqual(await store.finish({ ...request(), code: old.code }), { verified: false });
  advance(LEASE_MS + 1);
  assert.equal(await store.acknowledgeDelivery(first), false);
  const second = await store.claimDelivery({ enabled: true });
  assert.equal(second.deliveryId, first.deliveryId);
  assert.notEqual(second.leaseId, first.leaseId);
  assert.equal(await store.failDelivery(first), false);
  assert.equal(await store.failDelivery(second), true);
  assert.equal(await store.claimDelivery({ enabled: true }), null, 'retry is delayed');
  advance(10_001);
  const last = await store.claimDelivery({ enabled: true });
  assert.equal(last.deliveryId, first.deliveryId);
  assert.equal(client.rows(NAMES.outbox)[0].attempts, MAX_ATTEMPTS);
  assert.equal(await store.failDelivery(last), true);
  assert.equal(client.rows(NAMES.outbox).length, 0);
  assert.deepEqual(await store.finish({ ...request(), code: last.code }), { verified: false });
  await assert.rejects(store.acknowledgeDelivery({ deliveryId: [old.deliveryId], leaseId: old.leaseId }), /invalid_request/);
});

test('corrupt encrypted envelope fails closed; exact challenge removed without raw diagnostics', async () => {
  const { client, store } = await fixture();
  await store.begin(request());
  const row = client.rows(NAMES.outbox)[0];
  row.envelope.tag = Buffer.alloc(16).toString('base64');
  await assert.rejects(store.claimDelivery({ enabled: true }), error =>
    error instanceof EmailStoreError && error.code === 'outbox_integrity');
  assert.equal(client.rows(NAMES.challenges).length, 0);
  assert.equal(client.rows(NAMES.outbox).length, 0);
});

test('transaction rollback and bounded ambiguous commit recovery do not duplicate enqueue', async () => {
  const { client, store } = await fixture();
  client.failInsert = NAMES.outbox;
  await assert.rejects(store.begin(request()), error =>
    error instanceof EmailStoreError && error.code === 'store_unavailable' &&
    !error.message.includes('synthetic-private-driver-detail'));
  for (const name of Object.values(NAMES)) assert.equal(client.rows(name).length, 0);
  client.failInsert = null;
  client.unknownCommits = 1;
  const before = client.commitAttempts;
  assert.deepEqual(await store.begin(request()), { accepted: true });
  assert.equal(client.commitAttempts - before, 2);
  assert.equal(client.rows(NAMES.outbox).length, 1);
  client.unknownCommits = 3;
  await assert.rejects(store.begin(request('Other@example.test')), /commit_uncertain/);
  // The simulator commits before losing acknowledgement. Do not re-execute
  // or report accepted; recover only via normal request/review.
  assert.equal(client.rows(NAMES.outbox).length, 2);
  assert.equal(client.rows(NAMES.challenges).length, 2);
  assert.ok(client.rows(NAMES.outbox).every(row => row.attempts === 0));
});


// Delivery orchestration uses the same transactional store contract fixture;
// no real transport, credentials, DNS, sockets or recipients.
const { EmailDeliveryWorker, MAX_SEND_MS, LEASE_RESERVE_MS } = require('../services/emailDeliveryWorker');

function deliveryWorker(store, clock, sendVerification, extra = {}) {
  return new EmailDeliveryWorker({
    store, clock, transport: { sendVerification }, enabled: true, approvedTransport: true, ...extra,
  });
}

test('delivery worker is inert unless explicitly enabled and independently approved', async () => {
  const { client, store, now } = await fixture();
  await store.begin(request());
  let called = 0;
  const transport = { sendVerification: async () => { called++; return { status: 'accepted' }; } };
  for (const options of [{ store, transport }, { store, transport, enabled: true },
    { store, transport, approvedTransport: true }, { store, enabled: true, approvedTransport: true }]) {
    assert.throws(() => new EmailDeliveryWorker(options), /delivery_disabled/);
  }
  assert.throws(() => new EmailDeliveryWorker({ store, transport, enabled: true, approvedTransport: true,
    sendMs: MAX_SEND_MS + 1 }), /delivery_configuration/);
  assert.equal(client.rows(NAMES.outbox)[0].attempts, 0);
  assert.equal(called, 0);
  const inactive = deliveryWorker(store, now, async () => { called++; return true; });
  assert.deepEqual(await inactive.runOnce(), { status: 'transport_unknown' },
    'truthy adapter result is not an explicit acceptance');
  assert.equal(called, 1);
  assert.equal(client.rows(NAMES.outbox)[0].state, 'leased');
});

test('accepted transport acknowledgement records the lease, not mailbox delivery', async () => {
  const { client, store, now } = await fixture();
  await store.begin(request());
  let captured;
  const worker = deliveryWorker(store, now, async (payload, context) => {
    captured = { payload, context };
    assert.deepEqual(Object.keys(payload).sort(), ['code', 'expiresAt', 'mode', 'to']);
    assert.deepEqual(Object.keys(context).sort(), ['idempotencyKey', 'signal']);
    assert.ok(Object.isFrozen(payload) && Object.isFrozen(context));
    assert.ok(context.signal instanceof AbortSignal);
    assert.equal(payload.to, 'Learner@example.test');
    assert.equal(payload.mode, 'signup');
    assert.match(payload.code, /^[0-9a-f]{32}$/);
    assert.equal(context.idempotencyKey, client.rows(NAMES.outbox)[0]._id);
    return { status: 'accepted' };
  });
  const result = await worker.runOnce();
  assert.deepEqual(result, { status: 'accepted_by_transport_recorded' });
  assert.equal(client.rows(NAMES.outbox).length, 0);
  assert.ok(!JSON.stringify(result).includes(captured.payload.code));
  assert.ok(!JSON.stringify(result).includes(captured.payload.to));
  assert.equal((await store.finish({ ...request(), code: captured.payload.code })).verified, true);
  assert.deepEqual(await worker.runOnce(), { status: 'idle' });
});

test('definite rejection uses the store retry/terminal policy with stable idempotency key', async () => {
  const { client, store, now, advance } = await fixture();
  await store.begin(request());
  const attempts = [];
  const worker = deliveryWorker(store, now, async (payload, context) => {
    attempts.push({ code: payload.code, key: context.idempotencyKey });
    return attempts.length === 1 ? { status: 'rejected', retryable: true } : { status: 'accepted' };
  });
  assert.deepEqual(await worker.runOnce(), { status: 'definite_rejection_recorded' });
  assert.equal(client.rows(NAMES.outbox)[0].state, 'pending');
  assert.deepEqual(await worker.runOnce(), { status: 'idle' });
  advance(5001);
  assert.deepEqual(await worker.runOnce(), { status: 'accepted_by_transport_recorded' });
  assert.deepEqual(attempts[0], attempts[1], 'same generation and code, no new hidden attempt');
  assert.equal((await store.finish({ ...request(), code: attempts[1].code })).verified, true);

  const second = request('Other@example.test');
  await store.begin(second);
  let rejectedCode;
  const terminal = deliveryWorker(store, now, async payload => {
    rejectedCode = payload.code;
    return { status: 'rejected', retryable: false };
  });
  assert.deepEqual(await terminal.runOnce(), { status: 'definite_rejection_recorded' });
  assert.equal(client.rows(NAMES.outbox).length, 0);
  assert.deepEqual(await store.finish({ ...second, code: rejectedCode }), { verified: false });
});

test('timeout aborts, leaves ambiguous lease untouched and bounds outstanding transport promises', async () => {
  for (const lateFailure of [false, true]) {
    const { client, store, now, advance } = await fixture();
    await store.begin(request());
    let resolve, reject, context, sends = 0;
    const delayed = new Promise((yes, no) => { resolve = yes; reject = no; });
    const worker = deliveryWorker(store, now, async (_payload, current) => {
      sends++;
      if (sends === 1) { context = current; return delayed; }
      assert.equal(current.idempotencyKey, context.idempotencyKey);
      return { status: 'accepted' };
    }, { sendMs: 100 });
    assert.deepEqual(await worker.runOnce(), { status: 'transport_unknown' });
    assert.ok(context.signal.aborted);
    assert.equal(client.rows(NAMES.outbox)[0].state, 'leased');
    assert.equal(client.rows(NAMES.outbox)[0].attempts, 1);
    assert.deepEqual(await worker.runOnce(), { status: 'busy' });
    if (lateFailure) reject(new Error('synthetic-private-provider-detail'));
    else resolve({ status: 'accepted' });
    await new Promise(resolveTick => setImmediate(resolveTick));
    // Late acceptance/rejection cannot ack/fail the lease or dispatch again.
    assert.equal(client.rows(NAMES.outbox)[0].state, 'leased');
    assert.deepEqual(await worker.runOnce(), { status: 'idle' });
    advance(LEASE_MS + 1);
    assert.deepEqual(await worker.runOnce(), { status: 'accepted_by_transport_recorded' });
    assert.equal(sends, 2);
  }
});

test('no dispatch near challenge expiry and no acknowledgement/failure beyond original lease', async () => {
  const near = await fixture();
  await near.store.begin(request());
  near.advance(LIFE_MS - LEASE_RESERVE_MS + 1);
  let called = 0;
  const noSend = deliveryWorker(near.store, near.now, async () => { called++; return { status: 'accepted' }; });
  assert.deepEqual(await noSend.runOnce(), { status: 'claim_unusable' });
  assert.equal(called, 0);
  near.advance(LEASE_RESERVE_MS + 1);
  assert.deepEqual(await noSend.runOnce(), { status: 'idle' });

  for (const accepted of [true, false]) {
    const { client, store, now, advance } = await fixture();
    await store.begin(request());
    const worker = deliveryWorker(store, now, async () => {
      advance(LEASE_MS + 1);
      return accepted ? { status: 'accepted' } : { status: 'rejected', retryable: false };
    });
    assert.deepEqual(await worker.runOnce(), {
      status: accepted ? 'accepted_by_transport_unrecorded' : 'definite_rejection_unrecorded',
    });
    assert.equal(client.rows(NAMES.outbox)[0].state, 'leased');
    assert.equal(client.rows(NAMES.outbox)[0].attempts, 1);
  }
});

test('late scheduling never enters adapter after lease lapses; malformed claim fails closed', async () => {
  const { client, store, now } = await fixture();
  await store.begin(request());
  let called = 0, ticks = 0;
  const worker = deliveryWorker(store, () => ++ticks === 1 ? now() : now() + LEASE_MS + 1,
    async () => { called++; return { status: 'accepted' }; });
  assert.deepEqual(await worker.runOnce(), { status: 'claim_unusable' });
  assert.equal(called, 0);
  assert.equal(client.rows(NAMES.outbox)[0].state, 'leased');
  const malformed = deliveryWorker({
    claimDelivery: async () => ({ email: 'synthetic-invalid' }),
    acknowledgeDelivery: async () => { throw Error('unexpected'); },
    failDelivery: async () => { throw Error('unexpected'); },
  }, now, async () => { called++; return { status: 'accepted' }; });
  assert.deepEqual(await malformed.runOnce(), { status: 'claim_unusable' });
  assert.equal(called, 0);
});

test('claim and acknowledgement uncertainty do not leak details or trigger alternative delivery', async () => {
  const { client, store, now } = await fixture();
  await store.begin(request());
  let sends = 0;
  const unavailable = deliveryWorker({
    claimDelivery: async () => { throw new Error('private-fixture-claim'); },
    acknowledgeDelivery: async () => { throw new Error('unexpected ack'); },
    failDelivery: async () => { throw new Error('unexpected fail'); },
  }, now, async () => { sends++; return { status: 'accepted' }; });
  assert.deepEqual(await unavailable.runOnce(), { status: 'claim_unavailable' });
  assert.equal(sends, 0);
  assert.equal(client.rows(NAMES.outbox)[0].attempts, 0);

  const worker = deliveryWorker({
    claimDelivery: options => store.claimDelivery(options),
    acknowledgeDelivery: async () => { throw new Error('private-fixture-ack'); },
    failDelivery: async () => { throw new Error('unexpected fail'); },
  }, now, async () => { sends++; return { status: 'accepted' }; });
  assert.deepEqual(await worker.runOnce(), { status: 'accepted_by_transport_unrecorded' });
  assert.equal(client.rows(NAMES.outbox)[0].state, 'leased');
  assert.equal(sends, 1);
  assert.deepEqual(await worker.runOnce(), { status: 'idle' });
});

test('uncertain rejection recording never retries a storage mutation or emits details', async () => {
  const { client, store, now } = await fixture();
  await store.begin(request());
  let failures = 0, sends = 0;
  const worker = deliveryWorker({
    claimDelivery: opts => store.claimDelivery(opts),
    acknowledgeDelivery: async () => { throw Error('unexpected ack'); },
    failDelivery: async () => { failures++; throw Error('private-fixture-rejection'); },
  }, now, async () => { sends++; return { status: 'rejected', retryable: false }; });
  assert.deepEqual(await worker.runOnce(), { status: 'definite_rejection_unrecorded' });
  assert.equal(failures, 1);
  assert.equal(sends, 1);
  assert.equal(client.rows(NAMES.outbox)[0].state, 'leased');
  assert.deepEqual(await worker.runOnce(), { status: 'idle' });
  assert.equal(failures, 1);
  assert.equal(sends, 1);
});
