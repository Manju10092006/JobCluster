# Job discovery browser fixture

Run against JobCluster's client files with Node 22+. Keep browser tools outside
the checkout. One Linux setup uses:

```sh
TOOL_DIR="$(mktemp -d)"
npm install --prefix "$TOOL_DIR" --ignore-scripts --no-audit --no-fund --save-exact playwright-core@1.57.0 @sparticuz/chromium@143.0.4
PLAYWRIGHT_PACKAGE="$TOOL_DIR/node_modules/playwright-core" \
CHROMIUM_RUNTIME="$TOOL_DIR/node_modules/@sparticuz/chromium/build/esm/index.js" \
node tests/browser/job-discovery-fixture.cjs
```

The fixture serves checked-out HTML/JS/CSS in Chromium with an isolated test
origin. Route intercepts are installed before navigation; no requests go to
Render, Jooble, an OAuth provider, or a CDN. The test seeds a fake token and
fulfills search/saved-job responses in-browser. This is not a sign-in test
and does not verify live results or saving a job. External CSS/icon scripts
are blocked; Tailwind/Lucide errors are recorded rather than masked. Real
Playwright click timed out on the landing CTA while scrolling it into view;
keyboard action also timed out in this setup. Thus the fixture asserts
visibility and uses DOM anchor activation, not a real pointer/keyboard or
production visual check. An independent deployed-browser test is still needed.

### OAuth return URL (offline)

With Playwright/Chromium installed, run `node tests/browser/auth-return-fixture.cjs`
(or set `PLAYWRIGHT_PACKAGE` to a local Chromium wrapper). This intercepts all
requests and exercises the actual landing HTML for the configured extensionless
rewrite and the explicit dashboard HTML. Under that rewrite, the address bar
remains `/dashboard` but the document is the landing HTML; this does not
verify that the dashboard UI opens. The fixture covers callback URL
cleanup before a later script runs, retained query/hash state, absence of the
token query in subresource referrers, and valid-shape, malformed, duplicate,
and blocked-storage cases with synthetic values only.

This is a legacy callback mitigation, not an OAuth redesign. The first navigation
still carries the token in the request and may enter hosting/edge logs. Browser
storage is still available to same-origin scripts. The fixtures do not exercise
Vercel, a real identity provider, or verify a real signed token. A short-lived
single-use code or first-party server session remains a hosted release gate.
