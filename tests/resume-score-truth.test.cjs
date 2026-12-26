// Offline contract regression: actual legacy controllers + dashboard upload/renderer slices.
// No service starts, real user data, browser credentials, provider traffic or files uploaded.
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const sources = Object.fromEntries([
    'client/src/pages/dashboard/index.html',
    'server/controllers/atsController.js',
    'resume-server/controllers/atsController.js'
].map(p => [p, readFileSync(path.join(root, p), 'utf8')]));
const dashboard = sources['client/src/pages/dashboard/index.html'];
const silent = {log(){}, warn(){}, error(){}};

function slice(from, to) {
    const start = dashboard.indexOf(from);
    const end = dashboard.indexOf(to, start + from.length);
    assert.ok(start >= 0 && end > start, 'exact dashboard source markers present');
    return dashboard.slice(start, end);
}

async function controllerResponse(which, text, cache = null) {
    const file = '/synthetic/example.txt';
    let fileExists = true, response, status = 200, storedCache = null;
    const forbidden = () => assert.fail('external provider or real persistence dependency called');
    const fakeFs = {
        readFileSync(p, encoding) { assert.equal(p, file); return encoding ? text : Buffer.from(text); },
        existsSync(p) { assert.equal(p, file); return fileExists; },
        unlinkSync(p) { assert.equal(p, file); fileExists = false; }
    };
    const modules = {
        fs: fakeFs,
        path,
        crypto: require('node:crypto'),
        'pdf-parse': forbidden,
        mammoth: {extractRawText: forbidden},
        'tesseract.js': {recognize: forbidden},
        '../middleware/redisSafe': {
            redisGet: async () => cache,
            redisSet: async (_key, data) => { storedCache = data; }
        },
        '../models/UserResume': forbidden,
        '../models/ResumeHistory': {create: forbidden}
    };
    const module = {exports: {}};
    vm.runInNewContext(sources[which], {
        require(name) { assert.ok(Object.hasOwn(modules, name), 'unknown dependency: ' + name); return modules[name]; },
        module, console: silent
    }, {filename: which});
    const res = {
        status(n) { status = n; return this; },
        json(data) { response = JSON.parse(JSON.stringify(data)); return this; }
    };
    await module.exports.analyzeResume({file: {path: file, originalname: 'example.txt', size: Buffer.byteLength(text)}}, res);
    assert.equal(status, 200);
    assert.equal(fileExists, false);
    assert.equal(response.success, true);
    return {response, storedCache};
}

function runDashboard(data, random = 0.1, seeded = {}) {
    const writes = [], removals = [], requests = [], errors = [], timers = [];
    const values = new Map(Object.entries(seeded));
    let now = 0, nextId = 0;
    const results = {innerHTML: '', style: {}, classList: {add(){}, remove(){}}};
    const file = {name: 'example.txt', size: 100};
    const document = {
        getElementById(id) {
            if (id === 'resultsContainer') return results;
            if (id === 'scanAnimation' && results.innerHTML.includes('id="scanAnimation"')) return {style: {}};
            return null;
        },
        querySelector() { return null; },
        createElement() {
            return {
                set textContent(value) { this.innerHTML = String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
                innerHTML: ''
            };
        }
    };
    const math = Object.create(Math);
    math.random = () => random;
    class FormData {
        constructor() { this.parts = []; }
        append(...args) { this.parts.push(args); }
    }
    const context = {
        console: silent, Math: math,
        window: {},
        document,
        uploadedResumeFile: file,
        isProcessing: false,
        showLoadingAnimation(){}, hideLoading(){}, updateStatus(){},
        alert(message) { errors.push(message); },
        FormData, AbortController,
        fetch: async (url, opts) => {
            requests.push({url, parts: opts.body.parts, headers: Object.keys(opts.headers)});
            return {ok: true, json: async () => data};
        },
        setTimeout(fn, delay) {
            const id = ++nextId;
            timers.push({id, at: now + delay, fn}); return id;
        },
        clearTimeout(id) {
            const i = timers.findIndex(t => t.id === id);
            if (i >= 0) timers.splice(i, 1);
        },
        localStorage: {
            getItem(key) { return values.get(key) ?? null; },
            setItem(key, value) { writes.push(key); values.set(key, value); },
            removeItem(key) { removals.push(key); values.delete(key); }
        }
    };
    vm.runInNewContext([
        slice('window.startAnalysis = async function (e) {', '// HELPER FUNCTIONS'),
        slice('// Display results - Beautiful glassmorphism design with sub-scores', '// Show error inside container'),
        slice('function escapeHtml(text) {', '        })();')
    ].join('\n'), context, {filename: 'dashboard-upload-renderer.js'});
    return (async () => {
        assert.equal(await context.window.startAnalysis(), false);
        let steps = 0;
        while (timers.length) {
            assert.ok(++steps < 30, 'bounded synthetic timer progression');
            timers.sort((a, b) => a.at - b.at || a.id - b.id);
            const entry = timers.shift(); now = entry.at; entry.fn();
        }
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, 'https://jobcluster-6.onrender.com/api/resume/ats');
        assert.equal(requests[0].parts.length, 1);
        assert.equal(requests[0].parts[0][0], 'resume');
        assert.equal(requests[0].parts[0][1], file);
        assert.deepEqual(requests[0].headers, []);
        return {html: results.innerHTML, values, writes, removals, errors};
    })();
}

