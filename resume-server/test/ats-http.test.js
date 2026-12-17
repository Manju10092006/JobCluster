const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { before, after, test } = require('node:test');
const express = require('express');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'jobcluster-ats-test-'));
let server;
let url;
let stage;

before(async () => {
    const keys = ['TMPDIR', 'TEMP', 'TMP'];
    const previous = keys.map(key => process.env[key]);
    try {
        keys.forEach(key => { process.env[key] = sandbox; });
        const app = express();
        app.use('/api/resume', require('../routes/atsRoutes'));
        server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        url = 'http://127.0.0.1:' + server.address().port + '/api/resume/ats';
        const children = fs.readdirSync(sandbox);
        assert.equal(children.length, 1);
        stage = path.join(sandbox, children[0]);
        if (process.platform !== 'win32') {
            assert.equal(fs.statSync(stage).mode & 0o077, 0);
        }
    } finally {
        keys.forEach((key, i) => {
            if (previous[i] === undefined) delete process.env[key];
            else process.env[key] = previous[i];
        });
    }
});

after(async () => {
    try {
        if (server) await new Promise((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
        });
    } finally {
        fs.rmSync(sandbox, { recursive: true, force: true });
    }
});

const fixture = 'Test Candidate. Skills: Python, Java, PostgreSQL and Docker. Projects: built automated tests for a scheduling tool.';
function formFor(contents, name, type) {
    const form = new FormData();
    form.set('resume', new Blob([contents], { type }), name);
    return form;
}
function upload(contents, name, type) {
    return fetch(url, { method: 'POST', body: formFor(contents, name, type) });
}

test('analyzes one synthetic text resume and removes the staged file', async () => {
    const response = await upload(fixture, 'fixture.TXT', 'text/plain');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('x-request-id'), /^[a-f0-9-]{36}$/);
    const result = await response.json();
    assert.equal(result.success, true);
    assert.ok(result.skills.includes('Python'));
    assert.ok(Number.isInteger(result.score) && result.score >= 0 && result.score <= 100);
    assert.deepEqual(fs.readdirSync(stage), []);
});

test('reports a missing resume without staging a file', async () => {
    const response = await fetch(url, { method: 'POST', body: new FormData() });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).success, false);
    assert.deepEqual(fs.readdirSync(stage), []);
});

test('rejects a declared media type that disagrees with the extension', async () => {
    const response = await upload(fixture, 'fixture.txt', 'application/pdf');
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('x-request-id'), /^[a-f0-9-]{36}$/);
    assert.equal((await response.json()).success, false);
    assert.deepEqual(fs.readdirSync(stage), []);
});

test('removes staged content after a rejected short resume', async () => {
    const response = await upload('short', 'short.txt', 'text/plain');
    assert.equal(response.status, 400);
    assert.deepEqual(fs.readdirSync(stage), []);
});

test('enforces the five MiB limit and removes partial content', async () => {
    const response = await upload(Buffer.alloc(5 * 1024 * 1024 + 1, 'x'), 'large.txt', 'text/plain');
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /5MB/);
    assert.deepEqual(fs.readdirSync(stage), []);
});

test('rejects a second resume and clears any staged first file', async () => {
    const form = formFor(fixture, 'fixture.txt', 'text/plain');
    form.append('resume', new Blob([fixture], { type: 'text/plain' }), 'second.txt');
    const response = await fetch(url, { method: 'POST', body: form });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).success, false);
    assert.deepEqual(fs.readdirSync(stage), []);
});
