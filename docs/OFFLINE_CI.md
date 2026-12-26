# Offline pull-request CI

The workflow runs the existing offline Node contract and browser regressions on a standard GitHub-hosted Ubuntu 24.04 runner for pull requests and pushes to main. GitHub documents [free standard-runner usage in public repositories](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) and [Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions). This review assumes JobCluster stays public. No larger/self-hosted runner, deployment step, stored artifact, cache, paid service, application package change, database, real credential, or production API call is requested. If repository visibility or billing policy changes, reassess before running.

## Checks

- `node --test tests/resume-score-truth.test.cjs`: actual legacy ATS controller + dashboard contract regression; dependency stubs and generated fixture, no services.
- `bash tests/ci-offline-browser.sh`: Chromium fixtures for provider punctuation/link rendering, stale and duplicate job searches, filter/pagination/category state, résumé upload/score truth at 390 and 1440 pixels, and the current saved-jobs DOM boundary. A loopback-only static server serves client files; each browser fixture supplies mock requests and blocks nonfixture requests. The saved-jobs test uses a synthetic fixture token, not an account. The optional historical unsafe-baseline Python demonstration is intentionally not run. A browser failure or timeout fails the job.
- The test script installs only pinned direct fixture dependency versions in an isolated temporary directory (Playwright Core 1.57.0, Sparticuz Chromium 143.0.4, Python Playwright 1.57.0). No app npm install/lifecycle scripts execute, and no lockfiles are rewritten. Package transitive versions are not fully locked; record package integrity/lock in a future dedicated test harness before claiming byte-for-byte reproducibility. The runner selects a supported Node 22 patch rather than pinning the old local test patch. The bundled headless Chromium is limited to isolated synthetic tests, not general browsing.
- Checkout credentials are not persisted; Actions are full-SHA pinned to [checkout v7.0.1](https://github.com/actions/checkout/releases/tag/v7.0.1) and [setup-node v7.2.0](https://github.com/actions/setup-node/releases/tag/v7.2.0). Repository permissions are contents:read only, fork-safe pull_request event (not pull_request_target), cancel superseded runs, 12-minute job deadline plus 90-second browser cases. No secrets are passed explicitly. No live deployment is triggered by this workflow.

## Verification and limits

At review base `a3858ef4ac7db593283f209317825af35f20373d`, dependency-free Node contract ran on a separate Windows temp source slice using exact Git blobs of the test and its three source dependencies (Node 22.14.0): **4 passed, 0 failed, 0 skipped**. The Linux-only bundled Chromium dependency cannot be executed identically on Windows; the new Linux runner shell and browser-package setup have not been executed in this review. Confirm the actual hosted run and each named browser test before claiming the CI is green. Browser tests do not establish visual parity screenshots, real provider integration, actual OAuth, deployed user flows, OCR, database backup/recovery, security audit, or capacity with 100 real users. No app/frontend source changes accompany this workflow.

Local reproduction on a disposable Linux checkout with Node 22, Python 3/pip, curl and standard shell tools:

```sh
node --test tests/resume-score-truth.test.cjs
bash tests/ci-offline-browser.sh
```

Registry downloads in fixture setup require network; the application regression requests are intercepted or loopback only. Tests must run without production secrets. Use a fresh isolated shell with port 8765 available. Hosted failure: inspect the exact job/fixture and log; do not bypass or report a skipped check as passed. Merge/deployment approval is independent of this CI.
