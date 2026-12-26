# Search order within a provider page

The main Node API's existing `POST /api/jobs/search` route still sends the same
keyword, location and page to the provider. It only changes the order of the returned
page: exact normalized title phrase first, then distinct query terms in title, then
terms in the first 2,048 characters of the snippet. Reviewed equivalents such as
“SRE” and “site reliability engineer” normalize to the same term. Token boundaries
keep Java distinct from JavaScript and preserve C++ and C#. Ties retain the provider
order. The response fields are retained. The server distinguishes explicit empty results from failures; this isolated server change does not update current-main UI behavior. Missing or blank provider job types remain empty in the response rather than being invented; current-main UI may still display a default. The cache key version prevents older
entries from bypassing ranking; those entries expire normally.
The current key hashes the normalized keyword, location, and page as a tuple.
A colon in a keyword or location therefore cannot move text across cache fields.
Routine search messages omit request terms and cache keys.
Search rejects non-text locations and non-positive or unsafe page numbers before
calling the provider; valid integer strings remain accepted. Malformed cache entries
are ignored, and the upstream failure response and logs omit provider details.
Trending jobs and cross-page order are unchanged.

This is alias-aware lexical ranking, not embedding search, eligibility prediction
or résumé analysis. It cannot find jobs the provider did not return, deduplicate
across pages, or prove a person's fit. The ten manually labeled synthetic groups
include aliases, irrelevant terms, ties, no evidence, and snippet stuffing. Fixture
MRR (first grade-3 result) / nDCG@5: provider 0.519 / 0.664, equally weighted raw
token overlap 0.648 / 0.759, reranker 1.000 / 0.996. Nine groups have a judged
relevant result; the all-irrelevant group verifies preservation rather than contributing
to the metrics. These authored fixtures are regression examples, not independently
collected relevance judgments or evidence of production quality.

```sh
node --test server/test/job-rank.test.js server/test/job-rank-route.test.js
```

The test drives the repo's actual route with a local HTTP server, a stubbed provider
and disposable in-memory cache; it sends no real job queries. Verify both a
permission-cleared independent benchmark and actual hosted configuration before
claiming a production lift, and retain the provider order as a comparator.

## Search reliability and regional release checks

The server response distinguishes an explicit empty list from a provider
failure. A timeout or a successful HTTP response without a `jobs` array is treated
as unavailable, not as evidence that no jobs exist. Invalid responses are not
cached; retrying the same search can recover as soon as the provider returns a
valid list. The public search route keeps its existing JSON field names.

