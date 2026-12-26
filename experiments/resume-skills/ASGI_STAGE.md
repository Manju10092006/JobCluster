# Pinned local ASGI ingress feasibility — review only

The active stdlib stage, browser fixture and existing JobCluster UI are
unchanged. This separate experiment is stacked on the research archive
PR23 `65fc5c7f53891e8afcdf940c3db0e3b04a219f89`, using exact active PR16
HTTP worker/parser/rubric and fixed retrained token artifact
`fbc814123bbc3e66e26a1a109f536e5b7e03db368965a35e7162f2552d2a0571`.
No external model/LLM, real résumé, browser auth, hosted endpoint, database,
broker, real applicant data, paid service or deployment.

The frozen stdlib ingress baseline had substantial transport resets under
100 simultaneous synthetic clients. The rejected bounded-discard follow-up
did not reliably improve outcomes. This feasibility experiment uses the
maintained Uvicorn + h11 HTTP parser/ASGI server (a direct ASGI application
rather than adding a FastAPI request-body layer). The predeclared connection
cap and listener backlog are **16 instead of 4**, while one active
upload/parse/model admission remains unchanged. This is deliberately
a different local ingress configuration, not an apples-to-apples HTTP server
performance comparison or a production architecture recommendation.

## Exact dependency and protocol caveat

Python 3.11+ POSIX, tested 3.12.16 with preinstalled Uvicorn **0.52.1**,
h11 **0.16.0**, Click **8.4.2** (see separate asgi-stage-requirements.txt).
The normal application dependencies are untouched. The version guard
refuses any unreviewed version. Observed installed Python source SHA-256:
Uvicorn h11_impl.py `0c10c4fc79e742da96e746c06f8396ddd28a0e01004d448ebcda9f0c20c11764`,
config.py `296d63cd46a6c7f547eaf1aa7ef2f2f988accd0c82060e7ea132d4cf6b403811`,
h11 _connection.py `93d61155fea4a19a9bb6d056dfac5259a26959d6706bec50554f401c4a3d0ee2`.
These identify observed source, not supply-chain authenticity or a supported
production lock of all transitive assets.

Default Uvicorn h11 incomplete-header size and request concurrency settings
alone do not guarantee an absolute pre-header deadline or cap idle sockets.
The pinned experiment therefore extends the **private H11Protocol**
implementation to limit accepted connections before header processing, cap
raw headers and start an absolute deadline at connection accept, gate
prefetched body delivery until the authenticated ASGI app admits it, and
force one request per connection. Maintained h11 still interprets HTTP
syntax; custom raw guard only bounds framing and checks sensitive singleton
headers before h11 can canonicalize equal duplicates. This private
extension is version-sensitive and creates an explicit upgrade/security
review burden. **Do not deploy it as production ingress.** Prefer supported
standard HTTP/ASGI server and reverse-proxy/gateway configuration with
tested header/deadline/admission controls for any actual hosted service.

## Local contract and bounds

Same exact `POST /stage/resume/analyze` raw TXT/DOCX/PDF MIME or strict JSON
base64 + optional explicit description/required skills as HTTP_STAGE.md.
Same fixed artifact, native parser and report fields, experimental scope and
explicitly null universal ATS score; no legacy score mapping. Stage capability
authentication is synthetic-only, not real user identity. Explicit enable
flag, both stage modes, independently generated 64-hex bearer capability,
literal 127.0.0.1 bind/Host and configured production hard stop. Proxy headers
disabled in Uvicorn, original loopback peer checked; reject forwarded/Origin/
cookie/upgrade/chunked/content-encoding/Expect, duplicate singleton headers
and folded headers, wrong route/query/method, missing/bad capability and
oversized declaration. No CORS or access logs. Request/response text, token,
path and filename are not logged by this experiment; fixed errors/abstention.

- 16 accepted protocol connections and 16 ASGI request tasks before rejection,
  OS backlog 16 (OS behavior may differ). The guard tries fixed JSON 503 on
  excess new sockets without scheduling an ASGI task or draining the body;
  OS-level resets remain possible. One disconnect-watcher task and one
  executor call only for the single admitted upload. One active document
  from body receipt through parser/model/handler completion, no work queue.
