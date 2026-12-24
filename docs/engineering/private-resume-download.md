# Authenticated original résumé downloads

The main jobs API no longer publishes the uploads directory. An existing
history download uses the owner-authenticated `GET /api/resume/download/:id`
route. The route selects the history row for the authenticated account,
accepts only existing canonical stored filenames, checks the original is a
bounded regular file and returns a generic attachment, with no-store and
nosniff. The frontend uses its existing bearer session in a fetch; neither
the token nor the original storage filename is put into the URL. Existing
cached-only records with no original remain unavailable. The visual layout
does not change.

Run `node --test server/test/resume-history-http.test.js
server/test/resume-download-http.test.js server/test/private-upload-entrypoint.test.cjs`
after installing the locked server dependencies. All fixtures are synthetic
and local. The actual server entrypoint test replaces unrelated routers,
database and provider dependencies. Do not test against real applicant files.

This change does not migrate or encrypt storage, change existing automatic
history retention, resolve previously cached CDN responses, or prove hosted
authorization. Review the deployed route and hosting/CDN cache policy with
authorized synthetic staging before promoting. Audit existing stored originals,
retention, backups, and deletion separately; do not delete real records or
search for exposed originals as part of verification.

For the existing download action, run the isolated Chromium fixture using
Playwright Core 1.49.1 and packaged Chromium 131.0.1 in a separate test
dependency directory (set NODE_PATH to its node_modules). Command:
`node tests/browser/resume-download-fixture.cjs`. It serves only the existing
script and a minimal local button, intercepts the exact API request, blocks
other external requests, and verifies genuine downloaded bytes and the
existing unavailable-original message. It is not a dashboard/CDN or hosted
backend verification.
