# Dependency readiness CI

This independent backend review gate runs the real startup/readiness contract and real Mongo driver refusal smoke for relevant pull-request changes and pushes to main. The standard [public GitHub-hosted runner is free](https://docs.github.com/en/actions/reference/runners/github-hosted-runners); Ubuntu 24.04, current Node 22 patch, read-only contents permission, 10-minute deadline, cancellation of superseded runs. Checkout credentials are not persisted; no cache, hosted DB/Redis service, deployment, provider, artifact upload or production secret. Full official action pins: [checkout v7.0.1](https://github.com/actions/checkout/releases/tag/v7.0.1) and [setup-node v7.2.0](https://github.com/actions/setup-node/releases/tag/v7.2.0). Existing offline frontend and other backend workflows are unchanged.

## Local reproduction on isolated checkout

Use a fresh shell with no actual application configuration and no `server/.env` file or symlink. Do not execute against the user's active checkout, production config, or existing database.

```sh
npm ci --prefix server --ignore-scripts --no-audit --no-fund
if [ -e server/.env ] || [ -L server/.env ]; then exit 1; fi
unset MONGODB_URI REDIS_URL JWT_SECRET JOOBLE_API_KEY RABBITMQ_URL PORT NODE_ENV
node --test --test-concurrency=1 server/test/dependency-readiness.test.js server/test/dependency-readiness-driver-smoke.cjs
```

The committed server lock (v3) pins Express 4.21.2, Mongoose 7.8.7 and Redis 5.10.0 with official npm registry URLs; no lifecycle scripts or audit/fund requests. The first test file uses actual Express app/entrypoint with synthetic dependency and route stubs, tests liveness vs readiness, startup and retry, optional cache unavailability, monotonic deadlines, single in-flight operation, disconnect/reconnect, fresh primary ping requirement, stop behavior, partial routes and missing configuration, sanitized logs, and no-store 503 responses before application work. There are no real provider, Mongo or Redis connections in this suite.

The second test intentionally invokes the **real locked Mongoose driver**, against an ephemeral nondefault loopback port that it reserves and then releases, with synthetic URI and key, no Mongo daemon or database. Redis and application routes are stubbed; the test verifies a real refusal settles, the HTTP listener stays live but unready, no private route executes, and raw driver/URI/fixture values are not logged. The app is pinned by the fixture to an ephemeral 127.0.0.1 port. It shuts down HTTP and disconnects Mongoose. An unexpected port collision/refusal failure is a failed test, not grounds to connect elsewhere. Run the two files serially to avoid needless simultaneous startup/timer work.

Review base `f5643a29be67617a5af6394eb4f427f899a3a4ae`: exact test sources, app/entrypoint/dependency helpers and lock metadata reviewed; `server/.env` is absent from the exact tree. The lock blob is `6fb14cc51a8a11ef4deebce538b4ceee9b1f1b89`. Prior Windows verification at this candidate reported 10/10 readiness test entries plus 1/1 actual driver refusal smoke. This CI proposal does not claim a new combined local run or any hosted pass. Its syntax/security assertions were checked; inspect the actual hosted step results before calling it green.

These are local readiness/failure contracts, not evidence for production Mongo authentication, successful real primary/replica failover, Render configuration, hosted JWT, Redis health, load/backup/recovery, dependency security audit or deployment. Path-filtered jobs may skip unrelated changes; skipped execution is not a passing check. Reassess free runner assumptions if repository visibility or billing changes.
