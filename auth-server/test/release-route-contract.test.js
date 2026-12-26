'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assessGoogleReturn } = require('./release-route-contract');
const source = 'https://frontend.example/dashboard';
const dashboard = '/src/pages/dashboard/index.html';
const landing = { source: '/((?!assets|images|videos|fonts|.*\\..*).*)', destination: '/src/pages/index.html' };
const explicit = { source: '/dashboard', destination: dashboard };
const evaluate = (rules, url = source, exists = path => path === dashboard, config = {}) =>
    assessGoogleReturn(url, { outputDirectory: '.', rewrites: rules, ...config }, exists);

test('landing catch-all cannot turn callback into the dashboard', () => {
    assert.deepEqual(evaluate([landing, explicit], source + '?token=synthetic'), [
        'callback_url_contains_client_payload', 'callback_does_not_resolve_to_dashboard',
    ]);
});
test('dashboard route mapping does not make URL credentials ready', () => {
    assert.deepEqual(evaluate([explicit, landing], source + '?token=synthetic'), ['callback_url_contains_client_payload']);
    assert.deepEqual(evaluate([explicit, landing], source + '#token=synthetic'), ['callback_url_contains_client_payload']);
});
test('recognizes a clean callback and existing concrete dashboard path', () => {
    assert.deepEqual(evaluate([explicit, landing]), []);
    assert.deepEqual(evaluate([landing], 'https://frontend.example' + dashboard), []);
    assert.deepEqual(evaluate([explicit], source, () => false), ['dashboard_file_missing']);
});
test('unsupported routing rules fail closed instead of claiming readiness', () => {
    assert.deepEqual(evaluate([{ source: '/:path*', destination: dashboard }]), ['unsupported_rewrite_configuration']);
    assert.deepEqual(evaluate([explicit], source, () => true, { redirects: [] }), ['unsupported_rewrite_configuration']);
});
