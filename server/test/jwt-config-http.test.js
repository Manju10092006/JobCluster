const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');

test('both Node APIs require a configured key for protected routes', async (t) => {
    const previous = process.env.JWT_SECRET;
    t.after(() => {
        if (previous === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = previous;
    });
    const key = randomBytes(32).toString('hex');
    const fixture = jwt.sign({ id: 'local-fixture', name: 'Fixture' }, key, { expiresIn: '5m' });
    const app = express();
    const user = (req, res) => res.json({ id: req.userId ?? null });
    app.get('/main', require('../middleware/auth'), user);
    app.get('/resume', require('../../resume-server/middleware/auth'), user);
    app.get('/optional', require('../middleware/optionalAuth'), user);
    app.get('/health', (_req, res) => res.json({ status: 'ok' }));
    const listener = app.listen(0, '127.0.0.1');
    t.after(() => new Promise((resolve) => listener.close(resolve)));
    await once(listener, 'listening');
    const base = `http://127.0.0.1:${listener.address().port}`;
    const get = (path, token = fixture) => fetch(base + path, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
    });

    process.env.JWT_SECRET = key;
    for (const path of ['/main', '/resume', '/optional']) {
        const response = await get(path);
        assert.equal(response.status, 200, path);
        assert.deepEqual(await response.json(), { id: 'local-fixture' }, path);
    }
    for (const path of ['/main', '/resume']) {
        assert.equal((await get(path, null)).status, 401, path);
        assert.equal((await get(path, 'invalid')).status, 401, path);
    }

    for (const missing of [undefined, '', '   ']) {
        if (missing === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = missing;
        for (const path of ['/main', '/resume']) {
            const response = await get(path);
            assert.equal(response.status, 401, path);
            assert.deepEqual(await response.json(), { success: false, message: 'Unauthorized' }, path);
        }
        assert.deepEqual(await (await get('/optional')).json(), { id: null });
        assert.deepEqual(await (await get('/health', null)).json(), { status: 'ok' });
    }
});
