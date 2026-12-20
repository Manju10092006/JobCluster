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

// A minimal, deterministic text PDF with a correct cross-reference table.
function makePdf(lines, ...followingPages) {
    const pages = [lines, ...followingPages];
    const pageObjectId = index => 4 + 2 * index;
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [' + pages.map((_, i) => pageObjectId(i) + ' 0 R').join(' ') +
            '] /Count ' + pages.length + ' >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
    ];
    pages.forEach((page, index) => {
        const operators = page.map(line => '(' + line + ') Tj T*').join('\n');
        const stream = 'BT /F1 12 Tf 14 TL 60 730 Td\n' + operators + '\nET\n';
        objects.push(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ' +
                (pageObjectId(index) + 1) + ' 0 R >>',
            '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + 'endstream'
        );
    });
    let pdf = '%PDF-1.4\n';
    const offsets = objects.map((object, i) => {
        const offset = Buffer.byteLength(pdf);
        pdf += (i + 1) + ' 0 obj\n' + object + '\nendobj\n';
        return offset;
    });
    const xref = Buffer.byteLength(pdf);
    pdf += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' +
        offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('') +
        'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
    return Buffer.from(pdf);
}

const sectionLines = [
    'Synthetic Applicant',
    'Experience:',
    'Built accessible reports using Python and PostgreSQL.',
    'Education:',
    'Completed a sample computing degree.',
    'Skills:',
    'Docker and JavaScript.'
];

for (const [filename, type, body] of [
    ['sections.pdf', 'application/pdf', makePdf(sectionLines)],
    ['sections.txt', 'text/plain', sectionLines.join('\r\n')]
]) {
    test(filename + ' preserves section boundaries and detected skills', async () => {
        const response = await upload(body, filename, type);
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.equal(result.experience, 'Built accessible reports using Python and PostgreSQL.');
        assert.equal(result.education, 'Completed a sample computing degree.');
        assert.ok(result.skills.includes('Python'));
        assert.ok(result.skills.includes('Docker'));
        assert.deepEqual(fs.readdirSync(stage), []);
    });
}

test('a text PDF keeps a continuing experience section across page breaks', async () => {
    const pdf = makePdf(sectionLines.slice(0, 3), [
        'Maintained Docker deployments and tested releases.',
        ...sectionLines.slice(3)
    ]);
    const response = await upload(pdf, 'multipage.pdf', 'application/pdf');
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.experience,
        'Built accessible reports using Python and PostgreSQL. Maintained Docker deployments and tested releases.');
    assert.equal(result.education, 'Completed a sample computing degree.');
    assert.deepEqual(fs.readdirSync(stage), []);
});

test('a valid textless PDF returns safe upload feedback and is removed', async () => {
    const response = await upload(makePdf([]), 'empty.pdf', 'application/pdf');
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const result = await response.json();
    assert.equal(result.success, false);
    assert.match(result.error, /Could not read the resume/);
    assert.deepEqual(fs.readdirSync(stage), []);
});

test('extracts skills from a synthetic PNG using bundled English OCR', async () => {
    const png = Buffer.from(fs.readFileSync(
        path.join(__dirname, 'fixtures/ats-english-image.png.b64'), 'ascii'), 'base64');
    const response = await upload(png, 'synthetic.png', 'image/png');
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.ok(result.skills.includes('Python'));
    assert.ok(result.skills.includes('Docker'));
    assert.deepEqual(fs.readdirSync(stage), []);
});

test('one image worker at a time, text unaffected, and slot restored after failure', async t => {
    const Tesseract = require('tesseract.js');
    const png = Buffer.from(fs.readFileSync(
        path.join(__dirname, 'fixtures/ats-english-image.png.b64'), 'ascii'), 'base64');
    let unblock;
    let entered;
    const gate = new Promise(resolve => { unblock = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    let created = 0;
    let terminated = 0;
    t.mock.method(Tesseract, 'createWorker', async () => {
        const workerNumber = ++created;
        return {
            async recognize() {
                if (workerNumber === 1) {
                    entered();
                    await gate;
                    throw new Error('Synthetic recognition failure');
                }
                return { data: { text: fixture } };
            },
            async terminate() { terminated++; }
        };
    });
    const first = upload(png, 'fixture.png', 'image/png');
    try {
        await Promise.race([started, first.then(() => assert.fail('First request did not reach OCR'))]);
        const busy = await upload(png, 'fixture.png', 'image/png');
        assert.equal(busy.status, 503);
        assert.equal(busy.headers.get('retry-after'), '1');
        assert.equal((await busy.json()).success, false);
        assert.equal(created, 1);
        const txt = await upload(fixture, 'fixture.txt', 'text/plain');
        assert.equal(txt.status, 200);
        await txt.json();
    } finally {
        unblock();
        const response = await first;
        assert.equal(response.status, 400);
        await response.json();
    }
    const retry = await upload(png, 'fixture.png', 'image/png');
    assert.equal(retry.status, 200);
    assert.ok((await retry.json()).skills.includes('Python'));
    assert.equal(terminated, 2);
    assert.deepEqual(fs.readdirSync(stage), []);
});

test('a DOCX retains multiple paragraphs in experience without including education', async () => {
    const docx = Buffer.from(fs.readFileSync(
        path.join(__dirname, 'fixtures/ats-section-document.docx.b64'), 'ascii'), 'base64');
    const response = await upload(docx, 'sections.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.experience,
        'Built accessible reports using Python and PostgreSQL. Maintained Docker deployments and tested releases.');
    assert.equal(result.education, 'Completed a sample computing degree.');
    assert.deepEqual(fs.readdirSync(stage), []);
});
test('TXT still treats an intentional blank line as a section boundary', async () => {
    const response = await upload([
        'Test Candidate', 'Experience', 'Built accessible reports using Python and PostgreSQL.',
        '', 'Volunteer Programs', 'Taught a class.', 'Education', 'Completed a sample computing degree.'
    ].join('\n'), 'sections.txt', 'text/plain');
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.experience, 'Built accessible reports using Python and PostgreSQL.');
    assert.deepEqual(fs.readdirSync(stage), []);
});

for (const [body, expected] of [
    ['C++/c#\n(.NET), Python and Docker. Built classroom tools and tested releases.', ['c++', 'c#', '.net']],
    ['Built classroom tools with C# and C++, and shipped .NET.', ['c++', 'c#', '.net']],
    ['Synthetic notes cite XC++, C++20, _C#, C#ish, C+++, C##, x.NET, .NETCore and ASP.NET.', ['asp.net']]
]) {
    test('TXT classifies punctuation-bearing skills: ' + expected.join(', '), async () => {
        const response = await upload(body, 'classroom.txt', 'text/plain');
        assert.equal(response.status, 200);
        const result = await response.json();
        const inScope = result.skills.map(skill => skill.toLowerCase())
            .filter(skill => ['c++', 'c#', '.net', 'asp.net'].includes(skill));
        assert.deepEqual(inScope, expected);
        assert.deepEqual(fs.readdirSync(stage), []);
    });
}
