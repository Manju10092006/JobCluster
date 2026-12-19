'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runReviewLoad, summarize } = require('./resume-review-local-load.cjs');

test('summarizes nearest-rank timings and counts bounded error categories', () => {
    const samples = [9, 2, 3, 1, 4].map(ms => ({ ms }));
    samples[0].error = 'timeout';
    assert.deepEqual(summarize(samples), {
        requests: 5, failures: 1, errors: { timeout: 1 }, p50_ms: 3, p95_ms: 9, max_ms: 9
    });
    assert.deepEqual(summarize([]), {
        requests: 0, failures: 0, errors: {}, p50_ms: null, p95_ms: null, max_ms: null
    });
});

test('refuses anything except its own numeric IPv4 loopback listener', async () => {
    for (const info of [{ address: '0.0.0.0', port: 5000 }, { address: '127.0.0.1', port: '5000' },
        { address: '127.0.0.1', port: 0 }]) {
        await assert.rejects(runReviewLoad(info, 'not-used'), assert.AssertionError);
    }
});
