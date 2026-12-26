'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const { assessGoogleReturn } = require('./release-route-contract');
const { assessCanonicalGoogleTopology } = require('./canonical-google-topology');

test('entrypoint keeps the OAuth redirect contract without logging sensitive values', async () => {
    const logs = [];
    const routes = {};
    const middleware = [];
    const noop = () => {};
    const app = { use: step => middleware.push(step), get: (url, ...handlers) => {
        routes[url] = handlers.at(-1);
    }, listen: (port, ready) => ready() };
    const express = Object.assign(() => app, { static: noop, json: noop, urlencoded: noop });
    const token = 'synthetic-bearer-sentinel';
    const details = 'synthetic-provider-error-and-authorization-sentinel';
    let cors, sessionOptions, callbackURL;
    const canonicalGate = process.env.JOBCLUSTER_CHECK_CANONICAL_GOOGLE === '1';
    let issue = () => token;
    const env = {
        CLIENT_URL: 'https://frontend.example',
        GOOGLE_CALLBACK_URL: canonicalGate ? 'https://frontend.example/auth/google/callback' :
            'https://backend.example/auth/google/callback?test=synthetic-url-sentinel',
        GOOGLE_CLIENT_SECRET: 'synthetic-provider-secret-sentinel',
        GOOGLE_CLIENT_ID: 'synthetic-provider-id',
        SESSION_SECRET: 'synthetic-session-secret-sentinel',
        PORT: '0',
    };
    const dependencies = {
        express, cors: options => { cors = options; }, path, dotenv: { config: noop },
        'express-session': options => { sessionOptions = options; },
        passport: { initialize: noop, session: noop, serializeUser: noop,
            deserializeUser: noop, use: noop, authenticate: () => noop },
        'passport-google-oauth20': { Strategy: class { constructor(options) { callbackURL = options.callbackURL; } } },
        './routes/email-stage': { enabled: () => false, mountEmailStage: noop },
        './utils/tokens': { generateToken: () => issue() },
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8'), {
        require: name => {
            assert.ok(Object.hasOwn(dependencies, name), name);
            return dependencies[name];
        },
        process: { env },
        console: Object.fromEntries(['log', 'info', 'warn', 'error'].map(level => [
            level, (...args) => logs.push(args.map(String).join(' ')),
        ])),
        __dirname: path.join(__dirname, '..'),
    });
    let target;
    const callback = routes['/auth/google/callback'];
    await callback({ user: { id: 'synthetic-user' } }, { redirect: url => { target = url; } });
    assert.equal(target, 'https://frontend.example/dashboard?token=' + token);
    const failure = { status: code => { assert.equal(code, 500); return failure; }, json: noop };
    issue = () => { throw new Error(details); };
    await callback({ user: {} }, failure);
    middleware.at(-1)(new Error(details), {}, failure, noop);
    cors.origin('https://origin-sentinel.example', error => assert.ok(error));
    const output = logs.join('\n');
    for (const value of [token, details, env.GOOGLE_CLIENT_SECRET, env.SESSION_SECRET,
        'synthetic-url-sentinel', 'origin-sentinel', env.CLIENT_URL]) assert.ok(!output.includes(value));
    assert.match(output, /auth\.google\.callback_redirect/);
    assert.match(output, /auth\.request_failed/);
    if (canonicalGate) {
        const client = path.join(__dirname, '../../client');
        const config = JSON.parse(fs.readFileSync(path.join(client, 'vercel.json'), 'utf8'));
        const pages = Object.fromEntries(['signin', 'signup'].map(page =>
            [page, fs.readFileSync(path.join(client, 'src/pages', page + '.html'), 'utf8')]));
        const blockers = assessCanonicalGoogleTopology({ config, pages,
            canonicalOrigin: env.CLIENT_URL,
            upstreamOrigin: process.env.JOBCLUSTER_EXPECT_AUTH_UPSTREAM_ORIGIN || 'https://backend.example',
            callbackURL, sessionOptions });
        assert.deepEqual(blockers, [], 'Canonical Google topology is not ready. See docs/engineering/hosted-google-return.md.');
    }
    if (process.env.JOBCLUSTER_CHECK_HOSTED_GOOGLE === '1') {
        const client = path.join(__dirname, '../../client');
        const config = JSON.parse(fs.readFileSync(path.join(client, 'vercel.json'), 'utf8'));
        const blockers = assessGoogleReturn(target, config, file => fs.existsSync(path.join(client, file)));
        assert.deepEqual(blockers, [], 'Hosted Google return is not ready. See docs/engineering/hosted-google-return.md.');
    }
});
