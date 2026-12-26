"""Local HTTP transport and pinned-artifact smoke; never use real résumés."""
import base64
from contextlib import contextmanager
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import ats_http_stage as stage
from ats_local_worker import WorkerError
from ats_rubric import analyze
import native_documents as native
from test_native_documents import TEXT, JD, REQUIRED, docx, pdf

MIME_DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
TOKEN = secrets.token_hex(32)
ENV = {"JOBCLUSTER_ATS_STAGE": stage.STAGE_MODE, "JOBCLUSTER_ATS_STAGE_TOKEN": TOKEN}
HAS_PDF = os.name == "posix" and all(p.is_file() for p in
                                    (native.PDFTEXT, native.PDFIMAGES, native.PDFINFO))


class TransportFixture:
    """Only tests transport/admission. The pinned model smoke below is separate."""
    def __init__(self):
        self.calls = []
        self.fail = False

    def analyze_file(self, raw, fmt, **kwargs):
        self.calls.append((raw, fmt, kwargs))
        if self.fail:
            raise WorkerError("worker_unavailable")
        return {"parser_version": native.PARSER_VERSION, "extraction": "native_lines",
                "reason": None, "report": {"test_only": True}}


@contextmanager
def running(server):
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        thread.join(timeout=5)
        server.server_close()


def request(server, raw=b"x", *, content_type="text/plain", headers=None,
            token=TOKEN, path=stage.ROUTE, method="POST"):
    conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=20)
    heads = {"Content-Type": content_type}
    if token is not None:
        heads["Authorization"] = "Bearer " + token
    heads.update(headers or {})
    try:
        conn.request(method, path, body=raw, headers=heads)
        response = conn.getresponse()
        result = json.loads(response.read())
        return response.status, result, dict(response.getheaders())
    finally:
        conn.close()


def frame(raw, fmt, **kwargs):
    return json.dumps({"format": fmt, "file_base64": base64.b64encode(raw).decode("ascii"),
                       **kwargs}).encode()


def raw_socket(server, tail=b"", *, length=8):
    sock = socket.create_connection(("127.0.0.1", server.server_port), timeout=2)
    header = (f"POST {stage.ROUTE} HTTP/1.1\r\nHost: 127.0.0.1:{server.server_port}\r\n"
              f"Authorization: Bearer {TOKEN}\r\nContent-Type: text/plain\r\n"
              f"Content-Length: {length}\r\n").encode("ascii")
    sock.sendall(header + tail)
    return sock


def response_from_socket(sock):
    response = http.client.HTTPResponse(sock)
    response.begin()
    return response.status, json.loads(response.read())


def wait_for(predicate, seconds=2):
    limit = time.monotonic() + seconds
    while not predicate():
        if time.monotonic() >= limit:
            raise AssertionError("fixture deadline")
        time.sleep(0.005)


