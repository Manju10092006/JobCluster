"""Repeatable synthetic-only local HTTP/worker load. No hosted endpoints or data."""
import argparse
import collections
import concurrent.futures
import hashlib
import http.client
import io
import json
import math
import os
from pathlib import Path
import secrets
import socket
import threading
import time
import zipfile

import ats_http_stage as stage
from ats_local_worker import load_model
from ats_rubric import analyze
import native_documents as native
from test_native_documents import docx, pdf

WAVES = (5, 20, 100)
CLIENT_TIMEOUT = 20.0
BARRIER_TIMEOUT = 15.0
QUIET_SECONDS = 0.20
QUIET_DEADLINE = 5.0
SAMPLE_SECONDS = 0.01
JD = "Python, PostgreSQL and Kubernetes required."
REQUIRED = ["python", "postgresql", "kubernetes"]
BUSY = {"error": "stage_busy"}


def canonical(value):
    return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"),
                      allow_nan=False).encode("ascii")


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def deterministic_docx(lines):
    # Reuse the genuine minimal OPC fixture, fixing ZIP timestamps so input
    # hashes are independent of run time (same zlib implementation).
    initial = docx(lines)
    output = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(initial)) as src, zipfile.ZipFile(output, "w") as dst:
        for name in src.namelist():
            item = zipfile.ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
            item.compress_type = zipfile.ZIP_DEFLATED
            item.external_attr = 0o600 << 16
            dst.writestr(item, src.read(name))
    return output.getvalue()


def fixture(serial, fmt):
    # Vary extracted text offsets so returned reports identify each logical
    # file even though no raw candidate text is included in the report.
    remaining = serial
    marker = []
    while remaining:
        count = min(remaining, 24)
        marker.append("Reference " + "x" * count)
        remaining -= count
    lines = ["Summary", "Synthetic fixture only.", *marker, "Technical Skills",
             "Python, PostgreSQL, and Docker", "Projects",
             "Built a prototype for an imaginary client."]
    raw = {"txt": lambda: "\n".join(lines).encode(),
           "docx": lambda: deterministic_docx(lines),
           "pdf": lambda: pdf(lines=lines)}[fmt]()
    return raw


def prepare(model, formats):
    import base64
    result = {}
    # Three warmups, five deterministic overload-probe clients and all waves.
    ids = ["warm-" + str(i) for i in range(len(formats))]
    ids += ["probe-" + str(i) for i in range(5)]
    ids += [f"wave-{size}-{i:03d}" for size in WAVES for i in range(size)]
    for serial, name in enumerate(ids, 1):
        fmt = formats[(serial - 1) % len(formats)]
        raw = fixture(serial, fmt)
        extracted = native.extract_native(raw, fmt)
        report = analyze({"resume_text": extracted.text, "extraction": "native_lines",
                          "job_description": JD, "required_skills": REQUIRED}, model)
        expected = {"parser_version": native.PARSER_VERSION, "extraction": "native_lines",
                    "reason": None, "report": report, "protocol": stage.PROTOCOL,
                    "scope": "synthetic_only_not_validated_for_real_resumes",
                    "artifact_sha256": stage.ARTIFACT, "universal_ats_score": None}
        body = canonical({"format": fmt, "file_base64": base64.b64encode(raw).decode("ascii"),
                          "job_description": JD, "required_skills": REQUIRED})
        result[name] = {"format": fmt, "raw_sha256": sha(raw), "body": body,
                        "expected": expected, "expected_sha256": sha(canonical(expected))}
    assert len({v["raw_sha256"] for v in result.values()}) == len(result), "fixture raw IDs must be unique"
    assert len({v["expected_sha256"] for v in result.values()}) == len(result), "expected report IDs must be unique"
    return result


