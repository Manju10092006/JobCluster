"""Fixed 5/20/100 synthetic load on isolated pinned ASGI feasibility ingress."""
import argparse
import http.client
import json
import os
from pathlib import Path
import secrets
import threading
import time

import ats_asgi_stage as asgi
import ats_http_stage as stage
import ats_http_load as frozen
from ats_local_worker import load_model
import native_documents as native


def quiet(runtime, analysis):
    limit, since = time.monotonic() + frozen.QUIET_DEADLINE, None
    while time.monotonic() < limit:
        if (analysis.snapshot()["active"] == 0 and runtime.metrics.snapshot()["active"] == 0 and
                runtime.app.active is None and not runtime.server.server_state.tasks):
            if since is None:
                since = time.monotonic()
            elif time.monotonic() - since >= frozen.QUIET_SECONDS:
                return
        else:
            since = None
        time.sleep(.005)
    raise AssertionError("fixture not quiescent")


def metrics(runtime, analysis):
    a, c = analysis.snapshot(), runtime.metrics.snapshot()
    assert a["peak"] <= 1 and c["peak"] <= asgi.CONNECTIONS and c["task_peak"] <= asgi.CONNECTIONS
    return a, c


def probe(runtime, token, fixtures, analysis, pid):
    analysis.reset()
    runtime.metrics.reset()
    first = "probe-0"
    data = fixtures[first]
    conn = http.client.HTTPConnection("127.0.0.1", runtime.server_port, timeout=frozen.CLIENT_TIMEOUT)
    with frozen.SampleResources(pid) as resources:
        start = time.perf_counter()
        try:
            conn.putrequest("POST", stage.ROUTE)
            conn.putheader("Authorization", "Bearer " + token)
            conn.putheader("Content-Type", "application/json")
            conn.putheader("Content-Length", str(len(data["body"])))
            conn.endheaders()
            conn.send(data["body"][:1])
            limit = time.monotonic() + 2
            while runtime.app.active is None:
                assert time.monotonic() < limit
                time.sleep(.005)
            names = ["probe-" + str(i) for i in range(1, 5)]
            others, _ = frozen.burst(runtime, token, names, fixtures)
            assert all(r["outcome"] == "intentional_overload" for r in others), "held-upload overload fixture"
            assert not analysis.snapshot()["started"], "partial upload entered worker"
            conn.send(data["body"][1:])
            status, outcome = frozen.response_outcome(conn.getresponse(), data["expected"])
            assert outcome == "valid_completed"
            rows = [{"id": first, "format": data["format"], "status": status, "outcome": outcome,
                     "ms": (time.perf_counter() - start) * 1000}, *others]
        finally:
            conn.close()
        elapsed = time.perf_counter() - start
        quiet(runtime, analysis)
    a, c = metrics(runtime, analysis)
    frozen.check_accounting([first, *names], rows, a)
    return {**frozen.summarize(rows, elapsed), "analysis_peak": a["peak"], "connection_peak": c["peak"],
            "request_task_peak": c["task_peak"], "connection_admission_rejections": c["rejected"],
            "resources": resources.result}


def wave(size, runtime, token, fixtures, analysis, pid):
    names = [f"wave-{size}-{i:03d}" for i in range(size)]
    analysis.reset()
    runtime.metrics.reset()
    with frozen.SampleResources(pid) as resources:
        rows, elapsed = frozen.burst(runtime, token, names, fixtures)
        quiet(runtime, analysis)
    a, c = metrics(runtime, analysis)
    frozen.check_accounting(names, rows, a)
    valid = {r["id"] for r in rows if r["outcome"] == "valid_completed"}
    missing = [name for name in names if name not in valid]
    unobserved = set(a["completed"]) - valid
    assert unobserved <= set(missing)
    initial = {**frozen.summarize(rows, elapsed), "analysis_started": sum(a["started"].values()),
               "analysis_completed": sum(a["completed"].values()), "analysis_peak": a["peak"],
               "connection_peak": c["peak"], "request_task_peak": c["task_peak"],
               "connection_admission_rejections": c["rejected"],
               "server_completed_but_client_unobserved": len(unobserved),
               "resources": resources.result}
    analysis.reset()
    runtime.metrics.reset()
    with frozen.SampleResources(pid) as resources:
        start = time.perf_counter()
        recovery = [frozen.client(runtime, token, name, fixtures[name]) for name in missing]
        retry_elapsed = time.perf_counter() - start
        quiet(runtime, analysis)
    ar, cr = metrics(runtime, analysis)
    frozen.check_accounting(missing, recovery, ar)
    assert all(r["outcome"] == "valid_completed" for r in recovery)
    assert set(ar["completed"]) == set(missing)
    delivered = valid | {r["id"] for r in recovery}
    assert len(delivered) == size and len(valid) + len(recovery) == size
    recomputed = set(a["completed"]) & set(ar["completed"])
    assert recomputed == unobserved
    return {"initial": initial, "sequential_retry": {**frozen.summarize(recovery, retry_elapsed),
            "analysis_started": sum(ar["started"].values()), "analysis_peak": ar["peak"],
            "connection_peak": cr["peak"], "request_task_peak": cr["task_peak"],
            "resources": resources.result}, "logical_clients_completed_after_retry": len(delivered),
            "duplicate_valid_client_outputs": 0, "recomputed_after_unobserved_result": len(recomputed)}


