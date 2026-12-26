# Decision: opt-in saved resume review

Status: proposed; no persistence behavior changes in this checkpoint.

The browser's local scan targets the standalone ATS and deliberately sends no bearer. That service returns analysis but no authenticated, owner-bound receipt. The older main ATS route is not a safe substitute: it can persist uploads and raw-derived content for authenticated requests before any separate save action. A browser-posted score or owner identifier is not a trusted result. Do not wire the Save button to either mechanism.

## Implementation boundary

1. Keep guest analysis and standalone networking unchanged. Create a distinct authenticated scan in the main API, initially available only for local fixture verification. Share the existing rule extractor through an explicit tested interface, not a dependency on an independently deployed sibling package. Let that handler parse bounded uploads in a private temporary location and always remove them; do not call the older controller's cache/write path. Do not forward the bearer between services.
2. Derive ownership from the verified session. In the authenticated scan response return the normal on-screen review and an opaque, random, short-lived save receipt. In Mongo, associate a hash of the receipt with verified owner, expiry and minimum normalized computed fields. Use server-generated timestamps and a TTL index for temporary records; still enforce expiry in queries because TTL deletion is asynchronous. Store neither raw text nor raw file bytes nor original filename, paths, receipt plaintext or review excerpts. For skills, store only canonical labels from the rule vocabulary.
3. Show an explicit Save action after success and disclose precisely what is saved: score, normalized matched skills, and date. Save sends only the receipt and authenticated session to the main API. Scope lookup to verified owner and expiry. Atomically promote the pending result (or use a unique source receipt ID with an atomic idempotent upsert and enforce owner matching). An expired, unknown or other user's receipt returns the same generic response; retries must not create duplicate saved rows. Avoid breaking existing history list, detail and deletion.
4. Return no-store for every outcome and avoid logging receipts, filenames, identities, analysis content, or internal errors. Treat the existing authenticated main upload's automatic persistence as separate legacy behavior that still needs a migration decision; do not claim this work fixes it.

## Required verification

Real dashboard in a fresh Chromium context; supported synthetic upload to isolated loopback services and disposable Mongo. No row appears in saved history until explicit Save; only the successful owner's minimal row appears afterward. Existing guest upload still sends no bearer and no save receipt. Missing auth, failed scans, expired receipt, repeat save, and a second fake user's attempt are covered. Assert the on-disk database document contains only allowed fields and temporary file staging is empty. No production URLs, environment files or actual resumes.

## Isolated receipt checkpoint

The separate receipt collection atomically promotes a record by setting its saved date and removing its TTL date. It retains a one-way receipt hash for idempotent replay by the same owner. It is not read by existing history routes. To verify with mongod on PATH and the server dependencies installed, run `node server/test/resume-history-mongo-smoke.cjs --run --receipts`. This launches only a disposable loopback database and uses fabricated rows. No HTTP save route or UI is wired.

## Local authenticated API checkpoint

When `JOBCLUSTER_OPT_IN_RESUME_REVIEW=true` and NODE_ENV is not production, the main API mounts `POST /api/resume/review/scan` (one UTF-8 TXT resume, 64 KiB maximum, in memory only) and `POST /api/resume/review/save` (JSON containing only the receipt). Both require a valid expiring HS256 bearer with the configured strong session secret and derive owner identity from its verified claim. Only the rule-based score and allowed skill labels are stored, pending explicit save. The standalone and legacy routes are unchanged. The new saved-record collection is not shown in existing history.

Use `node server/test/resume-history-mongo-smoke.cjs --run --receipts --review-api` with mongod on PATH and the locked server dependencies installed. This runs on disposable loopback with synthetic authentication and documents only.

## Local dashboard checkpoint

With the development flag enabled, the server binds only 127.0.0.1 and serves the dedicated local dashboard at `/local-review/client/src/pages/dashboard/index.html` on its configured server port. The panel uses an existing valid session for that same local origin. It never sends the session to port 5001 or to a remote host. It distinguishes a completed review that is not saved from a saved local result; it does not claim existing History integration. A local-only content security policy blocks cross-origin connections and external scripts.

