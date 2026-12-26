"""Fail-closed offline ATS worker experiment, for a trusted local parent only."""
import argparse
import hashlib
import hmac
import json
import math
import os
from pathlib import Path
import re
import select
import stat
import subprocess
import sys
import threading
import time

from ats_rubric import analyze, validate_payload, unique_object, ALIASES, MAX_INPUT, MAX_MODEL
from skill_model import TAGS, VERSION as MODEL_VERSION

PROTOCOL = "jobcluster-local-ats-worker-v1"
MAX_REQUEST_BYTES = MAX_INPUT
MAX_REPLY_BYTES = 256 * 1024
DIGEST = re.compile(r"[0-9a-f]{64}")
WORKER_SCRIPT = Path(__file__).resolve()
EXPECTED_KEYS = {"version", "epochs", "seed", "token_updates_clock", "weights",
                 "training_sha256"}
MAX_WEIGHTS = 200_000


class WorkerError(RuntimeError):
    """Fixed operational error; never attach request text or exception causes."""


class WorkerBusy(WorkerError):
    pass


def bad_constant(_):
    raise ValueError("Nonfinite JSON constant")


def decode(raw):
    return json.loads(raw.decode("utf-8", errors="strict"),
                      object_pairs_hook=unique_object, parse_constant=bad_constant)


def encode(value, limit):
    raw = json.dumps(value, ensure_ascii=True, allow_nan=False,
                     separators=(",", ":")).encode("ascii")
    if len(raw) > limit:
        raise ValueError("Frame too large")
    return raw + b"\n"


def require_digest(expected):
    if not isinstance(expected, str) or DIGEST.fullmatch(expected) is None:
        raise ValueError("Invalid configured digest")


def checked_model(raw, expected):
    """Check exact bytes BEFORE decoding; accept only the existing model schema."""
    require_digest(expected)
    if len(raw) > MAX_MODEL or not hmac.compare_digest(hashlib.sha256(raw).hexdigest(), expected):
        raise ValueError("Artifact identity mismatch")
    model = decode(raw)
    if not isinstance(model, dict) or not EXPECTED_KEYS <= model.keys() or (
            model.keys() - (EXPECTED_KEYS | {"development_selection"})):
        raise ValueError("Bad artifact schema")
    if type(model["version"]) is not int or model["version"] != MODEL_VERSION:
        raise ValueError("Unknown model version")
    for key in ("epochs", "seed", "token_updates_clock"):
        if type(model[key]) is not int or abs(model[key]) > 10**12:
            raise ValueError("Invalid numeric metadata")
    if model["epochs"] < 1 or model["token_updates_clock"] < 1:
        raise ValueError("Empty training")
    require_digest(model["training_sha256"])
    weights = model["weights"]
    if not isinstance(weights, dict) or set(weights) != set(TAGS):
        raise ValueError("Weights schema mismatch")
    count = 0
    for entries in weights.values():
        if not isinstance(entries, dict):
            raise ValueError("Invalid weight map")
        count += len(entries)
        if count > MAX_WEIGHTS:
            raise ValueError("Too many weights")
        for feature, value in entries.items():
            if (not isinstance(feature, str) or not 0 < len(feature) <= 25_000
                    or type(value) is not int or abs(value) > 10**15):
                raise ValueError("Invalid model weight")
    if not count:
        raise ValueError("Empty model weights")
    if "development_selection" in model:
        selection = model["development_selection"]
        if not isinstance(selection, list) or len(selection) > 100:
            raise ValueError("Invalid development metadata")
        for row in selection:
            if (not isinstance(row, dict) or set(row) != {"epochs", "f1"}
                    or type(row["epochs"]) is not int or row["epochs"] < 1
                    or type(row["f1"]) not in (int, float)
                    or not 0 <= row["f1"] <= 1):
                raise ValueError("Invalid development entry")
    return model


