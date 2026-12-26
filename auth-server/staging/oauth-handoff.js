'use strict';

// Deliberately NOT mounted by server.js. A future integration must wire
// actual Passport state validation and a shared atomic expiring store.
const { randomBytes, createHash, timingSafeEqual } = require('node:crypto');

const PROTOCOL = 'jobcluster-local-oauth-handoff-v1';
const WIRE_PATH = '/auth/google/handoff';
const CODE = /^[A-Za-z0-9_-]{43}$/;
const SESSION = /^[A-Za-z0-9_-]{16,128}$/;
const LIMIT = 2048;

class HandoffError extends Error {
    constructor(code) { super(code); this.name = 'HandoffError'; }
}

function loopbackOrigin(value) {
    try {
        const url = new URL(value);
        if (typeof value === 'string' && url.origin === value &&
            url.protocol === 'http:' && url.hostname === '127.0.0.1' &&
            url.port && !url.username && !url.password) return url;
    } catch {}
    throw new HandoffError('stage_configuration');
}

function hashVerifier(verifier) {
    return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

function equal(a, b) {
    return typeof a === 'string' && typeof b === 'string' &&
        a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function identity(user) {
    if (!user || typeof user !== 'object' || typeof user.id !== 'string' ||
        !user.id || user.id.length > 256 || typeof user.email !== 'string' ||
        !user.email || user.email.length > 320) throw new HandoffError('callback_identity_invalid');
    // Only bounded fields required by the existing token generator. No provider
    // access tokens, refresh tokens, arbitrary profile/session data or raw request.
    const result = { id: user.id, email: user.email };
    if (typeof user.displayName === 'string' && user.displayName.length <= 256)
        result.displayName = user.displayName;
    if (typeof user.photoURL === 'string' && user.photoURL.length <= 2048)
        result.photoURL = user.photoURL;
    return result;
}

function headers(res, clientOrigin) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Vary', 'Origin');
    if (clientOrigin) res.setHeader('Access-Control-Allow-Origin', clientOrigin);
}

function json(res, status, body) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
}

function allowedAddress(value) {
    return value === '127.0.0.1' || value === '::ffff:127.0.0.1';
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let size = 0, chunks = [], done = false;
        const timer = setTimeout(() => finish(new HandoffError('request_deadline')), 2000);
        function finish(err, value) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            req.off('data', onData); req.off('end', onEnd);
            req.off('error', onError); req.off('aborted', onError);
            if (err) { req.on('error', () => {}); req.pause(); reject(err); }
            else resolve(value);
        }
        function onData(chunk) {
            size += chunk.length;
            if (size > LIMIT) return finish(new HandoffError('body_limit'));
            chunks.push(chunk);
        }
        function onEnd() { finish(null, Buffer.concat(chunks, size)); chunks = []; }
        function onError() { finish(new HandoffError('invalid_request')); }
        req.on('data', onData); req.on('end', onEnd);
        req.on('error', onError); req.on('aborted', onError);
    });
}

// This private protocol permits exactly two literal base64url fields, either
// order; no duplicate keys, escaping, extra data or prototype-bearing input.
function parseBody(raw) {
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(raw); }
    catch { throw new HandoffError('invalid_request'); }
    let match = /^\s*\{\s*"code"\s*:\s*"([A-Za-z0-9_-]{43})"\s*,\s*"verifier"\s*:\s*"([A-Za-z0-9_-]{43})"\s*\}\s*$/.exec(text);
    if (match) return { code: match[1], verifier: match[2] };
    match = /^\s*\{\s*"verifier"\s*:\s*"([A-Za-z0-9_-]{43})"\s*,\s*"code"\s*:\s*"([A-Za-z0-9_-]{43})"\s*\}\s*$/.exec(text);
    if (match) return { verifier: match[1], code: match[2] };
    throw new HandoffError('invalid_request');
}

