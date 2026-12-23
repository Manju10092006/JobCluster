'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assessCanonicalGoogleTopology } = require('./canonical-google-topology');

const canonicalOrigin = 'https://frontend.example';
const upstreamOrigin = 'https://backend.example';
const authPaths = ['/auth/google', '/auth/google/callback', '/auth/google/failure', '/auth/me', '/auth/logout'];
const explicit = authPaths.map(source => ({ source, destination: upstreamOrigin + source }));
const landing = { source: '/((?!assets|images|videos|fonts|.*\\..*).*)', destination: '/src/pages/index.html' };
const control = '<a href="/auth/google" class="social-btn google">Google</a>';
const config = { outputDirectory: '.', rewrites: [...explicit, landing] };
const cookie = { secure: true, httpOnly: true, sameSite: 'lax', path: '/' };
const store = { get() {}, set() {}, destroy() {} }; // shape only, never durability proof
const fixture = { canonicalOrigin, upstreamOrigin, callbackURL: canonicalOrigin + '/auth/google/callback',
    pages: { signin: control, signup: control }, config, sessionOptions: { cookie, store } };
const check = changes => assessCanonicalGoogleTopology({ ...fixture, ...changes });

test('recognizes only the explicit same-origin topology and cookie/store shape', () => {
    assert.deepEqual(check({}), []);
});
test('auth rewrites must precede broad landing rewrite', () => {
    assert.deepEqual(check({ config: { ...config, rewrites: [landing, ...explicit] } }),
        authPaths.map(path => 'canonical_auth_route_missing:' + path));
    assert.deepEqual(check({ config: { ...config, rewrites: [...explicit.slice(0, -1), landing] } }),
        ['canonical_auth_route_missing:/auth/logout']);
});
test('unmodeled routing and incorrect upstream fail closed', () => {
    assert.deepEqual(check({ config: { ...config, redirects: [] } }), ['unsupported_canonical_rewrite_configuration']);
    assert.deepEqual(check({ config: { ...config, rewrites: [{ source: '/auth/:path*', destination: upstreamOrigin + '/auth/:path*' }] } }),
        ['unsupported_canonical_rewrite_configuration']);
    assert.deepEqual(check({ config: { ...config, rewrites: [...explicit.slice(0, -1), { source: '/auth/logout', destination: 'https://other.example/auth/logout' }] } }),
        ['unsupported_canonical_rewrite_configuration']);
});
test('both Google controls and callback stay on canonical origin', () => {
    const direct = '<a href="https://backend.example/auth/google" class="social-btn google">Google</a>';
    assert.deepEqual(check({ callbackURL: upstreamOrigin + '/auth/google/callback', pages: { signin: direct, signup: direct } }),
        ['provider_callback_not_canonical', 'signin_google_control_not_same_origin', 'signup_google_control_not_same_origin']);
    assert.deepEqual(check({ pages: { signin: control + control, signup: control } }), ['signin_google_control_not_same_origin']);
});
test('requires HTTPS origin and secure host-only cookie plus non-memory store shape', () => {
    assert.ok(check({ canonicalOrigin: 'http://frontend.example' }).includes('canonical_or_upstream_origin_invalid'));
    for (const changed of [{ secure: false }, { httpOnly: false }, { domain: 'frontend.example' }, { sameSite: 'none' }, { path: '/auth' }]) {
        assert.deepEqual(check({ sessionOptions: { cookie: { ...cookie, ...changed }, store } }), ['session_cookie_not_secure_host_only']);
    }
    for (const missing of [undefined, {}, new class MemoryStore { get() {} set() {} destroy() {} }()]) {
        assert.deepEqual(check({ sessionOptions: { cookie, store: missing } }), ['explicit_non_memory_session_store_required']);
    }
});