- Raw request line+headers capped 16 KiB, five-second absolute combined
  header/body receive deadline from accept. At most 256 KiB of prefetched
  bytes per accepted connection before application admission, then raw wire
  bytes cannot exceed declared body length. Reject excessive prefetch or
  pipelined/undeclared bytes, no multiple request cycles. This is an ingress
  limit, not a hard RSS budget or guarantee for all client segmentation.
- Uploaded file bytes ≤5 MiB; JSON base64 plus metadata ≤existing
  MAX_JSON_BYTES (~7 MiB), validation and parsing/inference off the event
  loop in one executor thread. Existing parser and resident worker bounds
  remain, including PDF I/O deadline and worker I/O deadline; TXT/DOCX size
  bounds are not OS hard CPU timeout.
- Client disconnect or ASGI cancellation after executor submission **does not
  release admission** until the actual concurrent.futures.Future has settled
  and handler is finished. An asyncio wrapper is not proof the worker
  stopped. No fallback or job queue. Shutdown waits for that executor before
  closing the worker, subject to existing parser/worker behavior.
- Fixed JSON response size ≤existing ~260 KiB, ASGI send deadline two seconds
  (not a guarantee of on-wire TCP flush/delivery), no-store and connection
  close. No additional body drain or retry on overloaded requests.

## Reproduce

Use an isolated checkout and existing pinned dependencies. Do not install
these experimental versions into production. The version file is separate;
a Python environment for this review can be prepared from
`experiments/resume-skills/asgi-stage-requirements.txt` if already approved.
No provider credential or external model is needed. Generate the exact
frozen artifact from separate PR13 checkout
`0eaee05a765574d65fb5bdb236f00e66b4a6e8f2` as described in HTTP_STAGE.md:

```sh
python -B experiments/resume-skills/context_skill_model.py \
  --retrained-model /tmp/retrained-token-model.json > /tmp/context-development-report.json
sha256sum /tmp/retrained-token-model.json
```

From PR23 plus this candidate:

```sh
JOBCLUSTER_ATS_STAGE_TEST_MODEL=/tmp/retrained-token-model.json \
  python -B -m unittest discover -s experiments/resume-skills -p test_ats_asgi_stage.py -v
python -B experiments/resume-skills/ats_asgi_load.py --run-synthetic-asgi-load \
  --model /tmp/retrained-token-model.json > /tmp/ats-asgi-load-observed.json
```

The test uses actual sockets and pinned Uvicorn/h11, a synthetic transport
fixture for malformed/duplicate headers, absolute header/body deadlines,
raw/JSON 5-MiB file boundary, oversize, origin/host/auth rejection,
connection/task caps, disconnected socket and independently cancelled ASGI
task retention. It additionally starts the actual file-backed resident
worker and sends genuine generated TXT/DOCX/simple native PDF, compares
full raw/metadata rubric output, verifies scanned/unsupported refusal and
dead worker fail-closed. PDF requires existing Poppler; artifact test skips
without the exact model path. Eight tests passed in the observed review run,
including the real worker. No browser, real auth, consented real résumé
accuracy or full-app security claim.

For optional manual synthetic-only exercise:

```sh
export JOBCLUSTER_ATS_ASGI_STAGE=synthetic-loopback
export JOBCLUSTER_ATS_STAGE=ats-synthetic-loopback
export JOBCLUSTER_ATS_STAGE_TOKEN="$(python -c 'import secrets; print(secrets.token_hex(32))')"
python -B experiments/resume-skills/ats_asgi_stage.py --enable-synthetic-asgi \
  --model /tmp/retrained-token-model.json --port 8093
```

Use the same local raw/JSON request contract as HTTP_STAGE.md on port 8093
and do not publish, tunnel, proxy, persist or log the capability or input.
The CLI is intentionally quiet and not a readiness check.

## Two actual synthetic load pulses, unchanged configuration