function assertUnavailableRows(html) {
    assert.equal((html.match(/class="ats-sub-score-value">Not evaluated</g) || []).length, 4);
    assert.equal((html.match(/class="ats-sub-score-bar" style="width: 0%" aria-hidden="true"/g) || []).length, 4);
    for (const title of ['Tone & Style', 'Content', 'Structure', 'Skills']) {
        assert.ok(html.includes('class="ats-sub-score-title">' + title + '<'));
    }
    assert.doesNotMatch(html, /ats-sub-score-bar (excellent|good|needs-work)/);
}

const sample = ('Summary. Fictional applicant built Python and PostgreSQL projects. ' +
    'Experience: developed JavaScript tools. Education: synthetic degree. ').repeat(6);

test('actual local ATS controllers and cached response supply one genuine checklist score, not sub-scores', async () => {
    const a = await controllerResponse('server/controllers/atsController.js', sample);
    const b = await controllerResponse('resume-server/controllers/atsController.js', sample);
    const cached = await controllerResponse('server/controllers/atsController.js', sample, a.storedCache);
    assert.equal(a.response.score, b.response.score);
    assert.equal(cached.response.score, a.response.score);
    assert.equal(cached.response.fromCache, true);
    for (const result of [a.response, b.response, cached.response]) {
        assert.ok(Number.isInteger(result.score) && result.score >= 0 && result.score <= 100);
        for (const field of ['toneScore', 'contentScore', 'structureScore', 'skillsScore', 'breakdown']) {
            assert.equal(Object.hasOwn(result, field), false);
        }
        const rendered = await runDashboard(result);
        assert.deepEqual(rendered.errors, []);
        assert.ok(rendered.html.includes('class="ats-score-number">' + result.score + '<'));
        assert.match(rendered.html, /Rule-based checklist/);
        assertUnavailableRows(rendered.html);
        for (const label of ['Summary','Experience','Education','Skills','Strengths','Weaknesses','Suggestions']) {
            assert.ok(rendered.html.includes('<span>' + label + '</span>'), 'retained genuine section ' + label);
        }
        for (const skill of result.skills) assert.ok(rendered.html.includes('class="skill-chip">' + skill + '<'));
        const history = JSON.parse(rendered.values.get('resumeHistory'));
        assert.equal(history[0].analysisResult.score, result.score);
        assert.deepEqual(history[0].analysisResult.skills, result.skills);
        assert.equal(JSON.parse(rendered.values.get('currentResume')).score, result.score);
    }
});

test('identical real score and skills cannot vary by Math.random', async () => {
    const result = (await controllerResponse('resume-server/controllers/atsController.js', sample)).response;
    const a = await runDashboard(result, 0.01);
    const b = await runDashboard(result, 0.99);
    assert.equal(a.html, b.html);
    assertUnavailableRows(a.html);
});

test('legitimate zero is distinct from missing or malformed score; no invalid history is added', async () => {
    const oldHistory = '[{"id":"prior","analysisResult":{"score":42}}]';
    const seeded = {resumeHistory: oldHistory, currentResume: '{"score":42}'};
    const actualZero = await runDashboard({success:true, score:0}, 0.9, seeded);
    assert.match(actualZero.html, /ats-score-number">0</);
    assert.equal(JSON.parse(actualZero.values.get('resumeHistory'))[0].analysisResult.score, 0);
    for (const score of [undefined, null, '', '0', '91', NaN, Infinity, -1, 100.5, 101, true, {}, '<img src=x onerror=alert(1)>']) {
        const rendered = await runDashboard({success:true, score, summary:'Partial data'}, 0.9, seeded);
        assert.deepEqual(rendered.errors, []);
        assert.match(rendered.html, /ats-score-number">—</);
        assert.match(rendered.html, /Unavailable/);
        assert.match(rendered.html, /Partial data/);
        assert.doesNotMatch(rendered.html, /onerror=alert/);
        assertUnavailableRows(rendered.html);
        assert.deepEqual(rendered.writes, []);
        assert.deepEqual(rendered.removals, ['currentResume']);
        assert.equal(rendered.values.get('resumeHistory'), oldHistory);
        assert.equal(rendered.values.has('currentResume'), false);
    }
});

test('non-boolean success cannot publish card or persist analysis', async () => {
    for (const data of [null, {success:false, score:90}, {success:'false', score:90}]) {
        const rendered = await runDashboard(data);
        assert.equal(rendered.errors.length, 1);
        assert.equal(rendered.html, '');
        assert.deepEqual(rendered.writes, []);
    }
});
