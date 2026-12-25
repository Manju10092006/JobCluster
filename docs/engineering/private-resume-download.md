# Private résumé originals: isolated main release candidate

This branch isolates the public-upload boundary and owner-scoped download from review PR #1. The main ATS naming and 5 MiB upload contract matches the bounded file reader. Legacy history list/detail/delete routes and their behavior are unchanged. The browser download uses its existing bearer token and local blob attachment, without a UI/layout change. Cached-only/missing originals are unavailable. The explicit download-only configuration guard refuses to call JWT middleware when no configured verification secret is present; the existing app startup also requires a secret. This does not rotate or provision a secret or harden all legacy auth routes.

Run in a disposable checkout with synthetic originals only:

```sh
npm ci --prefix server --ignore-scripts --no-audit --no-fund
node --test server/test/resume-download-http.test.js server/test/private-upload-entrypoint.test.cjs
# With pinned local Chromium/Playwright installed separately:
node tests/browser/resume-download-fixture.cjs
```

No hosted data or account is required for these tests. Before rollout: verify that both real signing and verification services have the same strong non-default secret via private configuration, do not inspect or disclose the value; confirm the frontend actually targets the intended backend and deploys in a coordinated order; verify preview using synthetic-only originals and normal owner/signed-out behavior. Blocking public static access before the new client arrives is safer than retaining unauthenticated access; old frontend download may temporarily fail. Existing files and records are neither moved nor deleted by this change. Legacy download links and CDN caches may need separate invalidation; no hosted proof, actual traffic, or deployment is implied.
