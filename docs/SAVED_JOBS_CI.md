# Saved-jobs backend CI (review gate)

The separate workflow `.github/workflows/saved-jobs-boundary.yml` runs on server changes and changes to itself, for pull requests and main pushes. It uses the [standard free runner for public repositories](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) (Ubuntu 24.04), Node 22, a 10-minute deadline, concurrency cancellation, and read-only repository permissions. No deployment, app startup, database service, stored artifact, package cache, real secrets or provider requests. Checkout credentials are not persisted. Actions use exact commits for [checkout v7.0.1](https://github.com/actions/checkout/releases/tag/v7.0.1) and [setup-node v7.2.0](https://github.com/actions/setup-node/releases/tag/v7.2.0). The existing frontend offline workflow remains unchanged; this job is independent and intentionally path-filtered.

Local reproduction from an isolated checkout:

```sh
cd server
npm ci --ignore-scripts --no-audit --no-fund
node --test test/saved-jobs-boundary.test.js
```

The committed server lock (v3) supplies Express 4.21.2, jsonwebtoken 9.0.2 and Mongoose 7.8.7. Installation fetches dependencies from the package registry; lifecycle scripts, audit/fund requests and cache persistence are disabled. The test uses the actual locked Mongoose model to check cast behavior without database connection, then the real Express router, JWT middleware and controller with two synthetic owners and in-memory model/Redis fixtures. The server binds only to 127.0.0.1 on an ephemeral port and shuts down. It checks scalar IDs, URL validation, owner isolation, primary-read preference, stale cache bypass, no-store responses and sanitized errors. No real Mongo/Redis or account/provider requests are made.

Review evidence at exact PR20 head `37edac069ef1ac03137f70fae7cca3d080a2c12c`: separate Windows temp source slice with verified Git blobs for the test, controller, router, auth and Redis middleware, model, package and lock; Node 22.14.0/npm10.9.2. The exact install added 213 packages and the test passed **2/2**, no failures or skips, 3.45 seconds; the lock blob stayed `6fb14cc51a8a11ef4deebce538b4ceee9b1f89`. No hosted CI execution has occurred for this proposed workflow yet. Check its actual run before claiming hosted success.

The real disposable Windows Mongo smoke is a separate milestone; this CI is not proof of production Mongo topology, replica failover, load, backup/restore, JWT key configuration, live sign-in, or deployed authorization. The locked Multer 1.x installation emits a deprecation warning; package security updates remain separate. This does not change dependencies, live routes, or any frontend. A path-filtered job may not run on unrelated PRs; do not treat skipped execution as a pass or make it a universal required check without planning for path-filter behavior. If repository visibility/billing changes, reassess runner cost before running.
