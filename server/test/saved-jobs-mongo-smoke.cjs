'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { randomBytes, randomUUID, createHash } = require('node:crypto');
const mongoose = require('mongoose');
const express = require('express');
const jwt = require('jsonwebtoken');

test('actual disposable Mongo + mounted saved jobs route ignores legacy and v2 cache', async t => {
  const uri = process.env.JOBCLUSTER_SAVED_MONGO_SMOKE_URI;
  const match = /^mongodb:\/\/127\.0\.0\.1:([0-9]{1,5})\/\?directConnection=true$/.exec(uri || '');
  assert.ok(match && +match[1] > 0 && +match[1] <= 65535 && +match[1] !== 27017,
    'requires explicit nondefault disposable loopback URI without credentials');
  const dbName = 'jc_saved_smoke_' + randomUUID().replaceAll('-', '');
  const key = randomBytes(32).toString('hex'), oldKey = process.env.JWT_SECRET;
  process.env.JWT_SECRET = key;
  const ownerA = 'synthetic-owner-a', ownerB = 'synthetic-owner-b';
  const token = id => jwt.sign({ id, name: 'Fixture' }, key, { expiresIn: '5m' });
  const hash = id => 'saved_jobs:v2:' + createHash('sha256').update(id).digest('hex');
  const legacy = id => 'saved_jobs:' + id;
  const cache = new Map([[legacy(ownerA), JSON.stringify([{jobId:'old-cache-only'}])],
    [hash(ownerA), JSON.stringify([{jobId:'v2-cache-only'}])]]);
  const originalCache = new Map(cache);
  const redisCalls = [], logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  const redisPath = require.resolve('../utils/redisClient');
  const previous = require.cache[redisPath];
  // Real redisSafe wrapper, fake client only. Never execute redisClient.js or
  // look up any environment Redis URI/certificate or contact a real service.
  require.cache[redisPath] = { exports: { isRedisConnected: () => true, getClient: () => ({
    async get(k) { redisCalls.push(['GET', k]); return cache.get(k) || null; },
    async setEx(k, seconds, data) { redisCalls.push(['SETEX', k, seconds]); cache.set(k, data); },
    async del(k) { redisCalls.push(['DEL', k]); throw Error('synthetic-invalidation-failure'); },
  }) } };
  let server;
  let connected = false;
  try {
    await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 4000, connectTimeoutMS: 4000,
      socketTimeoutMS: 8000, maxPoolSize: 4 });
    connected = true;
    const Model = require('../models/SavedJob');
    await Model.init();
    const indexes = await Model.collection.indexes();
    assert.ok(indexes.some(x => x.unique && x.key.userId === 1 && x.key.jobId === 1));
    const app = express();
    app.use(express.json());
    app.use('/api/saved-jobs', require('../routes/saved_jobs'));
    app.use((_req, res) => res.status(404).json({ success: false, error: 'Endpoint not found' }));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port + '/api/saved-jobs';
    const call = async (method, data, owner = ownerA, expected = 200, suffix = '') => {
      const headers = { 'Content-Type': 'application/json' };
      if (owner !== null) headers.Authorization = 'Bearer ' + token(owner);
      const response = await fetch(base + suffix, { method, headers,
        ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
      assert.equal(response.status, expected);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return response.json();
    };
    const job = { title: 'Fixture Engineer', company: 'Fixture Co', location: 'Fixture City',
      salary: 123, type: 'full-time', source: 'jooble', url: '#' };
    const fallback = 'Fixture Engineer|Fixture Co|Fixture City';
    const quoted = 'synthetic" literal-id ';
    const url = 'https://example.invalid/position?x=1&y=2';
    await call('GET', undefined, null, 401);
    await call('GET', undefined, { $ne: 'fixture' }, 401);
    assert.deepEqual((await call('GET')).jobs, []);
    assert.equal(cache.has(legacy(ownerA)), true, 'v1 key not read or removed');
    assert.equal((await call('POST', {job})).jobId, fallback);
    assert.equal((await call('POST', {job})).jobId, fallback);
    assert.equal((await call('POST', {job}, ownerB)).jobId, fallback);
    assert.equal((await call('POST', {job:{...job, jobId:quoted, url:''}})).jobId, quoted);
    assert.equal((await call('POST', {job:{...job, url, jobId:'ignored-valid-id'}})).jobId, url);
    assert.equal((await call('POST', {job:{...job, url}}, ownerB)).jobId, url);
    assert.equal(await Model.countDocuments(), 5);
    const a = (await call('GET')).jobs, b = (await call('GET', undefined, ownerB)).jobs;
    assert.deepEqual(a.map(r => r.jobId).sort(), [fallback, quoted, url].sort());
    assert.deepEqual(b.map(r => r.jobId).sort(), [fallback, url].sort());
    assert.ok(a.every(row => !Object.hasOwn(row,'userId')));
    assert.equal(a.find(row=>row.jobId===fallback).salary,'123');
    assert.equal(a.find(row=>row.jobId===fallback).url,'#');
    assert.equal(a.find(row=>row.jobId===url).url,url);
    const before = await Model.countDocuments();
    for (const bad of [{ $ne: 'fixture' }, [], 1, '', ' ', 'bad\u0000', 'x'.repeat(2049)]) {
      await call('DELETE', { jobId: bad }, ownerA, 400);
    }
    for (const bad of [{jobId:{$ne:'fixture'}},{jobId:[]},{jobId:9},
      {url:'javascript:void(0)'},{url:'data:text/plain,fixture'},{url:'https://user:pass@example.invalid/x'},
      {url:'https://example.invalid/a b'},{url:'https:\\example.invalid'},
      {url,applyLink:'javascript:void(0)'},{title:{}},{salary:{}},{jobType:{}}]) {
      await call('POST', {job:{...job,...bad}}, ownerA, 400);
    }
    assert.equal(await Model.countDocuments(), before);
    assert.equal(await Model.countDocuments({userId:ownerA,jobId:quoted}),1);
    await call('DELETE', {jobId:quoted}, ownerB, 404);
    assert.equal(await Model.countDocuments({userId:ownerA,jobId:quoted}),1);
    assert.ok((await call('GET', undefined, ownerB)).jobs.every(r=>r.jobId!==quoted));
    await call('GET', undefined, ownerA, 404, '/exists');
    await call('DELETE', {jobId:quoted}, ownerA);
    assert.equal(await Model.countDocuments({userId:ownerA,jobId:quoted}),0);
    assert.equal(cache.get(hash(ownerA)), originalCache.get(hash(ownerA)));
    assert.deepEqual((await call('GET')).jobs.map(r=>r.jobId).sort(),[fallback,url].sort());
    await call('DELETE',{jobId:fallback},ownerA);
    assert.equal(await Model.countDocuments({userId:ownerA,jobId:fallback}),0);
    assert.equal(await Model.countDocuments({userId:ownerB,jobId:fallback}),1);
    const fresh = 'https://example.invalid/new';
    assert.equal((await call('POST',{job:{...job,url:fresh}})).jobId,fresh);
    assert.equal(await Model.countDocuments({userId:ownerA,jobId:fresh}),1);
    assert.ok((await call('GET')).jobs.some(r=>r.jobId===fresh), 'immediate primary read, no cache fallback');
    await call('DELETE',{jobId:fresh},ownerA);
    assert.ok((await call('GET')).jobs.every(r=>r.jobId!==fresh));
    assert.equal(await Model.countDocuments({userId:ownerB}),2);
    assert.deepEqual(redisCalls, [], 'saved jobs never depend on Redis');
    assert.deepEqual(cache, originalCache, 'no cache key deletion or mutation');
    assert.ok(logs.every(line=>!line.includes(ownerA)&&!line.includes(ownerB)));
  } finally {
    if(server) { server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); }
    if(connected) {
      try { await mongoose.connection.dropDatabase(); } finally { await mongoose.disconnect(); }
    }
    if(previous) require.cache[redisPath]=previous; else delete require.cache[redisPath];
    if(oldKey===undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET=oldKey;
  }
});