Reuse exact baseline generation/comparison and client sockets (no fixture
changes, tuning or hidden retries); precomputed 133 unique input/report
manifest SHA-256
`cdc82d0480fc1e413787c43902c9a6348d9e2dd81f75ca6614f99832fc0bd302`,
TXT/DOCX/PDF. Both deterministic held-upload probes finished one valid report
and four deliberate 503. The natural wave counts below are initial
valid completed / intentional HTTP 503 / transport failure.

| Run | 5 clients | 20 clients | 100 clients |
|---|---:|---:|---:|
| Stdlib child baseline (4 slots) | 1 / 4 / 0 | 7 / 13 / 0 | 12 / 50 / 38 |
| Stdlib root baseline repeat (4 slots) | — | — | 15 / 64 / 21 |
| ASGI pulse 1 (16 slots) | 1 / 4 / 0 | 1 / 19 / 0 | 3 / 97 / 0 |
| ASGI pulse 2 (16 slots) | 1 / 4 / 0 | 1 / 19 / 0 | 4 / 96 / 0 |

Both ASGI pulses had no observed transport errors and all missing logical
clients recovered in the explicit sequential retries (100/100 eventual,
zero duplicate results or recomputed unobserved completions).
The peak connections/request ASGI tasks were 16 and analysis admission one;
one resident model stayed alive, sampled worker RSS ~13.75 MiB. Whole
fixture sampled RSS ~36.6–36.7 MiB during the 100-client ASGI waves
(previous child stdlib ~31.7 MiB). At 100 clients, all-outcome p50/p95/p99
were about 175/1240/1250 ms then 56/123/158 ms (child stdlib
2154/4253/4359 ms). Valid-completion p95 alone was about 1233 and 164 ms
from **only three/four** results. Initial valid rates ~1.98/s and ~9.76/s,
sequential recovery duration ~9.29s and ~11.56s. Host/run variability is
substantial. The apparent improvement is primarily more explicit/faster
**rejection**, not more completed scans. Even baseline independent samples
varied. No throughput or 100-user-capacity claim is supported.

Full raw reports are preserved; all latencies include local TCP and
configured rejection behavior, not only inference. RSS is sampled,
not a hard bound, and resident CPU excludes Poppler/parent. This changes
ingress cap and server implementation together and cannot isolate which
change caused the observed result or guarantee no future resets. No active
stage replacement is proposed.

## Next production design gate

Use supported maintained ingress/server features with independently verified
header/body/deadline/TLS/auth controls rather than this private Uvicorn hook.
Separate overload signaling, parser costs and model inference in measured
sustained workloads, including cancellations, actual consented formats,
owner-scoped auth/storage, backups, monitoring, failure recovery, hosting
identity/cost/rollback. Evaluate a bounded resident worker pool only when
representative parser/inference and CPU/memory measurements justify it;
if a queue is necessary independently bound depth/owner/deadline/cancel
and provide safe delivery semantics. No Redis/Kafka or other infrastructure
is added by this feasibility result. Model accuracy and production security
remain separately unverified; no hosted deployment.

## Independent root repeat

With the exact pinned libraries, unchanged predeclared limits, identical frozen model and 133-document fixture manifest, all eight file-backed regression tests passed. A third load pulse recorded initial 5 clients = 1 valid / 4 explicit 503 / 0 resets; 20 = 1 / 19 / 0; 100 = 3 / 96 / **1 reset**. All 100 logical clients recovered through measured sequential retry; all returned reports matched the precomputed expected reports. The 100-wave all-outcome p95 was 2,184 ms; sampled worker RSS 13.76 MiB, whole fixture peak RSS 36.66 MiB. The raw report `ats_asgi_load_root_observed.json` (SHA-256 `1e4d141802ee8ba7befaa03de47121e78b37af1a7644b1e6d50daa423e9cee29`) is preserved alongside both agent runs. One transport reset is a failure, not a successful rejection; near-total explicit overload also is not 100-user throughput. Retain all runs and the deliberately differing caps; no selected-sample tuning, no production promotion.
