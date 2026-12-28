'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { createJobClusterApp } = require('../app');

test('combined actual app readiness gate + authenticated saved-jobs routes with fixture model', async t => {
  const oldKey = process.env.JWT_SECRET;
  const key = randomBytes(32).toString('hex');
  process.env.JWT_SECRET = key;
  const idA = 'integrated-owner-a', idB = 'integrated-owner-b';
  const token = id => jwt.sign({ id }, key, { expiresIn: '5m' });
  const rows = [], queryLog = [], log = { log() {}, error() {} };
  let online = false;
  const modelPath = require.resolve('../models/SavedJob');
  const originalModel = require.cache[modelPath];
  const controllerPath = require.resolve('../controllers/savedJobsController');
  const routePath = require.resolve('../routes/saved_jobs');
  class FixtureModel {
    constructor(row) { Object.assign(this, row); }
    async save() { rows.push({...this}); }
    static async findOne(filter) {
      queryLog.push(filter);
      return rows.find(row => row.userId === filter.userId && row.jobId === filter.jobId);
    }
    static async findOneAndDelete(filter) {
      queryLog.push(filter);
      const index = rows.findIndex(row => row.userId === filter.userId && row.jobId === filter.jobId);
      return index < 0 ? null : rows.splice(index, 1)[0];
    }
    static find(filter) {
      queryLog.push(filter);
      return { read: pref => {
        assert.equal(pref, 'primary');
        return { sort: () => ({ select: async () => rows.filter(row => row.userId === filter.userId) }) };
      }};
    }
  }
  require.cache[modelPath] = { exports: FixtureModel };
  const {app, routesLoaded} = createJobClusterApp({
    readiness: { snapshot: () => ({ ready: online, cache: 'unavailable' }) },
    mountRoutes(app) { app.use('/api/saved-jobs', require('../routes/saved_jobs')); },
    log
  });
  assert.equal(routesLoaded, true);
  const http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(async () => {
    http.closeAllConnections();
    await new Promise(resolve => http.close(resolve));
    delete require.cache[routePath];
    delete require.cache[controllerPath];
    if (originalModel) require.cache[modelPath] = originalModel; else delete require.cache[modelPath];
    if (oldKey === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldKey;
  });
  const base = 'http://127.0.0.1:' + http.address().port;
  async function call(path, method='GET', body, owner=idA) {
    const headers = {'Content-Type': 'application/json'};
    if (owner) headers.Authorization = 'Bearer ' + token(owner);
    const res = await fetch(base+path, {method, headers, ...(body === undefined ? {} : {body}), signal: AbortSignal.timeout(5000)});
    return {status: res.status, cache: res.headers.get('cache-control'), body: await res.json()};
  }
  const path = '/api/saved-jobs';
  assert.equal((await call('/live')).status, 200);
  assert.equal((await call('/health')).status, 503);
  assert.equal((await call(path, 'POST', '{bad json')).status, 503);
  assert.equal(queryLog.length, 0);
  online = true;
  assert.equal((await call('/ready')).status, 200);
  assert.equal((await call(path, 'GET', undefined, null)).status, 401);
  const dangerous = await call(path, 'DELETE', JSON.stringify({jobId: {$ne:'fixture'}}));
  assert.equal(dangerous.status, 400);
  assert.equal(queryLog.length, 0);
  const job = { title: 'Fixture Engineer', company:'Fixture Co', location:'Fixture City', url:'https://example.invalid/jobs/42' };
  const saved = await call(path, 'POST', JSON.stringify({job}));
  assert.equal(saved.status, 200); assert.equal(saved.cache, 'no-store');
  const jobId = saved.body.jobId;
  assert.equal(jobId, job.url);
  const own = await call(path); assert.equal(own.status, 200); assert.equal(own.cache,'no-store');
  assert.equal(own.body.jobs.length, 1);
  const other = await call(path, 'GET', undefined, idB);
  assert.equal(other.status, 200); assert.equal(other.body.jobs.length, 0);
  assert.equal((await call(path, 'DELETE', JSON.stringify({jobId}), idB)).status, 404);
  const before = queryLog.length;
  online = false;
  assert.equal((await call(path, 'DELETE', JSON.stringify({jobId}))).status, 503);
  assert.equal((await call(path)).status, 503);
  assert.equal(queryLog.length,before);
  online = true;
  assert.equal((await call(path, 'DELETE', JSON.stringify({jobId}))).status, 200);
  assert.equal((await call(path)).body.jobs.length, 0);
  assert.equal(rows.length,0);
  assert.ok(queryLog.every(q => typeof q.userId === 'string' && (q.jobId === undefined || typeof q.jobId === 'string')));
});
