'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once, EventEmitter } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const express = require('express');
const { createMongoReadiness } = require('../utils/dependencyReadiness');
const { createJobClusterApp } = require('../app');

const PRIVATE = 'synthetic-driver-message-mongodb+srv://fixture.invalid/NOT-A-REAL-SECRET';
const logger = () => {
  const lines = [];
  const append = (...args) => lines.push(args.join(' '));
  return { lines, info: append, log: append, error: append };
};
function deferred() {
  let resolve, reject;
  const promise = new Promise((r, j) => { resolve = r; reject = j; });
  return { promise, resolve, reject };
}
async function waitFor(check, message, maxMs = 5000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(10);
  }
  assert.ok(await check(), message);
}
function tiny(deps) {
  return createMongoReadiness({ configured: () => true, optionalCache: () => false,
    probeMs: 30, freshMs: 200, attemptMs: 100, minRetryMs: 20, maxRetryMs: 80, ...deps });
}
async function running(t, status, log, mountRoutes) {
  const { app, routesLoaded } = createJobClusterApp({ readiness: status, log, mountRoutes });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    status.stop?.();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  return { routesLoaded, async call(path, options = {}) {
    const response = await fetch(base + path, { ...options, signal: AbortSignal.timeout(5000) });
    return { status: response.status, cache: response.headers.get('cache-control'),
      body: await response.json() };
  } };
}
function safe503(result) {
  assert.equal(result.status, 503);
  assert.equal(result.cache, 'no-store');
  assert.equal(result.body.error, 'Service temporarily unavailable');
  assert.equal(JSON.stringify(result.body).includes(PRIVATE), false);
}

test('actual HTTP liveness/readiness gates startup failure, then recovers with optional cache down', async t => {
  const logs = logger(), first = deferred();
  let connects = 0, pings = 0, online = false, jobs = 0, privateRows = 0;
  const readiness = tiny({
    log: logs,
    async connect() { connects++; if (connects === 1) await first.promise; online = true; },
    connected: () => online,
    async ping() { pings++; },
  });
  const server = await running(t, readiness, logs, app => {
    app.post('/api/jobs/search', (req, res) => { jobs++; res.json({ input: req.body.keyword }); });
    app.get('/api/saved-jobs', (_req, res) => { privateRows++; res.json({ jobs: [] }); });
  });
  readiness.start();
  const live = await server.call('/live');
  assert.equal(live.status, 200); assert.deepEqual(live.body, { status: 'alive' });
  const unready = await server.call('/health');
  assert.equal(unready.status, 503); assert.equal(unready.cache, 'no-store');
  assert.equal(unready.body.status, 'unavailable'); assert.equal(unready.body.ready, false);
  safe503(await server.call('/api/jobs/search', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: '{' }));
  safe503(await server.call('/api/saved-jobs'));
  safe503(await server.call('/uploads/fixture'));
  assert.equal(jobs + privateRows, 0);
  assert.equal(connects, 1);
  first.reject(Error(PRIVATE));
  await waitFor(() => readiness.snapshot().ready, 'initial dependency retry must recover');
  assert.equal(connects, 2); assert.ok(pings >= 1);
  const healthy = await server.call('/health');
  assert.equal(healthy.status, 200); assert.equal(healthy.body.status, 'ok');
  assert.deepEqual(healthy.body.dependencies, { database: 'ready', cache: 'unavailable' });
  assert.equal(healthy.body.ready, true);
  assert.equal((await server.call('/ready')).status, 200);
  const result = await server.call('/api/jobs/search', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: '{"keyword":"fixture"}' });
  assert.deepEqual(result.body, { input: 'fixture' });
  assert.equal((await server.call('/api/saved-jobs')).status, 200);
  assert.equal(jobs, 1); assert.equal(privateRows, 1);
  assert.equal(logs.lines.some(x => x.includes(PRIVATE)), false);
});

