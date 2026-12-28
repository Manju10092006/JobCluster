# ATS multipart boundary CI

This independent workflow covers the actual Multer 2.5.0 upload routes in both JobCluster services. It runs for relevant server/test/workflow changes on pull requests and main pushes using the [standard GitHub-hosted runner free for public repositories](https://docs.github.com/en/actions/reference/runners/github-hosted-runners), Ubuntu 24.04, Node 22, 10-minute deadline, concurrency cancellation, read-only repository access. No app startup/deployment, provider or DB service, credential, persistent checkout credential, cache, or artifact upload. Actions use exact verified [checkout v7.0.1](https://github.com/actions/checkout/releases/tag/v7.0.1) and [setup-node v7.2.0](https://github.com/actions/setup-node/releases/tag/v7.2.0) pins. The existing frontend and saved-jobs workflows are independent and unchanged.

Local reproduction in an isolated checkout:

```sh
npm ci --ignore-scripts --no-audit --no-fund --prefix server
npm ci --ignore-scripts --no-audit --no-fund --prefix resume-server
node --test --test-concurrency=1 tests/multer-main-compat.test.cjs tests/multer-malformed-http.test.cjs
```

The two committed lockfiles contain exact Multer 2.5.0 and Busboy 1.6.0 with integrity fields and official npm registry resolutions. The tests themselves assert installed Multer version and mount the actual ATS routes with local Express on ephemeral 127.0.0.1 ports, synthetic TXT inputs, no Authorization or user account; the server Redis module is mocked. Ordinary multipart, health response, size limit, wrong field, unsupported type, missing boundary, truncated body, duplicate file, actual partial write followed by socket abort, subsequent recovery and upload-directory cleanup are exercised. The two files are serialized because they both inspect the same service upload directories. No real account, resume, database connection, OCR model, external API or live port is used. Package downloads from the registry are setup, not provider requests.

Review evidence at exact PR5 `657452445ac2c9d43b3c3980e8a1e55b472a724d`: both test contents, service manifests/routes and lockfile metadata checked at the commit. The preceding Windows verification of the two actual test files reported 4/4 passed. This workflow candidate was syntax/security checked only, and has not yet run its exact hosted command. Verify the actual hosted result before claiming CI success. Server lock blob `e3959d28771629b35953412c4498180466ebc861`; resume-server lock blob `98971ec79d4c68ead7e0a3cf39b8d7c5712a8e78`. No package, route or UI edits.

Passing multipart tests does not prove all upload formats/OCR, authenticated object authorization, production proxy limits, load/concurrency, dependency-wide security, recovery or real deployment. A path-filtered workflow may skip unrelated changes; skipped execution is not a passing test. Reassess free-runner assumptions if visibility or billing changes.
