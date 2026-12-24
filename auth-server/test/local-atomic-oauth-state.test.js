'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { once } = require('node:events');
const express = require('express');
const session = require('express-session');
const { Passport } = require('passport');
const { Strategy } = require('passport-google-oauth20');
const { LocalAtomicOAuthStateStore } = require('../utils/local-atomic-oauth-state');
const { FixtureSessionStore } = require('./fixture-session-store');

test('state storage shares a local database, enforces expiry and supports restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-state-'));
    const filename = path.join(dir, 'state.sqlite');
    let now = 1000;
    let a = new LocalAtomicOAuthStateStore(filename, { now: () => now, ttlMs: 100 });
    const b = new LocalAtomicOAuthStateStore(filename, { now: () => now, ttlMs: 100 });
    const req = { sessionID: 'synthetic-session-a', session: {} };
    const issue = store => new Promise((resolve, reject) => store.store(req, {}, (err, state) => err ? reject(err) : resolve(state)));
    const verify = (store, request, state) => new Promise((resolve, reject) => store.verify(request, state, {}, (err, accepted) => err ? reject(err) : resolve(accepted)));
    try {
        const state = await issue(a);
        assert.equal(req.session.googleStateStarted, true);
        assert.equal(await verify(b, { sessionID: 'synthetic-session-b', session: { googleStateStarted: true } }, state), false);
        a.close();
        a = new LocalAtomicOAuthStateStore(filename, { now: () => now, ttlMs: 100 });
        assert.equal(await verify(a, req, state), true);
        assert.equal(await verify(b, req, state), false);
        const expired = await issue(a);
        now += 100;
        assert.equal(await verify(b, req, expired), false);
        const newState = await issue(a);
        assert.equal(await verify(b, req, newState), true);
    } finally { a.close(); b.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('real Passport strategy consumes a shared state once across two loopback listeners', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-state-http-'));
    const filename = path.join(dir, 'state.sqlite');
    const sessionFile = path.join(dir, 'sessions.sqlite');
    const listeners = [];
    let exchanges = 0;
    async function start() {
        const stateStore = new LocalAtomicOAuthStateStore(filename);
        const sessionStore = new FixtureSessionStore(sessionFile);
        const app = express();
        const passport = new Passport();
        passport.serializeUser((u, done) => done(null, u.id));
        passport.deserializeUser((id, done) => done(null, { id }));
        const strategy = new Strategy({
            clientID: 'fixture-client', clientSecret: 'fixture-only',
            callbackURL: 'https://example.test/auth/google/callback',
            store: stateStore
        }, (_token, _refresh, profile, done) => done(null, { id: profile.id }));
        strategy._oauth2.getOAuthAccessToken = (_code, _params, done) => {
            exchanges++;
            done(null, 'fixture-token', undefined, {});
        };
        strategy.userProfile = (_token, done) => done(null, { id: 'fixture-subject' });
        passport.use(strategy);
        app.use(session({ secret: 'fixture-secret-not-used-for-real-accounts', resave: false, saveUninitialized: false,
            store: sessionStore, cookie: { httpOnly: true, sameSite: 'lax' } }));
        app.use(passport.initialize());
        app.use(passport.session());
        app.get('/auth/google', passport.authenticate('google', { scope: ['profile'] }));
        app.get('/auth/google/callback', passport.authenticate('google', { failureRedirect: '/failure' }), (_req, res) => res.redirect('/dashboard'));
        const server = app.listen(0, '127.0.0.1');
        listeners.push({server, stateStore, sessionStore});
        await once(server, 'listening');
        return 'http://127.0.0.1:' + server.address().port;
    }
    try {
        const one = await start(), two = await start();
        const begin = await fetch(one + '/auth/google', { redirect: 'manual' });
        assert.equal(begin.status, 302);
        const authorization = new URL(begin.headers.get('location'));
        assert.equal(authorization.origin, 'https://accounts.google.com');
        const state = authorization.searchParams.get('state');
        assert.ok(state);
        const cookie = begin.headers.get('set-cookie').split(';')[0];
        const callback = '/auth/google/callback?' + new URLSearchParams({ state, code: 'fixture-code' });
        const results = await Promise.all([one, two].map(base => fetch(base + callback, { redirect: 'manual', headers: { Cookie: cookie } })));
        assert.deepEqual(results.map(r => r.status), [302, 302]);
        assert.deepEqual(results.map(r => r.headers.get('location')).sort(), ['/dashboard', '/failure']);
        assert.equal(exchanges, 1);
    } finally {
        for (const {server,stateStore,sessionStore} of listeners) {
            await new Promise(resolve => server.close(resolve));
            stateStore.close(); sessionStore.close();
        }
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
