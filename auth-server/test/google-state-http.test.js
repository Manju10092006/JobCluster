'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

test('Google OAuth start and callback use session-bound state', async () => {
    const entry = path.join(__dirname, '../server.js');
    const fromEntry = createRequire(entry);
    const realExpress = fromEntry('express');
    const { Passport } = fromEntry('passport');
    const RealStrategy = fromEntry('passport-google-oauth20').Strategy;
    let server;
    let exchanges = 0;
    let redirects = 0;
    const passport = new Passport();
    const express = Object.assign(() => {
        const app = realExpress();
        const listen = app.listen.bind(app);
        app.listen = (_port, ready) => (server = listen(0, '127.0.0.1', ready));
        return app;
    }, realExpress);
    // The actual Passport strategy handles authorization and callback state.
    // Only the provider's token exchange and user-info response are simulated.
    class FixtureStrategy extends RealStrategy {
        constructor(options, verify) {
            super(options, verify);
            this._oauth2.getOAuthAccessToken = (_code, _params, done) => {
                exchanges++;
                done(null, 'synthetic-provider-token', undefined, {});
            };
            this.userProfile = (_token, done) => done(null, {
                id: 'fixture-id', emails: [{ value: 'person@example.test' }],
                displayName: 'Fixture Person', name: { givenName: 'Fixture', familyName: 'Person' },
                photos: [{ value: 'https://example.test/avatar' }]
            });
        }
    }
    const dependencies = {
        express, passport, dotenv: { config() {} },
        'passport-google-oauth20': { Strategy: FixtureStrategy },
        './routes/email-stage': { enabled: () => false, mountEmailStage() {} },
        './utils/tokens': { generateToken: () => { redirects++; return 'synthetic-app-token'; } }
    };
    const env = {
        PORT: '0',
        GOOGLE_CLIENT_ID: 'synthetic-client-id',
        GOOGLE_CLIENT_SECRET: 'synthetic-client-secret',
        GOOGLE_CALLBACK_URL: 'https://backend.example.test/auth/google/callback',
        CLIENT_URL: 'https://frontend.example.test',
        SESSION_SECRET: 'fixture-only-session-key-longer-than-32-characters'
    };
    vm.runInNewContext(fs.readFileSync(entry, 'utf8'), {
        require: name => Object.hasOwn(dependencies, name) ? dependencies[name] : fromEntry(name),
        process: { env }, console: { info() {}, error() {}, warn() {} },
        __dirname: path.dirname(entry)
    });

    try {
        await once(server, 'listening');
        const base = 'http://127.0.0.1:' + server.address().port;
        async function begin() {
            const response = await fetch(base + '/auth/google', { redirect: 'manual' });
            assert.equal(response.status, 302);
            const url = new URL(response.headers.get('location'));
            assert.equal(url.origin, 'https://accounts.google.com');
            const state = url.searchParams.get('state');
            assert.ok(state, 'The provider redirect must be bound to a browser session.');
            const cookie = response.headers.get('set-cookie');
            assert.match(cookie, /HttpOnly/i);
            assert.match(cookie, /SameSite=Lax/i);
            return { state, cookie: cookie.split(';')[0] };
        }
        async function finish(state, cookie) {
            const query = new URLSearchParams({ code: 'synthetic-authorization-code' });
            if (state !== undefined) query.set('state', state);
            const response = await fetch(base + '/auth/google/callback?' + query, {
                redirect: 'manual', headers: cookie ? { Cookie: cookie } : {}
            });
            assert.equal(response.status, 302);
            return response.headers.get('location');
        }
        const a = await begin();
        const b = await begin();
        assert.notEqual(a.state, b.state);
        assert.equal(await finish(undefined, a.cookie), '/auth/google/failure');
        assert.equal(await finish(a.state, b.cookie), '/auth/google/failure');
        assert.equal(await finish(a.state), '/auth/google/failure');
        assert.equal(exchanges, 0, 'Rejected callbacks must not reach token exchange.');
        assert.equal(redirects, 0);
        const fresh = await begin();
        const returned = new URL(await finish(fresh.state, fresh.cookie));
        assert.equal(returned.origin, env.CLIENT_URL);
        assert.equal(returned.pathname, '/dashboard');
        assert.equal(exchanges, 1);
        assert.equal(redirects, 1);
        assert.equal(await finish(fresh.state, fresh.cookie), '/auth/google/failure');
        assert.equal(exchanges, 1);
    } finally {
        if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});
