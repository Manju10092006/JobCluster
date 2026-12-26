'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createSearchCache, CACHE_WAIT_MS, MAX_READS, MAX_WRITES, MAX_CACHE_BYTES } = require('../utils/searchCache');
const express = require('express');
const axios = require('axios');

const row = title => ({ title, company: 'Fixture Co', location: 'Fixture City',
  salary: 'Not specified', snippet: '', type: '', url: '#' });
const raw = (title, timestamp = Date.now()) => JSON.stringify({ jobs: [row(title)], timestamp });
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

test('cache rejects malformed, oversized and expired data without changing valid results', async () => {
  let value = raw('valid');
  const cache = createSearchCache({ redisGet: async () => value, redisSet: async () => true });
  assert.deepEqual(await cache.read('fixture'), [row('valid')]);
  value = JSON.stringify({ jobs: [], timestamp: Date.now() });
  assert.deepEqual(await cache.read('fixture'), []);
  for (const invalid of [
    'not JSON',
    JSON.stringify({ jobs: [{ title: 'missing fields' }], timestamp: Date.now() }),
    JSON.stringify({ jobs: [{ ...row('invalid'), salary: {} }], timestamp: Date.now() }),
    JSON.stringify({ jobs: [{ ...row('invalid'), extra: 'unexpected' }], timestamp: Date.now() }),
    JSON.stringify({ jobs: [] }),
    JSON.stringify({ jobs: [], timestamp: Date.now() - 60_001 }),
    raw('stale', Date.now() - 600_001),
    raw('future', Date.now() + 60_000),
    raw('x'.repeat(MAX_CACHE_BYTES)),
    raw('你'.repeat(Math.floor(MAX_CACHE_BYTES / 2))),
  ]) {
    value = invalid;
    assert.equal(await cache.read('fixture'), null);
  }
});

test('timed-out GETs hold real outstanding slots, ignore late data/rejection, then recover', async () => {
  const pending = [];
  let healthy = false;
  let admitted = 0;
  const cache = createSearchCache({
    redisGet: () => {
      if (healthy) return raw('recovered');
      const d = deferred();
      pending.push(d);
      return d.promise;
    },
    redisSet: async () => true,
  });
  const reads = Array.from({ length: MAX_READS }, (_, i) =>
    cache.read('fixture:' + i, () => admitted++));
  await tick();
  assert.equal(pending.length, MAX_READS);
  assert.equal(admitted, MAX_READS);
  assert.equal(await cache.read('overflow', () => admitted++), null);
  assert.equal(admitted, MAX_READS);
  assert.deepEqual(await Promise.all(reads), Array(MAX_READS).fill(null));
  assert.equal(await cache.read('still saturated'), null);
  assert.equal(pending.length, MAX_READS);
  pending.forEach((d, i) => i % 2 ? d.reject(new Error('late rejection')) : d.resolve(raw('late')));
  await tick();
  healthy = true;
  assert.deepEqual(await cache.read('recovered'), [row('recovered')]);
});

test('timed-out writes keep bounded real slots, quarantine same key and permit fresh refill', async () => {
  const stored = new Map(), pending = [];
  let healthy = false, reads = 0;
  const cache = createSearchCache({
    redisGet: async key => { reads++; return stored.get(key) || null; },
    redisSet: (key, value) => {
      if (healthy) { stored.set(key, value); return true; }
      const d = deferred();
      pending.push({ key, value, ...d });
      return d.promise;
    },
  });
  const writes = Array.from({ length: MAX_WRITES }, (_, i) =>
    cache.write('fixture:' + i, [row('old')], 600));
  await tick();
  assert.equal(pending.length, MAX_WRITES);
  assert.equal(await cache.write('overflow', [row('new')], 600), false);
  assert.equal(await cache.write('fixture:0', [row('new')], 600), false);
  assert.deepEqual(await Promise.all(writes), Array(MAX_WRITES).fill(false));
  assert.equal(await cache.write('still saturated', [row('new')], 600), false);
  assert.equal(await cache.read('fixture:0'), null);
  assert.equal(reads, 0);
  for (const [i, d] of pending.entries()) {
    if (i % 2) d.reject(new Error('late SET rejection'));
    else { stored.set(d.key, d.value); d.resolve(true); }
  }
  await tick();
  assert.equal(await cache.read('fixture:0'), null, 'late successful SET must remain quarantined');
  assert.equal(reads, 0);
  healthy = true;
  assert.equal(await cache.write('fixture:0', [row('fresh')], 600), true);
  assert.deepEqual(await cache.read('fixture:0'), [row('fresh')]);
  assert.equal(await cache.write('oversized', [row('x'.repeat(MAX_CACHE_BYTES))], 600), false);
});

test('quarantine overflow fails open rather than admitting an evicted uncertain key', async () => {
  let outstanding = [];
  let reads = 0;
  const cache = createSearchCache({
    redisGet: async () => { reads++; return raw('ordinary cached value'); },
    redisSet: () => { const d = deferred(); outstanding.push(d); return d.promise; },
  });
  // 128 quarantined keys plus one. All actual underlying writes settle after
  // their caller deadline; the next batch therefore has real available slots.
  for (let i = 0; i < 129; i += MAX_WRITES) {
    const count = Math.min(MAX_WRITES, 129 - i);
    const writes = Array.from({ length: count }, (_, j) =>
      cache.write('uncertain:' + (i + j), [row('old')], 600));
    assert.deepEqual(await Promise.all(writes), Array(count).fill(false));
    for (const d of outstanding) d.resolve(true);
    outstanding = [];
    await tick();
  }
  assert.equal(await cache.read('uncertain:0'), null);
  assert.equal(await cache.read('unrelated ordinary key'), null);
  assert.equal(reads, 0);
});