test('observed disconnect invalidates readiness and requires fresh probe; driver handles reconnect', async t => {
  const logs = logger();
  let connects = 0, online = false, pings = 0, pending = null, invocations = 0;
  const readiness = tiny({
    log: logs, async connect() { connects++; online = true; }, connected: () => online,
    async ping() { pings++; if (pending) await pending.promise; },
  });
  const server = await running(t, readiness, logs, app =>
    app.get('/api/profile', (_req, res) => { invocations++; res.json({ synthetic: true }); }));
  readiness.start();
  await waitFor(() => readiness.snapshot().ready, 'initial ready');
  assert.equal((await server.call('/api/profile')).status, 200);
  online = false;
  safe503(await server.call('/api/profile'));
  assert.equal((await server.call('/ready')).status, 503);
  pending = deferred();
  const before = pings;
  online = true;
  await waitFor(() => pings > before, 'new probe attempted');
  safe503(await server.call('/api/profile'));
  assert.equal(invocations, 1);
  pending.resolve(); pending = null;
  await waitFor(() => readiness.snapshot().ready, 'new ping allows readiness');
  assert.equal((await server.call('/api/profile')).status, 200);
  assert.equal(connects, 1, 'do not open parallel/replacement Mongo connection after initial connect');
});

test('hung initial connect has bounded watchdog, no parallel retry and stop cancels future work', async t => {
  const pending = deferred(), logs = logger();
  let connects = 0, pings = 0;
  const readiness = tiny({ log: logs, attemptMs: 25,
    async connect() { connects++; await pending.promise; }, connected: () => false,
    async ping() { pings++; },
  });
  const server = await running(t, readiness, logs, app => app.get('/api/resume/ats/health',
    (_req, res) => res.json({ success: true })));
  readiness.start();
  await waitFor(() => logs.lines.some(x => x.includes('operation_timeout')), 'watchdog marks unavailable');
  await sleep(90);
  assert.equal(connects, 1); assert.equal(pings, 0);
  assert.equal((await server.call('/health')).status, 503);
  safe503(await server.call('/api/resume/ats/health'));
  readiness.stop();
  pending.reject(Error(PRIVATE)); // underlying operation settles after stop
  await sleep(90);
  assert.equal(connects, 1); assert.equal(pings, 0);
  assert.equal(logs.lines.some(x => x.includes(PRIVATE)), false);
});

test('late ping result cannot restore readiness until next bounded probe succeeds', async t => {
  const logs = logger(), hung = deferred(), second = deferred();
  let pings = 0, connects = 0;
  const readiness = tiny({ log: logs, attemptMs: 150, probeMs: 30, freshMs: 250,
    async connect() { connects++; }, connected: () => true,
    async ping() { pings++; if (pings === 2) await hung.promise;
      if (pings === 3) await second.promise; },
  });
  const server = await running(t, readiness, logs, app => app.get('/api/dashboard',
    (_req, res) => res.json({ synthetic: true })));
  readiness.start();
  await waitFor(() => readiness.snapshot().ready, 'first ping ready');
  await waitFor(() => pings === 2, 'second ping hung');
  await waitFor(() => !readiness.snapshot().ready, 'hung ping watchdog closes readiness');
  await sleep(75);
  assert.equal(pings, 2, 'hung operation retains sole slot');
  safe503(await server.call('/api/dashboard'));
  hung.resolve();
  await waitFor(() => pings >= 3, 'late settlement permits later probe');
  assert.equal(readiness.snapshot().ready, false, 'late result not a new proof');
  second.resolve();
  await waitFor(() => readiness.snapshot().ready, 'fresh probe recovered');
  assert.equal(connects, 1);
});

test('missing config opens no dependency connection and partial route initialization fails closed', async t => {
  const logs = logger();
  let attempts = 0, invoked = 0;
  const readiness = tiny({ log: logs, configured: () => false, connected: () => false,
    async connect() { attempts++; }, async ping() { attempts++; } });
  const server = await running(t, readiness, logs, app => app.get('/api/jobs',
    (_req, res) => { invoked++; res.json({ jobs: [] }); }));
  readiness.start();
  assert.equal((await server.call('/live')).status, 200);
  assert.equal((await server.call('/health')).status, 503);
  safe503(await server.call('/api/jobs'));
  assert.equal(attempts, 0); assert.equal(invoked, 0);
  const partial = await running(t, { snapshot: () => ({ ready: true, cache: 'ready' }) }, logs, app => {
    app.get('/api/jobs', (_req, res) => { invoked++; res.json({ jobs: [] }); });
    throw Error(PRIVATE);
  });
  assert.equal(partial.routesLoaded, false);
  assert.equal((await partial.call('/health')).status, 503);
  safe503(await partial.call('/api/jobs'));
  assert.equal(invoked, 0);
  assert.equal(logs.lines.some(x => x.includes(PRIVATE)), false);
});

