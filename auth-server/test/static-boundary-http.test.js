'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

test('serves only the public client directory in both auth modes', async t => {
    const entry = path.join(__dirname, '../server.js');
    const fromEntry = createRequire(entry);
    const actualExpress = fromEntry('express');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jobcluster-static-contract-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const directory of ['auth-server', 'private-fixtures', 'client/src/pages/dashboard']) {
        fs.mkdirSync(path.join(root, directory), { recursive: true });
    }
    fs.writeFileSync(path.join(root, 'private-fixtures/sample.txt'), 'Not public');
    fs.writeFileSync(path.join(root, 'client/src/pages/dashboard/index.html'), 'Public test dashboard');
    for (const emailStage of [false, true]) {
        await t.test(emailStage ? 'email stage' : 'ordinary auth', async () => {
            let server;
            const express = Object.assign(() => {
                const app = actualExpress();
                const listen = app.listen.bind(app);
                app.listen = (_port, ...args) => (server = listen(0, '127.0.0.1', args.at(-1)));
                return app;
            }, actualExpress);
            const noop = () => {};
            const dependencies = {
                express, dotenv: { config: noop },
                passport: { initialize: () => (_req, _res, next) => next(),
                    session: () => (_req, _res, next) => next(),
                    serializeUser: noop, deserializeUser: noop, use: noop,
                    authenticate: () => (_req, _res, next) => next() },
                'passport-google-oauth20': { Strategy: class {} },
                './utils/tokens': { generateToken: noop },
                './routes/email-stage': { enabled: () => emailStage, mountEmailStage: (_app, _express, options) => {
                    assert.equal(options.servedRoot, root);
                } }
            };
            const env = {
                PORT: '0', CLIENT_URL: 'https://client.example.test', GOOGLE_CLIENT_ID: 'fixture',
                GOOGLE_CLIENT_SECRET: 'fixture', SESSION_SECRET: 'synthetic-local-session-secret',
                GOOGLE_CALLBACK_URL: 'https://auth.example.test/auth/google/callback'
            };
            vm.runInNewContext(fs.readFileSync(entry, 'utf8'), {
                require: name => Object.hasOwn(dependencies, name) ? dependencies[name] : fromEntry(name),
                __dirname: path.join(root, 'auth-server'), process: { env },
                console: { info: noop, error: noop, warn: noop }
            });
            try {
                await once(server, 'listening');
                const base = 'http://127.0.0.1:' + server.address().port;
                const prefix = emailStage ? '' : '/client';
                const publicPage = await fetch(base + prefix + '/src/pages/dashboard/index.html');
                assert.equal(publicPage.status, 200);
                assert.equal(await publicPage.text(), 'Public test dashboard');
                if (emailStage) assert.equal(await (await fetch(base + '/dashboard')).text(), 'Public test dashboard');
                const health = await fetch(base + '/health');
                assert.equal(health.status, 200);
                assert.equal((await health.json()).status, 'ok');
                const privateProbe = await fetch(base + '/private-fixtures/sample.txt');
                assert.equal(privateProbe.status, 404);
            } finally {
                if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
            }
        });
    }
});
