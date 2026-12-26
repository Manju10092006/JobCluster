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


// HTTP composition fixture over the exact durable store and delivery worker.
// Store transport here is the transaction-contract fixture above, not Mongo.
const httpFixture = require('node:http');
const {
  startEmailHttpStage, STAGE: HTTP_STAGE, COOKIE: HTTP_COOKIE,
  BODY_LIMIT: HTTP_BODY_LIMIT, MAX_ACTIVE: HTTP_MAX_ACTIVE, SESSION_MS: HTTP_SESSION_MS,
} = require('../services/emailHttpStage');

function httpRequest(stage, path, input, overrides = {}) {
  const body = overrides.body ?? Buffer.from(JSON.stringify(input));
  const headers = { Origin: stage.origin, 'Content-Type': 'application/json',
    'Content-Length': body.length, ...overrides.headers };
  return new Promise((resolve, reject) => {
    const req = httpFixture.request(stage.origin + path, {
      method: overrides.method || 'POST', headers, agent: false,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, headers: res.headers,
          body: JSON.parse(Buffer.concat(chunks).toString()) }); } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}
async function httpStage(context, store, issuer, extra = {}) {
  const stage = await startEmailHttpStage({ environment: HTTP_STAGE, enabled: true, store,
    sessionIssuer: issuer, approvedSessionIssuer: true, ...extra });
  context.after(() => stage.close());
  return stage;
}
function fakeIssuer() {
  const calls = [], handles = [];
  return { calls, handles, async issue(input) {
    calls.push(input);
    const handle = randomBytes(32).toString('base64url');
    handles.push(handle);
    return { handle };
  } };
}
const fixtureEmail = (email = 'Learner@example.test', mode = 'signup') => ({ email, mode });
const startHttp = (stage, input = fixtureEmail(), extra) =>
  httpRequest(stage, '/auth/email/start', input, extra);
const finishHttp = (stage, input, extra) =>
  httpRequest(stage, '/auth/email/finish', input, extra);
const noCookie = result => {
  assert.equal(result.headers['set-cookie'], undefined);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.equal(result.headers['referrer-policy'], 'no-referrer');
  assert.equal(result.headers['access-control-allow-origin'], undefined);
  assert.equal(result.headers.location, undefined);
};

test('HTTP stage refuses implicit activation, missing issuer, or production', async () => {
  assert.equal(await startEmailHttpStage(), null);
  const { store } = await fixture();
  const options = { enabled: true, environment: HTTP_STAGE, store,
    sessionIssuer: fakeIssuer(), approvedSessionIssuer: true };
  for (const invalid of [{ environment: 'production' }, { sessionIssuer: null },
    { approvedSessionIssuer: false }, { store: null }, { port: -1 }]) {
    await assert.rejects(startEmailHttpStage({ ...options, ...invalid }), /email_http_stage_configuration/);
  }
  const previous = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    await assert.rejects(startEmailHttpStage(options), /email_http_stage_configuration/);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});

test('synthetic HTTP signup, independent delivery worker, one-use finish and opaque cookie handoff', async t => {
  const { client, store, now, advance } = await fixture();
  const issuer = fakeIssuer(), stage = await httpStage(t, store, issuer);
  const unknown = await startHttp(stage, fixtureEmail('Learner@example.test', 'signin'));
  const started = await startHttp(stage);
  assert.equal(unknown.status, 202); assert.equal(started.status, 202);
  assert.deepEqual(unknown.body, started.body);
  assert.deepEqual(started.body, { accepted: true });
  noCookie(unknown); noCookie(started);
  assert.equal(issuer.calls.length, 0);
  assert.equal(client.rows(NAMES.outbox).length, 1);
  const deliveries = [];
  const worker = deliveryWorker(store, now, async payload => {
    deliveries.push(payload); return { status: 'accepted' };
  });
  assert.equal(deliveries.length, 0, 'HTTP does not invoke delivery');
  assert.deepEqual(await worker.runOnce(), { status: 'accepted_by_transport_recorded' });
  assert.equal(deliveries.length, 1);
  const code = deliveries[0].code;
  const wrong = await finishHttp(stage, { ...fixtureEmail(), code: 'not-a-code' });
  assert.equal(wrong.status, 401); noCookie(wrong);
  const verified = await Promise.all(Array.from({ length: 2 }, () =>
    finishHttp(stage, { ...fixtureEmail(), code })));
  assert.deepEqual(verified.map(x => x.status).sort(), [200, 401]);
  const success = verified.find(x => x.status === 200);
  const failed = verified.find(x => x.status === 401);
  noCookie(failed);
  assert.deepEqual(success.body, { verified: true });
  assert.equal(success.headers['cache-control'], 'no-store');
  assert.equal(success.headers.location, undefined);
  assert.equal(issuer.calls.length, 1);
  assert.deepEqual(issuer.calls[0], { accountId: client.rows(NAMES.identities)[0].accountId,
    authenticationMethod: 'email', lifetimeMs: HTTP_SESSION_MS });
  assert.deepEqual(success.headers['set-cookie'], [
    HTTP_COOKIE + '=' + issuer.handles[0] + '; Path=/; Max-Age=900; HttpOnly; Secure; SameSite=Strict',
  ]);
  assert.ok(!JSON.stringify(success.body).includes(issuer.handles[0]));
  assert.ok(!JSON.stringify(success.body).includes(code));
  const replay = await finishHttp(stage, { ...fixtureEmail(), code });
  assert.equal(replay.status, 401); noCookie(replay);
  // Unknown signin and replay-related starts charge the same mailbox quota.
  advance(WINDOW_MS + 1);
  const knownSignup = await startHttp(stage);
  const knownSignin = await startHttp(stage, fixtureEmail('Learner@example.test', 'signin'));
  assert.deepEqual(knownSignup.body, knownSignin.body);
  noCookie(knownSignup); noCookie(knownSignin);
  assert.deepEqual(await worker.runOnce(), { status: 'accepted_by_transport_recorded' });
  const signin = await finishHttp(stage, { ...fixtureEmail('Learner@example.test', 'signin'),
    code: deliveries[1].code });
  assert.equal(signin.status, 200);
  assert.deepEqual(issuer.calls[1], issuer.calls[0], 'same durable identity');
  assert.notEqual(issuer.handles[0], issuer.handles[1], 'synthetic issuer generated fresh handles');
  assert.equal(client.rows(NAMES.challenges).length, 0);
  assert.equal(client.rows(NAMES.outbox).length, 0);
});

test('HTTP boundary rejects cross-origin, forged source, wrong host, malformed body and alternate routes', async t => {
  let begins = 0;
  const store = { async begin() { begins++; return { accepted: true }; },
    async finish() { throw Error('unexpected finish'); } };
  const issuer = fakeIssuer(), stage = await httpStage(t, store, issuer);
  const cases = [
    [403, { headers: { Origin: 'https://example.invalid' } }],
    [403, { headers: { Host: 'example.invalid' } }],
    [403, { headers: { 'X-Forwarded-For': '127.0.0.1' } }],
    [403, { headers: { Forwarded: 'for=127.0.0.1' } }],
    [403, { headers: { 'X-Real-IP': '127.0.0.1' } }],
    [403, { headers: { 'Sec-Fetch-Site': 'cross-site' } }],
    [403, { headers: { Cookie: HTTP_COOKIE + '=untrusted' } }],
    [403, { headers: { Authorization: 'Bearer fixture' } }],
    [403, { headers: { 'Content-Encoding': 'gzip' } }],
    [415, { headers: { 'Content-Type': 'text/plain' } }],
    [413, { body: Buffer.alloc(HTTP_BODY_LIMIT + 1, 'x') }],
    [400, { body: Buffer.from('{') }],
    [400, { body: Buffer.from([0xff, 0x41]) }],
  ];
  for (const [expected, opts] of cases) {
    const response = await startHttp(stage, fixtureEmail(), opts);
    assert.equal(response.status, expected);
    noCookie(response);
  }
  for (const input of [{ ...fixtureEmail(), source: 'forged' }, { email: 'test@real.invalid', mode: 'signup' },
    { email: ['Learner@example.test'], mode: 'signup' }, { ...fixtureEmail(), mode: 'other' }]) {
    const response = await startHttp(stage, input);
    assert.equal(response.status, 400); noCookie(response);
  }
  for (const target of ['/auth/email/start?token=fixture', '/auth/google', '/auth/me']) {
    const response = await httpRequest(stage, target, fixtureEmail());
    assert.equal(response.status, 404); noCookie(response);
  }
  const options = await httpRequest(stage, '/auth/email/start', fixtureEmail(), { method: 'OPTIONS' });
  assert.equal(options.status, 404); noCookie(options);
  assert.equal(begins, 0); assert.equal(issuer.calls.length, 0);
  const actual = await startHttp(stage);
  assert.equal(actual.status, 202); assert.equal(begins, 1);
});

test('store commit uncertainty and issuer failure are generic; consumed signup recovers via signin', async t => {
  const { client, store } = await fixture();
  let calls = 0;
  const issuer = { async issue() { calls++; throw Error('synthetic-secret-issuer-error'); } };
  const stage = await httpStage(t, store, issuer);
  client.unknownCommits = 3;
  const unknown = await startHttp(stage);
  assert.equal(unknown.status, 503);
  assert.deepEqual(unknown.body, { error: 'Email authentication unavailable' }); noCookie(unknown);
  assert.equal(client.rows(NAMES.outbox).length, 1, 'ambiguous commit may have succeeded');
  const claim = await store.claimDelivery({ enabled: true });
  const consumed = await finishHttp(stage, { ...fixtureEmail(), code: claim.code });
  assert.equal(consumed.status, 503); noCookie(consumed);
  assert.deepEqual(consumed.body, unknown.body);
  assert.equal(calls, 1);
  assert.equal(client.rows(NAMES.identities).length, 1);
  const retry = await finishHttp(stage, { ...fixtureEmail(), code: claim.code });
  assert.equal(retry.status, 401); noCookie(retry);
  assert.equal(calls, 1, 'no automatic session retry');
  const healthy = fakeIssuer(), newStage = await httpStage(t, store, healthy);
  const signinInput = fixtureEmail('Learner@example.test', 'signin');
  assert.equal((await startHttp(newStage, signinInput)).status, 202);
  const next = await store.claimDelivery({ enabled: true });
  assert.equal((await finishHttp(newStage, { ...signinInput, code: next.code })).status, 200);
  assert.equal(healthy.calls[0].accountId, client.rows(NAMES.identities)[0].accountId);
});

test('HTTP admission holds four permits until underlying store work settles and recovers', async t => {
  let entered = 0, resolveAll;
  const barrier = new Promise(resolve => { resolveAll = resolve; });
  let allEntered;
  const ready = new Promise(resolve => { allEntered = resolve; });
  const store = { async begin(input) {
    assert.equal(input.source, '127.0.0.1');
    if (++entered === HTTP_MAX_ACTIVE) allEntered();
    await barrier; return { accepted: true };
  }, async finish() { return { verified: false }; } };
  const stage = await httpStage(t, store, fakeIssuer());
  const first = Array.from({ length: HTTP_MAX_ACTIVE }, () => startHttp(stage));
  try {
    await ready;
    const refused = await startHttp(stage);
    assert.equal(refused.status, 503); noCookie(refused);
    assert.equal(entered, HTTP_MAX_ACTIVE);
  } finally { resolveAll(); }
  assert.deepEqual((await Promise.all(first)).map(x => x.status), [202, 202, 202, 202]);
  assert.equal((await startHttp(stage)).status, 202);
});

test('disconnected verification cannot trigger a session handoff after durable work settles', async t => {
  let release, entered;
  const barrier = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { entered = resolve; });
  const store = { async begin() { return { accepted: true }; },
    async finish(input) {
      entered(); await barrier;
      return { verified: true, accountId: 'email-12345678-1234-1234-1234-123456789abc', email: input.email };
    } };
  const issuer = fakeIssuer(), stage = await httpStage(t, store, issuer);
  const body = JSON.stringify({ ...fixtureEmail(), code: 'a'.repeat(32) });
  const req = httpFixture.request(stage.origin + '/auth/email/finish', {
    method: 'POST', agent: false,
    headers: { Origin: stage.origin, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  });
  req.on('error', () => {});
  const closed = new Promise(resolve => req.once('close', resolve));
  req.end(body);
  try {
    await ready;
    req.destroy(); await closed;
    // Let the loopback peer observe TCP close before the store settles.
    await new Promise(resolve => setTimeout(resolve, 30));
  } finally { release(); }
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(issuer.calls.length, 0);
  assert.equal((await startHttp(stage)).status, 202);
});


test('malformed verified identity and malformed session result fail closed with no token or cookie', async t => {
  let resultEmail = 'different@example.test', calls = 0;
  const store = { async begin() { return { accepted: true }; },
    async finish() { return { verified: true, accountId: 'email-12345678-1234-1234-1234-123456789abc',
      email: resultEmail }; } };
  const issuer = { async issue() {
    calls++; return { handle: 'synthetic-invalid-session', debug: 'private' };
  } };
  const stage = await httpStage(t, store, issuer);
  const input = { ...fixtureEmail(), code: 'a'.repeat(32) };
  const wrongOwner = await finishHttp(stage, input);
  assert.equal(wrongOwner.status, 503); noCookie(wrongOwner); assert.equal(calls, 0);
  resultEmail = input.email;
  const malformed = await finishHttp(stage, input);
  assert.equal(malformed.status, 503); noCookie(malformed);
  assert.equal(calls, 1);
  assert.deepEqual(malformed.body, wrongOwner.body);
});

test('partial JSON has finite receive deadline and does not reach store', async t => {
  let calls = 0;
  const store = { async begin() { calls++; return { accepted: true }; },
    async finish() { return { verified: false }; } };
  const stage = await httpStage(t, store, fakeIssuer());
  const result = await new Promise((resolve, reject) => {
    const req = httpFixture.request(stage.origin + '/auth/email/start', {
      method: 'POST', agent: false,
      headers: { Origin: stage.origin, 'Content-Type': 'application/json', 'Content-Length': 100 },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => { req.destroy(); resolve({ status: res.statusCode, headers: res.headers,
        body: JSON.parse(Buffer.concat(chunks).toString()) }); });
    });
    req.on('error', reject);
    req.write('{'); // intentionally never finish the declared body
  });
  assert.equal(result.status, 408); noCookie(result);
  assert.equal(calls, 0);
  assert.equal((await startHttp(stage)).status, 202);
});


test('response deadline does not release permits for unresolved store promises', async t => {
  let entered = 0, release;
  const barrier = new Promise(resolve => { release = resolve; });
  const store = { async begin() {
    entered++; await barrier; return { accepted: true };
  }, async finish() { return { verified: false }; } };
  const stage = await httpStage(t, store, fakeIssuer());
  const requests = Array.from({ length: HTTP_MAX_ACTIVE }, () => startHttp(stage));
  try {
    const outcomes = await Promise.all(requests);
    assert.deepEqual(outcomes.map(x => x.status), [503, 503, 503, 503]);
    for (const response of outcomes) noCookie(response);
    assert.equal(entered, HTTP_MAX_ACTIVE);
    const refused = await startHttp(stage);
    assert.equal(refused.status, 503); noCookie(refused);
    assert.equal(entered, HTTP_MAX_ACTIVE, 'timed-out tasks still own slots');
  } finally { release(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await startHttp(stage)).status, 202);
});