test('actual Mongo wrapper rejects failure instead of exiting; Redis startup and helper redact errors', async t => {
  // This test subprocess supplies only invented connection config. No real
  // provider, account, secret or connection is read or used.
  process.env.MONGODB_URI = 'mongodb://fixture.invalid/fixture';
  process.env.REDIS_URL = 'redis://fixture.invalid:6379';
  const logs = [];
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  const mongoosePath = require.resolve('mongoose');
  const redisPath = require.resolve('redis');
  const dotenvPath = require.resolve('dotenv');
  const oldMongoose = require.cache[mongoosePath], oldRedis = require.cache[redisPath], oldDotenv = require.cache[dotenvPath];
  const connection = { readyState: 0, db: null };
  let creates = 0, redisConnects = 0;
  const client = new EventEmitter();
  client.isReady = false;
  client.connect = async () => { redisConnects++; client.emit('error', Error(PRIVATE)); throw Error(PRIVATE); };
  for (const method of ['get', 'setEx', 'del', 'exists', 'quit']) client[method] = async () => { throw Error(PRIVATE); };
  require.cache[mongoosePath] = { exports: {
    connection, async connect(uri, options) {
      assert.equal(uri, 'mongodb://fixture.invalid/fixture');
      assert.equal(options.serverSelectionTimeoutMS,10000); assert.equal(options.connectTimeoutMS,5000);
      throw Error(PRIVATE);
    },
  }};
  require.cache[redisPath] = { exports: { createClient(options) {
    creates++; assert.equal(options.url,'redis://fixture.invalid:6379');
    assert.equal(options.socket.reconnectStrategy(11), false);
    return client;
  } } };
  require.cache[dotenvPath] = { exports: { config() {} } };
  try {
    const db = require('../utils/db');
    await assert.rejects(db(), /synthetic-driver-message/);
    assert.equal(db.isMongoConnected(), false);
    await assert.rejects(db.pingMongo(), /Database unavailable/);
    connection.readyState = 1;
    connection.db = { async command(query, opts) {
      assert.deepEqual(query, { ping:1, maxTimeMS:2000 }); assert.equal(opts.readPreference,'primary');
      return { ok:1 };
    } };
    assert.equal(db.isMongoConnected(), true); await db.pingMongo();
    connection.db = { async command() { return { ok: 0 }; } };
    await assert.rejects(db.pingMongo(), /Database unavailable/);
    const redis = require('../utils/redisClient');
    assert.equal(creates, 0, 'import must not initiate Redis');
    assert.equal(Boolean(redis.isRedisConnected()), false);
    redis.getClient();
    await sleep(10);
    assert.equal(creates, 1); assert.equal(redisConnects, 1);
    assert.equal(Boolean(redis.isRedisConnected()), false);
    const safe = require('../middleware/redisSafe');
    assert.equal(await safe.redisGet('private-fixture-key'), null);
    assert.equal(await safe.redisSet('private-fixture-key','value'), false);
    client.isReady = true; client.emit('ready');
    assert.equal(await safe.redisGet('private-fixture-key'), null);
    assert.equal(await safe.redisSet('private-fixture-key','value'), false);
    assert.equal(await safe.redisDel('private-fixture-key'), false);
    assert.equal(await safe.redisExists('private-fixture-key'), false);
    await redis.closeConnection();
    assert.ok(logs.every(line => !line.includes(PRIVATE) && !line.includes('private-fixture-key')));
  } finally {
    for (const [p, old] of [[mongoosePath,oldMongoose],[redisPath,oldRedis],[dotenvPath,oldDotenv]]) {
      if (old) require.cache[p] = old; else delete require.cache[p];
    }
    for (const p of ['../utils/db','../utils/redisClient','../middleware/redisSafe']) delete require.cache[require.resolve(p)];
    delete process.env.MONGODB_URI; delete process.env.REDIS_URL;
  }
});