The browser defaults to India (and currently calls a Render URL). The checked-in
Node route still sends searches to `jooble.org`. [Jooble's REST guide][jooble-docs]
says keys are country-specific and the global domain's key covers US listings.
Putting Hyderabad in the request does not select the [India portal][jooble-in].
This is a source-code and documentation check, not verification of the deployed
backend, its key or its actual listings.

Before changing the hosted provider:

1. Identify the actual backend service and deployed revision. Verify the approved
   provider country, matching secret, and remaining quota in the hosting/provider
   accounts without copying secret values. Never log full upstream URLs: the key
   is part of the URL.
2. If enabling a region, map an explicit server-side setting to a known provider
   host and use its matching key. Include that region in the cache namespace before
   switching traffic. Do not infer the provider domain from free-text locations.
   Run local fixtures for a software engineering internship in Hyderabad and
   confirm keyword, location, page and the empty/error behavior.
3. Keep load tests on fixtures. The documented default free plan allows 100
   requests per day per country key, resetting at 00:00 UTC. Separately, once the
   exact backend and regional setup are verified, use a small, budgeted smoke
   check and confirm the returned location. A green frontend preview alone does
   not verify results from the backend.

[jooble-docs]: https://help.jooble.org/en/support/solutions/articles/60001448238-rest-api-documentation
[jooble-in]: https://in.jooble.org/api/about

## Provider request resilience

The main `/api/jobs/search` route keeps existing result and explicit-empty envelopes for the current browser's compatibility. An actual upstream `jobs: []` is cached for 60 seconds; successful nonempty results retain the 600-second cache. Provider exceptions and malformed envelopes/rows are not cached. Process-local coalescing shares only identical normalized query/location/page misses; 16 distinct pending searches are admitted at once, while a new miss above that limit returns HTTP 503 with a fixed error. Requests use a 15-second axios timeout and abort signal, no redirects and a 2 MiB response cap. Query/location lengths are bounded to 256/128 characters. This candidate changes no frontend; distinct error presentation and startup ordering remain separate review work.

This is a bounded per-process admission limit, not a distributed provider quota or production capacity claim. Search-specific cache deadlines are described below; the shared Redis client is unchanged. No provider retries or stale result substitution is attempted. The legacy trending GET route is unchanged. Test the mounted Express route with local provider and Redis stubs using `node --test server/test/job-rank-route.test.js`; the fixture checks ordinary results, true empty-cache expiry configuration, malformed/failed responses and retry, simultaneous identical requests, cap and recovery. It does not call Jooble or prove provider timeouts or live throughput.


## Search-only cache failure isolation

The ranked search path now waits at most **500 ms** per cache GET or SET
(subject to JavaScript scheduling) before treating it as a miss or a failed best-effort cache write. This is
a process-local caller deadline, not cancellation of a Redis command already
issued on its socket. Actual unsettled GETs and SETs have separate caps of
128 and 16 respectively; slots stay occupied until their underlying promises
settle, including after a timeout. Requests above either cap bypass that cache
operation rather than accumulating Redis work. A stuck client will therefore
degrade to bounded provider admission (16 distinct flights; HTTP 503 on
overflow); it does not silently reset its Redis slots. No deadline or slot is
retained after command settlement; late rejection handlers remain attached.

Cache lookups that are admitted register a temporary key watcher. At most 128
admitted reads are watched. A provider request starting during an overlapping
slow GET is remembered even if it settles before that GET; the delayed waiter
then uses the same provider outcome rather than a stale cache result or an
unnecessary duplicate request. Watchers are removed when each bounded caller
wait ends. Ordinary cache hit and empty-response fields and the existing
normalized key namespace are unchanged.

A timed-out SET cannot be recalled. For that key, no additional writes are
issued while the earlier command remains outstanding. A timed-out write
quarantines cache reads of that key until a confirmed timely replacement
write succeeds or the original timestamp TTL expires. A bounded quarantine
(128 keys) avoids silently evicting uncertain results; if exhausted, all
search cache reads are temporarily bypassed for the maximum original TTL
(600 seconds from overflow). This is a conservative degraded-cache policy,
not a distributed fencing protocol; other server processes may still see
a late written value. Cache reads reject entries larger than 2 MiB before JSON
parsing, malformed formatted rows, missing/future timestamps, and original
timestamp ages of 60 seconds (empty) or 600 seconds (nonempty). Writes also
skip malformed rows and payloads exceeding 2 MiB. Thus even a late SET cannot
extend eligibility beyond that original timestamp within this process.
These bounds begin after a raw value reaches the driver; they are not a Redis
server-side value-size or memory limit. Clock skew can cause valid values to
be ignored, which is intentional fail-open behavior for this disposable cache.

Only the ranked search endpoint uses this helper. The Redis client,
middleware, trending jobs, saved jobs, history and other persistence paths
are unchanged. No new queue or retry is created. Operational follow-up:
monitor timeout/bypass and provider error rates, verify production Redis
connection/command settings and distributed cache invalidation before rollout,
and consider per-instance/region capacity using measured live load. Do not
restart or replace a shared Redis client from this path.

```sh
node --unhandled-rejections=strict --test server/test/job-search-cache.test.js server/test/job-rank-route.test.js
node server/test/job-search-load.cjs
```

The cache tests exercise never-settling promises, actual unresolved slot
limits and recovery, rejection after timeout, late successful SET quarantine and
replacement, invalid/oversized/expired rows, quarantine overflow, immediate cache errors, and an
actual mounted Express route with a stale GET arriving after its overlapping
provider completed. The previous 100-client fixture also remains compatible:
170 requests total, 39 provider invocations, 170 cache reads, 36 successful
cache writes, peak 16 provider requests, 16 deliberate overload responses, and
zero transport errors in the local stub workload. These are loopback
synthetic results, not evidence of full-app or real Redis/provider capacity.

## Reproducible 100-client synthetic fan-out

To exercise the **mounted Express POST search route** without consuming Jooble
quota or using a real Redis instance, install the existing locked server
dependencies in an isolated checkout and run:

```sh
npm ci --prefix server --ignore-scripts --no-audit --no-fund
node server/test/job-search-load.cjs > /tmp/jobcluster-search-load-observed.json
```

The harness starts the actual `routes/jobRoutes.js` on ephemeral
`127.0.0.1` only, with the real search controller and ranking code. It replaces
Axios provider calls and `redisSafe` before loading the route, sets a synthetic
provider credential, and sends independent HTTP connections with no real
provider, Redis, database, authenticated user, résumé, or other app traffic.
On assertion failure it exits nonzero; the JSON report is produced only after
all assertions pass.

### Deterministic workload and expected assertions

Warm one nonempty and one explicitly empty cache key, then dispatch **100
concurrent synthetic HTTP clients**:

- 16 distinct cold keys × 4 identical/canonical-equivalent waiters = 64
  clients. Their provider calls are held behind a fixture gate to occupy the
  16 admission slots. Two distinct keys return a synthetic provider exception,
  one returns a valid empty list, and thirteen return valid nonempty results.
- 16 additional distinct misses enter after those slots are occupied and
  must receive the fixed HTTP 503 busy response, not a provider call.
- 20 clients request the two pre-cached keys (10 each).

The expected 100 outcomes are **62 nonempty searches** (52 provider-path
responses including coalesced waiters and 10 positive cache hits), **14 valid
explicit-empty responses**, **8 provider-failure responses** (HTTP 200 with
`success:false,error` for the two failing distinct calls), and **16 intentional
HTTP 503 overload responses**. HTTP 200 alone is not success. Empty responses
are completed searches but not positive listings. Backpressure and provider
errors are not counted as successful searches. Exactly 16 provider calls and
at most 16 provider requests in flight are expected in that wave; 48 shared
waiters should not create additional calls. The fixture validates the complete
query/location/page tuple, cache isolation, normalized equivalent requests and
response type.

When the fixture provider recovers, the 18 previously failed or busy distinct
keys are retried in batches of 16 and 2. All must recover without a cached
error, then 34 replay clients must use the cache with no new provider calls.
A logical 61-second advance checks positive/empty TTL configuration (not real
Redis wall-clock expiry). A separate 12-client same-key wave simulates the
`redisSafe` unavailable return values (GET null/SET false), verifies a single
shared provider call, and then proves re-fill and cache hit after recovery.
The expected whole run is 170 synthetic HTTP requests, 39 provider invocations,
36 successful cache writes (33 positive/3 empty) and zero transport errors.
The existing GET trending endpoint is not part of this harness.

### Interpretation and limitations

Report fields count actual fixture provider invocations and sampled peak
provider in-flight requests, HTTP status codes and classified outcomes, plus
nearest-rank p50/p95/max request durations overall and by outcome. The timing
includes local TCP setup, configured fake provider delay (20 ms), fake Redis
GET/SET delays (2/5 ms), an artificial provider gate and hold (25 ms), and
test-host scheduling. The 30-second fixture gate and 45-second test-client
timeout accommodate slow shared test hosts; they are **not** service latency
objectives, and the fake provider deliberately does not emulate the real
15-second Axios abort or a real quota. The harness checks the configured
15-second timeout/abort signal, redirect and response-size options but does not
prove actual upstream enforcement. Timing varies substantially by machine or
concurrent host activity.

RSS/heap memory values are sampled every 5 ms for the **whole fixture Node
process** (HTTP clients, Express, fake provider/cache, and controller), not
backend-only memory or a hard peak bound. The observed JSON is a machine/run
snapshot, not a repeatable latency guarantee. This single-process, loopback
fixture establishes bounded **provider admission under this workload**, not
100 real users, sustained internet traffic, distributed quotas, actual Redis
commands, cache storage/memory budgets, late stale cache-read behaviour,
full-browser/auth/upload/history, or production deployment capacity. A real
provider request must not be made from this harness.

Before hosted promotion, separately verify the exact Render service/revision,
regional Jooble configuration and approved quotas, verify actual Redis connection/command limits and global/distributed admission as needed,
exercise long-duration mixed workloads and cancellation, and confirm actual
user flows, monitoring, failure recovery and rollback. Introduce Redis queues,
Kafka/RabbitMQ, or additional replicas only when real measurements justify the
complexity.

### Cache-resilience follow-up observation (December 26, 2026)

With the bounded search-cache wrapper applied, all nine mounted/contract/ranking tests passed under strict unhandled-rejection handling. The unchanged actual Express 4.21.2 / Axios 1.13.2 synthetic load harness passed again: 100 concurrent requests, identical expected classification and provider/cache counts, peak 16 provider requests, 48 coalesced waiters, 16 intended overload responses, 18 recovered retries, zero transport errors across 170 requests. The exact run snapshot is [job-search-load-cache-resilience-observed.json](job-search-load-cache-resilience-observed.json). Wave p95 475.95 ms and sampled whole-fixture peak RSS 63.76 MiB were observed on a shared host; this is not an improvement attribution, latency guarantee, or live capacity claim. The earlier observation is preserved separately. Tests specifically exercise delayed/never-settled/rejected cache operations and process-local quarantine; they do not prove driver cancellation, real Redis storage or distributed behavior.