class AnalysisCounter:
    def __init__(self, adapter, fixtures):
        self.adapter = adapter
        self.ids = {v["raw_sha256"]: key for key, v in fixtures.items()}
        self.lock = threading.Lock()
        self.active = 0
        self.peak = 0
        self.started = collections.Counter()
        self.completed = collections.Counter()
        self.failed = collections.Counter()

    def analyze_file(self, raw, fmt, **kwargs):
        name = self.ids[sha(raw)]
        with self.lock:
            self.active += 1
            self.peak = max(self.peak, self.active)
            self.started[name] += 1
        try:
            result = self.adapter.analyze_file(raw, fmt, **kwargs)
            with self.lock:
                target = self.completed if result["extraction"] == "native_lines" and isinstance(result["report"], dict) else self.failed
                target[name] += 1
            return result
        except Exception:
            with self.lock:
                self.failed[name] += 1
            raise
        finally:
            with self.lock:
                self.active -= 1

    def snapshot(self):
        with self.lock:
            return {"active": self.active, "peak": self.peak, "started": dict(self.started),
                    "completed": dict(self.completed), "failed": dict(self.failed)}

    def reset(self):
        with self.lock:
            assert self.active == 0
            self.peak = 0
            self.started.clear()
            self.completed.clear()
            self.failed.clear()


class ConnectionCounter:
    """Observe the actual stage semaphore; do not change its admission policy."""
    def __init__(self, semaphore):
        self.semaphore = semaphore
        self.lock = threading.Lock()
        self.active = 0
        self.peak = 0
        self.rejected = 0

    def acquire(self, *args, **kwargs):
        accepted = self.semaphore.acquire(*args, **kwargs)
        with self.lock:
            if accepted:
                self.active += 1
                self.peak = max(self.peak, self.active)
            else:
                self.rejected += 1
        return accepted

    def release(self):
        with self.lock:
            self.active -= 1
        self.semaphore.release()

    def snapshot(self):
        with self.lock:
            return {"active": self.active, "peak": self.peak, "rejected": self.rejected}

    def reset(self):
        with self.lock:
            assert self.active == 0
            self.peak = 0
            self.rejected = 0


def rss_mib(pid):
    try:
        row = next(line for line in Path(f"/proc/{pid}/status").read_text().splitlines()
                   if line.startswith("VmRSS:"))
        return int(row.split()[1]) / 1024
    except (OSError, StopIteration, ValueError, IndexError):
        return None


def cpu_seconds(pid):
    try:
        raw = Path(f"/proc/{pid}/stat").read_text()
        fields = raw[raw.rfind(")") + 2:].split()
        return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")
    except (OSError, ValueError, IndexError):
        return None


class SampleResources:
    def __init__(self, worker_pid):
        self.pid = worker_pid
        self.stop = threading.Event()
        self.peak = {"worker": None, "whole_fixture": None}
        self.samples = 0

    def sample(self):
        for name, pid in (("worker", self.pid), ("whole_fixture", os.getpid())):
            value = rss_mib(pid)
            if value is not None:
                self.peak[name] = value if self.peak[name] is None else max(self.peak[name], value)
        self.samples += 1

    def run(self):
        while not self.stop.wait(SAMPLE_SECONDS):
            self.sample()

    def __enter__(self):
        self.cpu_before = cpu_seconds(self.pid)
        self.sample()
        self.thread = threading.Thread(target=self.run)
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.stop.set()
        self.thread.join()
        self.sample()
        cpu_after = cpu_seconds(self.pid)
        self.result = {"sample_interval_ms": SAMPLE_SECONDS * 1000, "samples": self.samples,
                       "worker_sampled_peak_rss_mib": self.peak["worker"],
                       "whole_fixture_sampled_peak_rss_mib": self.peak["whole_fixture"],
                       "worker_cpu_seconds": None if self.cpu_before is None or cpu_after is None
                       else round(cpu_after - self.cpu_before, 4)}


