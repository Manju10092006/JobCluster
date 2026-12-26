'use strict';

// Reproducible synthetic search-route fan-out, not a production capacity test.
// Run in an isolated process: node server/test/job-search-load.cjs
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const express = require('express');
const axios = require('axios');

const LIMIT = 16;
const CLIENTS = 100;
const PROVIDER_MS = 20;
const REDIS_GET_MS = 2;
const REDIS_SET_MS = 5;
const HOLD_MS = 25;
const TIMEOUT_MS = 15_000;
// Test-only allowances for 100 sockets on slow/shared CI machines, not SLOs.
const FIXTURE_DEADLINE_MS = 30_000;
const CLIENT_TIMEOUT_MS = 45_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}
const prefix = 'synthetic-search-load';
const admitted = Array.from({ length: LIMIT }, (_, i) => `${prefix}-admit-${i}`);
const overflow = Array.from({ length: LIMIT }, (_, i) => `${prefix}-overflow-${i}`);
const failures = new Set([admitted[2], admitted[7]]);
const empty = new Set([admitted[11], `${prefix}-warm-empty`]);
const warmPositive = `${prefix}-warm-positive`;
const warmEmpty = `${prefix}-warm-empty`;
const outageKey = `${prefix}-redis-unavailable`;

function bodyFor(query, variant = 0) {
  return variant % 2
    ? { keywords: ' ' + query.toUpperCase() + ' ', location: ' FIXTURE CITY ', page: '2' }
    : { query, location: 'Fixture City', page: 2 };
}
function keyFor(query) {
  return 'jobs:rank-v3:' + createHash('sha256')
    .update(JSON.stringify([query, 'fixture city', 2])).digest('hex');
}
function quantile(values, q) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(sorted.length * q) - 1].toFixed(2));
}
function metrics(results) {
  const groups = new Map();
  for (const result of results) {
    let group = groups.get(result.outcome);
    if (!group) groups.set(result.outcome, group = []);
    group.push(result.ms);
  }
  const latencies = results.map(result => result.ms);
  return {
    requests: results.length,
    http_status: Object.fromEntries([...new Set(results.map(r => r.status))].sort()
      .map(status => [status, results.filter(r => r.status === status).length])),
    outcomes: Object.fromEntries([...groups].sort(([a], [b]) => a.localeCompare(b))
      .map(([name, group]) => [name, { count: group.length, p50_ms: quantile(group, .5),
        p95_ms: quantile(group, .95), max_ms: quantile(group, 1) }])),
    p50_ms: quantile(latencies, .5), p95_ms: quantile(latencies, .95),
    max_ms: quantile(latencies, 1)
  };
}
function classify(status, body) {
  if (!body || !Array.isArray(body.jobs)) return 'unexpected';
  if (status === 200 && body.success === true && body.jobs.length > 0) {
    if (body.fromCache === true) return 'positive_cache_hit';
    if (body.fromCache === false) return 'positive_provider_path'; // includes coalesced waiters
  }
  if (status === 200 && body.success === false && !body.jobs.length) {
    if (!Object.hasOwn(body, 'error')) return 'explicit_empty';
    if (body.error === 'Failed to fetch jobs from Jooble API') return 'provider_failure';
  }
  if (status === 503 && body.success === false && !body.jobs.length &&
      body.error === 'Job search is busy. Please try again.') return 'overload';
  return 'unexpected';
}
function counts(results) {
  return Object.fromEntries([...new Set(results.map(r => r.outcome))].sort()
    .map(name => [name, results.filter(r => r.outcome === name).length]));
}
function rss(processSample) { return Number((processSample / 2**20).toFixed(2)); }

