"""Pinned, synthetic-only local ASGI ingress feasibility experiment (not deployment)."""
import argparse
import asyncio
from concurrent.futures import ThreadPoolExecutor
import hmac
from http import HTTPStatus
import importlib.metadata
import json
import os
from pathlib import Path
import re
import sys
import threading

import uvicorn
from uvicorn.protocols.http.h11_impl import H11Protocol

import ats_http_stage as stage
from ats_local_worker import LocalWorker, WorkerBusy, WorkerError
from native_documents import NativeDocumentAdapter

VERSIONS = {"uvicorn": "0.52.1", "h11": "0.16.0", "click": "8.4.2"}
CONNECTIONS = 16       # Predeclared different configuration from stdlib stage.
BACKLOG = 16
PREFETCH_BYTES = 256 * 1024  # Maximum before authorized body admission.
MODE = "synthetic-loopback"
MAX_HEADERS = stage.MAX_HEADER_BYTES
READ_SECONDS = stage.READ_SECONDS
SEND_SECONDS = stage.SEND_SECONDS


def require_versions():
    if sys.version_info < (3, 11) or os.name != "posix":
        raise stage.StageError("asgi_configuration")
    try:
        if any(importlib.metadata.version(name) != expected for name, expected in VERSIONS.items()):
            raise stage.StageError("asgi_version_mismatch")
    except importlib.metadata.PackageNotFoundError:
        raise stage.StageError("asgi_version_mismatch") from None


def encoded(value):
    raw = json.dumps(value, ensure_ascii=True, allow_nan=False, separators=(",", ":")).encode("ascii")
    if len(raw) > stage.MAX_RESPONSE_BYTES:
        raise ValueError("response_limit")
    return raw


def headers(body):
    return [(b"content-type", b"application/json; charset=utf-8"), (b"cache-control", b"no-store"),
            (b"x-content-type-options", b"nosniff"), (b"referrer-policy", b"no-referrer"),
            (b"content-length", str(len(body)).encode("ascii")), (b"connection", b"close")]


class ConnectionMetrics:
    def __init__(self):
        self.lock = threading.Lock()
        self.active = 0
        self.peak = 0
        self.task_peak = 0
        self.rejected = 0

    def admitted(self):
        with self.lock:
            self.active += 1
            self.peak = max(self.active, self.peak)

    def released(self):
        with self.lock:
            self.active -= 1

    def observe_tasks(self, count):
        with self.lock:
            self.task_peak = max(count, self.task_peak)

    def denied(self):
        with self.lock:
            self.rejected += 1

    def snapshot(self):
        with self.lock:
            return {"active": self.active, "peak": self.peak, "task_peak": self.task_peak,
                    "rejected": self.rejected}

    def reset(self):
        with self.lock:
            assert self.active == 0
            self.peak = self.task_peak = self.rejected = 0


def raw_headers_valid(header):
    # h11 canonicalizes some equal duplicate Content-Length values. Preserve
    # the stage's stricter singleton contract before handing off syntax parsing.
    singleton = {b"host", b"authorization", b"content-length", b"content-type"}
    seen = set()
    for line in header.split(b"\r\n")[1:-2]:
        if not line or line.startswith((b" ", b"\t")):
            return False
        name, colon, value = line.partition(b":")
        if not colon:
            return False
        key = name.lower()
        if key in singleton:
            if key in seen:
                return False
            seen.add(key)
        if key == b"content-length" and re.fullmatch(rb"[1-9][0-9]{0,7}", value.strip(b" \t")) is None:
            return False
    return True


