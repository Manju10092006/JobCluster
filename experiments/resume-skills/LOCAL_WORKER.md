# Local ATS worker experiment (POSIX, not deployed)

The existing local skill extractor and readability/job-mention rubric can be run without sending résumé text to a third-party LLM or retaining it in a cache. A short-lived subprocess per request repeatedly loads JSON model weights. This experiment instead loads one verified model into a **single explicitly enabled resident subprocess**. It is not connected to the live ATS, frontend or any HTTP listener.

## Contract and boundaries

- The operator supplies an immutable, trusted local artifact path and exact lowercase SHA-256 from a separate reviewed release manifest. SHA-256 checks identity, **not provenance or accuracy**. The worker refuses mismatched bytes, a nonregular or final-component symlink artifact, an oversize model (existing 8,000,000-byte cap), unknown JSON/schema/version, malformed or excessive weight maps. It validates before reporting readiness. The full directory and manifest must be operator-controlled; final-component no-follow alone cannot secure untrusted parent directories.
- The worker uses newline-delimited single JSON values over private stdin/stdout. Startup sends one readiness frame identifying protocol and artifact digest. Request body uses the existing rubric contract. Frames are capped at 650,000 UTF-8 bytes excluding LF, with strict UTF-8, unique keys and no nonfinite JSON values. Response frames are capped at 256 KiB excluding LF. An oversized/incomplete frame, oversized response or internal error terminates the child; it never silently truncates a result. Well-framed invalid requests return a fixed error and can be corrected on the same worker.
- The trusted Python supervisor, `LocalWorker`, has a nonblocking admission lock: one admitted request, **zero queued requests**. A simultaneous caller receives `WorkerBusy("worker_busy")`, not an unbounded queue. The prototype is synchronous; no thread/process pool or broker is implied.
- Unix pipe I/O uses nonblocking descriptors and one monotonic deadline per startup/request, so stuck writes, stuck inference waiting for a result, EOF or protocol failure retire the child. Timeout kills the subprocess before closing pipes, with a bounded one-second reap attempt. The supervisor returns an explicit error and never falls back to a remote service or automatically resubmits input. Startup/close OS scheduling and pre-I/O validation are not a hard real-time guarantee; an uninterruptible operating-system process would need the deployment supervisor to reap it. This is a POSIX prototype, not Windows production integration.
- Direct worker CLI assumes a private, trusted supervisor. It waits for input while idle; a direct unsupervised partial writer can stall its pipe. Use the supervisor for deadlines and admission rather than exposing stdin or a service port to user traffic.
- The experiment neither sends outbound requests nor stores résumé/JD text, logs, telemetry or results. It emits generic protocol errors. Returned canonical skill identifiers, scores and offsets remain private derived user data. Do not log frames from the parent. This is not secure memory erasure, host-level network isolation, owner authentication or durable deletion.
- Result meanings remain exactly those in [ATS_RUBRIC.md](ATS_RUBRIC.md). No change to scoring or model-training data, commercial ATS equivalence, calibration, independent accuracy or semantic/hiring inference.

## Reproduce on a local POSIX computer

From repository root, in a throwaway directory created by the operator:

```sh
tmp="$(mktemp -d)"
python -B experiments/resume-skills/skill_model.py train --model "$tmp/model.json"
sha256sum "$tmp/model.json"
```

For a reproducible synthetic smoke test, copy the reported digest into the sample below. For staging/release do **not** automatically derive the expected digest from whatever file happens to be present at startup: obtain it from the verified training/artifact record.

```python
# Run with PYTHONPATH=experiments/resume-skills and Python 3.10+.
from ats_local_worker import LocalWorker

with LocalWorker("/path/to/synthetic/model.json", "<reviewed-lowercase-sha256>",
                 enabled=True, startup_seconds=5, request_seconds=3) as worker:
    # Synthetic fixture only. No actual applicant data.
    report = worker.analyze({
        "resume_text": "Technical Skills\nPython, PostgreSQL, and Docker\nProjects\nBuilt a prototype for an imaginary client.",
        "extraction": "native_lines",
        "job_description": "Python, Postgres, Kubernetes required.",
        "required_skills": ["python", "postgresql", "kubernetes"],
    })
    print(report["readability"]["score"], report["job_match"]["score"])
```

Local cleanup: delete only the temporary synthetic model directory after the subprocess exits.

```sh
python -B -m unittest discover -s experiments/resume-skills -p test_ats_local_worker.py -v
```

These tests exercise the existing genuinely trained synthetic model, exact digest and schema checks, malformed frame recovery/terminal limits, exact same rubric results, no text echo, persistent process after deleting synthetic artifact, explicit opt-in, fail-closed deadline, concurrent admission, and generic recovery. Nothing tests real applicant data, production capacity or an independent held-out benchmark. Defaults are engineering safety ceilings, not measured production SLOs.

## Before wiring an API

Complete independent licensed/consented annotation and model validity/abstention evaluation, parser provenance (native line-preserving PDF/DOCX, OCR independently validated), owner-authenticated request boundary, body and upload limits, encrypted persistence only if separately authorized, deletion/retention rules and explicit no-logging audits. Then benchmark real bounded workloads and process RSS/latency under staged concurrency, decide whether a small process pool is actually needed, enforce a global queue cap and cancellation, and test error/retry and abuse scenarios. Use a least-privilege execution sandbox with egress denied, memory/CPU limits, health checks, separate version promotion and a real rollback path. A local subprocess is not proof a Redis queue, Kafka, RabbitMQ, separate API or database sharding is required; add such infrastructure only when measured workloads and availability requirements justify it.

Leave the existing UI and live service untouched until these independent release gates pass.
