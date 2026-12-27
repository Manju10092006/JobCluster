# Job search request deadline and recovery

The current Jobs screen has two existing request paths: fresh searches POST to the configured Render URL (query/location body), and the legacy append helper POSTs to the same-origin /api/jobs/search endpoint (keywords/location/page). Previously both awaited fetch and response.json without a time limit, so an unresponsive server could keep an identical query deduplicated indefinitely. Search generation already rejected stale results, but did not cancel their transport.

This change keeps the current UI and API payloads intact. Both paths share a twelve-second client deadline spanning response headers and JSON reading, and an AbortController. Fresh searches abort superseded searches or appends; generation and controller ownership prevent stale cleanup from clearing a newer request. The abort race also releases UI state if a custom transport does not honor the signal. There are no automatic retries. Users can submit the same query again after failure. A failed append leaves existing jobs and rolls back to the same next page. A successful empty append stops paging and restores the normal results count rather than leaving a stale failure message.

The existing unavailable and empty-result messages, filters, pagination, save actions, DOM design, colors, typography, and animation remain unchanged. The twelve-second bound is a foreground browser deadline; background tabs and overloaded event loops may delay timer execution. Cancellation is best-effort: it cannot guarantee that the remote service stops an already accepted operation. No backend capacity or availability claim is made. A cold or unavailable backend may exceed twelve seconds, in which case the current unavailable message accurately reports the failed search.

## Regression checks

- node --test tests/job-search-deadline.test.cjs
- Optional baseline witness: set JOB_SEARCH_SOURCE to the previous main.js and run the same test. Its synthetic timer advances without waiting for a real network or 75 seconds.
- With pinned playwright-core 1.51.1, select an isolated system Chrome via BROWSER_EXECUTABLE and run tests/browser/job-search-deadline.browser.cjs at WIDTH=390 and WIDTH=1440. If using the existing bundled Linux Chromium workflow, omit BROWSER_EXECUTABLE and provide the local bundled browser dependency.
- Exact original HTML and local script/style files are served from a disposable loopback root; all provider requests are intercepted with fictional responses, external assets blocked and decorative libraries stubbed. Actual browser clock covers delayed headers, same-query manual retry, superseded results, append timeout and page retry, genuine empty, existing filtering and pagination.

No real provider, account, token, résumé, user data, production request, hosting changes or deployment was used. These checks are functional regression evidence, not a claim of pixel parity or production server recovery.
