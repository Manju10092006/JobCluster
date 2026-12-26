# Main Mongo-backed saved-job boundary

This is a scoped review of the main `server/routes/saved_jobs.js` route and
the dashboard's existing Saved Jobs component, from main
`a6069cbc9f53dc0e613398f444171179d89d6d9a`. The affected controller, route,
model, auth middleware and component blobs were unchanged from
`a81282d5f44f6e8732950c09737b42ddac98c13b`. No production traffic, account
data, hosted auth, database credentials or deployment was used.

## Reproduced defects

The original DELETE accepts an arbitrary truthy JSON `jobId` and passes it
straight to `SavedJob.findOneAndDelete({userId, jobId})`. The locked Mongoose
7.8.7 model interprets an object such as a synthetic `$ne` comparison as a
query operator, not an exact identifier. In a real mounted local original
route/controller using a mock collection and the actual Mongoose cast, the
operator was preserved and the simulated deletion selected a different
same-owner row. The other owner's row was unchanged. This demonstrates
unintended same-owner selection and a NoSQL injection boundary; it is **not**
evidence of cross-owner deletion or a production data breach. The save path
also passed a supplied fallback identifier into its lookup and stored
unvalidated application links.

The Saved Jobs component interpolated persisted URL and job ID into quoted
HTML attributes with an escape helper designed for text content. Quotes in
an identifier can create additional attributes, a stored non-HTTP link can
become a clickable script URL, and raw API error text was interpolated as
HTML. These are separate contexts of the same untrusted saved-job record
boundary. Old persisted/cached records remain possible, so write validation
alone is insufficient.

## Narrow changes

- Enforce nonempty bounded scalar owner ID and string job identifier before
  any lookup/deletion, reject object/array/numeric identifiers and invalid
  field types. The owner filter and exact identifier equality remain.
- Validate title/company and optional display fields as bounded text
  (legitimate finite numeric salary converts to text). Accept existing
  absolute HTTP(S) application URL or the `#` placeholder only; reject
  credentials, malformed/control/whitespace/backslash and other schemes.
  Use the original URL string as its identifier, not a new canonicalized
  value. Preserve legacy explicit fallback IDs and title/company/location
  fallback when no URL exists. Ordinary save/duplicate/read/remove response
  fields and same-owner isolation remain.
- Mongo remains the authoritative owner store. The earlier review candidate's
  versioned 24-hour disposable cache was observed to retain stale results
  after an invalidation failure, even though the Mongo save had succeeded.
  This release candidate removes the saved-job Redis reads, writes and
  invalidations entirely (both v1 and v2 namespaces are ignored). Every
  owner-scoped list explicitly reads the Mongo primary; neither existing
  stale cache nor unavailable Redis can hide a committed mutation in the
  tested sequential flow. No Redis key is deleted, no schema/index migration,
  no other route or shared Redis helper changes. A database error fails
  closed (generic 500) rather than serving stale cached records.
- This trades disposable-cache hits for an indexed owner query on every list;
  the existing userId index and unique userId/jobId compound index are
  unchanged. Existing ordering and response fields are retained. High-volume
  owner histories, concurrent writes/reads, secondary/failover, database
  pool pressure and possible pagination/index tuning still require measured
  production-like evaluation. Explicit primary reads are not a claim of
  linearizable consistency or majority durability across failover.
- Fixed controller diagnostics and generic errors omit request values,
  owner IDs and raw exceptions. All mounted saved-job route responses
  (including authentication rejection) request no-store. Shared Redis
  helper/client diagnostics and the application's global middleware are
  separate audit surfaces; no change to those services.
- Construct the existing card hierarchy, title/meta, View/Remove labels,
  classes and action links using DOM textContent and attributes. Safe View
  links retain new-tab behavior with noopener/noreferrer; invalid historical
  links remain visibly represented by an inert disabled View link. Exact
  valid quoted identifiers remain literal data attributes and are sent
  unchanged on removal. API error messages use fixed text instead of markup.
  The existing remove animation and CSS/layout are unchanged. No dashboard
  HTML, auth UI, styling or visual redesign.

The main auth middleware's implicit default key remains a separate release
gate addressed in the larger PR1 review, not duplicated here. The synthetic
route tests use a random configured JWT key. These changes do not establish
hosted Google/email authentication, production database authorization or
the separate resume-server Redis-only saved-jobs API (which has a different
request contract and no Mongo selector). That API was not touched.

