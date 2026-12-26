/*
 * Optional browser smoke: requires Playwright and a Chromium executable.
 * External requests are blocked. The ATS responds with a synthetic fixture.
 */
const { chromium } = require(process.env.JOBCLUSTER_PLAYWRIGHT_PACKAGE || 'playwright');
const { readFile } = require('node:fs/promises');
const { resolve, sep } = require('node:path');
const assert = require('node:assert/strict');

const root = resolve(__dirname, '..');
const front = 'http://localhost:8080';
const ats = 'http://127.0.0.1:5001/api/resume/ats';

async function run() {
    const browser = await chromium.launch({
        executablePath: process.env.JOBCLUSTER_TEST_CHROMIUM || undefined,
        chromiumSandbox: true
    });
    try {
        for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
            const page = await browser.newPage({ viewport, reducedMotion: 'reduce' });
            let attempts = 0;
            let posted;
            await page.route('**/*', async route => {
                const request = route.request();
                const url = new URL(request.url());
                if (url.href === ats && request.method() === 'POST') {
                    posted = {
                        authorization: (await request.allHeaders()).authorization,
                        body: request.postData()
                    };
                    return route.fulfill({
                        status: ++attempts === 1 ? 503 : 200,
                        headers: { 'Access-Control-Allow-Origin': front },
                        json: { success: true, score: 65, summary: 'Synthetic result', skills: ['Python'] }
                    });
                }
                if (url.origin !== front) return route.abort();
                const file = resolve(root, '.' + url.pathname);
                if (!file.startsWith(root + sep)) return route.abort();
                const contentType = {
                    html: 'text/html', js: 'text/javascript', css: 'text/css'
                }[file.split('.').at(-1)];
                try {
                    return route.fulfill({ body: await readFile(file), contentType });
                } catch {
                    return route.fulfill({ status: 404 });
                }
            });

            await page.addInitScript(() => localStorage.setItem('jc_token', 'synthetic-do-not-send'));
            await page.goto(front + '/client/src/pages/dashboard/index.html', { waitUntil: 'load' });
            assert.equal(await page.evaluate(() => JobClusterResumeApi.resumeRequestTarget(location).allowAuthorization), false);
            await page.evaluate(() => {
                const section = document.getElementById('view-upload-resume').closest('.dashboard-section');
                section.classList.add('active');
                section.style.display = 'block';
            });
            const choose = page.getByRole('button', { name: 'Choose resume file' });
            const [chooser] = await Promise.all([
                page.waitForEvent('filechooser', { timeout: 7000 }), choose.press('Enter')
            ]);
            await chooser.setFiles({ name: 'wrong.csv', mimeType: 'text/csv', buffer: Buffer.from('fixture') });
            assert.match(await page.locator('#resumeUploadError').textContent(), /Choose a PDF/);
            assert.equal(await page.locator('#startAnalysisBtn').isVisible(), false);
            assert.equal(attempts, 0);
            await page.locator('#resumeUpload').setInputFiles({
                name: 'synthetic.txt',
                mimeType: 'text/plain',
                buffer: Buffer.from('Synthetic Candidate. Skills: Python and PostgreSQL. No real data.')
            });
            const review = page.locator('#startAnalysisBtn');
            await review.press('Enter');
            await page.getByRole('button', { name: 'Try review again' }).waitFor({ timeout: 7000 });
            assert.equal(await choose.isVisible(), true);
            assert.equal(await page.locator('#resumeUploadError').isVisible(), true);
            assert.match(await page.locator('#selectedFileName').textContent(), /synthetic.txt/);
            const response = page.waitForResponse(r => r.url() === ats && r.request().method() === 'POST', { timeout: 7000 });
            await review.press('Enter');
            assert.equal((await response).status(), 200);
            assert.equal(posted.authorization, undefined);
            assert.match(posted.body, /name="resume"; filename="synthetic.txt"/);
            const card = page.locator('#atsResultsCard');
            await card.waitFor({ state: 'attached', timeout: 10000 });
            assert.equal(await card.locator('.ats-score-number').textContent(), '65');
            assert.match(await card.textContent(), /1 skill detected/);
            assert.match(await card.textContent(), /does not predict/);
            assert.doesNotMatch(await card.textContent(), /Tone & Style/);
            assert.equal(await card.isVisible(), true);
            assert.equal(await page.evaluate(() => document.activeElement.id), 'resultsContainer');
            await page.locator('#uploadAnotherBtn').press('Enter');
            assert.equal(await page.evaluate(() => document.activeElement.id), 'uploadResumeBtn');
            assert.equal(await review.isVisible(), false);
            assert.equal(attempts, 2);
            console.log('PASS: scanner validates, retries, renders measured output, and restores focus (' + viewport.width + 'px).');
            await page.close();
        }
    } finally {
        await browser.close();
    }
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
