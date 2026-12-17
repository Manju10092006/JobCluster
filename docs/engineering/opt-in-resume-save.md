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
