'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const net = require('node:net');
const { DatabaseSync } = require('node:sqlite');

test('loopback email ownership: private delivery, single-use verification, persistence, offline restore and production gate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jobcluster-email-test-'));
    let restoredDir;
    let child;
    const close = async () => {
        if (child?.exitCode === null && child?.signalCode === null) {
            const exit = once(child, 'exit');
            child.kill();
            await exit;
        }
    };
    const probe = net.createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const PORT = String(probe.address().port);
    await new Promise(resolve => probe.close(resolve));
    const origin = 'http://127.0.0.1:' + PORT;
    const env = {
        ...process.env, PORT, CLIENT_URL: origin,
        JOBCLUSTER_EMAIL_STAGE: 'true', JOBCLUSTER_EMAIL_STAGE_DIR: dir,
        JOBCLUSTER_EMAIL_STAGE_KEY: randomBytes(32).toString('hex'),
        JWT_SECRET: randomBytes(32).toString('hex'),
        SESSION_SECRET: randomBytes(32).toString('hex'),
        GOOGLE_CLIENT_ID: 'offline-test', GOOGLE_CLIENT_SECRET: 'offline-test',
        GOOGLE_CALLBACK_URL: origin + '/auth/google/callback',
    };
    const start = async (NODE_ENV = 'email-loopback') => {
        child = spawn(process.execPath, [join(__dirname, '../server.js')], { env: { ...env, NODE_ENV }, stdio: 'inherit' });
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline) {
            if (child.exitCode !== null) throw Error('Auth test server failed to start');
            try {
                const ready = await fetch(origin + '/health', { signal: AbortSignal.timeout(600) });
                if (ready.ok) return;
            } catch { /* Wait for the child to bind. */ }
            await new Promise(resolve => setTimeout(resolve, 45));
        }
        throw Error('Auth test server did not become ready');
    };
    const post = (op, body) => fetch(origin + '/auth/email/' + op, { method: 'POST',
        headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const readCode = (mailbox = dir) => {
        const name = readdirSync(mailbox).find(file => file.startsWith('outbox-'));
        assert.ok(name);
        return JSON.parse(readFileSync(join(mailbox, name), 'utf8')).code;
    };
    const challenge = async (email, mode) => {
        const response = await post('start', { email, mode });
        assert.equal(response.status, 202);
        assert.deepEqual(await response.json(), { accepted: true });
    };
    const me = async token => fetch(origin + '/auth/me', { headers: { authorization: 'Bearer ' + token } });
    try {
        await start();
        assert.deepEqual(await (await fetch(origin + '/auth/email/status')).json(), { enabled: true });
        assert.equal((await fetch(origin + '/src/pages/signup.html')).status, 200);
        const email = 'learner@example.test';
        await challenge('not-registered@example.test', 'signin');
        assert.ok(!readdirSync(dir).some(name => name.startsWith('outbox-')));
        await challenge(' Learner@EXAMPLE.TEST ', 'signup');
        const code = readCode();
        const result = await post('finish', { email, mode: 'signup', code });
        const { token } = await result.json();
        assert.equal(result.status, 200);
        const verify = await me(token);
        assert.equal(verify.headers.get('cache-control'), 'no-store');
        const { id } = await verify.json();
        assert.match(id, /^email-/);
        const proxied = await fetch(origin + '/auth/me', {
            headers: { authorization: 'Bearer ' + token, 'x-forwarded-proto': 'https' },
        });
        assert.equal(proxied.status, 401);
        assert.ok(!readdirSync(dir).some(name => name.startsWith('outbox-')));
        assert.equal((await post('finish', { email, mode: 'signup', code })).status, 401);
        await close();
        await start();
        await challenge(email, 'signin');
        const signinCode = readCode();
        const signin = await post('finish', { email, mode: 'signin', code: signinCode });
        assert.equal(signin.status, 200);
        const identity = await (await me((await signin.json()).token)).json();
        assert.equal(identity.id, id);
        await challenge('expiry@example.test', 'signup');
        const expired = readCode();
        const db = new DatabaseSync(join(dir, 'accounts.sqlite'));
        db.exec('UPDATE challenge SET expires = 0');
        db.close();
        assert.equal((await post('finish', { email: 'expiry@example.test', mode: 'signup', code: expired })).status, 401);
        for (let i = 0; i < 3; ++i) await challenge('quota@example.test', 'signup');
        const outboxName = readdirSync(dir).find(name => name.startsWith('outbox-') && readFileSync(join(dir, name), 'utf8').includes('quota@example.test'));
        const before = readFileSync(join(dir, outboxName), 'utf8');
        await challenge('quota@example.test', 'signup');
        assert.equal(readFileSync(join(dir, outboxName), 'utf8'), before);
        await close();

        // Copy only the stopped synthetic database, never the outbox. Pending
        // challenges from a snapshot may be stale; discard them before serving it.
        restoredDir = mkdtempSync(join(tmpdir(), 'jobcluster-email-restore-'));
        const restoredPath = join(restoredDir, 'accounts.sqlite');
        const source = new DatabaseSync(join(dir, 'accounts.sqlite'), { readOnly: true });
        try {
            source.prepare('VACUUM INTO ?').run(restoredPath);
        } finally {
            source.close();
        }
        chmodSync(restoredPath, 0o600);
        const restored = new DatabaseSync(restoredPath);
        try {
            assert.equal(Object.values(restored.prepare('PRAGMA integrity_check').get())[0], 'ok');
            assert.ok(restored.prepare('DELETE FROM challenge').run().changes > 0);
        } finally {
            restored.close();
        }
        env.JOBCLUSTER_EMAIL_STAGE_DIR = restoredDir;
        await start();
        assert.ok(!readdirSync(restoredDir).some(name => name.startsWith('outbox-')));
        for (const [address, staleCode] of [
            [email, code], ['expiry@example.test', expired], ['quota@example.test', JSON.parse(before).code]
        ]) {
            assert.equal((await post('finish', { email: address, mode: 'signup', code: staleCode })).status, 401);
        }
        await challenge(email, 'signin');
        const recovered = await post('finish', { email, mode: 'signin', code: readCode(restoredDir) });
        assert.equal(recovered.status, 200);
        assert.equal((await (await me((await recovered.json()).token)).json()).id, id);
        await close();
        await start('production');
        assert.deepEqual(await (await fetch(origin + '/auth/email/status')).json(), { enabled: false });
        assert.equal((await post('start', { email, mode: 'signin' })).status, 404);
        assert.equal((await me(token)).status, 401);
    } finally {
        await close();
        rmSync(dir, { recursive: true, force: true });
        if (restoredDir) rmSync(restoredDir, { recursive: true, force: true });
    }
});
