'use strict';

// Post-provider fixture only. This file is not imported by any entrypoint.
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const express = require('express');
const session = require('express-session');

test('verified Google identity reaches a clean dashboard with a local server-side session', async t => {
    if (process.env.NODE_ENV === 'production') throw new Error('Test fixture cannot run in production');
    const app = express();
    const server = app.listen(0, '127.0.0.1');
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    await once(server, 'listening');
    const host = '127.0.0.1:' + server.address().port;
    const origin = 'http://' + host;
    const name = 'jc.google.test';
    app.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        res.set('Referrer-Policy', 'no-referrer');
        if (req.socket.remoteAddress !== '127.0.0.1' || req.get('host') !== host ||
            ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto'].some(h => req.get(h) !== undefined)) {
            return res.sendStatus(403);
        }
        next();
    });
    app.use(session({
        name, secret: randomBytes(32).toString('hex'), resave: false, saveUninitialized: false,
        store: new session.MemoryStore(), cookie: { httpOnly: true, sameSite: 'lax', maxAge: 60_000 }
    }));
    app.get('/fixture/start', (req, res) => {
        req.session.pending = true;
        req.session.save(err => err ? res.sendStatus(500) : res.sendStatus(204));
    });
    // Substitute only the already-verified provider identity; no provider, code exchange, or OAuth state tested.
    app.get('/fixture/provider-return', (req, res) => {
        if (!req.session.pending) return res.sendStatus(401);
        req.session.regenerate(err => {
            if (err) return res.sendStatus(500);
            req.session.owner = 'synthetic-google-subject';
            req.session.save(err => err ? res.sendStatus(500) : res.redirect(303, '/dashboard'));
        });
    });
    app.get('/dashboard', (req, res) => {
        if (!req.session.owner) return res.sendStatus(401);
        res.json({ owner: req.session.owner });
    });
    const get = (path, cookie) => fetch(origin + path, {
        headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual', signal: AbortSignal.timeout(5000)
    });
    const start = await get('/fixture/start');
    assert.equal(start.status, 204);
    const before = start.headers.get('set-cookie').split(';', 1)[0];
    const response = await get('/fixture/provider-return', before);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/dashboard');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    const set = response.headers.get('set-cookie');
    assert.match(set, /; HttpOnly(?:;|$)/i);
    assert.match(set, /; SameSite=Lax(?:;|$)/i);
    assert.doesNotMatch(set, /; Domain=/i);
    assert.ok(!set.includes('synthetic-google-subject'));
    const active = set.split(';', 1)[0];
    assert.ok(active !== before, 'session rotates on sign-in');
    assert.equal((await get('/dashboard', before)).status, 401);
    assert.equal((await get('/dashboard')).status, 401);
    assert.deepEqual(await (await get('/dashboard', active)).json(), { owner: 'synthetic-google-subject' });
});