## Verify

From an isolated checkout with the existing locked server dependencies:

```sh
npm ci --prefix server --ignore-scripts --no-audit --no-fund
node --unhandled-rejections=strict --test server/test/saved-jobs-boundary.test.js
```

The tests use the actual Express router and JWT middleware, actual Mongoose
cast (no database connection), two synthetic owners and disposable
collection and Redis stubs. They assert malformed identifier/link requests never
reach the collection, valid URL and quoted fallback IDs behave normally,
duplicate handling, exact title|company|location fallback and same-owner
retrieval/removal remain, every list reads Mongo with primary read preference,
old and new stale cache entries are unchanged, no Redis operation occurs,
a second owner cannot delete the first owner's job, generic errors omit
synthetic secrets, and no-store applies. The stub test alone is not a real
Mongo connection, real Redis, account lifecycle or full-app load test.

An additional actual Mongo smoke uses a fresh standalone MongoDB 8.2.1 bound
only to 127.0.0.1 on a nondefault free port, with a random disposable test
DB and synthetic owners. It runs the exact mounted route, real Mongoose 7.8.7,
Express 4.21.2 and JWT middleware, verifies the actual unique owner/job index,
valid IDs, cross-owner list/delete isolation and immediately visible save/
remove results with stale v1/v2 cache entries left untouched. The shared
Redis client is replaced in-process with a synthetic transport; no actual
Redis server or provider is contacted.

```sh
JOBCLUSTER_SAVED_MONGO_SMOKE_URI='mongodb://127.0.0.1:<nondefault-fixture-port>/?directConnection=true' \
  node --unhandled-rejections=strict --test server/test/saved-jobs-mongo-smoke.cjs
```

Use only an independently created disposable loopback Mongo process and data
directory, never an existing local or hosted database. The test drops only
its own randomly named fixture DB; stop and remove the isolated process/data
folder afterward. The actual Windows smoke and contract rerun passed; no
production database, credentials, hosted API, real user or actual Redis.

Optional actual Chromium regression with preinstalled Python Playwright:

```sh
JOBCLUSTER_SAVED_JOBS_CHROMIUM=/usr/bin/chromium \
  python -B tests/browser/saved-jobs-boundary.browser.py -v
```

The fixture loads the actual component in a local HTML shell, uses only an
invented test token and intercepts every external request; the hardcoded
hosted API URL is fulfilled locally, never contacted. It checks existing card
classes and actions, literal quoted data IDs and text, inert historical
unsafe links, exact removal and generic error without interpreted markup.
For the separate original-component regression set
`JOBCLUSTER_SAVED_JOBS_BASELINE_PATH` to the exact unchanged original
component (blob `07e155d9a9529116a40b766c607e0e847283861b`). It demonstrates
the original attribute and error-markup interpretation using inert markers,
without executing a script link or making an external request. Missing
Chromium or baseline path means those cases are skipped, not verified.

**Review split:** the frontend safe-rendering companion is in [PR #19](https://github.com/Manju10092006/JobCluster/pull/19), independently verified and merged. This PR changes only the Mongo-backed API, tests, and this document. The mounted-route tests and the companion Chromium original/candidate tests passed in an isolated environment with synthetic records. No hosted API or database was contacted. Render service identity, rollback and hosted authorization remain release gates.

## Release/rollback limits

The bound route is in the main `server/` app, which is distinct from the
resume-server Redis-only API. The deployment owner's current JobCluster-1
service mapping and server-tree comparison are a separate operational check.
There is no `/api/saved-jobs/exists` endpoint in this main app; list membership
and the exact owner/job database query implement existence. The test checks
unsupported /exists returns 404 rather than inventing a new route.

Roll forward or back only from the exact independently checked service
artifact. No stored document or shared Redis key is migrated or deleted.
Rollback to the old cache-based implementation can temporarily reintroduce
stale same-owner cached lists (both older v1 and the earlier review v2 TTL are
24 hours from their last write); furthermore, the original controller's
selector and link validation defects return. Do not indiscriminately clear
shared Redis keys or pretend service rollback restores user data; prefer a
forward fix and let unused keys age out. A backup/restore process, hosted
authentication, actual Redis behavior, multi-replica/failover and realistic
full-app performance remain release/operations gates.