test('immediate cache errors degrade without permanently occupying admission', async () => {
  let fail = true;
  const cache = createSearchCache({
    redisGet: () => { if (fail) throw new Error('synthetic sync exception'); return raw('recovered'); },
    redisSet: () => fail ? Promise.reject(new Error('synthetic reject')) : Promise.resolve(true),
  });
  assert.deepEqual(await Promise.all(Array.from({ length: MAX_READS },
    (_, i) => cache.read('failure:' + i))), Array(MAX_READS).fill(null));
  assert.deepEqual(await Promise.all(Array.from({ length: MAX_WRITES },
    (_, i) => cache.write('failure:' + i, [row('failure')], 600))), Array(MAX_WRITES).fill(false));
  fail = false;
  assert.deepEqual(await cache.read('recovered'), [row('recovered')]);
  assert.equal(await cache.write('recovered', [row('recovered')], 600), true);
});

test('mounted POST search waits only bounded cache time and reuses provider flights overlapping slow GET', async t => {
  t.mock.method(console, 'log', () => {});
  const originalPost = axios.post;
  const originalKey = process.env.JOOBLE_API_KEY;
  const redisPath = require.resolve('../middleware/redisSafe');
  const originalRedis = require.cache[redisPath];
  process.env.JOOBLE_API_KEY = 'fixture-not-a-live-credential';
  const slow = deferred(), late = deferred(), lateSet = deferred();
  const stored = new Map();
  let mode = 'overlap', readCalls = 0, providerCalls = 0, writeCalls = 0;
  let delayedWrite;
  require.cache[redisPath] = { exports: {
    redisGet: key => {
      readCalls++;
      if (mode === 'overlap' && readCalls === 1) return slow.promise;
      if (mode === 'late_read') return late.promise;
      return stored.get(key) || null;
    },
    redisSet: (key, value) => {
      writeCalls++;
      if (mode === 'late_write') { delayedWrite = { key, value }; return lateSet.promise; }
      stored.set(key, value);
      return true;
    },
  }};
  axios.post = async (_url, body) => {
    providerCalls++;
    return { data: { jobs: [{ title: body.keywords + ':' + providerCalls }] } };
  };
  const app = express();
  app.use(express.json());
  app.use('/api/jobs', require('../routes/jobRoutes'));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const target = 'http://127.0.0.1:' + server.address().port + '/api/jobs/search';
    const post = async query => {
      const response = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query }), signal: AbortSignal.timeout(10_000) });
      assert.equal(response.status, 200);
      return response.json();
    };
    const wait = async predicate => {
      const deadline = Date.now() + 3000;
      while (!predicate()) {
        assert.ok(Date.now() < deadline, 'fixture deadline');
        await new Promise(resolve => setTimeout(resolve, 2));
      }
    };

    const slowClient = post('overlap');
    await wait(() => readCalls === 1);
    const fresh = await post('overlap');
    assert.equal(fresh.fromCache, false);
    assert.equal(providerCalls, 1);
    // Provider completed before the earlier GET. A valid but stale late cache
    // entry must not supersede the fresh flight or start a duplicate call.
    slow.resolve(raw('stale'));
    assert.deepEqual(await slowClient, fresh);
    assert.equal(providerCalls, 1);

    mode = 'late_read';
    const before = Date.now();
    const pair = await Promise.all([post('late-read'), post('late-read')]);
    assert.deepEqual(pair[0], pair[1]);
    assert.equal(pair[0].success, true);
    assert.equal(providerCalls, 2);
    assert.ok(Date.now() - before >= CACHE_WAIT_MS - 20);
    late.reject(new Error('synthetic late read rejection'));
    await tick();

    mode = 'late_write';
    const first = await post('late-write');
    assert.equal(first.fromCache, false);
    assert.equal(providerCalls, 3);
    assert.ok(delayedWrite);
    mode = 'normal';
    const second = await post('late-write');
    assert.equal(second.fromCache, false);
    assert.equal(providerCalls, 4);
    assert.equal(writeCalls, 3, 'do not queue another write while timed-out SET is unresolved');
    stored.set(delayedWrite.key, delayedWrite.value);
    lateSet.resolve(true);
    await tick();
    const third = await post('late-write');
    assert.equal(third.fromCache, false);
    assert.equal(providerCalls, 5, 'quarantine prevented stale late SET cache hit');
    assert.notEqual(third.jobs[0].title, first.jobs[0].title);
    assert.deepEqual(await post('late-write'), { ...third, fromCache: true });
    assert.equal(providerCalls, 5);
  } finally {
    slow.resolve(null); late.resolve(null); lateSet.resolve(false);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    axios.post = originalPost;
    if (originalRedis) require.cache[redisPath] = originalRedis;
    else delete require.cache[redisPath];
    if (originalKey === undefined) delete process.env.JOOBLE_API_KEY;
    else process.env.JOOBLE_API_KEY = originalKey;
  }
});
