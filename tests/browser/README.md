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