class BoundedH11(H11Protocol):
    """Private Uvicorn hook, pinned and review-only; h11 still parses HTTP.

    Guard raw headers before the maintained parser, and hold any prefetched
    body until the authenticated application explicitly admits it. No request
    pipeline, no application task for a saturated new socket.
    """
    def connection_made(self, transport):
        self.registered = False
        self.header_timer = None
        self.raw_header = bytearray()
        self.prefetch = b""
        self.header_done = False
        self.body_allowed = False
        self.body_left = 0
        self.stage_metrics = self.config.stage_metrics
        self.transport = transport
        if len(self.connections) >= CONNECTIONS or len(self.tasks) >= CONNECTIONS:
            self.stage_metrics.denied()
            self._wire_error(503, "stage_busy")
            return
        super().connection_made(transport)
        self.registered = True
        self.stage_metrics.admitted()
        self.app_state = dict(self.app_state)
        self.deadline = self.loop.time() + READ_SECONDS
        self.header_timer = self.loop.call_at(self.deadline, self._header_expired)

    def _wire_error(self, status, code):
        # Before h11 starts an ASGI response. Fixed small body, no reflection.
        try:
            body = encoded({"error": code})
            wire = f"HTTP/1.1 {status} {HTTPStatus(status).phrase}\r\n".encode("ascii")
            wire += b"".join(k + b": " + v + b"\r\n" for k, v in headers(body)) + b"\r\n" + body
            if not self.transport.is_closing():
                self.transport.write(wire)
        except (OSError, RuntimeError):
            pass
        self.transport.close()

    def _cancel_header(self):
        if self.header_timer is not None:
            self.header_timer.cancel()
            self.header_timer = None

    def _header_expired(self):
        if not self.header_done and not self.transport.is_closing():
            self._wire_error(408, "request_deadline")

    def _feed(self, data):
        if self.transport.is_closing():
            return
        if len(data) > self.body_left:  # includes pipelining or extra undeclared bytes
            self.transport.close()
            return
        self.body_left -= len(data)
        try:
            super().data_received(data)
        except Exception:
            self.transport.close()

    def _begin_body(self, size):
        if (self.body_allowed or not self.header_done or self.transport.is_closing() or
                self.loop.time() >= self.deadline):
            return False
        if len(self.prefetch) > size:
            self.transport.close()
            self.prefetch = b""
            return False
        self.body_allowed = True
        self.body_left = size
        prefetched, self.prefetch = self.prefetch, b""
        if prefetched:
            self._feed(prefetched)
        # Uvicorn's ASGI receive resumes reads, respecting h11 flow control.
        return not self.transport.is_closing()

    def data_received(self, data):
        if not self.registered or self.transport.is_closing():
            return
        if self.header_done:
            if self.body_allowed:
                self._feed(data)
            elif len(self.prefetch) + len(data) <= PREFETCH_BYTES:
                self.prefetch += data
            else:
                self.transport.close()
            return
        if self.loop.time() >= self.deadline:
            self._wire_error(408, "request_deadline")
            return
        take = min(len(data), MAX_HEADERS - len(self.raw_header))
        self.raw_header.extend(data[:take])
        boundary = self.raw_header.find(b"\r\n\r\n")
        if boundary < 0:
            if len(self.raw_header) >= MAX_HEADERS:
                self._wire_error(431, "header_limit")
            return
        end = boundary + 4
        extra_count = len(self.raw_header) - end + len(data) - take
        if extra_count > PREFETCH_BYTES:
            self._wire_error(413, "file_limit")
            return
        if len(self.tasks) >= CONNECTIONS:
            self.stage_metrics.denied()
            self._wire_error(503, "stage_busy")
            return
        header = bytes(self.raw_header[:end])
        if not raw_headers_valid(header):
            self._wire_error(400, "invalid_request")
            return
        self.prefetch = bytes(self.raw_header[end:]) + data[take:]
        self.raw_header.clear()
        self.header_done = True
        self._cancel_header()
        self.app_state.update({"stage_deadline": self.deadline, "stage_begin_body": self._begin_body,
                               "stage_header_bytes": end})
        self.flow.pause_reading()
        try:
            super().data_received(header)  # maintained h11 request parser, headers only
            self.stage_metrics.observe_tasks(len(self.tasks))
        except Exception:
            self.transport.close()

    def send_400_response(self, _msg):
        self._wire_error(400, "invalid_request")

    def connection_lost(self, exc):
        self._cancel_header()
        self.raw_header.clear()
        self.prefetch = b""
        if self.registered:
            self.registered = False
            self.stage_metrics.released()
            try:
                super().connection_lost(exc)
            except Exception:
                self.transport.close()

    def on_response_complete(self):
        # One request per connection, regardless of client keep-alive.
        self.transport.close()
        super().on_response_complete()


