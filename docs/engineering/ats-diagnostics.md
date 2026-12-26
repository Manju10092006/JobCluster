# Standalone scanner diagnostics

Each completed upload logs an `ats_upload` JSON event with a generated request
ID, time, duration, status and outcome. The same ID is returned in
`X-Request-ID`. The observer does not read the request or result, and replaces
progress logs that previously included uploaded size, text length and score.
Fixed error messages about parsing and cleanup remain, without filenames,
document content, credentials, or result fields.

## When the scanner fails

1. In staging, check the process and ATS health endpoint, then run the
   loopback smoke test below. The health endpoint alone does not prove that
   upload, parsing, or temporary-file cleanup works.
2. Find the request ID in the response headers and in the structured logs.
   Group by outcome. Rejections and disconnects are distinct from server
   failures. An `ocr_busy` event with HTTP 503 means this process already has
   an image OCR job. Respect `Retry-After` and check whether a subsequent
   image upload succeeds and text uploads still work. Track sustained
   `ocr_busy` separately as a capacity signal; unmarked 503s still count
   as server errors. For sustained server errors, inspect staging disk space and
   permissions, the parser runtime, and the most recent release. Use only
   synthetic TXT, PDF, or image fixtures when checking a suspect file type.
3. If a new release caused the failure, follow the approved rollback procedure,
   then recheck a synthetic upload and monitor the server error rate and latency.
   Do not upload or paste a real résumé into a ticket.
4. For a cleanup warning, restrict access to the staging directory and follow
   approved retention procedures. Do not remove a live process's working
   directory. This service does not back up history; the separate history
   service needs its own database restore drill.

```sh
npm ci --ignore-scripts --prefix resume-server
node --test resume-server/test/ats-observer.test.js resume-server/test/ats-http.test.js
```

This change adds stdout events only. No hosted dashboards, alerts, retention
policy, or production deployment were configured.
