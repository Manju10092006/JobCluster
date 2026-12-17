const assert = require('node:assert/strict');
const { once } = require('node:events');
const { after, before, test } = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');
const { randomBytes } = require('node:crypto');
const secret = randomBytes(32).toString('hex');
const modelPath = require.resolve('../models/ResumeHistory');
const records = [{ _id: 'entry-a', userId: 'synthetic-a', fullJson: { seed: true } },
    { _id: 'entry-b', userId: 'synthetic-b', fullJson: { seed: true } }];
let server;
let origin;
let fail = false;

before(async () => {
    process.env.JWT_SECRET = secret;
    require.cache[modelPath] = { id: modelPath, filename: modelPath, loaded: true, exports: {
        find(query) {
            return { sort() { return this; }, select(fields) {
                assert.equal(fields, '-fullJson'); return this;
            }, async lean() {
                if (fail) throw Error('private fixture failure');
                return records.filter(row => row.userId === query.userId)
                    .map(({ fullJson, ...row }) => row);
            } };
        },
        findOne(query) {
            return { async lean() {
                if (fail) throw Error('private fixture failure');
                return records.find(row => row.userId === query.userId && row._id === query._id);
            } };
        }
    } };
    const app = express();
    app.use('/api/resume', require('../routes/resumeHistoryRoutes'));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = 'http://127.0.0.1:' + server.address().port + '/api/resume/history';
});
after(async () => {
    if (server) await new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
    delete require.cache[modelPath];
    delete process.env.JWT_SECRET;
});
function read(path = '', user) {
    const headers = user ? { Authorization: 'Bearer ' + jwt.sign({ id: user }, secret, { expiresIn: '2m' }) } : {};
    return fetch(origin + path, { headers });
}
test('list is private, scoped and excludes full results', async () => {
    const response = await read('', 'synthetic-a');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual((await response.json()).history, [{ _id: 'entry-a', userId: 'synthetic-a' }]);
});
test('detail is private and available to its owner', async () => {
    const response = await read('/entry-a', 'synthetic-a');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual((await response.json()).item, records[0]);
});
test('only the owning account can read the other fixture entry', async () => {
    const response = await read('/entry-b', 'synthetic-a');
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('cache-control'), 'no-store');
});
test('sign-in remains mandatory for both read endpoints', async () => {
    for (const endpoint of ['', '/entry-a']) {
        const response = await read(endpoint);
        assert.equal(response.status, 401);
        assert.equal(response.headers.get('cache-control'), 'no-store');
    }
});
test('read failures do not expose internal errors', async () => {
    fail = true;
    try {
        for (const endpoint of ['', '/entry-a']) {
            const response = await read(endpoint, 'synthetic-a');
            assert.equal(response.status, 500);
            assert.equal(response.headers.get('cache-control'), 'no-store');
            const body = await response.json();
            assert.deepEqual(Object.keys(body).sort(), ['error','success']);
        }
    } finally { fail = false; }
});
