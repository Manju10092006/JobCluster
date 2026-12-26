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

This is a bounded per-process admission limit, not a distributed provider quota, Redis command deadline, or production capacity claim. No provider retries or stale result substitution is attempted. The legacy trending GET route is unchanged. Test the mounted Express route with local provider and Redis stubs using `node --test server/test/job-rank-route.test.js`; the fixture checks ordinary results, true empty-cache expiry configuration, malformed/failed responses and retry, simultaneous identical requests, cap and recovery. It does not call Jooble or prove provider timeouts or live throughput.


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
regional Jooble configuration and approved quotas, enforce explicit Redis
timeouts/key/response limits and global/distributed admission as needed,
exercise long-duration mixed workloads and cancellation, and confirm actual
user flows, monitoring, failure recovery and rollback. Introduce Redis queues,
Kafka/RabbitMQ, or additional replicas only when real measurements justify the
complexity.
