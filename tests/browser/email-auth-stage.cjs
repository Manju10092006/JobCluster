// Node 24 / POSIX. Install auth-server dependencies before running.
'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, readFile, readdir, rm } = require('node:fs/promises');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { join } = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');

(async () => {
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const origin = 'http://127.0.0.1:' + port;
    const dir = await mkdtemp(join(tmpdir(), 'jobcluster-email-browser-'));
    let child;
    let browser;
    try {
        child = spawn(process.execPath, [join(__dirname, '../../auth-server/server.js')], {
            env: {
                NODE_ENV: 'email-loopback', PORT: String(port), CLIENT_URL: origin,
                JOBCLUSTER_EMAIL_STAGE: 'true', JOBCLUSTER_EMAIL_STAGE_DIR: dir,
                JOBCLUSTER_EMAIL_STAGE_KEY: randomBytes(32).toString('hex'),
                JWT_SECRET: randomBytes(32).toString('hex'), SESSION_SECRET: randomBytes(32).toString('hex'),
                GOOGLE_CLIENT_ID: 'offline-test', GOOGLE_CLIENT_SECRET: 'offline-test',
                GOOGLE_CALLBACK_URL: origin + '/auth/google/callback'
            },
            stdio: ['ignore', 'ignore', 'inherit']
        });
        await new Promise((resolve, reject) => {
            const deadline = Date.now() + 8000;
            async function ready() {
                if (child.exitCode !== null || Date.now() > deadline) return reject(new Error('Stage startup failed'));
                try {
                    const r = await fetch(origin + '/auth/email/status', { signal: AbortSignal.timeout(500) });
                    if (r.ok && (await r.json()).enabled === true) return resolve();
                } catch { /* wait for the child */ }
                setTimeout(ready, 35);
            }
            ready();
        });
        browser = await chromium.launch({ headless: true });
        const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        page.setDefaultTimeout(10000);
        await page.route('**/*', route => route.request().url().startsWith(origin + '/') && route.request().resourceType() !== 'media' ? route.continue() : route.abort());
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        const email = 'browser@example.test';
        let identity;
        for (const [intent, label, success] of [
            ['signup', 'Sign up with Google', 'Your email account was verified in this test environment.'],
            ['signin', 'Sign in with Google', 'You signed in with email in this test environment.']
        ]) {
            const url = origin + '/src/pages/' + intent + '.html';
            await page.goto(url, {waitUntil: 'domcontentloaded'});
            const google = page.locator('.social-btn.google');
            assert.equal((await google.innerText()).trim(), label);
            assert.equal(await google.getAttribute('href'), 'https://jobcluster-2.onrender.com/auth/google');

            await page.getByLabel('Email address').fill(email);
            const started = page.waitForResponse(r => r.url() === origin + '/auth/email/start');
            await page.getByRole('button', { name: 'Send email code' }).press('Enter');
            assert.equal((await started).status(), 202);
            const outbox = (await readdir(dir)).filter(name => name.startsWith('outbox-'));
            assert.equal(outbox.length, 1);
            const message = JSON.parse(await readFile(join(dir, outbox[0]), 'utf8'));
            await page.getByLabel('Email verification code').fill(message.code);

            const authorized = page.waitForResponse(r => r.url() === origin + '/auth/me');
            await page.getByRole('button', { name: intent === 'signup' ? 'Verify and create account' : 'Verify and sign in' }).press('Enter');
            const res = await authorized;
            assert.equal(res.status(), 200);
            const db = new DatabaseSync(join(dir, 'accounts.sqlite'), { readOnly: true });
            const accounts = db.prepare('SELECT id FROM account').all();
            db.close();
            assert.equal(accounts.length, 1);
            const { id } = accounts[0];
            assert.match(id, /^email-/);
            if (identity) assert.equal(id, identity);
            identity = id;
            await page.getByText(success, { exact: true }).waitFor();
            assert.equal(page.url(), url);
            assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
        }
        assert.deepEqual(errors, []);
        console.log('PASS: actual sign-up then sign-in, same isolated email account, Google unchanged, no browser token persistence');
    } finally {
        await browser?.close();
        if (child?.exitCode === null && child.signalCode === null) {
            const stopped = once(child, 'exit');
            child.kill();
            await stopped;
        }
        await rm(dir, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