def run(model_path):
    asgi.require_versions()
    model = load_model(model_path, stage.ARTIFACT)
    formats = ["txt", "docx"]
    if all(p.is_file() for p in (native.PDFTEXT, native.PDFIMAGES, native.PDFINFO)):
        formats.append("pdf")
    fixtures = frozen.prepare(model, formats)
    manifest = [{"id": name, "format": data["format"], "raw_sha256": data["raw_sha256"],
                 "expected_sha256": data["expected_sha256"]} for name, data in fixtures.items()]
    token = secrets.token_hex(32)
    env = {"JOBCLUSTER_ATS_ASGI_STAGE": asgi.MODE, "JOBCLUSTER_ATS_STAGE": stage.STAGE_MODE,
           "JOBCLUSTER_ATS_STAGE_TOKEN": token, "NODE_ENV": os.environ.get("NODE_ENV", "")}
    runtime = asgi.create_stage(model_path, env, enabled=True)
    analysis = frozen.AnalysisCounter(runtime.app.adapter, fixtures)
    runtime.app.adapter = analysis
    pid = runtime.worker._process.pid
    thread = threading.Thread(target=runtime.serve)
    thread.start()
    try:
        limit = time.monotonic() + 5
        while not runtime.server.started:
            assert time.monotonic() < limit, "fixture startup"
            time.sleep(.01)
        warm = [frozen.client(runtime, token, "warm-" + str(i), fixtures["warm-" + str(i)])
                for i in range(len(formats))]
        assert all(r["outcome"] == "valid_completed" for r in warm)
        quiet(runtime, analysis)
        held = probe(runtime, token, fixtures, analysis, pid)
        waves = {str(size): wave(size, runtime, token, fixtures, analysis, pid) for size in frozen.WAVES}
        assert runtime.worker._process.pid == pid and runtime.worker._process.poll() is None
        return {"scope": "synthetic loopback ASGI feasibility; differing ingress caps, not hosted capacity",
                "versions": asgi.VERSIONS, "artifact_sha256": stage.ARTIFACT,
                "fixture_manifest_sha256": frozen.sha(frozen.canonical(manifest)),
                "fixture_count": len(fixtures), "unique_expected_reports": len(fixtures),
                "formats": formats, "pdf_skipped": "pdf" not in formats, "warmup_completed": len(warm),
                "resident_worker_instances": 1, "configured_connection_limit": asgi.CONNECTIONS,
                "configured_backlog": asgi.BACKLOG, "configured_analysis_limit": 1,
                "configured_prefetch_bytes_per_connection": asgi.PREFETCH_BYTES,
                "client_timeout_seconds": frozen.CLIENT_TIMEOUT, "probe": held, "waves": waves}
    finally:
        runtime.stop()
        thread.join(20)
        runtime.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-synthetic-asgi-load", action="store_true")
    parser.add_argument("--model", type=Path, required=True)
    args = parser.parse_args()
    if not args.run_synthetic_asgi_load or os.environ.get("NODE_ENV", "").strip().lower() == "production":
        return 2
    try:
        result = run(args.model)
    except Exception:
        print("Synthetic ASGI load failed an invariant.", file=__import__("sys").stderr)
        return 2
    print(json.dumps(result, indent=2, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
