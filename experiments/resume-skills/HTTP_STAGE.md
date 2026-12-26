# Synthetic local ATS HTTP stage (review-only)

This is a thin **loopback-only development bridge**, not a public API, real
auth service, production scanner or change to JobCluster's existing frontend.
It connects the existing native document adapter to one resident local worker
and the **frozen retrained token perceptron** (version 1). No external NLP/LLM
API, OCR service, database, queue, new dependency, raw résumé storage or text
logging is introduced. Only invented test documents may be submitted. The
capability gate cannot determine whether an input contains private data; the
operator must enforce that rule.

The model is fixed to the artifact SHA-256
`fbc814123bbc3e66e26a1a109f536e5b7e03db368965a35e7162f2552d2a0571`.
The resident worker validates its exact bytes and schema before reading any
request. There is no model-path or model-selection request field. The
retrained token model is not release-ready: independent **synthetic** holdout
B review (PR14 at `9de4873bcdee9cfa013ecd7ec5b92c68f31a4f44`) measured exact
span F1 0.6369, not real résumé accuracy. This bridge neither trains nor tunes
on that holdout or PR12. It does not change existing live ATS routes or UI, or
map the experimental output to a legacy ATS score.

## Generate the exact artifact and run

Use Python 3.10+ on POSIX. The pinned generator is in PR13 at
`0eaee05a765574d65fb5bdb236f00e66b4a6e8f2`, which is kept separate from the
PR10 worker/parser base. In a separate checkout of that exact generator
revision (no change to the primary checkout):

```sh
python -B experiments/resume-skills/context_skill_model.py \
  --retrained-model /tmp/retrained-token-model.json > /tmp/context-development-report.json
sha256sum /tmp/retrained-token-model.json
```

Compare the digest with the exact pinned value above. Store the artifact in an
operator-controlled private directory; do not serve or accept uploaded weights.
Do not use a symlink or alter its bytes. From the HTTP stage candidate checkout:

```sh
export JOBCLUSTER_ATS_STAGE=ats-synthetic-loopback
export JOBCLUSTER_ATS_STAGE_TOKEN="$(python -c 'import secrets; print(secrets.token_hex(32))')"
python -B experiments/resume-skills/ats_http_stage.py \
  --enable-synthetic-loopback --model /tmp/retrained-token-model.json --port 8091
```

A fresh random stage capability is required in the Authorization header.
Never reuse a real account token, print the stage capability or put it in a
URL. The CLI also requires the explicit flag, exact stage mode and POSIX, and
hard-disables when NODE_ENV is production, even with valid capability and
artifact. Binding is fixed to 127.0.0.1; no host argument exists. Do not proxy,
tunnel, publish or expose the stage or leave it running unnecessarily.

## HTTP contract

`POST http://127.0.0.1:8091/stage/resume/analyze` with the exact loopback Host,
`Authorization: Bearer <stage capability>`, one Content-Length and one
Content-Type. No query parameters, filenames, paths, cookies, browser Origin,
forwarding headers, content encoding, chunked transfer, upgrades, Expect/100
or CORS. All responses close the connection and have no-store headers. The
capability is not a user account/session or hosted login.

- Raw bytes with exact Content-Type `text/plain` (strict UTF-8 native TXT),
  `application/vnd.openxmlformats-officedocument.wordprocessingml.document`
  (simple DOCX), or `application/pdf` (simple native single-column PDF).
  No job requirements are inferred from these bodies.
- For optional selected-skill mention coverage, use `application/json` with
  `format` (txt/docx/pdf), strict base64 `file_base64`, optional
  `job_description`, and optional `required_skills` (unique reviewed canonical
  IDs from ats_rubric.py explicitly selected from skills mentioned in that
  description). Text/job details stay in the request body, never headers or URL.

A minimal synthetic raw TXT client (run in a second shell that securely holds
the same environment capability):