def response_outcome(response, expected):
    status = response.status
    raw = response.read(stage.MAX_RESPONSE_BYTES + 1)
    try:
        result = json.loads(raw)
    except (ValueError, UnicodeError):
        return status, "unexpected_protocol"
    if (len(raw) > stage.MAX_RESPONSE_BYTES or
            response.getheader("Cache-Control") != "no-store"):
        return status, "unexpected_protocol"
    if status == 200:
        return status, "valid_completed" if result == expected else "report_mismatch"
    if status == 503 and result == BUSY:
        return status, "intentional_overload"
    return status, "unexpected_http"


def transport_outcome(error):
    if isinstance(error, (TimeoutError, socket.timeout)):
        return "transport_timeout"
    if isinstance(error, ConnectionRefusedError):
        return "transport_refused"
    if isinstance(error, http.client.RemoteDisconnected):
        return "transport_disconnected"
    if isinstance(error, ConnectionResetError):
        return "transport_reset"
    if isinstance(error, BrokenPipeError):
        return "transport_broken_pipe"
    if isinstance(error, OSError):
        return "transport_os_error"
    return "transport_protocol_error"


def client(server, token, name, data, barrier=None):
    conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=CLIENT_TIMEOUT)
    if barrier is not None:
        barrier.wait(timeout=BARRIER_TIMEOUT)
    started = time.perf_counter()
    try:
        conn.request("POST", stage.ROUTE, body=data["body"], headers={
            "Authorization": "Bearer " + token, "Content-Type": "application/json",
            "Connection": "close"})
        status, outcome = response_outcome(conn.getresponse(), data["expected"])
    except (OSError, http.client.HTTPException) as error:
        status, outcome = None, transport_outcome(error)
    finally:
        conn.close()
    return {"id": name, "format": data["format"], "status": status, "outcome": outcome,
            "ms": (time.perf_counter() - started) * 1000}


def nearest(values, q):
    if not values:
        return None
    return round(sorted(values)[math.ceil(q * len(values)) - 1], 3)


def latency(values):
    return {"p50_ms": nearest(values, .50), "p95_ms": nearest(values, .95),
            "p99_ms": nearest(values, .99), "max_ms": round(max(values), 3) if values else None}


def summarize(results, elapsed):
    categories = collections.defaultdict(list)
    for row in results:
        categories[row["outcome"]].append(row["ms"])
    counts = {key: len(values) for key, values in sorted(categories.items())}
    return {"clients": len(results), "elapsed_seconds": round(elapsed, 4),
            "outcomes": counts, "http_status": dict(sorted(collections.Counter(
                str(r["status"]) if r["status"] is not None else "no_http_response" for r in results).items())),
            "latency": latency([r["ms"] for r in results]),
            "by_outcome": {key: latency(values) for key, values in sorted(categories.items())},
            "valid_completions_per_second": round(counts.get("valid_completed", 0) / elapsed, 3) if elapsed else 0,
            "transport_failures": [{"id": r["id"], "format": r["format"], "outcome": r["outcome"]}
                                   for r in results if r["outcome"].startswith("transport_")]}


def burst(server, token, names, fixtures):
    barrier = threading.Barrier(len(names) + 1)
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(names)) as pool:
        futures = [pool.submit(client, server, token, name, fixtures[name], barrier) for name in names]
        start = time.perf_counter()
        barrier.wait(timeout=BARRIER_TIMEOUT)
        results = [future.result(timeout=CLIENT_TIMEOUT + BARRIER_TIMEOUT) for future in futures]
    return results, time.perf_counter() - start


def quiet(analysis, connections):
    limit, since = time.monotonic() + QUIET_DEADLINE, None
    while time.monotonic() < limit:
        if analysis.snapshot()["active"] == 0 and connections.snapshot()["active"] == 0:
            if since is None:
                since = time.monotonic()
            elif time.monotonic() - since >= QUIET_SECONDS:
                return
        else:
            since = None
        time.sleep(.005)
    raise AssertionError("fixture did not become quiescent")


