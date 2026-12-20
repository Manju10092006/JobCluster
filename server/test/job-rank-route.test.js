'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const axios = require('axios');

test('mounted jobs router preserves response, location and page across provider/cache and empty', async () => {
  const cache = new Map();
  const mockRedisPath = require.resolve('../middleware/redisSafe');
  require.cache[mockRedisPath] = { exports: {
    redisGet: async key => cache.get(key),
    redisSet: async (key, value, ttl) => {
      assert.equal(ttl, 600);
      cache.set(key, value);
    }
  } };
  const origPost = axios.post;
  const origKey = process.env.JOOBLE_API_KEY;
  process.env.JOOBLE_API_KEY = 'fixture-not-a-live-credential';
  const requests = [];
  axios.post = async (url, body) => {
    assert.match(url, /fixture-not-a-live-credential$/);
    requests.push(body);
    const jobs = body.page === 4 ? [
      { title: body.keywords, location: body.location }
    ] : body.page === 2 ? [
      { title: 'Recruiter', snippet: 'We hire SRE talent' },
      { title: 'Site Reliability Engineer', company: 'Fixture Org', link: 'https://example.invalid/jobs/1' }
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
    async function post(body) {
      const response = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(response.status, 200);
      return response.json();
    }
    const first = await post({ query:'SRE', location:'Pune', page:2 });
    assert.equal(first.success, true);
    assert.equal(first.fromCache, false);
    assert.deepEqual(first.jobs[0], {
      title: 'Site Reliability Engineer', company: 'Fixture Org', location: 'N/A',
      salary: 'Not specified', snippet: '', type: 'Full-time', url: 'https://example.invalid/jobs/1'
    });
    assert.equal(first.jobs[1].title, 'Recruiter');
    assert.deepEqual(await post({ keywords:'SRE', location:'Pune', page:2 }), { ...first, fromCache:true });
    assert.deepEqual(await post({ query:'SRE', location:'Pune', page:3 }), { success:false, jobs:[] });
    const searches = [
      { keywords:'Engineer:Remote', location:'Pune', page:4 },
      { keywords:'Engineer', location:'Remote:Pune', page:4 }
    ];
    for (const body of searches) {
      const fresh = await post(body);
      assert.equal(fresh.fromCache, false);
      assert.equal(fresh.jobs[0].title, body.keywords);
      assert.equal(fresh.jobs[0].location, body.location);
      assert.deepEqual(await post(body), { ...fresh, fromCache:true });
    }
    assert.equal(cache.size, 3);
    for (const key of cache.keys()) assert.match(key, /^jobs:rank-v2:[a-f0-9]{64}$/);
    assert.deepEqual(requests, [
      { keywords:'SRE', location:'Pune', page:2 },
      { keywords:'SRE', location:'Pune', page:3 },
      ...searches
    ]);
  } finally {
    axios.post = origPost;
    if (origKey === undefined) delete process.env.JOOBLE_API_KEY;
    else process.env.JOOBLE_API_KEY = origKey;
    await new Promise(resolve => server.close(resolve));
  }
});