def load_model(path, expected):
    require_digest(expected)
    # POSIX: don't block on a FIFO or follow the last pathname component.
    # The operator must still control the immutable artifact directory.
    flags = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW
    with os.fdopen(os.open(path, flags), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_MODEL:
            raise ValueError("Not a bounded regular artifact")
        return checked_model(stream.read(MAX_MODEL + 1), expected)


def emit(stream, value):
    stream.write(encode(value, MAX_REPLY_BYTES))
    stream.flush()


def serve(reader, writer, model, digest):
    """Sequential framed protocol; never continue a corrupted/oversized frame."""
    emit(writer, {"status": "ready", "protocol": PROTOCOL, "artifact_sha256": digest})
    while True:
        frame = reader.readline(MAX_REQUEST_BYTES + 2)
        if not frame:
            return 0
        if not frame.endswith(b"\n") or len(frame) > MAX_REQUEST_BYTES + 1:
            emit(writer, {"status": "error", "code": "invalid_frame"})
            return 2
        try:
            payload = decode(frame[:-1])
            report = analyze(payload, model)
        except (ValueError, TypeError, KeyError, RecursionError, UnicodeError):
            emit(writer, {"status": "error", "code": "invalid_request"})
            continue
        # An internal failure or excessive output is terminal, not a partial report.
        emit(writer, {"status": "ok", "report": report})


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--enable-experimental-worker", action="store_true")
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--sha256", required=True)
    args = parser.parse_args(argv)
    if not args.enable_experimental_worker or os.name != "posix":
        return 2
    try:
        model = load_model(args.model, args.sha256)
        return serve(sys.stdin.buffer, sys.stdout.buffer, model, args.sha256)
    except Exception:
        # A trusted supervisor detects EOF and fails closed. No exception,
        # filesystem path, or input is printed to stderr.
        return 2


class LocalWorker:
    """One resident subprocess, one admitted request. POSIX pipe experiment.

    Each call's absolute I/O deadline includes waiting to write and read;
    a timeout/EOF/protocol violation kills and retires the worker. The caller
    must explicitly construct a new worker, never fall back to an external API.
    """

    def __init__(self, model_path, digest, *, enabled=False, startup_seconds=5.0,
                 request_seconds=3.0):
        if enabled is not True or os.name != "posix":
            raise WorkerError("worker_disabled")
        try:
            require_digest(digest)
            for timeout in (startup_seconds, request_seconds):
                if (type(timeout) not in (int, float) or not math.isfinite(timeout)
                        or not 0 < timeout <= 60):
                    raise ValueError("Invalid deadline")
        except (ValueError, TypeError, OverflowError):
            raise WorkerError("worker_configuration") from None
        self._request_seconds = request_seconds
        self._lock = threading.Lock()
        self._closed = False
        self._process = None
        deadline = time.monotonic() + startup_seconds
        try:
            self._process = subprocess.Popen(
                [sys.executable, "-E", "-s", "-B", str(WORKER_SCRIPT),
                 "--enable-experimental-worker", "--model", str(model_path),
                 "--sha256", digest],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, bufsize=0, close_fds=True)
            os.set_blocking(self._process.stdin.fileno(), False)
            os.set_blocking(self._process.stdout.fileno(), False)
            ready = self._read(deadline)
            if ready != {"status": "ready", "protocol": PROTOCOL, "artifact_sha256": digest}:
                raise WorkerError("worker_startup")
        except Exception:
            self._retire()
            raise WorkerError("worker_startup") from None

    def _wait(self, fd, deadline, writing=False):
        left = deadline - time.monotonic()
        if left <= 0:
            raise WorkerError("worker_deadline")
        readable, writable, _ = select.select([] if writing else [fd],
                                              [fd] if writing else [], [], left)
        if not (writable if writing else readable) or time.monotonic() >= deadline:
            raise WorkerError("worker_deadline")

    def _write(self, frame, deadline):
        fd = self._process.stdin.fileno()
        remaining = memoryview(frame)
        while remaining:
            self._wait(fd, deadline, True)
            try:
                count = os.write(fd, remaining)
            except BlockingIOError:
                continue
            if count <= 0:
                raise WorkerError("worker_unavailable")
            remaining = remaining[count:]

    def _read(self, deadline):
        fd = self._process.stdout.fileno()
        raw = bytearray()
        while len(raw) <= MAX_REPLY_BYTES:
            self._wait(fd, deadline)
            try:
                chunk = os.read(fd, min(8192, MAX_REPLY_BYTES + 1 - len(raw)))
            except BlockingIOError:
                continue
            if not chunk:
                raise WorkerError("worker_unavailable")
            raw.extend(chunk)
            if b"\n" in chunk:
                if raw.count(b"\n") != 1 or not raw.endswith(b"\n"):
                    raise WorkerError("worker_protocol")
                return decode(raw[:-1])
        raise WorkerError("worker_protocol")

    def analyze(self, payload):
        # Reject overload before serialization (no hidden work queue).
        if not self._lock.acquire(blocking=False):
            raise WorkerBusy("worker_busy")
        try:
            if self._closed:
                raise WorkerError("worker_unavailable")
            # This is a trusted Python caller, not a public request reader.
            # Reject malformed/oversized shapes before serializing arbitrary objects.
            try:
                if type(payload) is not dict or len(payload) > 4:
                    raise ValueError("Invalid payload")
                selected = payload.get("required_skills", [])
                if type(selected) is not list or len(selected) > len(ALIASES):
                    raise ValueError("Invalid requirement count")
                validate_payload(payload)
                frame = encode(payload, MAX_REQUEST_BYTES)
            except (ValueError, TypeError, KeyError, RecursionError, UnicodeError):
                raise WorkerError("invalid_request") from None
            deadline = time.monotonic() + self._request_seconds
            try:
                self._write(frame, deadline)
                response = self._read(deadline)
                if response == {"status": "error", "code": "invalid_request"}:
                    raise _InvalidRequest
                if (not isinstance(response, dict) or set(response) != {"status", "report"}
                        or response["status"] != "ok" or not isinstance(response["report"], dict)):
                    raise WorkerError("worker_protocol")
                return response["report"]
            except _InvalidRequest:
                raise WorkerError("invalid_request") from None
            except WorkerError:
                self._retire()
                raise
            except Exception:
                self._retire()
                raise WorkerError("worker_unavailable") from None
        finally:
            self._lock.release()

    def _retire(self):
        self._closed = True
        proc = self._process
        if proc is not None:
            # Kill before closing pipes. A bounded wait avoids hanging the caller;
            # the deployment supervisor must reap any uninterruptible child.
            try:
                if proc.poll() is None:
                    proc.kill()
                proc.wait(timeout=1)
            except (OSError, subprocess.TimeoutExpired):
                pass
            finally:
                for stream in (proc.stdin, proc.stdout):
                    if stream is not None:
                        stream.close()

    def close(self):
        # A caller closing concurrently does not cancel a different admitted
        # request mid-frame; it waits for its bounded deadline/retirement.
        with self._lock:
            self._retire()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


class _InvalidRequest(Exception):
    pass


if __name__ == "__main__":
    raise SystemExit(main())
