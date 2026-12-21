# Search order within a provider page

The main Node API's existing `POST /api/jobs/search` route still sends the same
keyword, location and page to the provider. It only changes the order of the returned
page: exact normalized title phrase first, then distinct query terms in title, then
terms in the first 2,048 characters of the snippet. Reviewed equivalents such as
“SRE” and “site reliability engineer” normalize to the same term. Token boundaries
keep Java distinct from JavaScript and preserve C++ and C#. Ties retain the provider
order; the response fields and frontend do not change. The search cache key version
keeps older entries from bypassing this order (those entries expire normally).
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