test('exact main bootstrap binds HTTP before required connect and does not route until dependency succeeds', async t => {
  // Preserve the main module's historical app export/auto-start semantics,
  // with injected dependencies solely in this isolated test process.
  process.env.MONGODB_URI = 'mongodb://fixture.invalid/fixture';
  process.env.JWT_SECRET = 'synthetic-test-config-not-a-real-key';
  process.env.PORT = '0';
  process.env.NODE_ENV = 'production';
  const deps = new Map();
  const replace = (rel, exports) => {
    const p = require.resolve(rel);
    deps.set(p, require.cache[p]);
    require.cache[p] = { exports };
  };
  const pending = deferred();
  let server, online = false, connects = 0, pings = 0, optionalStarts = 0, invoked = 0;
  const db = async () => {
    connects++;
    assert.ok(server?.listening, 'HTTP has bound before required connect');
    await pending.promise; online = true;
  };
  db.isMongoConnected = () => online;
  db.pingMongo = async () => { pings++; };
  replace('../utils/db', db);
  replace('../utils/redisClient', { isRedisConnected: () => false,
    getClient() { optionalStarts++; assert.ok(server?.listening); return null; } });
  for (const p of ['../routes/atsRoutes','../routes/resumeHistoryRoutes','../routes/saved_jobs',
    '../routes/dashboardRoutes','../routes/profileRoutes','../routes/jobRoutes']) {
    const router = express.Router();
    router.get('/', (_req, res) => { invoked++; res.json({ synthetic:true }); });
    replace(p, router);
  }
  const originalListen = express.application.listen;
  t.mock.method(express.application, 'listen', function (...args) {
    // The production listener is unchanged; the test pins its address to
    // localhost and port zero to avoid exposing even the synthetic fixture.
    const callback = args.at(-1);
    server = originalListen.call(this, 0, '127.0.0.1', callback);
    return server;
  });
  const lines = [];
  t.mock.method(console, 'log', (...args) => lines.push(args.join(' ')));
  t.mock.method(console, 'error', (...args) => lines.push(args.join(' ')));
  try {
    const app = require('../server');
    assert.equal(typeof app, 'function');
    assert.ok(server);
    if (!server.listening) await once(server,'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const call = async path => {
      const result = await fetch(base+path, {signal:AbortSignal.timeout(5000)});
      return {status:result.status,cache:result.headers.get('cache-control'),body:await result.json()};
    };
    await waitFor(() => connects === 1 && optionalStarts === 1, 'startup begins only after bind');
    assert.equal((await call('/live')).status,200);
    assert.equal((await call('/health')).status,503);
    safe503(await call('/api/saved-jobs'));
    assert.equal(invoked,0);
    pending.resolve();
    await waitFor(async () => (await call('/health')).status === 200, 'bootstrap recovered');
    assert.equal((await call('/api/saved-jobs')).status,200);
    assert.equal(invoked,1);
    assert.equal(pings,1);
    assert.equal(lines.some(line=>line.includes('fixture.invalid') || line.includes('synthetic-test-config')),false);
  } finally {
    pending.resolve();
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve=>server.close(resolve));
    }
    delete require.cache[require.resolve('../server')];
    for (const [p, old] of deps) { if (old) require.cache[p]=old; else delete require.cache[p]; }
    for (const name of ['MONGODB_URI','JWT_SECRET','PORT','NODE_ENV']) delete process.env[name];
  }
});


