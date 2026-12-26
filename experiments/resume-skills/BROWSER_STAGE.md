# Synthetic dashboard upload-to-local-model bridge (review-only)

The deployed dashboard and all tracked frontend files are untouched. This
experiment derives **a separate localhost upload slice** from exact main
`a81282d5f44f6e8732950c09737b42ddac98c13b` dashboard bytes
(Git blob `09e80b44381499d4e15a9047017c3f2e0e55db4c`) and the pinned tracked
dashboard/responsive styles. It uses the original file input, file selection
handler, start-analysis FormData creation, upload/loading/scan animation flow,
CSS classes and reset actions. Only the generated stage page changes semantic
labels, request destination, result renderer and persistence behavior. The
reset event is delegated before delayed result insertion, preserving reset
actions without the original two-timer race. No source dashboard bytes or
styles are modified.

The original main dashboard sends only the `resume` multipart field to a
hardcoded hosted `/api/resume/ats` URL. Its display requires `success` and a
generic numeric score, coerces missing score to zero, invents randomized Tone,
Content, Structure and Skills sub-scores, expects summary/experience/education/
strengths/weaknesses/suggestions, then stores results and filename metadata in
browser history. It does not supply a job description or explicit requirements.
The legacy controllers use a different keyword/section/contact/length rubric.
The new model cannot honestly be mapped to those fields. This fixture never
sends that endpoint's response shape, never silently maps readability into a
generic ATS score, and never writes browser storage/history or navigates to
jobs. The existing production flow continues exactly as before.

## Local-only workflow

The bridge creates the exact PR16 local HTTP stage (at
`cd70b8f94c3e30090647942c314508d9ba93d892`) on an ephemeral loopback port,
which starts the real resident worker with the fixed retrained-token artifact.
The browser sends its original multipart FormData to the separate bridge's
`POST /stage/browser/analyze`. The bridge extracts a single file part,
forwards the file in the PR16 JSON envelope and attaches a **fixed fictional
job description and explicit selection** (Python, PostgreSQL, Kubernetes)
shown in the fixture. No real vacancy or applicant data is used. The bridge
holds the PR16 bearer capability in process memory and sends it only to the
local HTTP stage; it never appears in the HTML, browser request, URL, cookies,
logs or storage. This is not user authentication.

The exact stage report passes through with separate observed text readability
(three weighted checks) and selected mention coverage. Ambiguous evidence or
unavailable extraction remains unavailable. The card labels canonical learned
spans as hypotheses, not verified skills; no raw spans or raw résumé text
are displayed. Tone, generic ATS score, résumé summary, experience and
education extraction, strengths, weaknesses, suggestions, job suitability and
hiring probability are explicitly not evaluated. The fixed coverage is a toy
job-specific mention diagnostic, not a semantic or commercial ATS match.

Both listeners bind to 127.0.0.1 only. Required stage flags/modes and fresh
server-side capability; production mode is disabled even when supplied. The
browser bridge accepts only exact loopback Host and same-origin POST,
rejects forwarded headers, browser Authorization/cookies, cross-origin,
chunked/encoded requests, duplicate headers/parts, oversized input and
unsupported content types. Strict one-file browser multipart subset: no
filename/path interpretation, no disk upload storage, no extra fields. One
admitted upload+forward request, maximum four connection handlers, original
PR16 header/body absolute deadline and connection cap, 5 MiB file and bounded
multipart overhead, fixed errors, no request logging or forwarding of real
user data. PR16's parser/worker limits and fail-closed behavior remain
unchanged. The browser bridge uses direct local HTTP, no redirects/external
model services or fallback. No real data may be submitted.

The fixture includes exactly the existing tracked CSS and inline styles and
result-card class vocabulary. A fixture-only hidden utility rule keeps the
original hidden controls hidden offline. The optional exact checked-in
`resume-scan.gif` is served if available and hash-matched. External Tailwind
CDN, fonts, Canva preview image, icon CDN, unrelated auth/dashboard scripts
and assets are blocked/omitted; this is **not pixel-parity verification of
the full dashboard**. CSP blocks external traffic and framing. The actual app
layout, typography, colors, animations and existing UI source remain
byte-identical.

## Reproduce (synthetic only)

Generate the exact retrained token artifact from **separate PR13 checkout**
`0eaee05a765574d65fb5bdb236f00e66b4a6e8f2` as described in HTTP_STAGE.md:

```sh
python -B experiments/resume-skills/context_skill_model.py \
  --retrained-model /tmp/retrained-token-model.json > /tmp/context-development-report.json
sha256sum /tmp/retrained-token-model.json
```

Required SHA-256:
`fbc814123bbc3e66e26a1a109f536e5b7e03db368965a35e7162f2552d2a0571`.

From this review candidate, point to a separate exact main dashboard path
with its sibling tracked `client/src/styles/dashboard-styles.css` and
`client/src/styles/responsive.css` intact. The optional original scan GIF
may be present at `client/public/assets/resume-scan.gif`; an altered source,
style or provided GIF fails closed. Do not proxy or deploy.

```sh
export JOBCLUSTER_ATS_STAGE=ats-synthetic-loopback
export JOBCLUSTER_ATS_BROWSER_STAGE=synthetic-loopback
export JOBCLUSTER_ATS_STAGE_TOKEN="$(python -c 'import secrets; print(secrets.token_hex(32))')"
python -B experiments/resume-skills/ats_browser_stage.py \
  --enable-synthetic-browser --dashboard /path/client/src/pages/dashboard/index.html \
  --model /tmp/retrained-token-model.json
```

Open the printed local fixture URL, never the real dashboard for this
experiment. Choose a generated synthetic TXT/DOCX or simple PDF only.

```sh
JOBCLUSTER_BROWSER_STAGE_DASHBOARD=/path/client/src/pages/dashboard/index.html \
JOBCLUSTER_ATS_STAGE_TEST_MODEL=/tmp/retrained-token-model.json \
  python -B -m unittest discover -s experiments/resume-skills -p test_ats_browser_stage.py -v
```

Set `JOBCLUSTER_BROWSER_STAGE_CHROMIUM=/usr/bin/chromium` as well for the
optional actual browser file-input test with preinstalled Python Playwright.
No browser download or external requests. With both paths the HTTP
integration checks exact source/CSS blobs, genuine multipart TXT/DOCX/PDF
and abstention, pinned local resident-worker output against direct rubric,
no exposed capability, origin/header rejection and unchanged source bytes.
PDF cases require preinstalled Poppler. The Chromium smoke additionally
uses the original file input and FormData, verifies the truthful result card
and unavailable result after a reset, no storage/account token, no external
network. If Chromium/path dependencies are absent, the explicitly skipped
test is not evidence of visual parity or completed browser verification.

The exact model achieved only synthetic independent holdout F1 0.6369; this
bridge does not change the model or its evaluation. No production auth,
database, real data, browser-wide UI parity, commercial matching, hosted
deployment, OS resource sandbox, real scalability or 100-user claim.
Independent parser/model evaluation, hosted session/authorization, privacy,
backup, monitoring, security, end-to-end deployment and representative load
gates remain required before any integration into the existing product.
