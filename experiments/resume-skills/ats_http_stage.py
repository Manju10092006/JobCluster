"""Synthetic-only loopback HTTP bridge to the pinned local document/skill worker."""
import argparse
import base64
import binascii
import hmac
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
import os
from pathlib import Path
import re
import socket
import socketserver
import sys
import threading
import time

from ats_local_worker import LocalWorker, WorkerBusy, WorkerError, MAX_REPLY_BYTES
from ats_rubric import validate_payload, unique_object
from native_documents import NativeDocumentAdapter, MAX_FILE_BYTES

ARTIFACT = "fbc814123bbc3e66e26a1a109f536e5b7e03db368965a35e7162f2552d2a0571"
STAGE_MODE = "ats-synthetic-loopback"
PROTOCOL = "jobcluster-local-ats-http-stage-v1"
ROUTE = "/stage/resume/analyze"
MAX_CONNECTIONS = 4
MAX_HEADER_BYTES = 16 * 1024
READ_SECONDS = 5.0
SEND_SECONDS = 2.0
MAX_BASE64_BYTES = ((MAX_FILE_BYTES + 2) // 3) * 4
MAX_JSON_BYTES = MAX_BASE64_BYTES + 350_000
MAX_RESPONSE_BYTES = MAX_REPLY_BYTES + 4096
TOKEN_RE = re.compile(r"[0-9a-f]{64}")
FILE_TYPES = {
    "text/plain": "txt",
    "application/pdf": "pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
}


class StageError(RuntimeError):
    pass


def stage_token(env, enabled):
    # Node's production setting is an explicit hard stop, not a fallback.
    if (enabled is not True or os.name != "posix" or
            str(env.get("NODE_ENV", "")).strip().lower() == "production" or env.get("JOBCLUSTER_ATS_STAGE") != STAGE_MODE):
        raise StageError("stage_disabled")
    token = env.get("JOBCLUSTER_ATS_STAGE_TOKEN")
    if not isinstance(token, str) or TOKEN_RE.fullmatch(token) is None:
        raise StageError("stage_configuration")
    return token


class DeadlineReader(io.RawIOBase):
    """Absolute header/body read deadline, even for a trickling loopback client."""
    def __init__(self, sock):
        super().__init__()
        self.sock = sock
        self.deadline = time.monotonic() + READ_SECONDS
        self.header_remaining = MAX_HEADER_BYTES

    def readable(self):
        return True

    def readinto(self, buffer):
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError("stage_read_deadline")
        if self.header_remaining is not None:
            if self.header_remaining <= 0:
                raise OSError("stage_header_limit")
            buffer = memoryview(buffer)[:self.header_remaining]
        self.sock.settimeout(left)
        count = self.sock.recv_into(buffer)
        if self.header_remaining is not None:
            self.header_remaining -= count
        return count


def bad_constant(_):
    raise ValueError("nonfinite_json")


def decode_input(raw, content_type):
    if content_type in FILE_TYPES:
        if not raw or len(raw) > MAX_FILE_BYTES:
            raise ValueError("invalid_input")
        return raw, FILE_TYPES[content_type], None, None
    if content_type != "application/json" or len(raw) > MAX_JSON_BYTES:
        raise ValueError("invalid_input")
    body = json.loads(raw.decode("utf-8", errors="strict"),
                      object_pairs_hook=unique_object, parse_constant=bad_constant)
    if not isinstance(body, dict) or not {"format", "file_base64"} <= body.keys() or (
            body.keys() - {"format", "file_base64", "job_description", "required_skills"}):
        raise ValueError("invalid_input")
    fmt = body["format"]
    encoded = body["file_base64"]
    if (not isinstance(fmt, str) or fmt not in FILE_TYPES.values() or
            not isinstance(encoded, str) or not 0 < len(encoded) <= MAX_BASE64_BYTES):
        raise ValueError("invalid_input")
    payload = {"resume_text": None, "extraction": "unavailable"}
    for key in ("job_description", "required_skills"):
        if key in body:
            payload[key] = body[key]
    validate_payload(payload)
    try:
        file_bytes = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        raise ValueError("invalid_input") from None
    if not file_bytes or len(file_bytes) > MAX_FILE_BYTES:
        raise ValueError("invalid_input")
    return file_bytes, fmt, body.get("job_description"), body.get("required_skills")


def send_fixed(sock, status, value, timeout=SEND_SECONDS):
    body = json.dumps(value, ensure_ascii=True, allow_nan=False, separators=(",", ":")).encode("ascii")
    if len(body) > MAX_RESPONSE_BYTES:
        status = 503
        body = b'{"error":"stage_unavailable"}'
    header = (f"HTTP/1.1 {status} {HTTPStatus(status).phrase}\r\n"
              "Content-Type: application/json; charset=utf-8\r\n"
              "Cache-Control: no-store\r\n"
              "X-Content-Type-Options: nosniff\r\n"
              "Referrer-Policy: no-referrer\r\n"
              f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n").encode("ascii")
    sock.settimeout(timeout)
    sock.sendall(header + body)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"  # no persistent request or Expect/100 exchange

    def setup(self):
        self.connection = self.request
        self._input = DeadlineReader(self.connection)
        self.rfile = io.BufferedReader(self._input, buffer_size=4096)
        self.wfile = self.connection.makefile("wb", buffering=0)

    def log_message(self, *_):
        pass

    def send_error(self, code, *_args, **_kwargs):
        # BaseHTTPRequestHandler may otherwise reflect method/target/parse errors.
        self.close_connection = True
        try:
            send_fixed(self.connection, 405 if code == 501 else 400, {"error": "invalid_request"})
        except OSError:
            pass

    def parse_request(self):
        if not super().parse_request():
            return False
        self.close_connection = True
        self._input.header_remaining = None
        return True

    def reply(self, status, value):
        self.close_connection = True
        try:
            send_fixed(self.connection, status, value)
        except OSError:
            pass

    def do_POST(self):
        if self.path != ROUTE:
            return self.reply(404, {"error": "not_found"})
        host = f"127.0.0.1:{self.server.server_port}"
        headers = self.headers
        if (self.client_address[0] != "127.0.0.1" or headers.get_all("Host") != [host] or
                any(key.lower() in {"origin", "forwarded", "cookie", "via", "x-real-ip"} or
                    key.lower().startswith("x-forwarded-") for key in headers.keys())):
            return self.reply(403, {"error": "request_denied"})
        tokens = headers.get_all("Authorization", [])
        if (len(tokens) != 1 or not tokens[0].startswith("Bearer ") or
                not TOKEN_RE.fullmatch(tokens[0][7:]) or
                not hmac.compare_digest(tokens[0][7:], self.server.capability)):
            return self.reply(401, {"error": "request_denied"})
        if any(headers.get_all(key) is not None for key in (
                "Transfer-Encoding", "Content-Encoding", "Expect", "Upgrade")):
            return self.reply(400, {"error": "invalid_request"})
        types = headers.get_all("Content-Type", [])
        if len(types) != 1 or types[0] not in {*FILE_TYPES, "application/json"}:
            return self.reply(415, {"error": "unsupported_content_type"})
        lengths = headers.get_all("Content-Length", [])
        if len(lengths) != 1 or re.fullmatch(r"[1-9][0-9]{0,7}", lengths[0]) is None:
            return self.reply(400, {"error": "invalid_request"})
        size = int(lengths[0])
        limit = MAX_JSON_BYTES if types[0] == "application/json" else MAX_FILE_BYTES
        if size > limit:
            return self.reply(413, {"error": "file_limit"})
        # One request owns upload, parsing and model execution. Others do not
        # consume body bytes or queue behind a potentially slow document.
        if not self.server.admission.acquire(blocking=False):
            return self.reply(503, {"error": "stage_busy"})
        try:
            try:
                body = self.rfile.read(size)
                if len(body) != size or time.monotonic() >= self._input.deadline:
                    return self.reply(400, {"error": "invalid_request"})
                raw, fmt, description, required = decode_input(body, types[0])
            except TimeoutError:
                return self.reply(408, {"error": "request_deadline"})
            except (ValueError, TypeError, RecursionError, UnicodeError, OSError):
                return self.reply(400, {"error": "invalid_request"})
            try:
                output = self.server.adapter.analyze_file(raw, fmt, job_description=description,
                                                          required_skills=required)
            except WorkerBusy:
                return self.reply(503, {"error": "stage_busy"})
            except WorkerError as error:
                if str(error) == "invalid_request":
                    return self.reply(400, {"error": "invalid_request"})
                return self.reply(503, {"error": "stage_unavailable"})
            except Exception:
                return self.reply(503, {"error": "stage_unavailable"})
            if (not isinstance(output, dict) or
                    set(output) != {"parser_version", "extraction", "reason", "report"} or
                    output["extraction"] not in {"native_lines", "unavailable"} or
                    (output["extraction"] == "unavailable" and output["report"] is not None) or
                    (output["extraction"] == "native_lines" and not isinstance(output["report"], dict))):
                return self.reply(503, {"error": "stage_unavailable"})
            value = {
                **output,
                "protocol": PROTOCOL, "scope": "synthetic_only_not_validated_for_real_resumes",
                "artifact_sha256": ARTIFACT, "universal_ats_score": None,
            }
            if output["extraction"] == "unavailable":
                status = 503 if output["reason"] in {"pdf_deadline", "pdf_parser_unavailable"} else 422
            else:
                status = 200
            return self.reply(status, value)
        finally:
            self.server.admission.release()


class _StageServer(socketserver.ThreadingMixIn, HTTPServer):
    """At most four connection handlers, one admitted document. No work queue."""
    daemon_threads = False
    block_on_close = True
    request_queue_size = MAX_CONNECTIONS

    def __init__(self, adapter, token, port=0):
        self.adapter = adapter
        self.capability = token
        self.admission = threading.Lock()
        self.connections = threading.BoundedSemaphore(MAX_CONNECTIONS)
        super().__init__(("127.0.0.1", port), Handler)

    def server_bind(self):
        # Avoid hostname/DNS lookup in HTTPServer.server_bind.
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address

    def process_request(self, request, client_address):
        if not self.connections.acquire(blocking=False):
            try:
                send_fixed(request, 503, {"error": "stage_busy"}, timeout=0.1)
            except OSError:
                pass
            finally:
                self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.connections.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.connections.release()

    def handle_error(self, *_):
        # No request paths, headers, body, token or stack traces.
        pass


def create_stage(model_path, env, *, enabled=False, port=0):
    token = stage_token(env, enabled)
    if type(port) is not int or not 0 <= port <= 65535:
        raise StageError("stage_configuration")
    worker = LocalWorker(model_path, ARTIFACT, enabled=True)
    try:
        server = _StageServer(NativeDocumentAdapter(worker, enabled=True), token, port)
    except Exception:
        worker.close()
        raise StageError("stage_startup") from None
    return server, worker


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--enable-synthetic-loopback", action="store_true")
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--port", type=int, default=8091)
    args = parser.parse_args(argv)
    try:
        server, worker = create_stage(args.model, os.environ,
                                      enabled=args.enable_synthetic_loopback, port=args.port)
    except (StageError, WorkerError, OSError):
        print("Local ATS stage unavailable.", file=sys.stderr)
        return 2
    try:
        print(f"Synthetic local ATS stage listening on 127.0.0.1:{server.server_port}", flush=True)
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        worker.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
