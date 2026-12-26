const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const script = path.join(root, 'client/src/components/resume-api.js');
const dashboard = path.join(root, 'client/src/pages/dashboard/index.html');
const requests = [];
const context = vm.createContext({
    FormData, AbortController, setTimeout, clearTimeout,
    fetch: async (endpoint, options) => {
        requests.push({ endpoint, options });
        return { ok: true, json: async () => ({ success: true }) };
    }
});
vm.runInContext(fs.readFileSync(script, 'utf8'), context);
const target = url => context.JobClusterResumeApi.resumeRequestTarget(new URL(url));

test('loopback always uses the local analyzer without forwarding an auth token', () => {
    for (const url of ['http://localhost:8080', 'http://127.0.0.1:8080', 'http://[::1]:8080']) {
        assert.equal(target(url).endpoint, 'http://127.0.0.1:5001/api/resume/ats');
        assert.equal(target(url).allowAuthorization, false);
    }
});

test('production HTTPS keeps the deployed endpoint and authorization contract', () => {
    const result = target('https://jobs.example.test/?api=https://other.example.test/');
    assert.equal(result.endpoint, 'https://jobcluster-6.onrender.com/api/resume/ats');
    assert.equal(result.allowAuthorization, true);
});

test('file previews and non-loopback insecure origins cannot upload', () => {
    for (const url of ['file:///dashboard/index.html', 'http://jobs.example.test/']) {
        assert.throws(() => target(url), /localhost|HTTPS/);
    }
});

test('builds a real multipart upload on loopback without reading the browser token', async () => {
    const fixture = new File(['Synthetic text resume'], 'fixture.txt', {type: 'text/plain'});
    const result = await context.JobClusterResumeApi.analyzeResume(
        new URL('http://localhost:8080'), fixture, () => { throw new Error('token was read'); }
    );
    assert.equal(result.success, true);
    const { endpoint, options } = requests.at(-1);
    assert.equal(endpoint, 'http://127.0.0.1:5001/api/resume/ats');
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(options.cache, 'no-store');
    assert.deepEqual([...options.body.keys()], ['resume']);
    assert.equal(await options.body.get('resume').text(), 'Synthetic text resume');
});

test('keeps the existing hosted bearer header on HTTPS requests', async () => {
    const fixture = new File(['Synthetic text resume'], 'fixture.txt', {type: 'text/plain'});
    await context.JobClusterResumeApi.analyzeResume(
        new URL('https://jobs.example.test/'), fixture, () => 'synthetic-token'
    );
    const { endpoint, options } = requests.at(-1);
    assert.equal(endpoint, 'https://jobcluster-6.onrender.com/api/resume/ats');
    assert.equal(options.headers.Authorization, 'Bearer synthetic-token');
});

test('dashboard loads the helper and uses it for uploads without logging results', () => {
    const html = fs.readFileSync(dashboard, 'utf8');
    assert.match(html, /src="[^"]*\/resume-api\.js"/);
    assert.match(html, /JobClusterResumeApi\.analyzeResume\(\s*window\.location,\s*uploadedResumeFile/);
    assert.doesNotMatch(html, /console\.log\([^\n]*Analysis result received/);
});