For isolated Chromium, set JOBCLUSTER_PLAYWRIGHT_PACKAGE and JOBCLUSTER_TEST_CHROMIUM if they are not defaults, then run `node server/test/resume-history-mongo-smoke.cjs --run --receipts --review-api --review-browser`. The test injects a short-lived synthetic session; it does not use OAuth, live endpoints, or personal data.

## Local saved-review history checkpoint

The dedicated local dashboard has a separate Local saved review history panel. Refresh reads at most 20 committed reviews for the verified session owner via `GET /api/resume/review/history`, newest first, with only saved date, score, and canonical skills. Pending scans, identifiers, receipt hashes, and raw resume data are not returned. The legacy resume history remains separate. The flag and loopback-only server binding are unchanged.

The disposable Mongo and browser smoke also verifies loading, empty, retryable failure, sign-in requirement, field allowlist and isolation using two synthetic accounts.


## Bounded loopback acceptance ramp

With `mongod` available locally and locked `server` dependencies installed, run:

```sh
npm ci --ignore-scripts --prefix server
node server/test/resume-history-mongo-smoke.cjs --run --receipts --review-load
```

The harness starts its own loopback-only development router and disposable MongoDB, generates short-lived synthetic sessions, and uses distinct skill combinations to validate exact owner readback. It ramps through 5, 20 and 100 concurrently started sessions, each performing empty history, TXT scan, still-empty history before explicit consent, Save, and owner history readback in order. Each request has a 15-second timeout; any failed session ends the ramp before the next stage. Redirects are forbidden. Only the fixture's own numeric 127.0.0.1 address is accepted.

The JSON report excludes input, receipts and access tokens and records observed request count, error categories, and nearest-rank p50/p95/max wall time for each operation. The measurements include client dispatch, HTTP, parsing and disposable Mongo traffic from one machine. This does not exercise public endpoints, production authentication/UI, real résumés, sustained throughput, or production capacity. The harness mounts the real development review route; it does not start the full jobs service or its unrelated external integrations.

A bounded [cloud-local sample report](synthetic-private-review-load.json) uses MongoDB 7.0.50 and Multer 2.5.0. The isolated fixture uses TCP only on POSIX; Windows startup behavior remains unchanged.

## Remove one local saved review

The owner can remove a row from **Local saved review history** using its Remove button and an explicit confirmation prompt. Cancel leaves the row intact; successful removal deletes the saved metadata and its receipt hash, so replaying the old save receipt cannot restore it. The UI never stores an internal database ID, receipt hash, or removal handle in browser storage.

The local History response adds an opaque, purpose-scoped per-owner `reviewId` to the existing date, score and canonical skills. `DELETE /api/resume/review/history/:reviewId` resolves only the currently listed recent rows of the authenticated owner, and removes the matched saved record using its owner predicate. A stale handle, a row no longer among the 20 newest, or another owner's handle receives the same not-available result; refresh before trying again. Handles change if the local session signing secret rotates. The legacy history timeline and production mounts are unchanged.

The synthetic Mongo and Chromium smoke checks signed-out denial, owner isolation, repeat removal, no resurrection with the old receipt, confirmation cancellation and confirmation acceptance. Run with `--run --receipts --review-api --review-browser` as above.

### Single-origin synthetic email-to-review contract

Run this test with Node 24, locked dependencies installed in both `auth-server`
and `server`, and `mongod` on PATH:

```sh
node server/test/resume-history-mongo-smoke.cjs --run --email-review-session
```

