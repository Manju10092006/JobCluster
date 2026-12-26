'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const axios = require('axios');

test('mounted jobs router preserves response, location and page across provider/cache and empty', async t => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args.join(" ")));
  const cache = new Map();
  const blocked = new Map();
  let cacheReads = 0;
  const mockRedisPath = require.resolve('../middleware/redisSafe');
  require.cache[mockRedisPath] = { exports: {
    redisGet: async key => { cacheReads++; return cache.get(key); },
    redisSet: async (key, value, ttl) => {
      assert.equal(ttl, JSON.parse(value).jobs.length ? 600 : 60);
      cache.set(key, value);
    }
  } };
  const origPost = axios.post;
  const origKey = process.env.JOOBLE_API_KEY;
  process.env.JOOBLE_API_KEY = 'fixture-not-a-live-credential';
  const requests = [];
  const malformedEnvelopes = new Map([
    ['Missing upstream jobs', { totalCount: 0 }],
    ['Non-array upstream jobs', { jobs: { length: 0 } }],
    ['Upstream maintenance', 'synthetic-upstream-maintenance'],
    ['Null upstream body', null],
    ['Malformed upstream row', { jobs: [null] }]
  ]);
  axios.post = async (url, body, opts) => {
    assert.equal(opts.timeout, 15000);
    assert.ok(opts.signal instanceof AbortSignal);
    assert.equal(opts.maxRedirects, 0);
    assert.equal(opts.maxContentLength, 2 * 1024 * 1024);
    assert.match(url, /fixture-not-a-live-credential$/);
    requests.push(body);
    if (blocked.has(body.keywords)) {
      return blocked.get(body.keywords).promise;
    }
    if (body.keywords === "Provider failure") throw new Error("synthetic-upstream-detail");
    if (malformedEnvelopes.has(body.keywords)) {
      return { data: malformedEnvelopes.get(body.keywords) };
    }
    const jobs = body.page === 4 ? [
      { title: body.keywords, location: body.location }
    ] : body.page === 2 ? [
      { title: 'Recruiter', snippet: 'We hire SRE talent', type: '  ' },
      { title: 'SRE Internship', type: ' Internship ' },
      { title: 'Missing type fixture' },
      { title: 'Non-string type fixture', type: 42 },
      { title: 'Provider label fixture', type: ' Contract - provider label ' },
      { title: 'Site Reliability Engineer', company: 'Fixture Org', type: 'Full-time', link: 'https://example.invalid/jobs/1' }
    ] : [];
    return { data: { jobs } };
  };
  const app = express();
  app.use(express.json());
  app.use('/api/jobs', require('../routes/jobRoutes'));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const target = 'http://127.0.0.1:' + server.address().port + '/api/jobs/search';
    async function post(body, expectedStatus = 200) {
      const response = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(response.status, expectedStatus);
      return response.json();
    }
    for (const body of [
      { query: 'SRE', location: ['Pune'] },
      { query: 'SRE', page: -2 },
      { query: 'SRE', page: '2junk' },
      { query: 'SRE', page: 2.5 },
      { query: 'SRE', page: '9007199254740993' },
      { query: 'x'.repeat(257) },
      { query: 'SRE', location: 'x'.repeat(129) }
    ]) {
      assert.equal((await post(body, 400)).success, false);
    }
    assert.equal(requests.length, 0);
    const first = await post({ query:'SRE', location:'Pune', page:2 });
    assert.equal(first.success, true);
    assert.equal(first.fromCache, false);
    assert.deepEqual(first.jobs.find(job => job.title === 'Site Reliability Engineer'), {
      title: 'Site Reliability Engineer', company: 'Fixture Org', location: 'N/A',
      salary: 'Not specified', snippet: '', type: 'Full-time', url: 'https://example.invalid/jobs/1'
    });
    const routedOrder = first.jobs.map(job => job.title);
    assert.ok(routedOrder.indexOf('Site Reliability Engineer') < routedOrder.indexOf('Recruiter'));
    assert.equal(first.jobs.find(job => job.title === 'Recruiter').type, '');
    assert.equal(first.jobs.find(job => job.title === 'SRE Internship').type, 'Internship');
    assert.equal(first.jobs.find(job => job.title === 'Missing type fixture').type, '');
    assert.equal(first.jobs.find(job => job.title === 'Non-string type fixture').type, '');
    assert.equal(first.jobs.find(job => job.title === 'Provider label fixture').type, 'Contract - provider label');
    assert.deepEqual(await post({ keywords:'SRE', location:'Pune', page:'2' }), { ...first, fromCache:true });
    assert.deepEqual(await post({ query:'SRE', location:'Pune', page:3 }), { success:false, jobs:[] });
    assert.deepEqual(await post({ query:'SRE', location:'Pune', page:3 }), { success:false, jobs:[] });
    const searches = [
      { keywords:'Engineer:Remote', location:'Pune', page:4 },
      { keywords:'Engineer', location:'Remote:Pune', page:4 }
    ];
    for (const body of searches) {
      const fresh = await post(body);
      assert.equal(fresh.fromCache, false);
      assert.equal(fresh.jobs[0].title, body.keywords);
      assert.equal(fresh.jobs[0].type, '');
      assert.equal(fresh.jobs[0].location, body.location);
      assert.deepEqual(await post(body), { ...fresh, fromCache:true });
    }
    assert.equal(cache.size, 4);
    for (const key of cache.keys()) assert.match(key, /^jobs:rank-v3:[a-f0-9]{64}$/);
    assert.deepEqual(requests, [
      { keywords:'SRE', location:'Pune', page:2 },
      { keywords:'SRE', location:'Pune', page:3 },
      ...searches
    ]);
    const [key] = cache.keys();
    cache.set(key, JSON.stringify({ jobs: 'not a list' }));
    assert.deepEqual(await post({ query:'SRE', location:'Pune', page:2 }), first);
    assert.equal(requests.length, 5);
    assert.deepEqual(await post({ query:'Provider failure' }), {
      success: false, error: 'Failed to fetch jobs from Jooble API', jobs: []
    });
    assert.equal(requests.length, 6);
    assert.equal(cache.size, 4);
    for (const query of malformedEnvelopes.keys()) {
      const before = requests.length;
      const unavailable = { success: false, error: 'Failed to fetch jobs from Jooble API', jobs: [] };
      assert.deepEqual(await post({ query }), unavailable, query);
      assert.deepEqual(await post({ query }), unavailable, query + ' retry');
      assert.equal(requests.length, before + 2, 'malformed results are never cached');
      assert.equal(cache.size, 4);
    }
    const pause = (key) => {
      let resolve, reject;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      blocked.set(key, { promise, resolve, reject });
    };
    const waitFor = async predicate => {
      const deadline = Date.now() + 3000;
      while (!predicate()) {
        assert.ok(Date.now() < deadline, 'fixture timed out waiting for request');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    };
    // All requests are actual loopback HTTP; only provider and Redis are mocked.
    pause('Coalesced');
    const before = requests.length;
    const firstWaiter = post({ query:'Coalesced', page:4 });
    await waitFor(() => requests.length === before + 1);
    const readsBefore = cacheReads;
    const secondWaiter = post({ query:'Coalesced', page:4 });
    await waitFor(() => cacheReads === readsBefore + 1);
    blocked.get('Coalesced').resolve({ data: { jobs: [{ title:'Coalesced' }] } });
    assert.deepEqual(await firstWaiter, await secondWaiter);
    assert.equal(requests.length, before + 1);
    blocked.delete('Coalesced');

    pause('Recoverable');
    const failedWaiter = post({ query:'Recoverable', page:4 });
    await waitFor(() => requests.some(body => body.keywords === 'Recoverable'));
    blocked.get('Recoverable').reject(new Error('synthetic-provider-rejected'));
    assert.equal((await failedWaiter).success, false);
    blocked.delete('Recoverable');
    assert.equal((await post({ query:'Recoverable', page:4 })).success, true);
    assert.equal(requests.filter(body => body.keywords === 'Recoverable').length, 2);

    const occupied = Array.from({ length: 16 }, (_, i) => 'Held fixture ' + i);
    const startCalls = requests.length;
    const held = occupied.map(query => { pause(query); return post({ query, page:4 }); });
    await waitFor(() => requests.length === startCalls + 16);
    assert.equal((await post({ query:'Overflow fixture', page:4 }, 503)).success, false);
    assert.equal(requests.length, startCalls + 16);
    for (const query of occupied) blocked.get(query).resolve({ data: { jobs: [] } });
    await Promise.all(held);
    for (const query of occupied) blocked.delete(query);
    assert.equal((await post({ query:'Overflow fixture', page:4 })).success, true);

    assert.ok(logs.includes('Job search provider request failed'));
    assert.equal(logs.some(line => line.includes('synthetic-upstream-maintenance')), false);
    assert.equal(logs.some(line => line.includes('synthetic-upstream-detail')), false);
  } finally {
    for (const deferred of blocked.values()) deferred.resolve({ data: { jobs: [] } });
    axios.post = origPost;
    delete require.cache[mockRedisPath];
    if (origKey === undefined) delete process.env.JOOBLE_API_KEY;
    else process.env.JOOBLE_API_KEY = origKey;
    await new Promise(resolve => server.close(resolve));
  }
});
