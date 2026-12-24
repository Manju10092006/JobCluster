const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

test('ATS multipart retention and logs distinguish discarded inputs from possibly committed originals', async () => {
    const uploads = path.join(__dirname, '../uploads');
    const secret = 'synthetic-only-local-fixture-secret';
    const account = 'synthetic-fixture-account';
    const name = 'synthetic-private-filename.txt';
    const sensitiveError = 'synthetic-db-driver-private-detail';
    const good = 'Synthetic applicant built classroom tools with Python and SQL and documented the release.';
    const second = good + ' Maintained automated tests.';
    const cache = new Map();
    const history = [];
    const lastResumes = [];
    let failHistory = false, failLast = false, failRedis = false;
    const stub = (p, exports) => {
        const id = require.resolve(p);
        require.cache[id] = { exports };
        return id;
    };
    const stubs = [
        stub('../utils/redisClient', {
            isRedisConnected: () => true,
            getClient: () => ({
                async get(key) {
                    if (failRedis) throw new Error(sensitiveError);
                    return cache.get(key);
                },
                async setEx(key, ttl, value) {
                    if (failRedis) throw new Error(sensitiveError);
                    cache.set(key, value);
                }
            })
        }),
        stub('../models/UserResume', class {
            constructor(value) { Object.assign(this, value); }
            async save() {
                if (failLast) throw new Error(sensitiveError);
                lastResumes.push(this);
            }
        }),
        stub('../models/ResumeHistory', {
            async create(value) {
                if (failHistory) throw new Error(sensitiveError);
                history.push(value);
            }
        })
    ];
    const oldSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = secret;
    const log = [];
    const oldLog = console.log, oldError = console.error;
    console.log = (...args) => log.push(args.map(String).join(' '));
    console.error = (...args) => log.push(args.map(String).join(' '));
    const app = express();
    app.use('/api/resume', require('../routes/atsRoutes'));
    const preexisting = new Set(fs.readdirSync(uploads));
    const created = () => fs.readdirSync(uploads).filter(f => !preexisting.has(f)).sort();
    // This fixture must run in a disposable checkout, not against user files.
    assert.equal(preexisting.size, 0, 'Run in a clean disposable checkout with an empty uploads directory');
    const listener = app.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    try {
        const token = jwt.sign({ id: account }, secret, { algorithm: 'HS256' });
        async function post(body, authenticated, filename = name, type = 'text/plain') {
            const form = new FormData();
            form.set('resume', new Blob([body], { type }), filename);
            const response = await fetch('http://127.0.0.1:' + listener.address().port + '/api/resume/ats', {
                method: 'POST', headers: authenticated ? { Authorization: 'Bearer ' + token } : {}, body: form
            });
            return { status: response.status, json: await response.json() };
        }

        assert.equal((await post('tiny', true)).status, 400);
        assert.deepEqual(created(), []);
        assert.equal((await post('This sentence is over twenty characters.', true)).status, 400);
        assert.deepEqual(created(), []);
        const invalidDoc = await post('Synthetic invalid Word document', true, 'synthetic-private-filename.docx',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        assert.equal(invalidDoc.status, 400);
        assert.equal(invalidDoc.json.error, 'Could not extract text from the resume. Please upload a clearer file.');
        assert.deepEqual(created(), []);
        assert.equal(history.length, 0);
        assert.equal(lastResumes.length, 0);

        const first = await post(good, true);
        assert.equal(first.status, 200);
        assert.equal(first.json.fromCache, false);
        assert.equal(history.length, 1);
        assert.equal(lastResumes.length, 1);
        const retained = created();
        assert.equal(retained.length, 1);
        assert.equal(history[0].storedFilepath, retained[0]);
        assert.equal(lastResumes[0].filePath, path.join(uploads, retained[0]));
        assert.equal(fs.readFileSync(path.join(uploads, retained[0]), 'utf8'), good);
        const cached = await post(good, true);
        assert.equal(cached.status, 200);
        assert.equal(cached.json.fromCache, true);
        assert.equal(history.length, 2);
        assert.equal(history[1].storedFilepath, '');
        assert.deepEqual(created(), retained);
        failHistory = true;
        assert.equal((await post(good, true)).status, 200);
        assert.deepEqual(created(), retained);

        // A rejected history write is ambiguous; an acknowledged UserResume
        // reference must retain the original. No destructive reconciliation.
        failRedis = true;
        const partial = await post(second, true);
        assert.equal(partial.status, 200);
        assert.equal(lastResumes.length, 2);
        assert.equal(created().length, 2);
        assert.equal(fs.readFileSync(lastResumes[1].filePath, 'utf8'), second);
        const beforeAnonymous = created();
        assert.equal((await post(second + ' Anonymous fixture.', false)).status, 200);
        assert.deepEqual(created(), beforeAnonymous);

        // Even two rejected writes cannot prove the database has not committed.
        failLast = true;
        assert.equal((await post(second + ' Ambiguous write fixture.', true)).status, 200);
        assert.equal(created().length, 3);

        const combined = log.join('\n');
        for (const privateValue of [
            account, name, sensitiveError, secret, good,
            crypto.createHash('md5').update(good).digest('hex').slice(0, 8),
            ...created()
        ]) assert.ok(!combined.includes(privateValue), 'Unexpected private fixture value in logs');
        assert.ok(combined.includes('Redis GET failed'));
        assert.ok(combined.includes('Redis SET failed'));
        assert.ok(combined.includes('ATS history save failed'));
        assert.ok(combined.includes('ATS last-resume save failed'));
    } finally {
        await new Promise((resolve, reject) => listener.close(e => e ? reject(e) : resolve()));
        for (const filename of created()) fs.unlinkSync(path.join(uploads, filename));
        console.log = oldLog;
        console.error = oldError;
        if (oldSecret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = oldSecret;
        for (const id of stubs) delete require.cache[id];
    }
});
