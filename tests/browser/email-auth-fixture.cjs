// Run against the actual sign-in and sign-up HTML with a same-origin fixture.
// PLAYWRIGHT_PACKAGE=/path/to/launcher.cjs node tests/browser/email-auth-fixture.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const root = path.resolve(__dirname, '../../client');
const email = 'portfolio@example.invalid';
const code = 'ab'.repeat(16);
let enabled = false;
let mode = null;
let checks = 0;
let requests = 0;
const server = http.createServer(async (req, res) => {
    try {
        if (req.url === '/auth/email/status') return res.end(JSON.stringify({ enabled }));
        if (req.url === '/auth/me') {
            assert.equal(req.headers.authorization, 'Bearer staged-fixture-token');
            checks += 1;
            return res.end('{}');
        }
        if (req.url.startsWith('/auth/email/')) {
            assert(enabled);
            assert.equal(req.method, 'POST');
            requests += 1;
            const parts = [];
            for await (const part of req) parts.push(part);
            const data = JSON.parse(Buffer.concat(parts));
            assert.deepEqual({ email: data.email, mode: data.mode }, { email, mode });
            if (req.url.endsWith('/start')) {
                assert.equal(data.code, undefined);
                res.statusCode = 202;
                return res.end('{"accepted":true}');
            }
            if (data.code !== code) {
                res.statusCode = 401;
                return res.end('{}');
            }
            return res.end('{"token":"staged-fixture-token"}');
        }
        const name = new URL(req.url, 'http://fixture.invalid').pathname;
        if (!/^\/src\/[a-z./-]+\.(html|js|css)$/.test(name) || name.includes('..')) {
            res.statusCode = 404;
            return res.end();
        }
        res.setHeader('content-type', { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(name)]);
        res.end(await fs.readFile(path.join(root, name)));
    } catch {
        res.statusCode = 500;
        res.end();
    }
});

(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    let browser;
    try {
        browser = await chromium.launch({ headless: true });
        for (const width of [390, 1440]) {
            const page = await browser.newPage({ viewport: { width, height: 844 } });
            page.setDefaultTimeout(7000);
            const errors = [];
            page.on('pageerror', error => errors.push(error.message));
            await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
            for (const [pageMode, google] of [['signin', 'Sign in with Google'], ['signup', 'Sign up with Google']]) {
                mode = pageMode;
                console.log("Checking", width, mode);
                enabled = false;
                const url = origin + '/src/pages/' + mode + '.html';
                const gate = page.waitForResponse('**/auth/email/status');
                await page.goto(url);
                await gate;
                assert.equal(await page.getByLabel('Email address').count(), 0);
                assert.equal(await page.locator('.social-btn.google').getAttribute('href'), 'https://jobcluster-2.onrender.com/auth/google');
                assert.equal((await page.locator('.social-btn.google').innerText()).trim(), google);
                enabled = true;
                await page.goto(url);
                const input = page.getByLabel('Email address');
                await input.fill(email);
                await page.getByRole('button', { name: 'Send email code' }).click();
                const field = page.getByLabel('Email verification code');
                await field.fill('cd'.repeat(16));
                const verify = page.getByRole('button', { name: mode === 'signup' ? 'Verify and create account' : 'Verify and sign in' });
                await verify.click();
                await page.getByText('That code could not be verified.', { exact: false }).waitFor();
                await field.fill(code);
                await verify.click();
                await page.getByText(mode === 'signup' ? 'Your email account was verified in this test environment.' : 'You signed in with email in this test environment.').waitFor();
                assert.equal(page.url(), url);
                assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
                assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
                assert.deepEqual(errors, []);
            }
            await page.close();
            console.log('PASS', width, 'Google unchanged; gated email sign-in/sign-up; error and verification; no persistence');
        }
        assert.equal(checks, 4);
        assert.equal(requests, 12);
    } finally {
        await browser?.close();
        server.close();
    }
})().catch(e => { console.error(e); process.exitCode = 1; });
