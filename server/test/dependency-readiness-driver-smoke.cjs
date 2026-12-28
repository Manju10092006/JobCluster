'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const mongoose = require('mongoose');
const express = require('express');

test('actual main bootstrap survives real driver refusal on unused loopback port', { timeout: 30000 }, async t => {
  // Reserve then release an ephemeral nondefault local port. No Mongo
  // service is launched, no existing URI/user/account is used.
  const reservation = net.createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  assert.notEqual(port, 27017);
  await new Promise(resolve => reservation.close(resolve));
  const uri = 'mongodb://127.0.0.1:' + port + '/?directConnection=true';
  process.env.MONGODB_URI = uri;
  process.env.JWT_SECRET = 'synthetic-readiness-fixture-not-real';
  process.env.PORT = '0';
  process.env.NODE_ENV = 'production';
  const stubs = new Map();
  function replace(rel, exports) {
    const p = require.resolve(rel);
    stubs.set(p, require.cache[p]); require.cache[p] = { exports };
  }
  let server, invoked = 0, redisStarts = 0;
  // All app routes are sentinel handlers and Redis is synthetic; the actual
  // Mongo wrapper + driver are the only dependency connection attempted.
  replace('../utils/redisClient', { isRedisConnected: () => false,
    getClient() { redisStarts++; return null; } });
  for (const rel of ['../routes/atsRoutes','../routes/resumeHistoryRoutes','../routes/saved_jobs',
    '../routes/dashboardRoutes','../routes/profileRoutes','../routes/jobRoutes']) {
    const router = express.Router();
    router.get('/', (_req, res) => { invoked++; res.json({ synthetic:true }); });
    replace(rel, router);
  }
  const originalListen = express.application.listen;
  t.mock.method(express.application, 'listen', function (...args) {
    server = originalListen.call(this, 0, '127.0.0.1', args.at(-1));
    return server;
  });
  const logs = [];
  t.mock.method(console,'log',(...args)=>logs.push(args.join(' ')));
  t.mock.method(console,'error',(...args)=>logs.push(args.join(' ')));
  t.mock.method(console,'info',(...args)=>logs.push(args.join(' ')));
  const start = performance.now();
  try {
    const app = require('../server');
    assert.equal(typeof app,'function');
    if (!server.listening) await once(server,'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const call = async path => {
      const response = await fetch(base+path,{signal:AbortSignal.timeout(5000)});
      return {status:response.status,cache:response.headers.get('cache-control'),body:await response.json()};
    };
    assert.equal((await call('/live')).status,200);
    const initial = await call('/health');
    assert.equal(initial.status,503); assert.equal(initial.body.ready,false);
    assert.equal((await call('/api/saved-jobs')).status,503);
    assert.equal(invoked,0);
    const until = performance.now() + 15000;
    while (performance.now() < until && !logs.includes('Required database readiness: unavailable')) {
      await sleep(25);
    }
    assert.ok(logs.includes('Required database readiness: unavailable'), 'real driver refusal must settle');
    const elapsedMs = Math.round(performance.now()-start);
    assert.equal((await call('/live')).status,200);
    const health = await call('/ready');
    assert.equal(health.status,503); assert.equal(health.cache,'no-store');
    assert.deepEqual(health.body.dependencies,{database:'unavailable',cache:'unavailable'});
    assert.equal((await call('/api/saved-jobs')).status,503);
    assert.equal(invoked,0); assert.equal(redisStarts,1);
    assert.equal(mongoose.connection.readyState,0);
    assert.ok(logs.every(x=>!x.includes(uri)&&!x.includes('ECONNREFUSED')&&!x.includes('fixture-not-real')));
    t.diagnostic('Actual loopback driver refusal settled after '+elapsedMs+'ms; listener remained alive and unready');
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve=>server.close(resolve));
    }
    await mongoose.disconnect();
    delete require.cache[require.resolve('../server')];
    for (const [p, old] of stubs) { if (old) require.cache[p]=old; else delete require.cache[p]; }
    for(const name of ['MONGODB_URI','JWT_SECRET','PORT','NODE_ENV']) delete process.env[name];
  }
});
