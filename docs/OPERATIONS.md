# JobCluster operational runbook

Source snapshot: [main ba32519](https://github.com/Manju10092006/JobCluster/tree/ba32519e8fe27a5a31efc4e7c8306731f92525d5), 26 December 2026. This is an operator procedure and source audit, not an assertion that hosted systems, backups, monitoring or provider settings have been verified. No new services or spending are authorized by this document.

## 1. Request routing and ownership

The frontend is a static Vercel site, not a proxy for all APIs. Confirm each deployed Render service's account, repo, branch, root directory, start command, port, actual commit and environment before changing it. The following origin roles correspond to client source references; put their actual values in restricted operator inventory, not public documentation. They are not proof of service identity or current availability.

| Browser source destination | App-side routes and expected owner |
|---|---|
| `<AUTH_ORIGIN>` | `auth-server/server.js`: GET /auth/google, /auth/google/callback, /auth/me, /auth/logout, /health. Legacy dashboard also references /api/resume/upload, /api/resume/result/:id and /auth/update_profile; these are not mounted in this auth entrypoint. |
| `<JOBS_ORIGIN>` | `server/server.js`: POST /api/jobs/search (legacy GET alias also exists), GET /api/jobs, GET/POST/DELETE /api/saved-jobs, GET /api/dashboard/overview, GET/POST /api/profile; also POST /api/resume/ats, GET /api/resume/last, GET /api/resume/history and GET/DELETE /api/resume/history/:id. |
| `<ATS_ORIGIN>` | Dashboard POST /api/resume/ats; browser also requests /api/resume/history, /history/:id and /download/:id below that API prefix. `resume-server/server.js` mounts ATS but not those history/download routes. Reconcile actual deployed entrypoint before enabling history. |
| Each Node service | GET /health indicates process HTTP response only; ATS GET /api/resume/ats/health describes parser route/configuration, not an inference or dependency-readiness probe. |

Sources: [dashboard HTML](https://github.com/Manju10092006/JobCluster/blob/ba32519e8fe27a5a31efc4e7c8306731f92525d5/client/src/pages/dashboard/index.html), [jobs JS](https://github.com/Manju10092006/JobCluster/blob/ba32519e8fe27a5a31efc4e7c8306731f92525d5/client/src/jobs/main.js), [history JS](https://github.com/Manju10092006/JobCluster/blob/ba32519e8fe27a5a31efc4e7c8306731f92525d5/client/src/components/resume-history.js), [auth server](https://github.com/Manju10092006/JobCluster/blob/ba32519e8fe27a5a31efc4e7c8306731f92525d5/auth-server/server.js), [main API](https://github.com/Manju10092006/JobCluster/blob/ba32519e8fe27a5a31efc4e7c8306731f92525d5/server/server.js), [standalone API](https://github.com/Manju10092006/JobCluster/blob/ba32519e8fe27a5a31efc4e7c8306731f92525d5/resume-server/server.js).

### Current data flow, and what must change before public applicant use

- **Identity:** Google sends profile/email to Passport; in main the callback includes a signed JWT in the dashboard query string and logs the redirect. Browser code stores copies under several localStorage keys. Express-session uses its default process-local store and a non-secure cookie. Some frontend email forms simulate sign-in and a GitHub OAuth link has no corresponding auth route. Static-file serving must be restricted to explicitly approved public assets. Do not collect real passwords or issue real session credentials until these boundaries are corrected. Keep Google and implement genuine separate email sign-in/sign-up; verify email delivery, expiry, replay resistance, rate limits and account linking. PR #11 is an isolated proof-bound handoff, not a fix already serving production.
- **Jobs:** Browser search query/location go to the main API, which calls Jooble and can cache results in Redis (600 seconds). Saved jobs use authenticated user IDs, MongoDB and a Redis cache. The standalone API has a different Redis saved-job store; do not assume those entries are disposable cache or automatically shared. Provider terms/quota, actual credential configuration and ownership must be checked before any live smoke test.
- **Résumés:** Both Express ATS routes accept multipart field `resume` with a 5 MiB file limit and local disk uploads. The current analysis is local text extraction/rule scoring (PDF, DOCX, TXT, OCR paths), not the learned experimental skill model. Main API optionally saves authenticated uploads to disk, metadata and extracted sections/analysis in MongoDB, and caches analysis by file hash in Redis for 259,200 seconds. Cache hits may create history metadata without a retained file. Current static-upload hosting and data persistence require review; original documents, extracted summaries and cache entries need private access control and deletion/retention rules. Standalone ATS attempts file cleanup; main only ordinarily cleans anonymous uploads or cache-hit files. Do not infer privacy from this cleanup. Browser history also reads localStorage. Disable public upload exposure, segregate user data, enforce owner checks, remove sensitive log fields, test failed uploads and revoke affected access if exposure occurs.
- **Persistence:** MongoDB schemas include UserProfile, SavedJob, UserResume and ResumeHistory; existing compound indexes support owner history and unique saved-job identity. DB encryption, private network/TLS, disk persistence, retention, least-privilege users, backups and restore success are not proven by these schemas. No Supabase dependency is required. Redis is not the durable system of record for main MongoDB data, but standalone Redis saved jobs may be persistent business data. RabbitMQ/Celery files are not proof that active ATS calls use a worker.

## 2. Configuration inventory (names only)

Store values in an approved deployment secret store or ignored service-local .env files for isolated development. Never include values in source, browser bundles, shell history, screenshots, logs, build artifacts, PRs or this document. Review .env.example files as templates rather than copying credentials. Do not execute a setup script against a production account.

| Service | Names to inventory |
|---|---|
| Auth | `PORT`, `CLIENT_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL`, `SESSION_SECRET`, `JWT_SECRET`, `JWT_EXPIRES_IN` |
| Main API | `PORT`, `NODE_ENV`, `MONGODB_URI`, `REDIS_URL`, `JWT_SECRET`, `JOOBLE_API_KEY`, `JOB_API_KEY`, `RABBITMQ_URL` |
| Standalone ATS | `NODE_ENV`, `MONGODB_URI`, `REDIS_URL`, `JWT_SECRET`, `RABBITMQ_URL`; startup currently hardcodes port 5001 despite validating/logging PORT. Inspect before hosting. |
| Experimental compose | `DATABASE_URL`, `REDIS_URL`, `RABBITMQ_URL`; not an active production deployment contract. |

`JOOBLE_API_KEY` and `JOB_API_KEY` appear in separate controller paths; reconcile before attempting provider traffic. Auth requires matching signing configuration on APIs that verify its tokens; signing and session secrets are different purposes. Main branch has a JWT fallback in auth middleware: remove implicit fallback and restrict algorithms before release. Main/standalone CORS are wildcard; restrict approved origins and verify actual browser flows. Never set a dummy production secret to unblock deployment.

## 3. Isolated reproducible tests

Run in a separate checkout or disposable environment. No production credentials, real applicant files, live provider requests or production DB. Use locked dependencies as in the README. Root package.json has no test script; do not advertise npm test as a working command.

```bash
npm ci --ignore-scripts --prefix resume-server
python -m unittest discover -s experiments/resume-skills
python -m http.server 8765 --bind 127.0.0.1 --directory client
```

In a second shell, using a preinstalled isolated Node module directory containing playwright-core and @sparticuz/chromium (the harness expects these; they are not a root dependency), run:

```bash
export NODE_PATH=/path/to/isolated/node_modules
for width in 390 1440; do
  for test in job-provider-render job-search-order job-search-filters; do
    ORIGIN=http://127.0.0.1:8765 WIDTH=$width node "tests/browser/$test.cjs"
  done
done
```

Use the harness's intercepted fixture responses and block outbound network traffic except loopback; do not manually navigate the fixture browser outside the tests. The prior PR #9 Chromium checks and separate PR #8–14 tests are recorded in the README and their PRs. This docs-only audit does not rerun them. Run each staged branch's tests from its exact revision; never merge stacked review branches wholesale. Tests for parser/worker accuracy and throughput use synthetic material only until appropriately licensed or consented test data and a safe processing environment are established.

The repository now includes a read-only [offline CI workflow](../.github/workflows/offline-regressions.yml). Review its actual GitHub Actions result for the exact commit; a passed synthetic browser check does not establish the availability of hosted backends or real provider connectivity.

For application service startup, npm start at root launches the three Node processes, but does not start MongoDB, Redis, a frontend or workers. The main service needs a working MongoDB connection; the auth server needs configured OAuth and JWT settings; standalone listens on 5001. Do not treat that command as an offline end-to-end test or expose these current servers to a LAN. The Dockerfile copies a root requirements.txt that is absent in this snapshot, and compose references a worker module not validated by the active Node entrypoints; repair and test before recommending compose.

## 4. Release gates and deployment procedure

1. Record current production frontend and each backend's exact deployment ID/commit, service owner and configured origins (no secret values). Confirm existing provider quota and hosting cost; stop if a paid upgrade or new external account would be needed. Render identity, costs and backend commit were not verified in this audit.
2. Work on a branch; review the exact diff for private data/credentials, dependencies (both ATS apps still declare Multer 1.x), authentication, route access and data migration impact. Close known security blockers before real-user exposure. Preserve frontend visual identity. Resolve client/server endpoint mismatch and test actual APIs; a green health response is not enough.
3. Use isolated fixtures with two synthetic owners, authenticated/unauthenticated and cross-owner reads, uploads, oversized/malformed files, rejection cleanup, history deletion, cache outage, stale requests, and restart. Before enabling real users, add production-like email and Google verification, provider search, full browser flows, security and regression tests, and sustained 100-session authenticated load including persistence and uploads. Define traffic, latency/error budgets and recovery targets; report p50/p95/p99, errors, memory and CPU. A synthetic loopback proof is not a live capacity guarantee.
4. Establish a tested backup/restore point before schema/storage changes. In approved existing hosting, use a preview and staging database separate from production with synthetic fixtures only. Confirm exact deployment identity and no secret leakage.
5. Verify the targeted frontend or backend release and matching contract in staging first. For compatible changes, deploy provider/API-compatible backend first, then frontend; otherwise use a versioned/feature-flagged transition. Promote only after gates pass. Never deploy all open drafts together. Validate health, logs, browser-route status, two-account authorization, fixture upload/readback/delete and rollback. Real provider/OAuth checks require an approved service/key and explicit safe test identity; do not reuse a personal account or real resume.
6. Record commits, deployment IDs, timestamps, safe smoke evidence, defects and next action. If an error or security gate fails, stop traffic to the affected feature or rollback; do not announce readiness.

## 5. When the app crashes

| Symptom | First checks and response |
|---|---|
| Frontend unavailable or assets missing | Inspect Vercel deployment status, last known good commit, output root and rewrite; check a static route and browser errors. If regression follows deploy, roll back the affected frontend only. |
| API returns 502/503 or times out | Check Render process status/restarts, startup logs (redacted), actual listening port and host limits; confirm MongoDB connectivity for main API. Avoid repeated restarts. Distinguish cold start from crash. Check /health and then a safe synthetic route in isolated staging. |
| Search empty or failing | Distinguish true empty result from provider/timeouts. Check server credentials by presence only, provider quota/configuration, Redis state and error classification. Do not hammer provider or fabricate results. |
| Auth failure or unexpected cross-user access | Stop affected entrypoint/traffic; preserve redacted evidence and restrict access. Verify redirect/origin, signature config and owner checks; investigate token leakage and revoke/rotate compromised credentials following approved incident authority. Do not put tokens into tickets. |
| Upload fails or disk fills | Stop uploads if space or privacy is at risk; inspect request limits, parser/OCR health, temp-disk usage and cleanup. Never delete unknown retained user files or run a blanket cleanup on production. Test with generated TXT/PDF fixtures only. |
| History missing or DB error | Compare exact route/owner, database connectivity, migration state and Redis-vs-Mongo ownership. Do not replace production DB with an empty one or blindly clear Redis. Follow restore drill. |

Record UTC timestamp, affected service/commit, endpoint template (no query/IDs), HTTP status, sanitized event counts, error category and actions. Prevent logging tokens, names, filenames, extracted text, authorization headers or full provider URLs. Set alerts on restart/5xx/rate/latency, dependency failures and disk capacity in the approved hosting monitoring tools; alerting and on-call delivery are not yet verified. During suspected data exposure, prioritize isolation and access revocation rather than uptime. Preserve required restricted evidence with authorized operator access only.

Rollback: identify verified last-known-good deployment and compatibility with current data schema; stop or disable affected writes first if necessary. Re-promote the previous immutable deploy through the actual authorized hosting dashboard, not by force-pushing main. If schema incompatibility exists, recover in isolated staging first; a code rollback does not undo data changes. Verify static assets, health, auth and fixture writes/reads, and change records; a previously vulnerable deployment is not a safe rollback target. Never roll back to a build that reintroduces known token or file exposure.

### Dependency DNS failure: MongoDB Atlas or Upstash Redis

Treat `querySrv ENOTFOUND` or `getaddrinfo ENOTFOUND` during startup as a dependency-resolution failure, not evidence of a bad password or an application-code regression. A provider's "deployed" label records the last successful release; it does not establish a running or ready instance. A repeated process exit plus an absent HTTP response is different from one ordinary scale-to-zero cold start.

1. In the approved hosting dashboard, check recent **service events** and release identity. Filter startup logs to error categories/counts; do not copy DNS hostnames, connection strings, tokens or applicant data into an issue. Check the existing `MONGODB_URI` and `REDIS_URL` configuration by presence and provider identity only; never reveal secret values in screenshots or chat.
2. Separately confirm authority for the existing database/cache accounts. On Atlas, inspect the exact project's original cluster state, tier, backups and data retention. The [Atlas connection troubleshooting guide](https://www.mongodb.com/docs/atlas/troubleshoot-connection/) describes why an unresolved SRV address can occur when a cluster is paused or deleted; resolve the specific observed condition rather than assuming which one happened. If the original free cluster can be resumed without cost, preserve its identity and data. If it cannot, stop and verify available restore/recovery options before replacing any connection.
3. On Upstash, inspect the exact original database and plan. Its [Redis FAQ](https://upstash.com/docs/redis/help/faq) explains inactivity-related free database removal and possible backup restoration. Do not assume every Redis resource is disposable cache: the standalone application's saved-job route may use Redis as a data store. Restore to a new isolated target only when an approved backup exists and the owner's recovery authorization covers it; never delete or blindly replace the existing resource. Do not add a payment method or paid plan to revive a free service without explicit approval.
4. After restoring the existing authorized resources, inventory the intended deployment variables by name and compare provider identity through secure UI; do not paste credentials into GitHub, scripts, messages or logs. If a new URI/token is necessary, verify its schema, TLS and least-privilege configuration and establish a rollback before changing the hosting secret. Never copy or publish full URIs. Do not relax IP restrictions to all addresses merely to make a connection succeed.
5. Allow a single normal startup window, then check the affected service's existing public health endpoint with a bounded timeout and inspect new event categories. Do not send real user data or call costly job providers during recovery. On a valid healthy response, verify the public unauthenticated protected-route rejection and approved isolated synthetic integration tests before enabling writes. Health is not evidence of complete auth, database durability or provider functionality; record the actual test scope and stop if readiness is still unknown.
6. Release only the smallest currently verified change after dependency recovery, exact CI/preview, acceptable rollback and backup/restore gates. A code rollback cannot fix a DNS failure or restore lost provider data. If dependency health remains unavailable, keep release branches staged and continue independent work.

The above is a generic recovery procedure, not a guarantee that any particular account or free resource still exists or is recoverable.

## 6. Backup and disaster recovery (not configured or demonstrated here)

Before onboarding real applicants, assign an operator, inventory actual data stores and choose a recovery-point and recovery-time objective with the owner. Set retention, encryption in transit/at rest and least-privilege backup access. Verify the chosen existing MongoDB hosting plan permits encrypted backups or an authorized database-tool backup. Record method, schedule, retention and access controls; never commit archives or assume a free hosting tier provides backups.

- **Scope:** MongoDB documents/indexes, any retained resume files and their metadata together, standalone Redis saved-job state if in use, release manifests and non-secret configuration. Main Redis cache can be reconstructed only after confirming no business data shares it, and sessions should be invalidated if required. Queue state is relevant only when a real worker is adopted.
- **Drill before claiming recovery:** create a disposable staging-only database, insert synthetic owners and known records including saved jobs/history and a generated file if the authorized private file store exists. Take an encrypted backup with the approved database tool or hosting snapshot. Capture release/schema and a manifest of record counts, index definitions, hash and timestamp; store separately under restricted access. Restore to a **different** disposable target with no production connection and no user data. Verify record counts/indexes, owner isolation, exact synthetic file references, cache rebuild and expiry, and deletion/cleanup. Measure recovery duration and recoverable timestamp; remove the drill target safely afterward and document gaps.
- **Actual incident:** isolate writes and record last healthy recovery point. Verify backup authenticity, integrity, retention and restore permissions. Restore to a new restricted target, verify schema and application through isolated tests, reconcile data created after recovery point under approved recovery procedure, then switch only with explicit incident authorization. Never blindly overwrite production or restore real data into publicly accessible staging. Preserve incident record and re-run security gates before opening traffic.

## 7. Engineering roadmap, not a claim of deployed features

Prioritize owned database durability and private data access, secure auth, API request limits and instrumentation, parser/model provenance and independently evaluated relevance, and measured full-flow performance. PR #8 coalesces/limits job provider work locally; distributed quotas, shared caching and invalidation require independent multi-instance testing. Adopt queues and background jobs for measured long-running OCR/model tasks only with idempotency, bounded retries, expiry and dead-letter/replay policy. Consider search indexing only after measured relevance/latency needs, and sharding or load balancing only once actual load and bottlenecks justify cost and operational complexity. No Kafka, Elasticsearch, RabbitMQ/Celery production deployment or 100-user live capacity is claimed.
