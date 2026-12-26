'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const { randomBytes, createHash } = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

test('the original selector shape is interpreted as a Mongo operator by the locked Mongoose model', () => {
  const Model = require('../models/SavedJob');
  const query = Model.findOneAndDelete({ userId: 'synthetic-owner', jobId: { $ne: 'fixture' } });
  const cast = query.cast(Model);
  assert.deepEqual(cast, { userId: 'synthetic-owner', jobId: { $ne: 'fixture' } });
  // No database connection or deletion here. Owner scope remains present,
  // but the identifier is a selector rather than a requested exact item.
});

test('actual saved-jobs router validates owner-scoped scalar identifiers, links and private responses', async t => {
  const oldKey = process.env.JWT_SECRET;
  const key = randomBytes(32).toString('hex');
  process.env.JWT_SECRET = key;
  const token = id => jwt.sign({ id, name: 'Fixture' }, key, { expiresIn: '5m' });
  const owners = ['synthetic-owner-a', 'synthetic-owner-b'];
  const ownerHash = id => 'saved_jobs:v2:' + createHash('sha256').update(id).digest('hex');
  const rows = [], queries = [], cache = new Map(), redisKeys = [], logs = [];
  let writes = 0, fail = false, failInvalidate = false;
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  const modelPath = require.resolve('../models/SavedJob');
  const redisPath = require.resolve('../middleware/redisSafe');
  const previousModel = require.cache[modelPath], previousRedis = require.cache[redisPath];
  class FixtureModel {
    constructor(row) { Object.assign(this, row); }
    async save() {
      if (fail) throw new Error('private-fixture-sentinel');
      writes++;
      rows.push({ ...this });
    }
    static async findOne(filter) {
      queries.push(filter);
      assert.equal(typeof filter.userId, 'string');
      assert.equal(typeof filter.jobId, 'string');
      return rows.find(r => r.userId === filter.userId && r.jobId === filter.jobId);
    }
    static async findOneAndDelete(filter) {
      queries.push(filter);
      assert.equal(typeof filter.userId, 'string');
      assert.equal(typeof filter.jobId, 'string');
      const index = rows.findIndex(r => r.userId === filter.userId && r.jobId === filter.jobId);
      return index < 0 ? null : rows.splice(index, 1)[0];
    }
    static find(filter) {
      queries.push(filter);
      assert.equal(typeof filter.userId, 'string');
      if (fail) throw new Error('private-fixture-sentinel');
      return { sort: () => ({ select: async () => rows.filter(r => r.userId === filter.userId) }) };
    }
  }
  require.cache[modelPath] = { exports: FixtureModel };
  require.cache[redisPath] = { exports: {
    redisGet: async k => { redisKeys.push(k); return cache.get(k) || null; },
    redisSet: async (k, v, ttl) => { redisKeys.push(k); assert.equal(ttl, 86400); cache.set(k, v); return true; },
    redisDel: async k => { redisKeys.push(k); if (failInvalidate) return false; cache.delete(k); return true; },
  }};
  const app = express();
  app.use(express.json());
  app.use('/api/saved-jobs', require('../routes/saved_jobs'));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port + '/api/saved-jobs';
    async function call(method, body, authorization = token(owners[0]), expected = 200) {
      const headers = { 'Content-Type': 'application/json' };
      if (authorization) headers.Authorization = 'Bearer ' + authorization;
      const response = await fetch(base, { method, headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      assert.equal(response.status, expected);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return response.json();
    }
    await call('GET', undefined, null, 401);
    await call('GET', undefined, token({ $ne: 'fixture' }), 401);
    assert.equal(queries.length, 0);
    for (const jobId of [{ $ne: 'fixture' }, { $regex: '.*' }, ['fixture'], 42, '', 'x'.repeat(2049), '\u0000']) {
      await call('DELETE', { jobId }, undefined, 400);
    }
    const normal = { title: 'Fixture Engineer', company: 'Fixture Co', location: 'Fixture City', salary: 0 };
    for (const job of [
      { ...normal, jobId: { $ne: 'fixture' }, url: '#' },
      { ...normal, jobId: ['x'] }, { ...normal, title: { $ne: '' } },
      { ...normal, company: ['x'] }, { ...normal, salary: {} },
      { ...normal, url: { $ne: 'fixture' } }, { ...normal, url: 'javascript:fixture' },
      { ...normal, url: 'data:text/plain,fixture' }, { ...normal, url: '//fixture.invalid' },
      { ...normal, url: 'https://fixture:password@example.invalid/a' },
      { ...normal, url: 'https://example.invalid/a\nfixture' },
      { ...normal, url: 'http:\\example.invalid' },
      { ...normal, applyLink: 'https://example.invalid/a', link: 'javascript:fixture' },
    ]) await call('POST', { job }, undefined, 400);
    assert.equal(queries.length, 0);
    assert.equal(writes, 0);
    assert.equal(redisKeys.length, 0);

    const url = 'https://example.invalid/jobs/42?ref=a%22b';
    const a = await call('POST', { job: { ...normal, url, userId: owners[1] } });
    assert.deepEqual(a, { success: true, saved: true, jobId: url });
    assert.equal(rows[0].userId, owners[0]);
    assert.equal(rows[0].salary, '0');
    assert.equal(rows[0].applyLink, url);
    assert.equal((await call('POST', { job: { ...normal, url } })).jobId, url);
    const quoted = 'fixture" data-marker="literal';
    assert.equal((await call('POST', { job: { ...normal, jobId: quoted, url: '#' } })).jobId, quoted);
    assert.equal((await call('POST', { job: { ...normal, url } }, token(owners[1]))).jobId, url);
    assert.equal((await call('GET')).jobs.length, 2);
    assert.equal((await call('GET', undefined, token(owners[1]))).jobs.length, 1);
    const before = queries.length;
    assert.equal((await call('GET')).jobs.length, 2);
    assert.equal(queries.length, before, 'owner-scoped cache replay');
    cache.set(ownerHash(owners[0]), '{"unexpected":true}');
    assert.equal((await call('GET')).jobs.length, 2);
    await call('DELETE', { jobId: quoted }, token(owners[1]), 404);
    await call('DELETE', { jobId: quoted });
    assert.equal((await call('GET')).jobs.length, 1);
    await call('DELETE', { jobId: url });
    assert.equal((await call('GET')).jobs.length, 0);
    assert.equal((await call('GET', undefined, token(owners[1]))).jobs.length, 1);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].userId, owners[1]);
    // The established fallback identifier is title|company|location. A
    // failed best-effort cache invalidation must not lie about the committed
    // owner-store write; stale disposable cache recovery remains separate.
    failInvalidate = true;
    const fallback = await call('POST', { job: normal });
    const fallbackId = 'Fixture Engineer|Fixture Co|Fixture City';
    assert.deepEqual(fallback, { success: true, saved: true, jobId: fallbackId });
    assert.ok(rows.some(r => r.userId === owners[0] && r.jobId === fallbackId));
    assert.equal(cache.get(ownerHash(owners[0])), '[]', 'fixture models failed cache invalidation');
    cache.delete(ownerHash(owners[0])); // model expiry or successful invalidation
    failInvalidate = false;
    assert.equal((await call('GET')).jobs[0].jobId, fallbackId);
    await call('DELETE', { jobId: fallbackId });
    assert.equal((await call('GET', undefined, token(owners[1]))).jobs.length, 1);
    assert.ok(redisKeys.every(k => [ownerHash(owners[0]), ownerHash(owners[1])].includes(k)));
    assert.ok(redisKeys.every(k => !owners.some(id => k.includes(id))));
    fail = true;
    cache.delete(ownerHash(owners[0]));
    const failure = await call('GET', undefined, undefined, 500);
    assert.deepEqual(failure, { success: false, error: 'Failed to fetch saved jobs' });
    const creation = await call('POST', { job: { ...normal, url } }, undefined, 500);
    assert.deepEqual(creation, { success: false, error: 'Failed to save job' });
    assert.equal(logs.some(message => message.includes('private-fixture-sentinel')), false);
    assert.equal(logs.some(message => owners.some(id => message.includes(id))), false);
  } finally {
    if (previousModel) require.cache[modelPath] = previousModel;
    else delete require.cache[modelPath];
    if (previousRedis) require.cache[redisPath] = previousRedis;
    else delete require.cache[redisPath];
    if (oldKey === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = oldKey;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