def check_accounting(names, rows, snapshot, *, allow_retries=False):
    assert len(rows) == len(names) and {r["id"] for r in rows} == set(names), "client accounting"
    assert all(r["outcome"] in {"valid_completed", "intentional_overload"} or
               r["outcome"].startswith("transport_") for r in rows), "unexpected result/mismatch"
    assert not snapshot["failed"] and snapshot["started"] == snapshot["completed"], "worker failure/unaccounted"
    assert snapshot["peak"] <= 1 and set(snapshot["started"]) <= set(names), "analysis admission"
    if not allow_retries:
        assert all(v == 1 for v in snapshot["started"].values()), "duplicate initial analysis"
    for row in rows:
        if row["outcome"] == "valid_completed":
            assert row["id"] in snapshot["completed"], "client result without completed analysis"
        elif row["outcome"] == "intentional_overload":
            assert row["id"] not in snapshot["completed"], "busy client unexpectedly analyzed"


def run_probe(server, token, fixtures, analysis, connections, pid):
    analysis.reset()
    connections.reset()
    first = "probe-0"
    data = fixtures[first]
    conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=CLIENT_TIMEOUT)
    with SampleResources(pid) as resources:
        start = time.perf_counter()
        try:
            conn.putrequest("POST", stage.ROUTE)
            conn.putheader("Authorization", "Bearer " + token)
            conn.putheader("Content-Type", "application/json")
            conn.putheader("Content-Length", str(len(data["body"])))
            conn.endheaders()
            conn.send(data["body"][:1])
            limit = time.monotonic() + 2.0
            while not server.admission.locked():
                assert time.monotonic() < limit, "fixture held upload not admitted"
                time.sleep(.005)
            names = ["probe-" + str(i) for i in range(1, 5)]
            others, _ = burst(server, token, names, fixtures)
            assert all(r["outcome"] == "intentional_overload" for r in others), "held-upload overload fixture"
            assert not analysis.snapshot()["started"], "partial upload should not enter worker"
            conn.send(data["body"][1:])
            status, outcome = response_outcome(conn.getresponse(), data["expected"])
            rows = [{"id": first, "format": data["format"], "status": status, "outcome": outcome,
                     "ms": (time.perf_counter() - start) * 1000}, *others]
            assert outcome == "valid_completed", "held upload did not recover"
        finally:
            conn.close()
        elapsed = time.perf_counter() - start
        quiet(analysis, connections)
    a, c = analysis.snapshot(), connections.snapshot()
    check_accounting([first, *names], rows, a)
    assert c["peak"] <= stage.MAX_CONNECTIONS
    return {**summarize(rows, elapsed), "fixture": "one explicitly held partial upload plus four independent clients",
            "analysis_peak": a["peak"], "connection_handler_peak": c["peak"],
            "socket_admission_rejections": c["rejected"], "resources": resources.result}


def run_wave(size, server, token, fixtures, analysis, connections, pid):
    names = [f"wave-{size}-{i:03d}" for i in range(size)]
    analysis.reset()
    connections.reset()
    with SampleResources(pid) as resources:
        rows, elapsed = burst(server, token, names, fixtures)
        quiet(analysis, connections)
    a, c = analysis.snapshot(), connections.snapshot()
    check_accounting(names, rows, a)
    assert c["peak"] <= stage.MAX_CONNECTIONS
    valid = {r["id"] for r in rows if r["outcome"] == "valid_completed"}
    missing = [name for name in names if name not in valid]
    unobserved = set(a["completed"]) - valid
    assert unobserved <= set(missing), "unobserved completion accounting"
    initial = {**summarize(rows, elapsed), "analysis_started": sum(a["started"].values()),
               "analysis_completed": sum(a["completed"].values()), "analysis_peak": a["peak"],
               "connection_handler_peak": c["peak"], "socket_admission_rejections": c["rejected"],
               "server_completed_but_client_unobserved": len(unobserved),
               "resources": resources.result}
    analysis.reset()
    connections.reset()
    with SampleResources(pid) as resources:
        start = time.perf_counter()
        recovery = [client(server, token, name, fixtures[name]) for name in missing]
        retry_elapsed = time.perf_counter() - start
        quiet(analysis, connections)
    ar, cr = analysis.snapshot(), connections.snapshot()
    check_accounting(missing, recovery, ar)
    assert cr["peak"] <= stage.MAX_CONNECTIONS
    assert all(r["outcome"] == "valid_completed" for r in recovery), "sequential recovery failed"
    delivered = valid | {r["id"] for r in recovery}
    assert len(delivered) == size and len(valid) + len(recovery) == size, "logical completion accounting"
    assert set(ar["completed"]) == set(missing), "recovery missing analysis"
    recomputed = set(a["completed"]) & set(ar["completed"])
    assert recomputed == unobserved, "unexpected duplicate computations"
    return {"initial": initial, "sequential_retry": {**summarize(recovery, retry_elapsed),
             "analysis_started": sum(ar["started"].values()), "analysis_peak": ar["peak"],
             "connection_handler_peak": cr["peak"], "resources": resources.result},
            "logical_clients_completed_after_retry": len(delivered),
            "duplicate_valid_client_outputs": 0, "recomputed_after_unobserved_result": len(recomputed)}


