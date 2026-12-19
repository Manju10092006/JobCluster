'use strict';

const assert = require('node:assert/strict');
const { readdir, readFile } = require('node:fs/promises');
const { join } = require('node:path');

async function verifyEmailReviewBrowser({ origin, outbox, browserPath }) {
    const { chromium } = require(process.env.JOBCLUSTER_PLAYWRIGHT_PACKAGE || 'playwright');
    const options = { executablePath: process.env.JOBCLUSTER_TEST_CHROMIUM, chromiumSandbox: true };
    // This opt-in runner accommodates a supplied sandbox-compatible headless-shell build.
    if (process.env.JOBCLUSTER_TEST_HEADLESS_SHELL === 'true') Object.assign(options, {
        chromiumSandbox: false,
        args: ['--single-process', '--disable-dev-shm-usage', '--no-zygote', '--in-process-gpu',
            '--use-gl=angle', '--use-angle=swiftshader', '--enable-features=NetworkServiceInProcess2']
    });
    const browser = await chromium.launch(options);
    let secondBrowser;
    try {
        const dashboard = browserPath + '/client/src/pages/dashboard/index.html';
        async function openContext(instance, width) {
            const context = await instance.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
            await context.route('**/*', route => new URL(route.request().url()).origin === origin ?
                route.continue() : route.abort());
            return context;
        }
        async function emailLogin(page, email, mode) {
            await page.goto(origin + '/src/pages/' + mode + '.html');
            const google = page.getByRole('link', { name: /sign (?:in|up) with google/i });
            await google.waitFor();
            assert.match(await google.getAttribute('href'), /\/auth\/google(?:\?|$)/);
            await page.getByLabel('Email address', { exact: true }).fill(email);
            await page.getByRole('button', { name: 'Send email code' }).press('Enter');
            const input = page.getByLabel('Email verification code', { exact: true });
            await input.waitFor();
            const files = (await readdir(outbox)).filter(name => name.startsWith('outbox-'));
            assert.equal(files.length, 1);
            const message = JSON.parse(await readFile(join(outbox, files[0]), 'utf8'));
            assert.equal(message.email, email);
            assert.equal(message.mode, mode);
            await input.fill(message.code);
            const finish = page.waitForResponse(response => response.url() === origin + '/auth/email/finish');
            await page.getByRole('button', { name: /^Verify and / }).press('Enter');
            const response = await finish;
            assert.deepEqual(await response.json(), { session: true });
            const setCookie = await response.headerValue('set-cookie');
            assert.match(setCookie, /^jc_test_review_session=[A-Za-z0-9_-]{43};/);
            assert.match(setCookie, /; HttpOnly(?:;|$)/i);
            assert.match(setCookie, /; SameSite=Strict(?:;|$)/i);
            await page.waitForURL(origin + dashboard);
            await page.getByRole('button', { name: 'Sign out of local email session' }).waitFor();
            const visible = await page.evaluate(() => ({
                keys: [...Object.keys(localStorage), ...Object.keys(sessionStorage)],
                cookie: document.cookie,
                tokenInUrl: /[?&]token=/.test(location.href)
            }));
            assert.ok(!visible.keys.some(key => /token/i.test(key)));
            assert.ok(!visible.cookie.includes('jc_test_review_session'));
            assert.equal(visible.tokenInUrl, false);
            return setCookie.split(';', 1)[0];
        }
        const owner = await openContext(browser, 390);
        const page = await owner.newPage();
        const first = await emailLogin(page, 'owner-browser@example.test', 'signup');
        const second = await emailLogin(page, 'owner-browser@example.test', 'signin');
        assert.notEqual(first, second);
        const reviewStatus = page.locator('#local-review-status');
        const history = page.locator('#local-history-list li');
        const refresh = page.getByRole('button', { name: 'Refresh saved reviews' });
        const save = page.getByRole('button', { name: 'Save result' });
        await page.locator('#local-review-file').setInputFiles({
            name: 'synthetic-email-dashboard.txt', mimeType: 'text/plain',
            buffer: Buffer.from('Synthetic Applicant. Skills: Python and PostgreSQL. Projects: a controlled test fixture.')
        });
        await page.getByRole('button', { name: 'Review TXT resume' }).click();
        await save.waitFor();
        assert.match(await reviewStatus.textContent(), /Python.*Not saved/i);
        await refresh.click();
        await page.getByText('No saved reviews yet.', { exact: true }).waitFor();
        assert.equal(await history.count(), 0);
        await save.click();
        await page.getByText('Saved to your local account.', { exact: false }).waitFor();
        await page.reload();
        const signOut = page.getByRole('button', { name: 'Sign out of local email session' });
        await signOut.waitFor();
        await refresh.click();
        await history.filter({ hasText: 'Python' }).waitFor();
        assert.equal(await history.count(), 1);
        assert.doesNotMatch(await history.first().textContent(), /Synthetic Applicant|synthetic-email-dashboard/);

        // Distinct processes also isolate accounts in single-process headless-shell mode.
        secondBrowser = await chromium.launch(options);
        const stranger = await openContext(secondBrowser, 1440);
        const other = await stranger.newPage();
        await emailLogin(other, 'other-browser@example.test', 'signup');
        await other.getByRole('button', { name: 'Refresh saved reviews' }).click();
        await other.getByText('No saved reviews yet.', { exact: true }).waitFor();

        const otherOwner = await other.evaluate(async () =>
            (await fetch('/test/review-session').then(response => response.json())).id);
        const wrongOwner = await page.evaluate(async id =>
            (await fetch('/api/resume/review/history', { headers: { 'X-JobCluster-Test-Owner': id } })).status,
        otherOwner);
        assert.equal(wrongOwner, 401, 'stale dashboard owner must not authorize another session');
        const logout = page.waitForResponse(response => response.url() === origin + '/test/review-session/signout');
        await signOut.click();
        assert.equal((await logout).status(), 204, 'local sign-out status');
        await page.waitForURL(origin + '/src/pages/signin.html');
        assert.equal((await owner.request.get(origin + '/test/review-session')).status(), 401);
        assert.equal((await owner.request.get(origin + '/test/review-session', {
            headers: { Cookie: second }
        })).status(), 401);
        await page.goto(origin + dashboard);
        await refresh.click();
        await page.getByText('Sign in to view your local saved reviews.', { exact: true }).waitFor();
        assert.equal(await history.count(), 0);
        await other.getByRole('button', { name: 'Refresh saved reviews' }).click();
        await other.getByText('No saved reviews yet.', { exact: true }).waitFor();
        console.log('PASS: Chromium actual signup/signin → dashboard → TXT → explicit Save → reload and owner-only history → sign-out');
    } finally {
        await Promise.all([browser.close(), secondBrowser?.close()]);
    }
}
module.exports = { verifyEmailReviewBrowser };
