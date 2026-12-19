'use strict';

// Synthetic integration test only. Never import from a hosted entry point.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, readdir, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const { mountEmailStage } = require('../../auth-server/routes/email-stage');
const { createResumeReviewRouter } = require('../routes/resumeReviewRoutes');

const cookieName = 'jc_test_review_session';
const lifetime = 5 * 60 * 1000;

function cookieFrom(req) {
    const prefix = cookieName + '=';
    const matches = (req.get('cookie') || '').split(';').map(value => value.trim())
        .filter(value => value.startsWith(prefix));
    const value = matches.length === 1 ? matches[0].slice(prefix.length) : '';
    return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

async function runEmailReviewSession(model, browserCheck) {
    if (process.env.NODE_ENV === 'production') throw new Error('Synthetic session fixture cannot run in production');
    const outbox = await mkdtemp(join(tmpdir(), 'jobcluster-email-review-'));
    const app = express();
    app.disable('x-powered-by');
    const http = app.listen(0, '127.0.0.1');
    const sessions = new Map();
    const key = randomBytes(32).toString('hex');
    try {
        await once(http, 'listening');
        const { address, port } = http.address();
        assert.equal(address, '127.0.0.1');
        const host = address + ':' + port;
        const origin = 'http://' + host;
        const forwarded = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto'];
        const cookieOptions = { httpOnly: true, sameSite: 'strict', path: '/' };
        const sendDenied = res => res.status(401).json({ error: 'Sign-in required' });

        app.use((req, res, next) => {
            res.set('Cache-Control', 'no-store');
            if (req.socket.remoteAddress !== address || req.get('host') !== host ||
                forwarded.some(name => req.get(name) !== undefined) ||
                (req.get('origin') !== undefined && req.get('origin') !== origin) ||
                (req.method !== 'GET' && req.get('origin') !== origin)) {
                return res.sendStatus(403);
            }
            next();
        });

        // Only the browser fixture consumes the stage bearer before responding.
        // The original HTTP contract remains available in the separate HTTP test.
        app.post('/auth/email/finish', (req, res, next) => {
            const json = res.json.bind(res);
            res.json = body => {
                if (res.statusCode === 200 && typeof body?.token === 'string') {
                    const identity = stage.verifyStageToken(body.token, req);
                    if (!identity) return res.sendStatus(503);
                    const now = Date.now();
                    for (const [id, session] of sessions) if (session.expires <= now) sessions.delete(id);
                    sessions.delete(cookieFrom(req));
                    const id = randomBytes(32).toString('base64url');
                    sessions.set(id, { ownerId: identity.id, expires: now + lifetime });
                    res.cookie(cookieName, id, { ...cookieOptions, maxAge: lifetime });
                    if (browserCheck) return json({ session: true });
                }
                return json(body);
            };
            next();
        });
        const stage = mountEmailStage(app, express, {
            env: {
                NODE_ENV: 'email-loopback', PORT: String(port), CLIENT_URL: origin,
                JOBCLUSTER_EMAIL_STAGE: 'true', JOBCLUSTER_EMAIL_STAGE_DIR: outbox,
                JOBCLUSTER_EMAIL_STAGE_KEY: randomBytes(32).toString('hex')
            },
            servedRoot: resolve(__dirname, '../..')
        });
        function current(req) {
            const id = cookieFrom(req);
            const session = sessions.get(id);
            if (session?.expires > Date.now()) return session;
            sessions.delete(id);
            return null;
        }

        app.get('/test/review-session', (req, res) => {
            const session = current(req);
            return session ? res.json({ id: session.ownerId }) : sendDenied(res);
        });
        app.post('/test/review-session/signout', (req, res) => {
            const session = current(req);
            if (browserCheck && (!session || req.get('x-jobcluster-test-owner') !== session.ownerId)) {
                return sendDenied(res);
            }
            sessions.delete(cookieFrom(req));
            res.clearCookie(cookieName, cookieOptions);
            res.status(204).end();
        });
        app.use('/api/resume/review', (req, res, next) => {
            const session = current(req);
            if (!session || req.get('authorization') !== undefined ||
                (browserCheck && req.get('x-jobcluster-test-owner') !== session.ownerId)) return sendDenied(res);
            // Only this test gateway reaches this real router with its own fresh
            // credential. Neither the stage key nor any hosted key is accepted.
            req.headers.authorization = 'Bearer ' + jwt.sign({ id: session.ownerId }, key, {
                algorithm: 'HS256', expiresIn: '30s'
            });
            next();
        }, createResumeReviewRouter({ model, jwtSecret: key }));

        if (browserCheck) {
            const browserPath = '/local-review/email-stage';
            const client = resolve(__dirname, '../../client/src');
            const staticOptions = { index: false, redirect: false };
            const browserHeaders = (_req, res, next) => {
                res.set('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'");
                next();
            };
            app.use('/src', browserHeaders, express.static(client, staticOptions));
            app.use(browserPath + '/client/src', browserHeaders, express.static(client, staticOptions));
            // The dashboard is the existing real HTML; only its explicit local stage path differs.
            await browserCheck({ origin, outbox, browserPath });
            return;
        }

        async function call(path, { method = 'GET', cookie, headers, body, expected = 200 } = {}) {
            const response = await fetch(origin + path, {
                method, redirect: 'error', signal: AbortSignal.timeout(5000),
                headers: { ...(method !== 'GET' ? { origin } : {}), ...(cookie ? { cookie } : {}), ...headers },
                body
            });
            assert.equal(response.status, expected, path);
            assert.equal(response.headers.get('cache-control'), 'no-store');
            return response;
        }
        const json = body => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        async function signIn(email, mode, previous) {
            await call('/auth/email/start', { method: 'POST', ...json({ email, mode }), expected: 202 });
            const files = (await readdir(outbox)).filter(name => name.startsWith('outbox-'));
            assert.equal(files.length, 1);
            const message = JSON.parse(await readFile(join(outbox, files[0]), 'utf8'));
            assert.equal(message.email, email);
            const assertion = { email, mode, code: message.code };
            const response = await call('/auth/email/finish', { method: 'POST', cookie: previous, ...json(assertion) });
            const setCookie = response.headers.get('set-cookie');
            assert.match(setCookie, /; HttpOnly(?:;|$)/i);
            assert.match(setCookie, /; SameSite=Strict(?:;|$)/i);
            assert.match(setCookie, /; Path=\/(?:;|$)/i);
            assert.match(setCookie, /; Max-Age=300(?:;|$)/i);
            assert.doesNotMatch(setCookie, /; Domain=/i);
            const cookie = setCookie.split(';', 1)[0];
            const { token } = await response.json();
            assert.ok(token);
            await call('/auth/email/finish', { method: 'POST', ...json(assertion), expected: 401 });
            const { id } = await (await call('/test/review-session', { cookie })).json();
            assert.match(id, /^email-/);
            return { cookie, id, token };
        }
        const review = (suffix, opts) => call('/api/resume/review' + suffix, opts);
        const history = async cookie => (await (await review('/history', { cookie })).json()).results;
        const sample = new FormData();
        sample.set('resume', new Blob([
            'Synthetic Applicant. Skills: Python and PostgreSQL. Projects: a controlled test fixture.'
        ], { type: 'text/plain' }), 'synthetic-email-flow.txt');

        assert.deepEqual(await (await call('/auth/email/status')).json(), { enabled: true });
        await review('/history', { expected: 401 });
        const signup = await signIn('applicant@example.test', 'signup');
        const first = await signIn('applicant@example.test', 'signin', signup.cookie);
        assert.equal(first.id, signup.id);
        assert.ok(first.cookie !== signup.cookie);
        await review('/history', { cookie: signup.cookie, expected: 401 });
        await review('/history', { headers: { authorization: 'Bearer ' + first.token }, expected: 401 });
        assert.deepEqual(await history(first.cookie), []);

        const scanned = await review('/scan', { method: 'POST', cookie: first.cookie, body: sample, expected: 201 });
        const { result, receipt } = await scanned.json();
        assert.deepEqual(Object.keys(result).sort(), ['analysisScore', 'skills']);
        assert.ok(result.skills.includes('Python'));
        assert.deepEqual(await history(first.cookie), []);
        const saveOptions = { method: 'POST', ...json({ receipt }) };
        await review('/save', { ...saveOptions, cookie: first.cookie,
            headers: { ...saveOptions.headers, origin: 'http://different.example.test' }, expected: 403 });
        await review('/save', { ...saveOptions, cookie: first.cookie,
            headers: { ...saveOptions.headers, 'x-forwarded-proto': 'https' }, expected: 403 });
        const stranger = await signIn('stranger@example.test', 'signup');
        assert.notEqual(stranger.id, first.id);
        await review('/save', { ...saveOptions, cookie: stranger.cookie, expected: 404 });
        assert.deepEqual(await history(stranger.cookie), []);
        await review('/save', { ...saveOptions, cookie: first.cookie });

        const reloaded = await history(first.cookie);
        assert.equal(reloaded.length, 1);
        assert.deepEqual(Object.keys(reloaded[0]).sort(), ['analysisScore', 'reviewId', 'savedAt', 'skills']);
        assert.equal(reloaded[0].analysisScore, result.analysisScore);
        assert.deepEqual(reloaded[0].skills, result.skills);
        assert.deepEqual(await history(stranger.cookie), []);
        await review('/history/' + reloaded[0].reviewId, { method: 'DELETE', cookie: stranger.cookie, expected: 404 });
        const logout = await call('/test/review-session/signout', { method: 'POST', cookie: first.cookie, expected: 204 });
        assert.match(logout.headers.get('set-cookie'), /^jc_test_review_session=;/);
        await review('/history', { cookie: first.cookie, expected: 401 });
        await review('/save', { ...saveOptions, cookie: first.cookie, expected: 401 });
        assert.deepEqual(await history(stranger.cookie), []);
        assert.equal(await model.countDocuments({ ownerId: first.id, savedAt: { $type: 'date' } }), 1);
        console.log('PASS: real synthetic email sign-up/sign-in → cookie → TXT → explicit Save/readback; isolation, rotation and revocation');
    } finally {
        sessions.clear();
        http.closeAllConnections();
        if (http.listening) await new Promise(resolve => http.close(resolve));
        await rm(outbox, { recursive: true, force: true });
    }
}

module.exports = { runEmailReviewSession };
