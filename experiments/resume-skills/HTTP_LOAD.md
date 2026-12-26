# Synthetic local ATS HTTP worker fan-out

This benchmark drives the exact review-only PR16 HTTP stage (head
`5bf73cd4527fb2b9667fc0897bcc4ea42781d0d5`) and one actual resident local
worker using the frozen retrained-token artifact SHA-256
`fbc814123bbc3e66e26a1a109f536e5b7e03db368965a35e7162f2552d2a0571`.
It is not the browser bridge, auth, hosted backend, production load, real
résumés or 100 users. No external API, data, provider, account, queue or
deployment. The existing stage's four handler slots and one admitted analysis
are unchanged.

## Reproduce

Generate the exact artifact from separate PR13 generator checkout as in
HTTP_STAGE.md (pinned revision `0eaee05a765574d65fb5bdb236f00e66b4a6e8f2`):

```sh
python -B experiments/resume-skills/context_skill_model.py \
  --retrained-model /tmp/retrained-token-model.json > /tmp/context-development-report.json
sha256sum /tmp/retrained-token-model.json
```

From isolated PR16 plus this review harness, Python 3.10+ on POSIX and
preinstalled Poppler for PDF cases:

```sh
python -B -m unittest discover -s experiments/resume-skills -p test_ats_http_load.py -v
python -B experiments/resume-skills/ats_http_load.py --run-synthetic-load \
  --model /tmp/retrained-token-model.json > /tmp/ats-http-load-observed.json
```

Explicit synthetic flag required; production mode refuses. The harness creates
its own ephemeral loopback listener and capability, one resident worker, and
genuine small generated TXT, DOCX and simple native PDF fixtures. It supplies
the same fictional job description and explicit selected skills in JSON-base64
bodies. PDF is omitted and reported if system Poppler unavailable. No browser
or production UI route is involved. The CLI exits nonzero on invariant failure;
a report is emitted only after successful accounting and recovery.

## Frozen protocol and accounting

Before starting the listener, generate all distinct logical fixtures and
compute exact expected reports from direct native extraction plus the pinned
rubric/model. SHA-256 of canonical manifest (ID, format, raw hash and expected
report hash) is recorded. All raw hashes and expected report hashes must be
unique, so a mismatched report is detected even when content dimensions are
similar. DOCX ZIP timestamps are fixed; compressed bytes can depend on zlib
implementation. Neither labels nor thresholds are selected after load.

Warm one valid file per supported format. A separate deterministic probe holds
one partial upload across four independent attempted uploads, checks that
all four receive fixed intentional 503 and no worker starts until the held
upload is completed, then verifies the held report. This probe demonstrates
admission behavior, not natural scan latency.

Dispatch three independent socket bursts of 5, 20, and 100 simultaneous
clients with a barrier, no connection pool, no hidden retries, 20-second
client socket timeout. Every logical request must receive exactly one
classified initial outcome:

- HTTP 200 with exact expected full report and null universal ATS score.
- HTTP 503 with the exact `stage_busy` response (intentional overload).
- Explicit socket/protocol transport error category with no HTTP response.
- Any other HTTP response, malformed protocol or data mismatch fails the
  harness rather than being counted as success.

Observe actual connection semaphore acquisitions (not changing policy),
adapter admission calls and completion by synthetic input hash. Validate that
no initial input is analyzed twice, no busy response is counted as completed,
and peak handler/analysis work stays within four/one respectively. After each
burst settles and a short quiescent interval, retry **only** logical clients
without a valid initial result, sequentially, once. Every retry must return
the exact expected report. Count duplicate delivered results and any
server-completed-but-client-unobserved result that has to be recomputed.
This is deliberate fixture recovery, not an automatic retry policy.
Check the same resident subprocess remains alive throughout.

## Actual baseline observation

The checked-in observed JSON was produced by the actual loopback stage,
file-backed resident worker and Poppler on shared cloud Python 3.12.16.
All 133 raw and expected report hashes were unique; fixture manifest SHA-256
`cdc82d0480fc1e413787c43902c9a6348d9e2dd81f75ca6614f99832fc0bd302`.
The deterministic held-upload probe returned one valid report and four
intentional overload responses. Natural bursts:

| Initial clients | Valid completed | Intentional HTTP 503 | No HTTP transport response | Valid after sequential retry | All-outcome p50 / p95 / p99 ms |
|---:|---:|---:|---:|---:|---:|
| 5 | 1 | 4 | 0 | 5 | 31 / 42 / 42 |
| 20 | 7 | 13 | 0 | 20 | 131 / 2069 / 2147 |
| 100 | 12 | 50 | **38 resets** | 100 | 2154 / 4253 / 4359 |

The 38 resets are transport failures, not HTTP 503 and not successful
searches. The 100-client initial observed valid-completion rate was ~2.59/s;
88 missing clients were explicitly retried sequentially, all valid in ~8.36s
(~10.53/s in this small synthetic sequence; not a capacity guarantee).
No duplicate valid client output or completed-but-unobserved recomputation
occurred in this run. Peak observed handler slots were four and analysis one.
Worker sampled RSS peaked at ~13.77 MiB, whole fixture (clients, server,
precomputed reports, sampler and parent Python process) ~31.70 MiB in the
100-wave. Latency is nearest-rank p50/p95/p99 overall and by classified
outcome; the table includes failures and overload, so it is **not** success
latency alone. Valid-completion latency and rate are reported separately.
CPU sampling counts the resident model process only, not Poppler or the
parent. Resource samples every 10 ms are approximate, not hard ceilings.
No file persistence, model update, auth, real data or remote calls.

The listener backlog is small, and early busy responses may close sockets
with unread request bodies. Socket scheduling, TCP backlog and rejection
timing can affect transport outcomes; this observation alone does not isolate
the cause of every reset. The stage is deliberately one-slot and is clearly
not acceptable as a 100-concurrent-user public service. Do not treat recovery
after sequential retries as simultaneous capacity. Repeat on representative
hardware with ingress/body and parsing versus inference timings, sustained
mixed traffic, actual auth and authorized storage before deciding whether a
small bounded worker pool or standard reverse-proxy admission is warranted.
Do not add Redis/Kafka/RabbitMQ or shard a database solely from this toy
result. Model and parser quality, production security, network restrictions,
hosting service identity/cost, monitoring and rollback remain release gates.

## Independent repeat (December 26, 2026)

The same pinned model and 133-fixture manifest were run independently in another process on the shared cloud environment, without changing thresholds. See `ats_http_load_root_observed.json` (SHA-256 `8e6da99d8e60624937813c0d977ec2a24251e7033d2d39be6d926395590e2909`).

| Burst | Valid HTTP 200 | Intentional HTTP 503 | Transport reset | Logical clients recovered after sequential retry |
| ---: | ---: | ---: | ---: | ---: |
| 5 | 1 | 4 | 0 | 5/5 |
| 20 | 3 | 13 | 4 | 20/20 |
| 100 | 15 | 64 | 21 | 100/100 |

The 100-client all-outcome p95 was 4,115 ms; worker sampled peak RSS 13.77 MiB. No duplicate valid results and no completed-but-unobserved analyses were recorded. The different outcome distribution from the first run is material, and both reports are retained. A reset is a failure, not a successful overload response. This is a local experimental stage, not demonstrated production capacity; representative full application/authentication/persistence/load testing remains required.
