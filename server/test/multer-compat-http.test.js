'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');

test('legacy ATS disk upload and opt-in TXT scan retain their normal behavior', async t => {
    const redisPath = require.resolve('../middleware/redisSafe');
    require.cache[redisPath] = { id: redisPath, filename: redisPath, loaded: true,
        exports: { redisGet: async () => null, redisSet: async () => false } };
    const app = express();
    const secret = 'local-test-only-signing-secret-no-persistence';
    const issued = [];
    app.use('/api/resume', require('../routes/atsRoutes'));
    require('../routes/localResumeReviewMount').mountLocalResumeReview(app, {
        model: { create: async row => { issued.push(row); } }, jwtSecret: secret
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const root = 'http://127.0.0.1:' + server.address().port + '/api/resume';
    const synthetic = 'Synthetic test candidate. Skills: Python, JavaScript, PostgreSQL, Linux, and Docker. Projects: built a scheduling tool.';
    const auth = { Authorization: 'Bearer ' + jwt.sign({ id: 'local-fixture' }, secret, { expiresIn: '5m' }) };
    function post(route, body, headers = {}) {
        const form = new FormData();
        form.set('resume', new Blob([body], { type: 'text/plain' }), 'fixture.txt');
        return fetch(root + route, { method: 'POST', body: form, headers });
    }
    const dir = path.join(__dirname, '../uploads');
    const before = fs.readdirSync(dir).sort();
    assert.equal((await post('/ats', synthetic)).status, 200);
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
    assert.equal((await post('/review/scan', synthetic)).status, 401);
    assert.equal((await post('/review/scan', synthetic, auth)).status, 201);
    assert.equal((await post('/review/scan', 'x'.repeat(65537), auth)).status, 400);
    assert.equal(issued.length, 1);
    assert.equal(issued[0].ownerId, 'local-fixture');
    assert.ok(!JSON.stringify(issued).includes(synthetic));
});