def run(model_path):
    model = load_model(model_path, stage.ARTIFACT)
    formats = ["txt", "docx"]
    if all(p.is_file() for p in (native.PDFTEXT, native.PDFIMAGES, native.PDFINFO)):
        formats.append("pdf")
    fixtures = prepare(model, formats)
    manifest = [{"id": name, "format": data["format"], "raw_sha256": data["raw_sha256"],
                 "expected_sha256": data["expected_sha256"]} for name, data in fixtures.items()]
    token = secrets.token_hex(32)
    env = {"JOBCLUSTER_ATS_STAGE": stage.STAGE_MODE, "JOBCLUSTER_ATS_STAGE_TOKEN": token,
           "NODE_ENV": os.environ.get("NODE_ENV", "")}
    server, worker = stage.create_stage(model_path, env, enabled=True)
    analysis = AnalysisCounter(server.adapter, fixtures)
    server.adapter = analysis
    connections = ConnectionCounter(server.connections)
    server.connections = connections
    pid = worker._process.pid
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
    thread.start()
    try:
        warm = [client(server, token, "warm-" + str(i), fixtures["warm-" + str(i)])
                for i in range(len(formats))]
        assert all(r["outcome"] == "valid_completed" for r in warm), "warmup failed"
        quiet(analysis, connections)
        probe = run_probe(server, token, fixtures, analysis, connections, pid)
        waves = {str(size): run_wave(size, server, token, fixtures, analysis, connections, pid)
                 for size in WAVES}
        assert worker._process.pid == pid and worker._process.poll() is None, "resident worker retired"
        return {"scope": "synthetic loopback HTTP, not production or hosted user capacity",
                "artifact_sha256": stage.ARTIFACT, "fixture_manifest_sha256": sha(canonical(manifest)),
                "fixture_count": len(fixtures), "unique_expected_reports": len(fixtures),
                "formats": formats, "pdf_skipped": "pdf" not in formats,
                "warmup_completed": len(warm), "resident_worker_instances": 1,
                "configured_connection_limit": stage.MAX_CONNECTIONS, "configured_analysis_limit": 1,
                "client_timeout_seconds": CLIENT_TIMEOUT, "probe": probe, "waves": waves}
    finally:
        server.shutdown()
        thread.join()
        server.server_close()
        worker.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-synthetic-load", action="store_true")
    parser.add_argument("--model", required=True, type=Path)
    args = parser.parse_args()
    if not args.run_synthetic_load or os.environ.get("NODE_ENV", "").strip().lower() == "production":
        return 2
    try:
        result = run(args.model)
    except Exception:
        # No raw documents, token, paths or traceback.
        print("Synthetic ATS load failed an invariant.", file=__import__("sys").stderr)
        return 2
    print(json.dumps(result, indent=2, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
