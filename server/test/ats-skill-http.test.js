const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const { makePdf } = require('../../resume-server/test/fixtures/ats-text-pdf.cjs');

test('main ATS TXT upload handles punctuation and does not reuse older skill results', async t => {
    const entries = new Map();
    let redisCalls = 0;
    const redisPath = require.resolve('../utils/redisClient');
    // Keep Redis calls in-process; requiring the real client opens a socket.
    require.cache[redisPath] = { exports: {
        isRedisConnected: () => true,
        getClient: () => ({
            async get(key) {
                redisCalls++;
                if (key.startsWith('resume:score:') && !key.startsWith('resume:score:v3:')) {
                    return JSON.stringify({ skills: ['Python'] });
                }
                return entries.get(key);
            },
            async setEx(key, ttl, value) { redisCalls++; entries.set(key, value); }
        })
    } };
    t.after(() => { delete require.cache[redisPath]; });
    const app = express();
    app.use('/api/resume', require('../routes/atsRoutes'));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        async function analyze(body, filename = 'classroom.txt', type = 'text/plain') {
            const form = new FormData();
            form.set('resume', new Blob([body], { type }), filename);
            const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/resume/ats', {
                method: 'POST', body: form
            });
            assert.equal(response.status, 200);
            const result = await response.json();
            assert.equal(result.success, true);
            return result;
        }
        const good = 'Built synthetic classroom tools with C++, (C#), Python and .NET.';
        const first = await analyze(good);
        assert.equal(first.fromCache, false);
        assert.deepEqual(first.skills.map(skill => skill.toLowerCase()), ['python', 'c++', 'c#', '.net']);
        const repeat = await analyze(good);
        assert.deepEqual(repeat, { ...first, fromCache: false });
        const negative = await analyze('Workshop notes cite XC++, C++20, C##, _C#, .NETCore and ASP.NET.');
        assert.equal(negative.fromCache, false);
        assert.deepEqual(negative.skills.map(skill => skill.toLowerCase()), ['asp.net']);

        const experience1 = 'Built accessible reports using Python and PostgreSQL.';
        const experience2 = 'Maintained Docker deployments and tested releases.';
        const education = 'Completed a sample computing degree.';
        const prefix = ['Synthetic Applicant', 'Experience:', experience1];
        const suffix = [experience2, 'Education:', education, 'Skills:', 'Docker and JavaScript.'];
        const docx = Buffer.from(fs.readFileSync(path.join(__dirname,
            '../../resume-server/test/fixtures/ats-section-document.docx.b64'), 'ascii'), 'base64');
        await t.test('preserves both experience sentences and separate education in multipart TXT, PDF and Word', async st => {
            for (const [body, filename, type] of [
                [[...prefix, ...suffix].join('\r\n'), 'sections.txt', 'text/plain'],
                [makePdf(prefix, suffix), 'sections.pdf', 'application/pdf'],
                [docx, 'sections.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']
            ]) {
                await st.test(filename, async () => {
                    const result = await analyze(body, filename, type);
                    assert.equal(result.experience, experience1 + ' ' + experience2);
                    assert.equal(result.education, education);
                });
            }
        });

        assert.equal(redisCalls, 0, 'Guest uploads must not access Redis');
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});