class StageTransportTests(unittest.TestCase):
    def test_gates_before_model_or_listener(self):
        for env, enabled in ((ENV, False), ({}, True),
                             ({**ENV, "NODE_ENV": "production"}, True),
                             ({**ENV, "NODE_ENV": " Production "}, True),
                             ({**ENV, "JOBCLUSTER_ATS_STAGE_TOKEN": "short"}, True)):
            with self.subTest(enabled=enabled), self.assertRaises(stage.StageError):
                stage.create_stage(Path("/nonexistent-test-file"), env, enabled=enabled)
        with self.assertRaises(WorkerError):
            stage.create_stage(Path("/nonexistent-test-file"), ENV, enabled=True)

    def test_raw_and_json_transport_without_legacy_score_mapping(self):
        fixture = TransportFixture()
        with running(stage._StageServer(fixture, TOKEN)) as server:
            self.assertEqual(server.server_address[0], "127.0.0.1")
            status, body, headers = request(server, TEXT.encode())
            self.assertEqual(status, 200)
            self.assertEqual(body["artifact_sha256"], stage.ARTIFACT)
            self.assertIsNone(body["universal_ats_score"])
            self.assertEqual(body["report"], {"test_only": True})
            self.assertEqual(headers["Cache-Control"], "no-store")
            self.assertNotIn("Access-Control-Allow-Origin", headers)
            self.assertEqual(fixture.calls[0][0], TEXT.encode())
            raw = docx()
            status, _, _ = request(server, frame(raw, "docx", job_description=JD,
                                                 required_skills=REQUIRED),
                                    content_type="application/json")
            self.assertEqual(status, 200)
            self.assertEqual(fixture.calls[1], (raw, "docx", {
                "job_description": JD, "required_skills": REQUIRED}))
            fixture.fail = True
            self.assertEqual(request(server)[0:2], (503, {"error": "stage_unavailable"}))
            fixture.fail = False
            self.assertEqual(request(server)[0], 200)

    def test_invalid_inputs_never_enter_adapter_or_reflect_request(self):
        fixture = TransportFixture()
        with running(stage._StageServer(fixture, TOKEN)) as server:
            cases = [
                (401, {"token": None}), (401, {"token": "x" * 64}),
                (403, {"headers": {"Origin": "https://fixture.invalid"}}),
                (403, {"headers": {"Host": "fixture.invalid"}}),
                (403, {"headers": {"X-Forwarded-For": "127.0.0.1"}}),
                (403, {"headers": {"X-Real-IP": "127.0.0.1"}}),
                (403, {"headers": {"Cookie": "synthetic"}}),
                (400, {"headers": {"Transfer-Encoding": "chunked"}}),
                (400, {"headers": {"Content-Encoding": "gzip"}}),
                (400, {"headers": {"Expect": "100-continue"}}),
                (415, {"content_type": "image/png"}),
                (413, {"headers": {"Content-Length": str(stage.MAX_FILE_BYTES + 1)}}),
                (404, {"path": stage.ROUTE + "?fixture-sentinel"}),
                (405, {"method": "GET"}),
                (400, {"content_type": "application/json", "raw": b'{"format":"txt","format":"pdf","file_base64":"eA=="}'}),
                (400, {"content_type": "application/json", "raw": b'{"format":"txt","file_base64":"!!!!"}'}),
                (400, {"content_type": "application/json", "raw": frame(b"x", "txt", filename="fixture-sentinel")}),
                (400, {"content_type": "application/json", "raw": frame(b"x", "txt", required_skills=["python"])}),
            ]
            for expected, options in cases:
                with self.subTest(expected=expected, option=list(options)):
                    status, result, headers = request(server, **options)
                    self.assertEqual(status, expected)
                    self.assertNotIn("fixture-sentinel", json.dumps(result))
                    self.assertNotIn(TOKEN, json.dumps(result))
                    self.assertEqual(headers["Cache-Control"], "no-store")
            with raw_socket(server, b"Content-Length: 2\r\n\r\n") as sock:
                self.assertEqual(response_from_socket(sock)[0], 400)
            self.assertEqual(fixture.calls, [])

    def test_upload_is_single_admitted_request_and_recovers(self):
        fixture = TransportFixture()
        with running(stage._StageServer(fixture, TOKEN)) as server:
            with raw_socket(server, b"\r\n", length=8) as first:
                wait_for(server.admission.locked)
                self.assertEqual(request(server)[0:2], (503, {"error": "stage_busy"}))
                self.assertEqual(fixture.calls, [])
                first.sendall(b"fixture!")
                self.assertEqual(response_from_socket(first)[0], 200)
            wait_for(lambda: not server.admission.locked())
            self.assertEqual(request(server)[0], 200)
            self.assertEqual(len(fixture.calls), 2)

    def test_incomplete_body_deadline_releases_admission(self):
        fixture = TransportFixture()
        with running(stage._StageServer(fixture, TOKEN)) as server:
            with patch.object(stage, "READ_SECONDS", 0.20):
                with raw_socket(server, b"\r\npartial", length=20) as first:
                    wait_for(server.admission.locked)
                    self.assertEqual(response_from_socket(first),
                                     (408, {"error": "request_deadline"}))
                wait_for(lambda: not server.admission.locked())
            self.assertEqual(fixture.calls, [])
            self.assertEqual(request(server)[0], 200)

    def test_absolute_header_deadline_and_connection_bound(self):
        fixture = TransportFixture()
        with running(stage._StageServer(fixture, TOKEN)) as server:
            clients = []
            try:
                for _ in range(stage.MAX_CONNECTIONS):
                    clients.append(socket.create_connection(("127.0.0.1", server.server_port), timeout=2))
                    clients[-1].sendall(b"POST ")
                def all_slots():
                    if server.connections.acquire(blocking=False):
                        server.connections.release()
                        return False
                    return True
                wait_for(all_slots)
                # Saturated connection gets fixed rejection before any worker.
                with socket.create_connection(("127.0.0.1", server.server_port), timeout=2) as extra:
                    self.assertEqual(response_from_socket(extra)[0], 503)
            finally:
                for sock in clients:
                    sock.close()
            wait_for(lambda: not all_slots())
            with patch.object(stage, "READ_SECONDS", 0.20):
                with socket.create_connection(("127.0.0.1", server.server_port), timeout=2) as slow:
                    start = time.monotonic()
                    # Continuous partial header bytes cannot reset absolute deadline.
                    for _ in range(12):
                        try:
                            slow.sendall(b"x")
                        except OSError:
                            break
                        time.sleep(0.04)
                    self.assertEqual(slow.recv(1), b"")
                    self.assertLess(time.monotonic() - start, 1.5)
            self.assertEqual(request(server)[0], 200)


