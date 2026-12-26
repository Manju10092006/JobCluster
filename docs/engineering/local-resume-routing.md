# Dashboard resume endpoint checkpoint

The dashboard used to send its upload to the hosted analyzer even when opened on
localhost. That made a local test dependent on an external service and risked
sending a real document or browser token during development.

The existing HTTPS deployment still selects its existing endpoint. A dashboard
served on loopback sends just the multipart resume to the standalone analyzer
at `http://127.0.0.1:5001/api/resume/ats` and does not read or forward the browser
token. File previews and non-loopback insecure HTTP fail with an instruction to
use localhost or HTTPS. The route is chosen in code, not by a user URL parameter.
The request retains the 60-second timeout through response parsing and does not
log the parsed resume result.

## Verify

- Node 22 or newer: `node --test tests/resume-api.test.js`. The transport is a
  stub, but endpoint selection, token access and native multipart construction
  are real. All documents and token values in the tests are synthetic.
- For Windows integration, use the separate JobCluster upload-hardening
  worktree. Review the routing patch against the local dashboard before adding
  it. With the loopback analyzer and browser dashboard running, upload a synthetic
  text fixture and verify that the browser posts to port 5001 without an
  Authorization header. Verify the UI renders the result without contacting
  the hosted analyzer. This is a separate test from the unit-level checks.
- No OAuth, shared account history, live backend, or 100-user workload is verified
  by this change. The standalone analyzer deliberately does not persist history.
  The main authenticated API and its data lifecycle need a separately tested
  integration. Local testing should never use real resumes.

## Score display

The dashboard now displays the backend's supplied 0–100 rule score and the
count of detected skills. The previous four visual sub-scores included random
values and had no separate measurement behind them. They are removed. A
missing or invalid score displays as unavailable, not zero. This change does
not train a model or estimate hiring outcomes.

With Playwright and Chromium installed, run
`node tests/resume-api.browser.cjs`. If using a system browser, set
`JOBCLUSTER_TEST_CHROMIUM` to its executable path. The smoke intercepts all
network requests, uses a synthetic analyzer response, and asserts both the
loopback upload and the rendered score. It is separate from the CLI analyzer
smoke and does not verify the production page, account history, or external
providers.
