const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const ResumeHistory = require('../models/ResumeHistory');

async function unusedPort() {
    const listener = net.createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const port = listener.address().port;
    await new Promise((resolve, reject) => listener.close(e => e ? reject(e) : resolve()));
    return port;
}

async function browserCheck(origin, ownerId, secret) {
    const { chromium } = require(process.env.JOBCLUSTER_PLAYWRIGHT_PACKAGE || 'playwright');
    const root = path.resolve(__dirname, '../..');
    const front = 'http://127.0.0.1:5001';
    const service = express();
    service.use('/client', express.static(path.join(root, 'client')));
    service.use((req,res,next) => {res.set('Access-Control-Allow-Origin', front); if(req.method==='OPTIONS'){res.set('Access-Control-Allow-Methods','POST');res.set('Access-Control-Allow-Private-Network','true');return res.sendStatus(204);} next();});
    service.use('/api/resume', require('../../resume-server/routes/atsRoutes'));
    const upload = service.listen(5001, '127.0.0.1');
    let browser;
    try {
        await once(upload,'listening');
        browser = await chromium.launch({executablePath:process.env.JOBCLUSTER_TEST_CHROMIUM,chromiumSandbox:true});
        const page=await browser.newPage();
        const token=jwt.sign({id:'synthetic-a'},secret,{expiresIn:'2m'});
        await page.addInitScript(value=>localStorage.setItem('jc_token',value),token);
        const endpoint='http://127.0.0.1:5001/api/resume/ats';
        await page.route('**/*',async route=>{
            const u=new URL(route.request().url());
            return u.origin===front ? route.continue() : route.abort();
        });
        await page.goto(front+'/client/src/pages/dashboard/index.html');
        await page.evaluate(()=>{
            const panel=document.getElementById('view-upload-resume').closest('.dashboard-section');
            panel.classList.add('active');panel.style.display='block';
        });
        await page.locator('#resumeUpload').setInputFiles({name:'browser-smoke.txt',mimeType:'text/plain',buffer:Buffer.from('Synthetic Candidate. Skills: Python and PostgreSQL. Projects: built test fixtures.')});
        const pending=page.waitForResponse(r=>r.url()===endpoint&&r.request().method()==='POST',{timeout:10000});
        await page.locator('#startAnalysisBtn').click();
        const response=await pending;
        assert.equal(response.status(),200);
        assert.equal((await response.request().allHeaders()).authorization,undefined);
        await page.locator('#atsResultsCard').waitFor({state:'visible',timeout:10000});
        const history=await page.request.get(origin,{headers:{Authorization:'Bearer '+token}});
        assert.equal(history.status(),200);
        assert.equal(history.headers()['cache-control'],'no-store');
        assert.deepEqual((await history.json()).history.map(x=>x._id),[ownerId]);
        console.log('PASS: browser upload succeeded; standalone route does not persist authenticated history');
    } finally {
        if(browser) await browser.close();
        if(upload.listening) await new Promise(resolve=>upload.close(resolve));
    }
}

