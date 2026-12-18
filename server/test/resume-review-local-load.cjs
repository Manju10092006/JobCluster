'use strict';

/** Synthetic-only acceptance ramp. Called only by the disposable Mongo harness. */
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const jwt = require('jsonwebtoken');

const endpoints = ['empty_history', 'scan', 'pending_history', 'save', 'saved_history'];
const vocabulary = ['Python', 'Sql', 'Docker', 'Redis', 'Typescript', 'Fastapi', 'Terraform'];
const stages = [5, 20, 100];

function summarize(samples) {
    const sorted = samples.map(sample => sample.ms).sort((a, b) => a - b);
    const percentile = p => sorted.length ? Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(2)) : null;
    const errors = {};
    for (const sample of samples) {
        if (sample.error) errors[sample.error] = (errors[sample.error] || 0) + 1;
    }
    return { requests: samples.length, failures: Object.values(errors).reduce((a, b) => a + b, 0),
             errors, p50_ms: percentile(.50), p95_ms: percentile(.95), max_ms: percentile(1) };
}

async function runReviewLoad(address, secret) {
    assert.equal(address.address, '127.0.0.1');
    assert.ok(Number.isInteger(address.port) && address.port > 0 && address.port <= 65535);
    const base = 'http://127.0.0.1:' + address.port + '/api/resume/review';
    const report = { synthetic_only: true, node: process.version, request_timeout_ms: 15000,
                     stage_results: [], scope: 'Loopback router plus disposable MongoDB; not a production capacity test' };
    for (const count of stages) {
        const observations = Object.fromEntries(endpoints.map(key => [key, []]));
        async function call(label, path, headers, { method = 'GET', body, expected = 200, check } = {}) {
            const started = performance.now();
            let error;
            try {
                const response = await fetch(base + path, {
                    method, headers, body, redirect: 'error', signal: AbortSignal.timeout(15000)
                });
                if (response.status !== expected) {
                    error = 'http_' + response.status;
                    await response.body?.cancel();
                    return false;
                }
                const bodyJson = await response.json();
                assert.equal(response.headers.get('cache-control'), 'no-store');
                check(bodyJson);
                return true;
            } catch (cause) {
                error = cause.name === 'TimeoutError' ? 'timeout' :
                        cause.name === 'AssertionError' ? 'contract' : 'transport_or_decode';
                return false;
            } finally {
                observations[label].push({ ms: performance.now() - started, error });
            }
        }
        async function session(index) {
            const identity = 'synthetic-load-' + count + '-' + index;
            const auth = { Authorization: 'Bearer ' + jwt.sign({ id: identity }, secret, { expiresIn: '5m' }) };
            const selected = vocabulary.filter((_, bit) => ((index + 1) & (1 << bit)) !== 0).sort();
            const text = 'Synthetic Applicant. Practice project using ' + selected.join(', ') +
                         '. Created artifacts for a fictional classroom exercise.';
            let result, receipt, saved;
            if (!await call('empty_history', '/history', auth, { check: value => assert.deepEqual(value.results, []) })) return false;
            const upload = new FormData();
            upload.set('resume', new Blob([text], { type: 'text/plain' }), 'load-fixture.txt');
            if (!await call('scan', '/scan', auth, { method: 'POST', body: upload, expected: 201, check(value) {
                ({ result, receipt } = value);
                assert.equal(typeof receipt, 'string');
                assert.deepEqual([...result.skills].sort(), selected);
                assert.deepEqual(Object.keys(result).sort(), ['analysisScore', 'skills']);
            } })) return false;
            if (!await call('pending_history', '/history', auth, { check: value => assert.deepEqual(value.results, []) })) return false;
            if (!await call('save', '/save', { ...auth, 'Content-Type': 'application/json' }, {
                method: 'POST', body: JSON.stringify({ receipt }), check(value) {
                    saved = value.result;
                    assert.equal(saved.analysisScore, result.analysisScore);
                    assert.deepEqual(saved.skills, result.skills);
                }
            })) return false;
            return call('saved_history', '/history', auth, { check(value) {
                assert.equal(value.results.length, 1);
                const { reviewId, ...minimal } = value.results[0];
                assert.match(reviewId, /^[A-Za-z0-9_-]{22}$/);
                assert.deepEqual(minimal, { analysisScore: saved.analysisScore, skills: saved.skills, savedAt: saved.savedAt });
            } });
        }
        const start = performance.now();
        const outcomes = await Promise.all(Array.from({ length: count }, (_, index) => session(index)));
        const completed = outcomes.filter(Boolean).length;
        report.stage_results.push({ concurrent_sessions: count, completed,
            stage_wall_ms: Number((performance.now() - start).toFixed(2)),
            endpoints: Object.fromEntries(Object.entries(observations).map(([key, samples]) => [key, summarize(samples)])) });
        if (completed !== count) break; // Fail closed before ramping further.
    }
    return report;
}
module.exports = { runReviewLoad, summarize };