class BodyError(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code


def request_meta(scope, token):
    raw = scope.get("headers", [])
    values = {}
    for name, value in raw:
        values.setdefault(name, []).append(value)
    port = scope.get("server", ("", None))[1]
    host = f"127.0.0.1:{port}".encode("ascii")
    client = scope.get("client") or ("", 0)
    if (client[0] != "127.0.0.1" or values.get(b"host") != [host] or
            any(k in {b"origin", b"forwarded", b"cookie", b"via", b"x-real-ip"} or
                k.startswith(b"x-forwarded-") for k in values)):
        raise BodyError(403, "request_denied")
    if scope.get("raw_path") != stage.ROUTE.encode("ascii") or scope.get("query_string"):
        raise BodyError(404, "not_found")
    if scope.get("method") != "POST":
        raise BodyError(405, "invalid_request")
    auth = values.get(b"authorization", [])
    expected = b"Bearer " + token.encode("ascii")
    if len(auth) != 1 or not hmac.compare_digest(auth[0], expected):
        raise BodyError(401, "request_denied")
    if any(k in values for k in (b"transfer-encoding", b"content-encoding", b"expect", b"upgrade")):
        raise BodyError(400, "invalid_request")
    types = values.get(b"content-type", [])
    allowed = {item.encode("ascii") for item in (*stage.FILE_TYPES, "application/json")}
    if len(types) != 1 or types[0] not in allowed:
        raise BodyError(415, "unsupported_content_type")
    lengths = values.get(b"content-length", [])
    if len(lengths) != 1 or re.fullmatch(rb"[1-9][0-9]{0,7}", lengths[0]) is None:
        raise BodyError(400, "invalid_request")
    size = int(lengths[0])
    limit = stage.MAX_JSON_BYTES if types[0] == b"application/json" else stage.MAX_FILE_BYTES
    if size > limit:
        raise BodyError(413, "file_limit")
    return size, types[0].decode("ascii")


async def read_body(scope, receive, size):
    state = scope.get("state") or {}
    deadline = state.get("stage_deadline")
    begin = state.get("stage_begin_body")
    if (type(deadline) not in (float, int) or not callable(begin) or
            state.get("stage_header_bytes", MAX_HEADERS + 1) > MAX_HEADERS):
        raise BodyError(503, "stage_unavailable")
    if asyncio.get_running_loop().time() >= deadline or not begin(size):
        raise BodyError(408, "request_deadline")
    body = bytearray()
    try:
        async with asyncio.timeout_at(deadline):
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return None
                if message["type"] != "http.request":
                    raise BodyError(400, "invalid_request")
                chunk = message.get("body", b"")
                if len(chunk) > size - len(body):
                    raise BodyError(400, "invalid_request")
                body.extend(chunk)
                if not message.get("more_body", False):
                    break
    except TimeoutError:
        raise BodyError(408, "request_deadline") from None
    if len(body) != size or asyncio.get_running_loop().time() >= deadline:
        raise BodyError(400, "invalid_request")
    return bytes(body)


def analyze_body(adapter, body, content_type):
    """Bounded parsing and local worker call off the event loop."""
    try:
        raw, fmt, description, required = stage.decode_input(body, content_type)
    except (ValueError, TypeError, RecursionError, UnicodeError):
        return 400, {"error": "invalid_request"}
    try:
        output = adapter.analyze_file(raw, fmt, job_description=description, required_skills=required)
    except WorkerBusy:
        return 503, {"error": "stage_busy"}
    except WorkerError as error:
        return (400, {"error": "invalid_request"}) if str(error) == "invalid_request" else (503, {"error": "stage_unavailable"})
    except Exception:
        return 503, {"error": "stage_unavailable"}
    if (not isinstance(output, dict) or set(output) != {"parser_version", "extraction", "reason", "report"} or
            output["extraction"] not in {"native_lines", "unavailable"} or
            (output["extraction"] == "unavailable" and output["report"] is not None) or
            (output["extraction"] == "native_lines" and not isinstance(output["report"], dict))):
        return 503, {"error": "stage_unavailable"}
    result = {**output, "protocol": stage.PROTOCOL,
              "scope": "synthetic_only_not_validated_for_real_resumes",
              "artifact_sha256": stage.ARTIFACT, "universal_ats_score": None}
    if output["extraction"] == "unavailable":
        return (503 if output["reason"] in {"pdf_deadline", "pdf_parser_unavailable"} else 422), result
    return 200, result


class Permit:
    def __init__(self):
        self.work = None
        self.handler_done = False


class ASGIStage:
    def __init__(self, adapter, token):
        self.adapter, self.capability = adapter, token
        self.active = None
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="ats-stage-one")
        self.peak_admitted = 0

    def _release(self, permit):
        # The actual concurrent.futures.Future, not a cancellable asyncio
        # wrapper, is authoritative. No second upload while a prior handler
        # disconnected/cancelled but its parser/model still executes.
        if self.active is permit and permit.handler_done and (permit.work is None or permit.work.done()):
            self.active = None

    async def reply(self, send, status, value):
        try:
            body = encoded(value)
        except (ValueError, TypeError, RecursionError):
            status, body = 503, b'{"error":"stage_unavailable"}'
        try:
            async with asyncio.timeout(SEND_SECONDS):
                await send({"type": "http.response.start", "status": status, "headers": headers(body)})
                await send({"type": "http.response.body", "body": body})
        except Exception:
            # Handler may already have disconnected; no second response.
            pass

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            return
        try:
            size, content_type = request_meta(scope, self.capability)
        except BodyError as error:
            return await self.reply(send, error.status, {"error": error.code})
        if self.active is not None:
            return await self.reply(send, 503, {"error": "stage_busy"})
        permit = Permit()
        self.active = permit
        self.peak_admitted = 1
        watcher = None
        try:
            try:
                body = await read_body(scope, receive, size)
            except BodyError as error:
                return await self.reply(send, error.status, {"error": error.code})
            if body is None:
                return  # disconnected before admission to worker
            loop = asyncio.get_running_loop()
            permit.work = self.executor.submit(analyze_body, self.adapter, body, content_type)
            def done(_):
                try:
                    loop.call_soon_threadsafe(self._release, permit)
                except RuntimeError:
                    pass  # loop has stopped; close() still waits for executor
            permit.work.add_done_callback(done)
            future = asyncio.wrap_future(permit.work)
            # Observe failure even after a disconnected handler has returned.
            future.add_done_callback(lambda f: None if f.cancelled() else f.exception())
            watcher = asyncio.create_task(receive())
            finished, _ = await asyncio.wait({future, watcher}, return_when=asyncio.FIRST_COMPLETED)
            if watcher in finished:
                return  # disconnect/unexpected post-body event; actual work remains admitted
            status, value = future.result()
            return await self.reply(send, status, value)
        except Exception:
            return await self.reply(send, 503, {"error": "stage_unavailable"})
        finally:
            if watcher is not None:
                if not watcher.done():
                    watcher.cancel()
                try:
                    await watcher
                except (asyncio.CancelledError, Exception):
                    pass
            permit.handler_done = True
            self._release(permit)

    def close(self):
        self.executor.shutdown(wait=True, cancel_futures=False)