async function verifyReceipts() {
    const assert = require('node:assert/strict');
    const { createHash } = require('node:crypto');
    const Model = require('../models/ResumeSaveReceipt');
    const { createResumeReceiptService } = require('../services/resumeReceiptService');
    const indexes = await Model.init().then(() => Model.collection.indexes());
    assert.ok(indexes.some(index => index.unique && index.key.receiptHash === 1));
    assert.ok(indexes.some(index => index.expireAfterSeconds === 0 && index.key.expiresAt === 1));

    let now = Date.now() + 60000;
    const service = createResumeReceiptService(Model, new Set(['Python', 'SQL']), { now: () => now, ttlMs: 500 });
    const result = { score: 65, skills: ['Python', 'fixture private text'], raw: 'synthetic secret', userId: 'untrusted-owner' };
    const receipt = await service.issue('synthetic-a', result);
    assert.equal(receipt.length, 43);
    assert.equal(await Model.countDocuments({ savedAt: { $exists: true } }), 0);
    const pending = await Model.collection.findOne({ ownerId: 'synthetic-a' });
    assert.equal(pending.receiptHash, createHash('sha256').update(receipt).digest('hex'));
    assert.deepEqual(Object.keys(pending).sort(), ['_id', 'analysisScore', 'expiresAt', 'ownerId', 'receiptHash', 'skills']);
    assert.deepEqual(pending.skills, ['Python']);
    assert.equal(await service.save('synthetic-b', receipt), null);
    assert.equal(await service.save('synthetic-a', 'not-a-receipt'), null);

    const results = await Promise.all(Array.from({ length: 8 }, () => service.save('synthetic-a', receipt)));
    assert.equal(new Set(results.map(item => String(item._id))).size, 1);
    assert.deepEqual(Object.keys(results[0]).sort(), ['_id', 'analysisScore', 'savedAt', 'skills']);
    assert.equal(await Model.countDocuments({ savedAt: { $exists: true } }), 1);
    const saved = await Model.collection.findOne({ _id: results[0]._id });
    assert.equal(Object.hasOwn(saved, 'expiresAt'), false);

    const expiring = await service.issue('synthetic-a', result);
    now += 500;
    assert.equal(await service.save('synthetic-a', expiring), null);
    assert.equal(String((await service.save('synthetic-a', receipt))._id), String(saved._id));
    console.log('PASS: isolated MongoDB receipt expiry, owner scoping, minimal persistence and concurrent idempotence');
}

