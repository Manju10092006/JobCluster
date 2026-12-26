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
