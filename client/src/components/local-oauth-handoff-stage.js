/* Private loopback stage helper, deliberately not loaded by production pages. */
(function (root) {
    'use strict';
    const STORAGE_KEY = 'jc.oauth.handoff.stage.v1';
    const CODE = /^[A-Za-z0-9_-]{43}$/;
    const MAX_AGE = 5 * 60_000;
    const MAX_REPLY = 12 * 1024;
    const WIRE_PATH = '/auth/google/handoff';

    function localOrigin(value) {
        const url = new URL(value);
        if (typeof value !== 'string' || url.origin !== value ||
            url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
            !url.port || url.username || url.password) throw new Error('stage_configuration');
        return url;
    }
    function base64url(win, bytes) {
        return win.btoa(String.fromCharCode(...bytes))
            .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    }
    function setup(win, { enabled, authOrigin }) {
        if (enabled !== true) throw new Error('stage_disabled');
        const client = localOrigin(win.location.origin);
        const auth = localOrigin(authOrigin);
        return { client, auth };
    }
    async function start(win, config) {
        try {
            const { auth } = setup(win, config);
            const verifier = base64url(win, win.crypto.getRandomValues(new Uint8Array(32)));
            const digest = await win.crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
            const challenge = base64url(win, new Uint8Array(digest));
            win.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ verifier, createdAt: Date.now() }));
            const url = new URL('/auth/google', auth.origin);
            url.searchParams.set('challenge', challenge);
            win.location.assign(url.href);
            return { status: 'started' };
        } catch {
            return { status: 'rejected' };
        }
    }
    async function boundedReply(response) {
        if (!response.ok || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || ''))
            throw new Error('bad_reply');
        const length = response.headers.get('content-length');
        if (length && (!/^\d+$/.test(length) || Number(length) > MAX_REPLY))
            throw new Error('bad_reply');
        if (!response.body) throw new Error('bad_reply');
        const reader = response.body.getReader();
        let received = 0;
        const chunks = [];
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                received += value.byteLength;
                if (received > MAX_REPLY) throw new Error('bad_reply');
                chunks.push(value);
            }
        } catch {
            try { await reader.cancel(); } catch {}
            throw new Error('bad_reply');
        } finally {
            reader.releaseLock();
        }
        const bytes = new Uint8Array(received);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    }
    async function finish(win, config) {
        try {
            const { auth } = setup(win, config);
            const url = new URL(win.location.href);
            if (!url.hash.startsWith('#jc_handoff')) return { status: 'absent' };
            const fragment = url.hash;
            // Before network calls or storage reads, strip the fragment from
            // browser history. If scrub fails, no exchange/mint.
            win.history.replaceState(win.history.state, '', url.pathname);
            const stored = win.sessionStorage.getItem(STORAGE_KEY);
            win.sessionStorage.removeItem(STORAGE_KEY); // one attempt, no silent replay
            const match = /^#jc_handoff=([A-Za-z0-9_-]{43})$/.exec(fragment);
            if (url.pathname !== '/dashboard' || url.search || !match || !stored || stored.length > 256) return { status: 'rejected' };
            const pending = JSON.parse(stored);
            if (!pending || typeof pending.verifier !== 'string' || !CODE.test(pending.verifier) ||
                !Number.isFinite(pending.createdAt) || Date.now() < pending.createdAt ||
                Date.now() - pending.createdAt > MAX_AGE) return { status: 'rejected' };
            // A future trusted caller may choose an HttpOnly/session architecture.
            // This experiment returns the token in memory only; never persist it.
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 5000);
            try {
                const response = await win.fetch(new URL(WIRE_PATH, auth.origin).href, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ code: match[1], verifier: pending.verifier }),
                    credentials: 'omit',
                    cache: 'no-store',
                    redirect: 'error',
                    referrerPolicy: 'no-referrer',
                    signal: controller.signal,
                });
                const reply = await boundedReply(response);
                if (!reply || Object.keys(reply).length !== 1 || typeof reply.token !== 'string' ||
                    reply.token.length > 8192 ||
                    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(reply.token))
                    return { status: 'rejected' };
                return { status: 'accepted', token: reply.token };
            } finally {
                clearTimeout(timer);
            }
        } catch {
            return { status: 'rejected' };
        }
    }
    const api = { start, finish, STORAGE_KEY };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.JobClusterLocalOAuthHandoff = api;
})(typeof window === 'object' ? window : globalThis);
