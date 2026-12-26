# Rejected ingress cleanup experiment — evidence only

This is a separate candidate against exact PR16 stage blob
`a7dddeb4de31f8ea6e2f0079f2c0d78afceea1fe` and frozen local load manifest
`cdc82d0480fc1e413787c43902c9a6348d9e2dd81f75ca6614f99832fc0bd302`. **Do not
promote or merge this candidate as an ingress fix.** Keep the active stage
unchanged. The benchmark baseline and both candidate reports are preserved
unchanged for research. This is not production capacity or hosted traffic.

## Hypothesis and fixed limits (declared before candidate measurements)

An HTTP busy response followed by socket closure with unread request bytes
can produce a TCP reset; a small listen backlog can also affect connection
scheduling. Those are hypotheses, not proven causes of every reset. The
candidate keeps backlog four, handler slots four, analysis admission one,
original absolute header/body read deadline, parser/worker deadlines and
overload status unchanged. It introduces only bounded transport cleanup:

- A busy handler after valid authentication/host/length checks may discard
  a known small request body no larger than **16 KiB**, for at most **50 ms**
  and never beyond the original absolute read deadline. It uses bounded
  read1 chunks; no parsing, model admission, queue, persistence or retained
  payload. Larger bodies are not drained at all; fail fast as before.
- A connection rejected at the four-handler boundary may discard at most
  **16 KiB** of immediately readable socket bytes, nonblocking, with a
  **5 ms** opportunistic duration. No waiting for bytes in the accept loop.
  The same fixed 503 is attempted, and the socket closes. This cannot
  guarantee the client sees the response.

No cap, fixture, threshold or retry was changed after seeing results. Both
candidate repeats use the same pinned artifact, genuine TXT/DOCX/PDF
fixtures, exact unique expected report manifest and natural 5/20/100 bursts
as the baseline. Each still includes the held-upload overload probe and
one sequential retry of only missing clients.

## Observations (all outcomes, not just HTTP success)

Each cell is valid completed / intentional 503 / transport resets in the
initial natural burst. All logical clients recovered via the measured
sequential retry after each run.

| Run | 5 clients | 20 clients | 100 clients |
|---|---:|---:|---:|
| Frozen child baseline | 1 / 4 / 0 | 7 / 13 / 0 | 12 / 50 / 38 |
| Root independent baseline repeat | — | — | 15 / 64 / 21 |
| Bounded cleanup repeat 1 | 1 / 4 / 0 | 5 / 9 / 6 | 13 / 53 / 34 |
| Bounded cleanup repeat 2 | 3 / 2 / 0 | 5 / 13 / 2 | 21 / 49 / 30 |

The root independent baseline repeat confirms substantial host/run variation;
its 100-client resets were lower than either candidate repeat. Child baseline
100 all-outcome p50/p95/p99 were 2154/4253/4359 ms, repeat 1
3300/7365/7389 ms, repeat 2 2626/5128/5155 ms. Initial valid-completion rates
at 100 clients were approximately 2.59/s, 1.71/s and 3.89/s respectively.
Sampled resident worker RSS was approximately 13.77 MiB in all runs. Peak
analysis and handler admissions remained one and four, respectively; zero
duplicate valid client results and zero recomputations of unobserved
completed reports; all 100 recovered after retry. No mismatch or invented
score was accepted. Full per-outcome latency, resource and recovery evidence
is in the exact reports.

The candidate reduced resets relative to the first child 100-client baseline
but not the independent baseline repeat, introduced resets in both 20-client
repeats, and worsened 100-client tail latency relative to the first baseline.
It is **not a reliable improvement** and does not isolate whether individual
resets originated at backlog overflow, socket close with unread data or
another transport/scheduling behavior. Cloud Linux tcp_abort_on_overflow
observed 0, somaxconn 4096 and tcp_max_syn_backlog 1024; no sysctls changed
and these readings do not establish a packet-level cause. There is no
basis to tune caps further on these same observations or deploy this code.

Three focused cleanup tests passed: actual held-upload busy small/trickle/
large requests never entered adapter, original deadline and 16 KiB cap
preserved, opportunistic socket discard bounded/no wait. Existing six
transport tests and actual file-backed resident HTTP smoke passed as well
(10 total); existing modified-artifact test could not create a temporary
directory in the child read-only environment, and was not counted as passed
in this candidate run. No real data, external network, host or provider
traffic was used.

## Production architecture decision

Use maintained standard HTTP ingress/server infrastructure rather than
turning the synthetic stdlib listener into a public API by adjusting a drain
or socket backlog. Terminate TLS at approved ingress, authenticate and
authorize first, enforce per-owner and global request/rate/header/body/
deadline limits, and apply bounded admission before allocating parser/model
work. Return explicit 429/503 and a safe Retry-After when the protocol and
available capacity allow; handle disconnect/cancellation explicitly.
Protocol-aware ingress may reject before body transfer (e.g. supported
Expect/100-continue clients) or bound any required upload buffering/spooling;
do not add unbounded application threads or drain unbounded excess bodies.
Browser multipart clients, slow uploads and large files must be tested
explicitly. Document rejected requests separately from accepted work,
correlated by an opaque request ID without logging a résumé or bearer.

Measure HTTP ingress, parser including Poppler subprocess CPU/memory, local
inference, admission wait, persistence and response latency independently.
Evaluate a deliberately bounded local resident worker pool only if actual
representative measurements identify worker/parser concurrency as the
bottleneck and available hosting memory/CPU justifies it. Any async upload
queue must have explicit maximum depth, owner scoping, expiry/deadline,
cancellation, durable receipts where appropriate, and overload semantics.
Do not introduce Redis, Kafka, RabbitMQ, Elasticsearch or database sharding
simply to make the project appear scalable.

Validate sustained representative workload ramps, not just one synthetic
burst, with actual hosted auth/authorization, upload sizes/formats, memory,
timeouts, cancellation, persistence, backup/restore, traffic costs,
monitoring and rollback. Require actual success/transport/rejection
objectives and consented parser/model quality evaluation before production.
One cold synthetic one-slot stage and sequential retry recovery establish
neither commercial ATS accuracy nor 100-user concurrent production capacity.

## Archived, deliberately inactive candidate

The active `ats_http_stage.py` is unchanged. Exact rejected source and focused tests are stored as non-importable `rejected-ingress/ats_http_stage.py.disabled` and `rejected-ingress/test_ats_http_ingress.py.disabled`. To reproduce solely in a separate disposable checkout, copy these two archived files over their corresponding filenames inside that checkout's experiment directory. Never replace the active stage in an ongoing service or PR. Then run the focused tests and the original stage tests with the pinned model as documented in HTTP_LOAD.md. The root independent file-backed repeat passed all 3 focused and 8 original stage tests, including altered-artifact rejection that was unavailable in the first read-only run. The negative performance decision is unchanged; the two recorded benchmark repeats, independent baseline and limitations are preserved exactly.