```python
import json
import os
from urllib.request import Request, urlopen

sample = b"Technical Skills\nPython, PostgreSQL, and Docker\nProjects\nBuilt a prototype for an imaginary client."
request = Request("http://127.0.0.1:8091/stage/resume/analyze", data=sample,
                  headers={"Authorization": "Bearer " + os.environ["JOBCLUSTER_ATS_STAGE_TOKEN"],
                           "Content-Type": "text/plain"}, method="POST")
with urlopen(request, timeout=20) as response:
    result = json.load(response)
assert result["scope"] == "synthetic_only_not_validated_for_real_resumes"
assert result["universal_ats_score"] is None
assert result["report"]["job_match"]["score"] is None
```

The response retains the native parser's extraction/reason/report fields and
adds the protocol, exact artifact digest, synthetic-only scope and explicitly
null universal ATS score. The report retains observed-text readability (three
transparent structural checks), learned span hypotheses and separately
explicitly selected skill mention coverage where the rubric can corroborate
evidence. Ambiguity causes abstention; a short/unavailable extraction cannot
invent a score. These are not hiring probability, third-party ATS scores,
verified skills, semantic eligibility or general résumé quality. The raw
report may be sensitive if misused; never log or persist it. PDF order is
inferred from simple native geometry, not proven original layout. Scanned,
mixed-image, complex or unreadable documents may be rejected.

Fixed responses: 200 for completed extraction (even if rubric score is
unavailable), 422 for unsupported/unreadable native extraction with null
report, 400 malformed/invalid request, 401 missing/invalid capability, 403
origin/host boundary, 404 wrong route, 405 wrong method, 408 body deadline,
413 oversized file, 415 unsupported MIME, 503 busy/unavailable worker or PDF
parser/deadline. Malformed or oversized headers may instead close the socket
without a body. Errors do not reflect request text, headers or paths. A dead
worker is retired; the service returns unavailable until the operator restarts
it. There is no external fallback or automatic model restart.

## Bounds and verification

Four connection handler slots and one admitted upload+parse+model call; extra
clients get fixed overload without entering the body reader or work queue.
The listener backlog is four (OS-specific behavior), not an unbounded worker
queue. The absolute five-second combined header/body read deadline resists
trickling input; raw header bytes are capped at 16 KiB, file bytes 5 MiB, JSON
base64 plus bounded metadata roughly 7.0 MiB, response roughly 260 KiB. The
response socket has a two-second send timeout. Parser bounds remain those in
NATIVE_DOCUMENTS.md (DOCX XML/ZIP limits, optional system Poppler shared
eight-second PDF I/O deadline, no OCR); resident worker I/O deadline is three
seconds. TXT/DOCX CPU is bounded by input sizes rather than a separate
hard execution timeout. OS scheduling can extend elapsed times, and these
bounds are not an OS-level sandbox.

```sh
JOBCLUSTER_ATS_STAGE_TEST_MODEL=/tmp/retrained-token-model.json \
  python -B -m unittest discover -s experiments/resume-skills -p test_ats_http_stage.py -v
```

The fixture tests transport without model claims, verifies auth/host/header
limits, absolute read deadline and recovery, duplicate/oversized/malformed
bodies, one admitted upload and connection overload. The artifact-gated test
starts the actual file-backed resident subprocess, sends genuinely generated
native TXT/DOCX/PDF files (PDF cases require preinstalled Poppler), compares all
report fields with direct rubric inference, checks unavailable/short/invalid
documents and explicit matching, rejects modified weights, and verifies
fail-closed behavior after worker exit. Tests without the environment model
path skip the two artifact-dependent cases; a skip is not a verified resident
worker. No real data or network service is used.

Before any production integration, independently evaluate model and parser on
licensed/consented real formats/languages, including failures and abstention,
audit patched parser and least-privilege OS process/memory/CPU/filesystem and
no-egress controls, design actual hosted auth/authorization and privacy
retention/backup rules, validate complete end-to-end UI and operations,
benchmark sustained representative traffic and rollback, and review schema
and semantics separately. A one-slot synthetic loopback fixture is not
evidence for 100 users or production security/capacity.
