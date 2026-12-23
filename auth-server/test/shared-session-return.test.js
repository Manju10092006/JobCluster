'use strict';

const { once } = require('node:events');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const session = require('express-session');
const { FixtureSessionStore } = require('./fixture-session-store');

test('post-provider cookie survives another instance and restart; logout and expiry stay revoked', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-session-fixture-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const filename = path.join(dir, 'sessions.sqlite');
    const secret = randomBytes(32).toString('hex');
    let now = Date.now();
    const instances = [];
    async function start() {
        const store = new FixtureSessionStore(filename, { now: () => now });
        const app = express();
        const server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const host = '127.0.0.1:' + server.address().port;
        const instance = { store, server, closed: false };
        instances.push(instance);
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
            name: 'jc.google.test', secret, resave: false, saveUninitialized: false,
            store, cookie: { httpOnly: true, sameSite: 'lax', maxAge: 60_000 }
        }));
        app.get('/fixture/start', (req, res) => {
            req.session.pending = true;
            req.session.save(err => err ? res.sendStatus(500) : res.sendStatus(204));
        });
        app.get('/fixture/provider-return', (req, res) => {
            if (!req.session.pending) return res.sendStatus(401);
            req.session.regenerate(err => {
                if (err) return res.sendStatus(500);
                req.session.owner = 'synthetic-google-subject';
                req.session.save(err => err ? res.sendStatus(500) : res.redirect(303, '/dashboard'));
            });
        });
        app.get('/dashboard', (req, res) => req.session.owner ?
            res.json({ owner: req.session.owner }) : res.sendStatus(401));
        app.post('/fixture/logout', (req, res) => {
            req.session.destroy(err => err ? res.sendStatus(500) : res.sendStatus(204));
        });
        instance.request = (route, cookie, method = 'GET') => fetch('http://' + host + route, {
            method, headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual',
            signal: AbortSignal.timeout(5000)
        });
        return instance;
    }
    async function close(instance) {
        if (instance.closed) return;
        instance.closed = true;
        instance.server.closeAllConnections();
        await new Promise(resolve => instance.server.close(resolve));
        instance.store.close();
    }
    try {
        const first = await start();
        const second = await start();
        const initial = await first.request('/fixture/start');
        assert.equal(initial.status, 204);
        const pending = initial.headers.get('set-cookie').split(';', 1)[0];
        const returned = await second.request('/fixture/provider-return', pending);
        assert.equal(returned.status, 303);
        assert.equal(returned.headers.get('location'), '/dashboard');
        const cookie = returned.headers.get('set-cookie');
        assert.match(cookie, /; HttpOnly(?:;|$)/i);
        assert.match(cookie, /; SameSite=Lax(?:;|$)/i);
        assert.doesNotMatch(cookie, /; Domain=/i);
        const active = cookie.split(';', 1)[0];
        assert.notEqual(pending, active);
        assert.equal((await first.request('/dashboard', pending)).status, 401);
        assert.deepEqual(await (await first.request('/dashboard', active)).json(),
            { owner: 'synthetic-google-subject' });
        await close(first);
        await close(second);
        const restarted = await start();
        const peer = await start();
        assert.equal((await restarted.request('/dashboard', active)).status, 200);
        assert.equal((await peer.request('/fixture/logout', active, 'POST')).status, 204);
        assert.equal((await restarted.request('/dashboard', active)).status, 401);
        const next = (await restarted.request('/fixture/start')).headers.get('set-cookie').split(';', 1)[0];
        const again = (await peer.request('/fixture/provider-return', next)).headers.get('set-cookie').split(';', 1)[0];
        now += 60_001;
        assert.equal((await restarted.request('/dashboard', again)).status, 401);
    } finally {
        for (const instance of instances) await close(instance);
    }
});

test('revoked or expired fixture SID cannot be recreated by a delayed save', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-session-fixture-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let now = 1000;
    const filename = path.join(dir, 'sessions.sqlite');
    const a = new FixtureSessionStore(filename, { ttlMs: 100, now: () => now });
    const b = new FixtureSessionStore(filename, { ttlMs: 100, now: () => now });
    const invoke = (store, method, ...args) => new Promise((resolve, reject) =>
        store[method](...args, (err, value) => err ? reject(err) : resolve(value)));
    try {
        const value = { owner: 'synthetic-google-subject', cookie: {} };
        await invoke(a, 'set', 'synthetic-revoked', value);
        assert.deepEqual(await invoke(b, 'get', 'synthetic-revoked'), value);
        await invoke(b, 'destroy', 'synthetic-revoked');
        await invoke(a, 'set', 'synthetic-revoked', value);
        assert.equal(await invoke(b, 'get', 'synthetic-revoked'), null);
        await invoke(a, 'set', 'synthetic-expired', value);
        now += 101;
        await invoke(a, 'set', 'synthetic-expired', value);
        await invoke(b, 'touch', 'synthetic-expired', value);
        assert.equal(await invoke(b, 'get', 'synthetic-expired'), null);
        await invoke(a, 'set', 'synthetic-fresh', value);
        assert.deepEqual(await invoke(b, 'get', 'synthetic-fresh'), value);
    } finally { a.close(); b.close(); }
});
