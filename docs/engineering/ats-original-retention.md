# ATS original retention and logging

The main Express ATS handler accepts multipart résumés at `/api/resume/ats`. It now discards the uploaded file when no database write referring to that original was attempted, including anonymous requests, authenticated extraction failures, and cache hits (which save a history row without the new original). It keeps valid authenticated originals for existing owner-only downloads. A rejected database operation can be ambiguous: the file remains if a write might have committed. This is deliberately conservative to avoid deleting an original still referenced by an account.

Controller and Redis helper log fixed events, not uploaded filenames, account identifiers, content hashes, scores, raw parser/driver errors or paths. Unexpected extraction errors return generic guidance; expected input validation remains specific. This does not sanitize unrelated libraries, routes, hosting access logs, or existing records, or change the shared content-addressed cache policy. Staging and durable reconciliation of ambiguous DB writes, retention limits and backup/restore remain open. No data migration or deletion of existing records is performed.

Run in a disposable checkout with an empty `server/uploads` directory:

```sh
npm ci --prefix server --ignore-scripts --no-audit --no-fund
node --test server/test/ats-retention-http.test.js
node --test server/test/ats-skill-http.test.js
```

On 2026-12-24 the new multipart test and five existing regressions passed with Node 24.24.0, installed locked dependencies, synthetic TXT/PDF/DOCX inputs, local Express/Multer and in-process Redis/database substitutes. The new test checks pre-write failure cleanup, anonymous/cache-hit cleanup, successful and possibly committed reference retention, and absence of private fixture values in captured logs. No production accounts, data, service or deployment were used. This does not prove persistent database transaction or hosted retention behavior.