async function verifySavedDashboard(origin, secret, Model) {
    const { chromium } = require(process.env.JOBCLUSTER_PLAYWRIGHT_PACKAGE || 'playwright');
    const browser = await chromium.launch({
        executablePath: process.env.JOBCLUSTER_TEST_CHROMIUM, chromiumSandbox: true
    });
    try {
        const page = await browser.newPage({ reducedMotion: 'reduce' });
        const token = jwt.sign({ id: 'dashboard-owner' }, secret, { expiresIn: '2m' });
        await page.addInitScript(value => localStorage.setItem('jc_token', value), token);
        await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        await page.goto(origin + '/local-review/client/src/pages/dashboard/index.html');
        const status = page.locator('#local-review-status');
        const refresh = page.getByRole('button', { name: 'Refresh saved reviews' });
        await page.route('**/api/resume/review/history', async route => {
            await new Promise(resolve => setTimeout(resolve, 400));
            await route.continue();
        });
        await refresh.click();
        await page.getByText('Loading saved reviews...', { exact: true }).waitFor();
        await page.getByText('No saved reviews yet.', { exact: true }).waitFor();
        await page.unroute('**/api/resume/review/history');

        const save = page.getByRole('button', { name: 'Save result' });
        assert.equal(await page.locator('#local-review-save').isVisible(), false);
        await page.locator('#local-review-file').setInputFiles({
            name: 'synthetic-dashboard.txt', mimeType: 'text/plain',
            buffer: Buffer.from('Synthetic Applicant. Skills: Python and PostgreSQL. Projects: a controlled test fixture.')
        });
        await page.getByRole('button', { name: 'Review TXT resume' }).click();
        await save.waitFor({ state: 'visible', timeout: 10000 });
        assert.match(await status.textContent(), /Not saved/);
        assert.equal(await Model.countDocuments({ ownerId: 'dashboard-owner', savedAt: { $exists: true } }), 0);
        await save.click();
        await page.getByText('Saved to your local account.', { exact: false }).waitFor({ timeout: 10000 });
        const row = await Model.collection.findOne({ ownerId: 'dashboard-owner', savedAt: { $exists: true } });
        assert.deepEqual(Object.keys(row).sort(), ['_id', 'analysisScore', 'ownerId', 'receiptHash', 'savedAt', 'skills']);
        assert.ok(row.skills.includes('Python'));
        await refresh.click();
        await page.locator('#local-history-list li').filter({ hasText: 'Python' }).waitFor();
        assert.equal(await page.locator('#local-history-list li').count(), 1);
        assert.doesNotMatch(await page.locator('#local-history-list').textContent(), /Synthetic Applicant|receipt|synthetic-dashboard/);
        const list = await page.request.get(origin + '/api/resume/review/history', { headers: { Authorization: 'Bearer ' + token } });
        assert.equal(list.headers()['cache-control'], 'no-store');
        assert.deepEqual(Object.keys((await list.json()).results[0]).sort(), ['analysisScore', 'reviewId', 'savedAt', 'skills']);
        const stranger = await browser.newPage();
        await stranger.addInitScript(value => localStorage.setItem('jc_token', value), jwt.sign({ id: 'dashboard-stranger' }, secret, { expiresIn: '2m' }));
        await stranger.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        await stranger.goto(origin + '/local-review/client/src/pages/dashboard/index.html');
        await stranger.getByRole('button', { name: 'Refresh saved reviews' }).click();
        await stranger.getByText('No saved reviews yet.', { exact: true }).waitFor();
        assert.equal(await stranger.locator('#local-history-list li').count(), 0);
        await stranger.close();
        const remove = page.getByRole('button', { name: /Remove saved review from/ });
        page.once('dialog', async dialog => {
            assert.match(dialog.message(), /cannot be undone/i);
            await dialog.dismiss();
        });
        await remove.click();
        assert.equal(await page.locator('#local-history-list li').count(), 1);
        assert.equal(await Model.countDocuments({ ownerId: 'dashboard-owner' }), 1);
        page.once('dialog', dialog => dialog.accept());
        await remove.click();
        await page.getByText('Saved review removed. No saved reviews yet.', { exact: true }).waitFor();
        assert.equal(await Model.countDocuments({ ownerId: 'dashboard-owner' }), 0);
        assert.equal(await page.locator('#local-history-refresh').evaluate(el => document.activeElement === el), true);
        console.log('PASS: Chromium removal confirmation, cancellation and owner deletion');

        assert.equal((await page.request.get(origin + '/api/resume/review/history')).status(), 401);
        await page.route('**/api/resume/review/history', route => route.fulfill({ status: 503, json: { error: 'fixture failure' } }));
        await refresh.click();
        await page.getByText('Could not load saved reviews. Try again.', { exact: true }).waitFor();
        assert.equal(await page.locator('#local-history-list li').count(), 0);
        console.log('PASS: Chromium saved-review history loading, empty, owner-only, and retryable error states');

        console.log('PASS: Chromium local dashboard scan, explicit Save, visible confirmation and minimal Mongo row');
    } finally { await browser.close(); }
}