function createLocalHandoff({
    env = process.env, clientOrigin, authOrigin, mintToken,
    now = Date.now, capacity = 64, stateLifetimeMs = 5 * 60_000, codeLifetimeMs = 45_000,
} = {}) {
    if (env.JOBCLUSTER_LOCAL_HANDOFF_STAGE !== '1' ||
        !['test', 'development'].includes(env.NODE_ENV)) throw new HandoffError('stage_disabled');
    const client = loopbackOrigin(clientOrigin);
    const auth = loopbackOrigin(authOrigin);
    if (typeof mintToken !== 'function' || !Number.isInteger(capacity) || capacity < 1 ||
        capacity > 256 || !Number.isInteger(stateLifetimeMs) || stateLifetimeMs < 1 ||
        stateLifetimeMs > 300_000 || !Number.isInteger(codeLifetimeMs) ||
        codeLifetimeMs < 1 || codeLifetimeMs > 60_000) throw new HandoffError('stage_configuration');

    // In-memory, single-process stage only. No token is stored in either map.
    const pending = new Map();
    const codes = new Map();
    function prune() {
        const time = now();
        for (const [key, entry] of pending) if (entry.expires <= time) pending.delete(key);
        for (const [key, entry] of codes) if (entry.expires <= time) codes.delete(key);
    }
    function localRequest(req) {
        return req.headers.host === auth.host && allowedAddress(req.socket.localAddress) &&
            allowedAddress(req.socket.remoteAddress);
    }
    function begin(sessionId, challenge) {
        prune();
        if (typeof sessionId !== 'string' || !SESSION.test(sessionId) ||
            typeof challenge !== 'string' || !CODE.test(challenge))
            throw new HandoffError('invalid_start');
        if (!pending.has(sessionId) && pending.size >= capacity) throw new HandoffError('stage_busy');
        const state = randomBytes(32).toString('base64url');
        pending.set(sessionId, { state, challenge, expires: now() + stateLifetimeMs });
        return state;
    }
    function finish({ sessionId, state, authenticatedUser, providerStateValidated } = {}) {
        prune();
        // Caller must be the already-authenticated, state-validating callback
        // middleware, never a generic route accepting identity from the browser.
        const entry = pending.get(sessionId);
        if (providerStateValidated !== true || !entry ||
            typeof state !== 'string' || !CODE.test(state) || !equal(entry.state, state))
            throw new HandoffError('callback_state_invalid');
        pending.delete(sessionId);
        if (codes.size >= capacity) throw new HandoffError('stage_busy');
        const user = identity(authenticatedUser);
        const code = randomBytes(32).toString('base64url');
        codes.set(hashVerifier(code), { challenge: entry.challenge, user, expires: now() + codeLifetimeMs,
                          failures: 0 });
        const target = new URL('/dashboard', client.origin);
        target.hash = 'jc_handoff=' + code;
        return target.href;
    }
    function redirectCallback(req, res, validatedCallback) {
        headers(res);
        if (!localRequest(req)) return json(res, 404, { error: 'stage_unavailable' });
        try {
            const target = finish(validatedCallback);
            // No JWT, verifier, provider access token or profile in URL.
            // The fragment code is short lived and proof-bound.
            res.statusCode = 303;
            res.setHeader('Location', target);
            res.end();
        } catch {
            json(res, 400, { error: 'callback_rejected' });
        }
    }
    function redeem(code, verifier) {
        prune();
        if (typeof code !== 'string' || !CODE.test(code) ||
            typeof verifier !== 'string' || !CODE.test(verifier))
            throw new HandoffError('handoff_rejected');
        const codeKey = hashVerifier(code);
        const entry = codes.get(codeKey);
        if (!entry) throw new HandoffError('handoff_rejected');
        if (!equal(entry.challenge, hashVerifier(verifier))) {
            entry.failures += 1;
            if (entry.failures >= 5) codes.delete(codeKey);
            throw new HandoffError('handoff_rejected');
        }
        // Atomic within this single Node process: consume before minting.
        codes.delete(codeKey);
        const token = mintToken(entry.user);
        if (typeof token !== 'string' || token.length > 8192 ||
            !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))
            throw new HandoffError('handoff_rejected');
        return token;
    }
    async function handleExchange(req, res) {
        if (req.url !== WIRE_PATH) return false;
        headers(res);
        if (!localRequest(req)) { json(res, 404, { error: 'stage_unavailable' }); return true; }
        if (req.headers.origin !== client.origin) { json(res, 403, { error: 'origin_rejected' }); return true; }
        headers(res, client.origin);
        if (req.method === 'OPTIONS') {
            if (req.headers['access-control-request-method'] !== 'POST' ||
                (req.headers['access-control-request-headers'] || '').trim().toLowerCase() !== 'content-type') {
                json(res, 403, { error: 'origin_rejected' }); return true;
            }
            res.statusCode = 204;
            res.setHeader('Access-Control-Allow-Methods', 'POST');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
            res.end(); return true;
        }
        if (req.method !== 'POST') {
            res.setHeader('Allow', 'POST, OPTIONS');
            json(res, 405, { error: 'method_not_allowed' }); return true;
        }
        const length = req.headers['content-length'];
        if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '') ||
            req.headers['content-encoding'] ||
            (length !== undefined && (!/^\d+$/.test(length) || Number(length) > LIMIT))) {
            res.setHeader('Connection', 'close');
            json(res, 400, { error: 'invalid_request' }); return true;
        }
        try {
            const { code, verifier } = parseBody(await readBody(req));
            const token = redeem(code, verifier);
            json(res, 200, { token });
        } catch {
            // No raw values/URLs/errors in logs or diagnostic bodies.
            res.setHeader('Connection', 'close');
            json(res, 400, { error: 'handoff_rejected' });
        }
        return true;
    }
    return { begin, redirectCallback, handleExchange, protocol: PROTOCOL };
}

module.exports = { createLocalHandoff, hashVerifier, HandoffError, WIRE_PATH };
