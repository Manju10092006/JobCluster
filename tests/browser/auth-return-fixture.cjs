const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { resolve } = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');

const root = resolve(__dirname, '../../client');
const front = 'http://localhost:8080';
const fixture = 'fictional.header.signature';
const paths = ['/dashboard', '/src/pages/dashboard/index.html'];

(async () => {
    const browser = await chromium.launch();
    try {
        for (const path of paths) {
            // Vercel currently rewrites extensionless routes to the landing.
            const document = path === '/dashboard' ? '/src/pages/index.html' : path;
            for (const [query, denied, expected] of [
                ['token=' + fixture, false, fixture],
                ['token=not-a-jwt', false, null],
                ['token=' + fixture + '&token=duplicate', false, null],
                ['token=' + fixture, true, null]
            ]) {
                const page = await browser.newPage();
                try {
                    if (denied) await page.addInitScript(() => {
                        Storage.prototype.setItem = () => { throw new DOMException('Blocked', 'SecurityError'); };
                    });
                    let first = true;
                    let witness = false;
                    const requests = [];
                    await page.route('**/*', async route => {
                        const request = route.request();
                        const url = new URL(request.url());
                        if (request.isNavigationRequest() && url.origin === front && url.pathname === path)
                            return route.fulfill({contentType: 'text/html', body: await readFile(root + document)});
                        requests.push(await request.allHeaders());
                        if (url.origin === front && url.pathname === '/src/components/global-auth.js')
                            return route.fulfill({contentType: 'text/javascript', body: await readFile(root + url.pathname)});
                        if (url.origin !== front && request.resourceType() === 'script' && first) {
                            first = false;
                            witness = true;
                            return route.fulfill({contentType: 'text/javascript', body:
                                'window.__callbackWitness = {url: location.href, value: localStorage.getItem("jc_token")};'});
                        }
                        return route.abort();
                    });
                    await page.goto(front + path + '?' + query + '&from=fixture#review', {waitUntil:'domcontentloaded'});
                    const clean = front + path + '?from=fixture#review';
                    assert.equal(page.url(), clean);
                    assert.ok(witness);
                    assert.deepEqual(await page.evaluate(() => window.__callbackWitness), {url:clean, value:expected});
                    assert.deepEqual(await page.evaluate(() => ['jc_token','jwt','authToken','token'].map(k =>
                        localStorage.getItem(k))), [expected, expected, expected, expected]);
                    assert.ok(requests.every(headers => !headers.referer?.includes('token=')));
                } finally {
                    await page.close();
                }
            }
        }
        console.log('PASS 8 Chromium callback cases; URL, pre-script state, storage and referrer checks');
    } finally {
        await browser.close();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