@unittest.skipUnless(os.environ.get("JOBCLUSTER_ATS_STAGE_TEST_MODEL"),
                     "set JOBCLUSTER_ATS_STAGE_TEST_MODEL to the exact frozen retrained artifact")
class FrozenArtifactHTTPTests(unittest.TestCase):
    def test_real_file_backed_resident_worker_native_http_and_abstention(self):
        model_path = Path(os.environ["JOBCLUSTER_ATS_STAGE_TEST_MODEL"])
        model = json.loads(model_path.read_text(encoding="utf-8"))
        server, worker = stage.create_stage(model_path, ENV, enabled=True)
        try:
            with running(server):
                formats = [("txt", "text/plain", TEXT.encode()),
                           ("docx", MIME_DOCX, docx())]
                if HAS_PDF:
                    formats.append(("pdf", "application/pdf", pdf()))
                for fmt, mime, raw in formats:
                    with self.subTest(format=fmt):
                        extracted = native.extract_native(raw, fmt)
                        status, result, _ = request(server, raw, content_type=mime)
                        self.assertEqual(status, 200)
                        self.assertEqual(result["extraction"], "native_lines")
                        self.assertEqual(result["artifact_sha256"], stage.ARTIFACT)
                        self.assertEqual(result["report"], analyze({
                            "resume_text": extracted.text, "extraction": "native_lines"}, model))
                        self.assertIsNone(result["universal_ats_score"])
                        self.assertIsNone(result["report"]["job_match"]["score"])
                        status, result, _ = request(server, frame(raw, fmt,
                            job_description=JD, required_skills=REQUIRED), content_type="application/json")
                        self.assertEqual(status, 200)
                        self.assertEqual(result["report"], analyze({
                            "resume_text": extracted.text, "extraction": "native_lines",
                            "job_description": JD, "required_skills": REQUIRED}, model))
                        self.assertNotIn('Built a prototype for an imaginary client.', json.dumps(result))
                status, short, _ = request(server, b"Python")
                self.assertEqual(status, 200)
                self.assertEqual(short["report"]["readability"]["status"], "unavailable")
                self.assertIsNone(short["report"]["readability"]["score"])
                for raw, mime in [(b"not a zip", MIME_DOCX), (b"\xff", "text/plain")] + (
                        [(pdf(image=True), "application/pdf")] if HAS_PDF else []):
                    status, refusal, _ = request(server, raw, content_type=mime)
                    self.assertEqual(status, 422)
                    self.assertEqual(refusal["extraction"], "unavailable")
                    self.assertIsNone(refusal["report"])
                self.assertEqual(request(server, frame(TEXT.encode(), "txt",
                    job_description="Docker required", required_skills=["python"]),
                    content_type="application/json")[0], 400)
                # A dead worker is unavailable, never replaced with an API.
                worker._process.kill()
                worker._process.wait(timeout=2)
                self.assertEqual(request(server, TEXT.encode())[0:2],
                                 (503, {"error": "stage_unavailable"}))
                self.assertEqual(request(server, TEXT.encode())[0:2],
                                 (503, {"error": "stage_unavailable"}))
        finally:
            worker.close()

    def test_modified_artifact_cannot_start(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "changed.json"
            path.write_bytes(Path(os.environ["JOBCLUSTER_ATS_STAGE_TEST_MODEL"]).read_bytes() + b" ")
            with self.assertRaises(WorkerError):
                stage.create_stage(path, ENV, enabled=True)


if __name__ == "__main__":
    unittest.main()