class Runtime:
    def __init__(self, app, worker, port):
        self.app, self.worker = app, worker
        self.metrics = ConnectionMetrics()
        config = uvicorn.Config(app, host="127.0.0.1", port=port, http=BoundedH11, loop="asyncio",
            ws="none", lifespan="off", proxy_headers=False, forwarded_allow_ips="",
            access_log=False, log_config=None, log_level="critical", server_header=False,
            date_header=False, workers=1, reload=False, backlog=BACKLOG, timeout_keep_alive=0,
            timeout_graceful_shutdown=15, h11_max_incomplete_event_size=MAX_HEADERS)
        config.stage_metrics = self.metrics
        self.server = uvicorn.Server(config)

    @property
    def server_port(self):
        return self.server.servers[0].sockets[0].getsockname()[1]

    def serve(self):
        asyncio.run(self.server.serve())

    def stop(self):
        self.server.should_exit = True

    def close(self):
        self.app.close()
        self.worker.close()


def create_stage(model, env, *, enabled=False, port=0):
    require_versions()
    if env.get("JOBCLUSTER_ATS_ASGI_STAGE") != MODE:
        raise stage.StageError("stage_disabled")
    token = stage.stage_token(env, enabled)
    if type(port) is not int or not 0 <= port <= 65535:
        raise stage.StageError("stage_configuration")
    worker = LocalWorker(model, stage.ARTIFACT, enabled=True)
    app = ASGIStage(NativeDocumentAdapter(worker, enabled=True), token)
    try:
        return Runtime(app, worker, port)
    except Exception:
        app.close()
        worker.close()
        raise stage.StageError("stage_startup") from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--enable-synthetic-asgi", action="store_true")
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--port", type=int, default=8093)
    args = parser.parse_args()
    try:
        runtime = create_stage(args.model, os.environ, enabled=args.enable_synthetic_asgi, port=args.port)
    except (stage.StageError, WorkerError, OSError):
        return 2
    try:
        runtime.serve()
    finally:
        runtime.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
