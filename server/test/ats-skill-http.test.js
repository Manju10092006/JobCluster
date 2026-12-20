const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const express = require('express');

test('main ATS TXT upload handles punctuation and does not reuse older skill results', async t => {
    const entries = new Map();
    const redisPath = require.resolve('../utils/redisClient');
    // Keep Redis calls in-process; requiring the real client opens a socket.
    require.cache[redisPath] = { exports: {
        isRedisConnected: () => true,
        getClient: () => ({
            async get(key) {
                if (key.startsWith('resume:score:') && !key.startsWith('resume:score:v2:')) {
                    return JSON.stringify({ skills: ['Python'] });
                }
                return entries.get(key);
            },
            async setEx(key, ttl, value) { entries.set(key, value); }
        })
    } };
    t.after(() => { delete require.cache[redisPath]; });
    const app = express();
    app.use('/api/resume', require('../routes/atsRoutes'));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        async function analyze(body) {
            const form = new FormData();
            form.set('resume', new Blob([body], { type: 'text/plain' }), 'classroom.txt');
            const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/resume/ats', {
                method: 'POST', body: form
            });
            assert.equal(response.status, 200);
            const result = await response.json();
            assert.equal(result.success, true);
            return result;
        }
        const good = 'Built synthetic classroom tools with C++, (C#), Python and .NET.';
        const first = await analyze(good);
        assert.equal(first.fromCache, false);
        assert.deepEqual(first.skills.map(skill => skill.toLowerCase()), ['python', 'c++', 'c#', '.net']);
        const repeat = await analyze(good);
        assert.deepEqual(repeat, { ...first, fromCache: true });
        const negative = await analyze('Workshop notes cite XC++, C++20, C##, _C#, .NETCore and ASP.NET.');
        assert.equal(negative.fromCache, false);
        assert.deepEqual(negative.skills.map(skill => skill.toLowerCase()), ['asp.net']);
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});