async function run() {
  const originalPost = axios.post;
  const originalKey = process.env.JOOBLE_API_KEY;
  const redisPath = require.resolve('../middleware/redisSafe');
  const originalRedis = require.cache[redisPath];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const logs = { log: 0, warn: 0, error: 0, providerFailure: 0, leakedSyntheticDetail: false };
  const collect = (kind, args) => {
    logs[kind]++;
    const line = args.join(' ');
    if (line === 'Job search provider request failed') logs.providerFailure++;
    if (line.includes('fixture-not-a-live-credential') || line.includes('synthetic-upstream-detail')) {
      logs.leakedSyntheticDetail = true;
    }
  };
  console.log = (...args) => collect('log', args);
  console.warn = (...args) => collect('warn', args);
  console.error = (...args) => collect('error', args);
  process.env.JOOBLE_API_KEY = 'fixture-not-a-live-credential';
  const cache = new Map(), providerCounts = new Map();
  const overflowKeys = new Set(overflow.map(keyFor));
  const ready = deferred(), release = deferred(), outageRelease = deferred();
  let phase = 'warm', phaseReads = 0, phaseStarts = 0;
  let clock = 1_000_000, cacheEnabled = true;
  let providerCalls = 0, providerInflight = 0, peakProviderInflight = 0;
  let clientInflight = 0, peakClientInflight = 0, transportErrors = 0;
  let cacheReads = 0, cacheWrites = 0, warmWrites = 0, cacheOutageReads = 0;
  const ttlWrites = { positive: 0, empty: 0 };
  const contractErrors = [];
  const memoryBefore = process.memoryUsage();
  let rssPeak = memoryBefore.rss, heapPeak = memoryBefore.heapUsed;
  const sample = () => {
    const memory = process.memoryUsage();
    rssPeak = Math.max(rssPeak, memory.rss);
    heapPeak = Math.max(heapPeak, memory.heapUsed);
  };
  const sampler = setInterval(sample, 5);
  sampler.unref();

  require.cache[redisPath] = { exports: {
    redisGet: async key => {
      cacheReads++;
      if (phase === 'wave' && overflowKeys.has(key)) await ready.promise;
      await sleep(REDIS_GET_MS);
      phaseReads++;
      if (!cacheEnabled) { cacheOutageReads++; return null; }
      const value = cache.get(key);
      if (!value) return null;
      if (value.expires <= clock) { cache.delete(key); return null; }
      return value.raw;
    },
    redisSet: async (key, raw, ttl) => {
      await sleep(REDIS_SET_MS);
      if (!cacheEnabled) return false;
      try {
        const parsed = JSON.parse(raw);
        assert.ok(Array.isArray(parsed.jobs));
        assert.equal(ttl, parsed.jobs.length ? 600 : 60);
        assert.match(key, /^jobs:rank-v3:[a-f0-9]{64}$/);
        cache.set(key, { raw, expires: clock + ttl * 1000 });
        cacheWrites++;
        ttlWrites[parsed.jobs.length ? 'positive' : 'empty']++;
        if (phase === 'warm') warmWrites++;
        return true;
      } catch (error) {
        contractErrors.push('redis_write_contract');
        throw error;
      }
    }
  }};

  axios.post = async (url, body, options) => {
    const query = typeof body.keywords === 'string' ? body.keywords.trim().toLowerCase() : '';
    try {
      assert.equal(url, 'https://jooble.org/api/fixture-not-a-live-credential');
      assert.equal(options.timeout, TIMEOUT_MS);
      assert.ok(options.signal instanceof AbortSignal);
      assert.equal(options.maxRedirects, 0);
      assert.equal(options.maxContentLength, 2 * 1024 * 1024);
      assert.ok(query.startsWith(prefix));
      assert.equal(body.location.trim().toLowerCase(), 'fixture city');
      assert.equal(body.page, 2);
    } catch (error) {
      contractErrors.push('provider_request_contract');
      throw error;
    }
    providerCalls++;
    providerInflight++;
    phaseStarts++;
    peakProviderInflight = Math.max(peakProviderInflight, providerInflight);
    providerCounts.set(query, (providerCounts.get(query) || 0) + 1);
    if (phase === 'wave' && phaseStarts === LIMIT) ready.resolve();
    try {
      if (phase === 'wave') await release.promise;
      if (phase === 'redis_outage') await outageRelease.promise;
      await sleep(PROVIDER_MS);
      if (phase === 'wave' && failures.has(query)) throw new Error('synthetic-upstream-detail');
      if (empty.has(query)) return { data: { jobs: [] } };
      return { data: { jobs: [
        { title: query + ' recruiter', location: 'Fixture City', snippet: 'Synthetic unrelated example' },
        { title: query, company: 'Synthetic Org', location: 'Fixture City',
          type: 'Internship', snippet: 'Synthetic role', link: 'https://example.invalid/jobs/fixture' }
      ] } };
    } finally {
      providerInflight--;
    }
  };

  let server;
  const pendingClients = new Set();
  async function waitUntil(predicate, label) {
    const deadline = performance.now() + FIXTURE_DEADLINE_MS;
    while (!predicate()) {
      assert.ok(performance.now() < deadline, 'fixture deadline: ' + label + ' reads=' + phaseReads + ' starts=' + phaseStarts +
        ' providerInflight=' + providerInflight + ' clientInflight=' + clientInflight);
      await sleep(5);
    }
  }
  function post(query, variant = 0) {
    const raw = JSON.stringify(bodyFor(query, variant));
    const started = performance.now();
    clientInflight++;
    peakClientInflight = Math.max(peakClientInflight, clientInflight);
    const promise = new Promise((resolve, reject) => {
      // Independent TCP connection per client (not a browser identity or account).
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port,
        path: '/api/jobs/search', method: 'POST', agent: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw),
          Connection: 'close' } }, response => {
        let chunks = [];
        response.on('data', data => chunks.push(data));
        response.on('error', reject);
        response.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            chunks = [];
            resolve({ query, status: response.statusCode, outcome: classify(response.statusCode, parsed),
              body: parsed, ms: performance.now() - started });
          } catch (error) { reject(error); }
        });
      });
      req.setTimeout(CLIENT_TIMEOUT_MS, () => req.destroy(new Error('fixture_client_deadline')));
      req.on('error', reject);
      req.end(raw);
    }).catch(error => { transportErrors++; throw error; })
      .finally(() => { clientInflight--; pendingClients.delete(promise); });
    pendingClients.add(promise);
    // Keep failure observable via Promise.all but avoid unhandled rejection while
    // a gate is waiting for in-flight requests/overload responses.
    promise.catch(() => {});
    return promise;
  }
  function assertPositive(result, fromCache) {
    assert.equal(result.status, 200);
    assert.equal(result.outcome, fromCache ? 'positive_cache_hit' : 'positive_provider_path');
    assert.ok(result.body.jobs.some(job => job.title === result.query &&
      job.location === 'Fixture City' && job.type === 'Internship'));
    assert.ok(result.body.jobs.every(job => job.title.startsWith(result.query)));
  }
  function assertEmpty(result) {
    assert.equal(result.status, 200);
    assert.equal(result.outcome, 'explicit_empty');
    assert.deepEqual(result.body, { success: false, jobs: [] });
  }
  function resetPhase(name) { phase = name; phaseReads = 0; phaseStarts = 0; }

  try {
    const app = express();
    app.use(express.json());
    // Actual route module that server/server.js mounts; no live app/bootstrap,
    // auth, DB, queues, credentials or other route execution.
    app.use('/api/jobs', require('../routes/jobRoutes'));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const warm = await Promise.all([post(warmPositive), post(warmEmpty)]);
    assertPositive(warm[0], false);
    assertEmpty(warm[1]);
    assert.equal(providerCalls, 2);
    assert.equal(warmWrites, 2);

    resetPhase('wave');
    const waveObserved = [];
    const workload = [
      ...admitted.flatMap(query => Array.from({ length: 4 }, (_, i) => [query, i])),
      ...overflow.map(query => [query, 0]),
      ...Array.from({ length: 10 }, (_, i) => [warmPositive, i]),
      ...Array.from({ length: 10 }, (_, i) => [warmEmpty, i])
    ];
    assert.equal(workload.length, CLIENTS);
    // Dispatch all independent clients immediately; artificial provider gate
    // ensures excess misses reach admission while all 16 slots are occupied.
    const fanout = workload.map(([query, variant]) =>
      post(query, variant).then(result => { waveObserved.push(result); return result; }));
    // Prevent unhandled rejections if a gate times out before a caller settles.
    fanout.forEach(p => p.catch(() => {}));
    await waitUntil(() => phaseReads === CLIENTS &&
      waveObserved.filter(r => r.outcome === 'overload').length === LIMIT,
      'all 100 cache lookups and 16 busy responses');
    assert.equal(phaseStarts, LIMIT);
    assert.equal(providerInflight, LIMIT);
    assert.equal(peakClientInflight, CLIENTS);
    await sleep(HOLD_MS);
    release.resolve();
    const wave = await Promise.all(fanout);
    assert.deepEqual(counts(wave), {
      explicit_empty: 14, overload: 16, positive_cache_hit: 10,
      positive_provider_path: 52, provider_failure: 8
    });
    for (const result of wave) {
      if (overflow.includes(result.query)) {
        assert.equal(result.outcome, 'overload');
      } else if (failures.has(result.query)) {
        assert.equal(result.outcome, 'provider_failure');
      } else if (empty.has(result.query)) {
        assertEmpty(result);
      } else {
        assertPositive(result, result.query === warmPositive);
      }
    }
    assert.equal(providerCalls, 18);
    assert.equal(providerInflight, 0);
    assert.equal(cache.size, 16);
    for (const query of admitted) assert.equal(providerCounts.get(query), 1, 'identical misses coalesced');
    for (const query of [...failures, ...overflow]) assert.equal(cache.has(keyFor(query)), false);
    const waveProviderCalls = phaseStarts;

    // Honest retry only after overload/provider recovery. No implicit retries.
    resetPhase('recovery');
    const recoveryQueries = [...failures, ...overflow];
    const recovery = [];
    for (let i = 0; i < recoveryQueries.length; i += LIMIT) {
      recovery.push(...await Promise.all(recoveryQueries.slice(i, i + LIMIT).map(query => post(query))));
    }
    recovery.forEach(result => assertPositive(result, false));
    assert.equal(phaseStarts, recoveryQueries.length);
    const recoveryProviderCalls = phaseStarts;
    for (const query of failures) assert.equal(providerCounts.get(query), 2);
    for (const query of overflow) assert.equal(providerCounts.get(query), 1);
    assert.equal(cache.size, 34);

    resetPhase('cache_replay');
    const replay = await Promise.all([warmPositive, warmEmpty, ...admitted, ...overflow]
      .map(query => post(query, 1)));
    replay.forEach(result => empty.has(result.query) ? assertEmpty(result) : assertPositive(result, true));
    assert.equal(phaseStarts, 0, 'replay must not trigger any provider call');

    // Fake Redis TTL: advance the logical clock, not wall time. This confirms
    // the controller supplied distinct TTLs; does not prove real Redis expiry.
    resetPhase('ttl_advance');
    clock += 61_000;
    const ttl = await Promise.all([post(warmEmpty), post(warmPositive)]);
    assertEmpty(ttl[0]); assertPositive(ttl[1], true);
    assert.equal(phaseStarts, 1);
    const ttlProviderCalls = phaseStarts;

    // Simulate redisSafe fallback (get=null/set=false) while search still works.
    resetPhase('redis_outage');
    cacheEnabled = false;
    const writesBeforeOutage = cacheWrites;
    const outage = Array.from({ length: 12 }, (_, i) => post(outageKey, i));
    await waitUntil(() => phaseReads === 12 && phaseStarts === 1, 'cache unavailable coalescing');
    await sleep(HOLD_MS);
    outageRelease.resolve();
    const outageResults = await Promise.all(outage);
    outageResults.forEach(result => assertPositive(result, false));
    assert.equal(phaseStarts, 1);
    assert.equal(cacheWrites, writesBeforeOutage);
    assert.equal(cache.has(keyFor(outageKey)), false);
    const outageProviderCalls = phaseStarts;
    resetPhase('redis_recovered');
    cacheEnabled = true;
    const restored = [await post(outageKey), await post(outageKey)];
    assertPositive(restored[0], false); assertPositive(restored[1], true);
    assert.equal(phaseStarts, 1);

    assert.equal(peakProviderInflight, LIMIT);
    assert.equal(providerInflight, 0);
    assert.equal(transportErrors, 0);
    assert.equal(contractErrors.length, 0);
    assert.equal(logs.providerFailure, 8); // every waiter sees failure, not eight upstream calls
    assert.equal(logs.leakedSyntheticDetail, false);
    const memoryAfter = process.memoryUsage();
    sample();
    return {
      version: 'jobcluster-synthetic-search-fanout-v1',
      scope: 'mounted Express jobRoutes + exact controller; loopback clients, fake Redis/provider only; not full app or production',
      node: process.version,
      express: require('express/package.json').version,
      axios: require('axios/package.json').version,
      scenario: { independent_wave_clients: CLIENTS, admission: LIMIT, repeated_waiters_per_key: 4,
        distinct_overflow_misses: LIMIT, pre_cached_clients: 20, provider_fixture_delay_ms: PROVIDER_MS,
        redis_fixture_get_delay_ms: REDIS_GET_MS, redis_fixture_set_delay_ms: REDIS_SET_MS,
        extra_artificial_hold_ms: HOLD_MS, configured_provider_timeout_ms: TIMEOUT_MS,
        fixture_gate_deadline_ms: FIXTURE_DEADLINE_MS, fixture_client_timeout_ms: CLIENT_TIMEOUT_MS },
      phases: {
        warm: { ...metrics(warm), provider_calls: 2 },
        concurrent_wave: { ...metrics(wave), provider_calls: waveProviderCalls,
          distinct_positive: 13, distinct_explicit_empty: 1, distinct_provider_failures: 2,
          coalesced_waiters: admitted.length * 3, intentional_overload: LIMIT },
        recovery: { ...metrics(recovery), provider_calls: recoveryProviderCalls, retry_batches: [16, 2] },
        cache_replay: { ...metrics(replay), provider_calls: 0 },
        logical_ttl_advance: { ...metrics(ttl), provider_calls: ttlProviderCalls, logical_seconds: 61 },
        redis_unavailable: { ...metrics(outageResults), provider_calls: outageProviderCalls },
        redis_recovered: { ...metrics(restored), provider_calls: 1 }
      },
      observed_bounds: { peak_independent_client_requests: peakClientInflight,
        peak_provider_inflight: peakProviderInflight, provider_calls_total: providerCalls,
        redis_get_calls: cacheReads, redis_set_successes: cacheWrites,
        simulated_unavailable_gets: cacheOutageReads, ttl_positive_writes: ttlWrites.positive,
        ttl_empty_writes: ttlWrites.empty, client_transport_errors: transportErrors,
        fixed_provider_failure_logs: logs.providerFailure, raw_fixture_detail_logged: logs.leakedSyntheticDetail },
      process_memory_mib: { sample_interval_ms: 5, baseline_rss: rss(memoryBefore.rss),
        sampled_peak_rss: rss(rssPeak), final_rss: rss(memoryAfter.rss),
        baseline_heap_used: rss(memoryBefore.heapUsed), sampled_peak_heap_used: rss(heapPeak),
        final_heap_used: rss(memoryAfter.heapUsed),
        scope: 'whole Node test process including clients, Express, mocks; sampled, not server-only RSS' }
    };
  } finally {
    release.resolve(); ready.resolve(); outageRelease.resolve();
    if (server && server.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    // Allow client settlements and bounded synthetic provider work to finish
    // before restoring process-global mocks, even on a fixture assertion failure.
    await Promise.allSettled([...pendingClients]);
    const cleanupDeadline = performance.now() + 2000;
    while (providerInflight && performance.now() < cleanupDeadline) await sleep(5);
    clearInterval(sampler);
    axios.post = originalPost;
    if (originalRedis) require.cache[redisPath] = originalRedis;
    else delete require.cache[redisPath];
    if (originalKey === undefined) delete process.env.JOOBLE_API_KEY;
    else process.env.JOOBLE_API_KEY = originalKey;
    console.log = originalLog; console.warn = originalWarn; console.error = originalError;
  }
}

module.exports = { run };
if (require.main === module) {
  run().then(report => process.stdout.write(JSON.stringify(report, null, 2) + '\n'))
    .catch(error => { console.error(error); process.exitCode = 1; });
}