async function verifyReviewApi(secret) {
    const Model = require('../models/ResumeSaveReceipt');
    const { mountLocalResumeReview } = require('../routes/localResumeReviewMount');
    const app = express();
    mountLocalResumeReview(app, { model: Model, jwtSecret: secret });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        const base = 'http://127.0.0.1:' + server.address().port + '/api/resume/review';
        const headers = id => ({ Authorization: 'Bearer ' + jwt.sign({ id }, secret, { expiresIn: '2m' }) });
        const data = 'Synthetic Applicant, fixture@example.invalid. Skills: Python and PostgreSQL. Projects: a fixture.';
        const form = (name, value, field) => {
            const payload = new FormData();
            payload.set('resume', new Blob([value], { type: 'text/plain' }), name);
            if (field) payload.set('ownerId', field);
            return payload;
        };
        const scan = (owner, body) => fetch(base + '/scan', { method: 'POST', headers: owner ? headers(owner) : {}, body });
        const save = (owner, body) => fetch(base + '/save', { method: 'POST', headers: { ...headers(owner), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        assert.equal((await scan(null, form('synthetic.txt', data))).status, 401);
        assert.equal((await scan('api-owner', form('synthetic.pdf', data))).status, 400);
        assert.equal((await scan('api-owner', form('synthetic.txt', data, 'client-owner'))).status, 400);
        assert.equal((await scan('api-owner', form('synthetic.txt', 'short'))).status, 400);
        const response = await scan('api-owner', form('synthetic.txt', data));
        assert.equal(response.status, 201);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const { result, receipt } = await response.json();
        assert.deepEqual(Object.keys(result).sort(), ['analysisScore', 'skills']);
        assert.ok(result.skills.includes('Python'));
        assert.equal(await Model.countDocuments({ ownerId: 'api-owner', savedAt: { $exists: true } }), 0);
        assert.equal((await save('api-stranger', { receipt })).status, 404);
        assert.equal((await save('api-owner', { receipt, analysisScore: 100 })).status, 400);
        const first = await save('api-owner', { receipt });
        assert.equal(first.status, 200);
        assert.equal(first.headers.get('cache-control'), 'no-store');
        const saved = (await first.json()).result;
        assert.equal((await (await save('api-owner', { receipt })).json()).result._id, saved._id);
        const persisted = await Model.collection.findOne({ ownerId: 'api-owner' });
        assert.deepEqual(Object.keys(persisted).sort(), ['_id', 'analysisScore', 'ownerId', 'receiptHash', 'savedAt', 'skills']);
        assert.equal(persisted.analysisScore, result.analysisScore);
        const auth = headers('api-owner');
        const history = await fetch(base + '/history', { headers: auth }).then(r => r.json());
        const handle = history.results[0].reviewId;
        assert.match(handle, /^[A-Za-z0-9_-]{22}$/);
        assert.notEqual(handle, String(persisted._id));
        assert.notEqual(handle, persisted.receiptHash);
        const remove = headers => fetch(base + '/history/' + handle, { method: 'DELETE', headers });
        assert.equal((await remove()).status, 401);
        const other = await remove(headers('api-stranger'));
        assert.equal(other.status, 404);
        assert.equal(other.headers.get('cache-control'), 'no-store');
        assert.equal(await Model.countDocuments({ ownerId: 'api-owner' }), 1);
        const removed = await remove(auth);
        assert.equal(removed.status, 204);
        assert.equal(removed.headers.get('cache-control'), 'no-store');
        assert.equal((await remove(auth)).status, 404);
        assert.equal((await save('api-owner', { receipt })).status, 404);
        assert.deepEqual((await fetch(base + '/history', { headers: auth }).then(r => r.json())).results, []);
        assert.equal(await Model.countDocuments({ ownerId: 'api-owner' }), 0);
        console.log('PASS: owner-only private review removal, no-store, and no resurrection with the old receipt');
        console.log('PASS: authenticated TXT scan and explicit receipt save against isolated MongoDB');
        if (process.argv.includes('--review-load')) {
            const { runReviewLoad } = require('./resume-review-local-load.cjs');
            const report = await runReviewLoad(server.address(), secret);
            console.log('REVIEW_LOAD_REPORT ' + JSON.stringify(report));
            assert.equal(report.stage_results.length, 3, 'Synthetic load stopped during ramp');
            assert.equal(report.stage_results[2].completed, 100, '100-session synthetic stage failed');
        }
        if (process.argv.includes('--review-browser')) await verifySavedDashboard('http://127.0.0.1:' + server.address().port, secret, Model);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

async function run() {
    const temp = await fs.realpath(os.tmpdir());
    const scratch = await fs.mkdtemp(path.join(temp, 'jobcluster-mongo-smoke-'));
    const secret = randomBytes(32).toString('hex');
    process.env.JWT_SECRET = secret;
    let mongo;
    let api;
    try {
        const port = await unusedPort();
        const mongoArgs = ['--bind_ip', '127.0.0.1', '--port', String(port), '--dbpath', scratch, '--logpath', path.join(scratch, 'mongod.log')];
        if (process.platform !== 'win32') mongoArgs.push('--nounixsocket');
        mongo = spawn('mongod', mongoArgs, { stdio: 'ignore', windowsHide: true });
        await once(mongo, 'spawn');
        // Wait for this mongod to report readiness, not merely for the port to respond.
        const deadline = Date.now() + 20000;
        for (;;) {
            if (mongo.exitCode !== null || Date.now() >= deadline) throw Error('Isolated mongod did not start');
            const log = await fs.readFile(path.join(scratch, 'mongod.log'), 'utf8').catch(() => '');
            if (log.includes('Waiting for connections')) break;
            await pause(200);
        }
        await mongoose.connect('mongodb://127.0.0.1:' + port + '/jobcluster_history_smoke', { serverSelectionTimeoutMS: 3000, directConnection: true });
        if (process.argv.includes('--receipts')) await verifyReceipts();
        if (process.argv.includes('--review-api') || process.argv.includes('--review-load')) await verifyReviewApi(secret);
        if (process.argv.includes('--email-review-session')) {
            const { runEmailReviewSession } = require('./resume-email-session-http.cjs');
            await runEmailReviewSession(require('../models/ResumeSaveReceipt'));
        }
        if (process.argv.includes('--email-review-browser')) {
            const { runEmailReviewSession } = require('./resume-email-session-http.cjs');
            const { verifyEmailReviewBrowser } = require('./resume-email-session-browser.cjs');
            await runEmailReviewSession(require('../models/ResumeSaveReceipt'), verifyEmailReviewBrowser);
        }
        const rows = await ResumeHistory.create(['synthetic-a', 'synthetic-b'].map(userId => ({
            userId, originalFilename: userId + '.txt', analysisScore: 42, fullJson: { fixture: true }
        })));
        const app = express();
        app.use('/api/resume', require('../routes/resumeHistoryRoutes'));
        api = app.listen(0, '127.0.0.1');
        await once(api, 'listening');
        const origin = 'http://127.0.0.1:' + api.address().port + '/api/resume/history';
        async function get(suffix, user) {
            const headers = user ? { Authorization: 'Bearer ' + jwt.sign({ id: user }, secret, { expiresIn: '2m' }) } : {};
            const response = await fetch(origin + suffix, { headers });
            assert.equal(response.headers.get('cache-control'), 'no-store');
            return [response.status, await response.json()];
        }
        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const [listCode, list] = await get('', row.userId);
            assert.equal(listCode, 200);
            assert.deepEqual(list.history.map(x => x._id), [String(row._id)]);
            assert.ok(!Object.hasOwn(list.history[0], 'fullJson'));
            const [detailCode, detail] = await get('/' + row._id, row.userId);
            assert.equal(detailCode, 200);
            assert.deepEqual(detail.item.fullJson, { fixture: true });
            assert.equal((await get('/' + rows[1 - i]._id, row.userId))[0], 404);
        }
        assert.equal((await get(''))[0], 401);
        if(process.argv.includes('--browser')) await browserCheck(origin,String(rows[0]._id),secret);
        console.log('PASS: 7 authenticated-history HTTP checks against isolated loopback MongoDB (including no-store)');
    } finally {
        if (api) await new Promise(resolve => api.close(resolve));
        await mongoose.disconnect();
        if (mongo && mongo.pid && mongo.exitCode === null && mongo.signalCode === null) {
            const done = once(mongo, 'exit');
            mongo.kill();
            await done;
        }
        const resolved = await fs.realpath(scratch);
        assert.equal(path.dirname(resolved), temp);
        assert.ok(path.basename(resolved).startsWith('jobcluster-mongo-smoke-'));
        await fs.rm(resolved, { recursive: true, force: true, maxRetries: 3 });
        console.log('Stopped isolated process and removed verified temporary data directory');
    }
}
if (process.argv.includes('--run')) run().catch(error => { console.error(error.message); process.exitCode = 1; });
else console.log('Opt in: node server/test/resume-history-mongo-smoke.cjs --run');
