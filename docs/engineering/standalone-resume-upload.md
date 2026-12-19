# JobCluster: standalone resume upload checkpoint

Base: `4b5ad34a3ef277aead98789a7f75d1f19beda983`, branch `dot/jobcluster-upload-hardening`.
The working copy was created separately so changes in the original checkout stay in place. Nothing was pushed or deployed.

## What changed

The standalone `resume-server` now stages uploads under a randomly named OS temporary directory outside the repository, using a random name for each upload and no static upload route. The upload accepts exactly one `resume` file with a supported extension and matching declared MIME type, up to five MiB. The controller removes staged files after analysis, no longer logs original filenames, and does not send parser error details to callers. Responses from the upload route are marked `Cache-Control: no-store`. The checked-in dashboard only appends the `resume` field.

## Verify on Windows

From this worktree:

```powershell
npm.cmd ci --prefix resume-server --ignore-scripts --no-audit --no-fund
node --test resume-server/test/ats-http.test.js
git diff --check
```

Verified on Node 22.14.0: six loopback HTTP cases using synthetic content: valid TXT, missing upload, declared type mismatch, unreadable short TXT, over the size limit, and multiple files. Temporary staging was empty after each case; the success and mismatch responses included the no-store header. The temporary directory is created under the OS temp root; Windows ACLs were not independently audited.

## Boundaries and next step

The HTTP suite mounts the actual standalone Express ATS router. It does not test the dashboard, public endpoint, browser sign-in, live job API, database, Redis, or the separate main server and its authenticated resume-history path. Those paths must be tested with disposable local fixtures and no real credentials. The content-type check is a compatibility filter, not byte verification or a security scanner. The process uses best-effort exit cleanup and an abrupt kill may leave files in OS temp.

Next checkpoint: identify which service the dashboard's configured endpoint actually routes to, make the dashboard API origin configurable for local fixtures, then validate signed-in resume-history persistence and ownership on the main API. Do not change shared production settings before verifying the local flow.