test('immediate stop suppresses scheduled connect; monotonic deadline rejects blocked-event-loop success', async () => {
  let stoppedCalls = 0;
  const stopped = tiny({ connected: () => true,
    async connect() { stoppedCalls++; }, async ping() { stoppedCalls++; } });
  stopped.start(); stopped.stop();
  await sleep(20);
  assert.equal(stoppedCalls, 0);
  const logs = logger();
  let pings = 0;
  const readiness = tiny({ log: logs, connected: () => true, attemptMs: 15, minRetryMs: 100, maxRetryMs: 100,
    async connect() {},
    async ping() {
      pings++;
      // Test-only event-loop blockage: completion microtask beats timer
      // callback, but monotonic deadline must still reject the late result.
      const until = performance.now() + 30;
      while (performance.now() < until) {}
    } });
  try {
    readiness.start();
    await waitFor(() => logs.lines.some(x=>x.includes('operation_timeout')), 'late result rejected');
    assert.equal(pings, 1);
    assert.equal(readiness.snapshot().ready, false);
  } finally { readiness.stop(); }
});


test('connected socket without successful primary ping remains unready, then recovers', async t => {
  const logs = logger();
  let connects = 0, pings = 0, permitPing = false, invoked = 0;
  const readiness = tiny({ log: logs, connected: () => true,
    async connect() { connects++; },
    async ping() { pings++; if (!permitPing) throw Error(PRIVATE); },
  });
  const server = await running(t, readiness, logs, app => app.get('/api/dashboard',
    (_req, res) => { invoked++; res.json({ synthetic:true }); }));
  readiness.start();
  await waitFor(() => pings >= 1, 'primary probe attempted');
  assert.equal((await server.call('/health')).status,503);
  safe503(await server.call('/api/dashboard'));
  assert.equal(invoked,0); assert.equal(connects,1);
  permitPing = true;
  await waitFor(() => readiness.snapshot().ready, 'primary probe recovered');
  assert.equal((await server.call('/api/dashboard')).status,200);
  assert.equal(invoked,1); assert.equal(connects,1);
  assert.equal(logs.lines.some(x=>x.includes(PRIVATE)),false);
});

test('exact main bootstrap missing JWT configuration never opens required or optional dependency', async t => {
  process.env.MONGODB_URI = 'mongodb://fixture.invalid/fixture';
  delete process.env.JWT_SECRET;
  process.env.PORT = '0';
  process.env.NODE_ENV = 'production';
  const deps = new Map();
  const replace = (rel, exports) => {
    const p = require.resolve(rel); deps.set(p, require.cache[p]); require.cache[p] = { exports };
  };
  let server, connects = 0, optionalStarts = 0, invoked = 0;
  const db = async () => { connects++; };
  db.isMongoConnected = () => true; db.pingMongo = async () => { connects++; };
  replace('../utils/db',db);
  replace('../utils/redisClient',{isRedisConnected:()=>false,getClient(){optionalStarts++;}});
  for (const p of ['../routes/atsRoutes','../routes/resumeHistoryRoutes','../routes/saved_jobs',
    '../routes/dashboardRoutes','../routes/profileRoutes','../routes/jobRoutes']) {
    const router = express.Router();
    router.get('/',(_req,res)=>{invoked++;res.json({synthetic:true});});
    replace(p,router);
  }
  const originalListen = express.application.listen;
  t.mock.method(express.application,'listen',function(...args){
    server=originalListen.call(this,0,'127.0.0.1',args.at(-1));return server;
  });
  const logs=[];
  for(const method of ['log','info','error'])t.mock.method(console,method,(...args)=>logs.push(args.join(' ')));
  try{
    require('../server');
    if(!server.listening)await once(server,'listening');
    const base='http://127.0.0.1:'+server.address().port;
    const call=async path=>{const r=await fetch(base+path,{signal:AbortSignal.timeout(5000)});
      return {status:r.status,cache:r.headers.get('cache-control'),body:await r.json()};};
    await waitFor(()=>logs.includes('Required database readiness: configuration_unavailable'),'config gate');
    assert.equal((await call('/live')).status,200);
    assert.equal((await call('/health')).status,503);
    safe503(await call('/api/saved-jobs'));
    assert.equal(connects,0);assert.equal(optionalStarts,0);assert.equal(invoked,0);
  }finally{
    if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    delete require.cache[require.resolve('../server')];
    for(const [p,old] of deps){if(old)require.cache[p]=old;else delete require.cache[p];}
    for(const n of ['MONGODB_URI','JWT_SECRET','PORT','NODE_ENV'])delete process.env[n];
  }
});