The harness starts a disposable localhost-only MongoDB and one test-only HTTP
origin. It mounts the real email-code and private review routers. Only a
successful, real reserved-domain code verification creates the short-lived
HttpOnly, SameSite=Strict session cookie. Review requests use that cookie plus
an independently signed credential created inside the fixture; the email
stage token is not accepted as a review credential. Origin and forwarding
headers are checked before requests reach either router. The test verifies
the same account ID on sign-up and sign-in, cookie rotation, multipart TXT
review, no saved history until explicit Save, separate-account isolation,
and sign-out invalidation. Temporary email and review data are deleted on exit.

For the separate browser integration, also install Playwright and its local
Chromium (or set `JOBCLUSTER_PLAYWRIGHT_PACKAGE` and
`JOBCLUSTER_TEST_CHROMIUM` to approved local binaries):

```sh
node server/test/resume-history-mongo-smoke.cjs --run --email-review-session --email-review-browser
```

The browser flag creates a separate loopback-only origin, serves the existing
sign-up, sign-in, and local dashboard pages, and enables a dedicated local
dashboard path. Successful verification sets an HttpOnly cookie with no stage
JWT in the browser response. The local dashboard uses that cookie for TXT
review and history. The gateway requires the displayed owner ID to match the
server-side session and does not accept a browser bearer. No app entry point
mounts this gateway, and the ordinary local bearer dashboard is unchanged.

The browser test reads only the temporary synthetic outbox, uses the real
form controls and multipart picker, verifies no saved rows before explicit
Save, then reloads to read owner-only history and verifies sign-out revocation.
Both existing Google buttons still point to Google sign-in; no Google or
email provider was contacted. This is integration evidence for the isolated
test launcher only, not a production authentication rollout or real delivery
test. The cookie uses plain HTTP exclusively on loopback.

### Concurrent synthetic account-to-review integration

Run from the repository root with the locked `auth-server` and `server`
dependencies installed, Node 24+, and the verified local `mongod` on PATH:

```sh
node server/test/resume-history-mongo-smoke.cjs --run --email-review-session --email-review-load
```

The opt-in load mode uses the same real, loopback-only synthetic email challenge
and private review routers as the serial test. It provisions a disposable MongoDB
and email sink, creates 15 distinct fictional accounts, signs each account in
again with a rotated test gateway cookie, uploads a small TXT résumé, confirms
that no review is saved automatically, saves explicitly, and verifies one
owner-scoped review. It also verifies separate-account removal denial and
sign-out invalidation. It checks the exact 225 HTTP requests in those journeys
and does not log test codes, cookies, addresses or résumé content. The runner
removes the temporary database, mail sink and data directories on exit.

Fifteen complete signup-and-signin journeys use all 30 email start requests
permitted by the stage's existing global 15-minute window. The mode does not
change or bypass that limit. This is distinct from the earlier 100-session review
test, which uses pre-issued local credentials and does not perform email signup
or signin.

One cloud-local run on December 22, 2026: Node v24.24.0, SQLite 3.54.1,
MongoDB 7.0.50, 15 complete journeys / 225 requests / 30 start requests /
0 unexpected errors, 851 ms elapsed for the journeys only. The seven existing
isolated history checks also passed separately.

| Step | p95 milliseconds |
| --- | ---: |
| Sign up start | 188.1 |
| Sign up finish | 45.9 |
| Sign in start | 118.8 |
| Sign in finish | 118.8 |
| TXT upload | 149.1 |
| History before Save | 80.7 |
| Save | 70.0 |
| History after Save | 72.0 |
| Sign out | 25.4 |

These small-sample nearest-rank p95s (15 observations per step) measure time
through response headers, with JSON parsing included only for the history
steps. They are not service-level targets. Elapsed time includes the fixture's
local email I/O but not database startup. Expected owner/session denials are
successful assertions, not unexpected errors. This verifies local integration
and bounded concurrent behavior only. The test gateway uses an in-memory
session map and a loopback HTTP cookie; it does not establish production session
durability, real email delivery, Google OAuth, PDF/OCR capacity, sustained
load or a 100-real-user application limit.
