"""Pinned ASGI feasibility tests: local sockets, invented files, no hosted API."""
import asyncio
from contextlib import contextmanager
import json
import os
from pathlib import Path
import socket
import threading
import time
import unittest
from unittest.mock import patch

import ats_asgi_stage as asgi
import ats_http_stage as stage
from ats_rubric import analyze
from ats_local_worker import load_model
import native_documents as native
from test_native_documents import TEXT, JD, REQUIRED, docx, pdf
from test_ats_http_stage import (TransportFixture, request, raw_socket, response_from_socket,
                                wait_for, frame, TOKEN, ENV, MIME_DOCX)

ASGI_ENV = {**ENV, "JOBCLUSTER_ATS_ASGI_STAGE": asgi.MODE}
MODEL = os.environ.get("JOBCLUSTER_ATS_STAGE_TEST_MODEL")
PDF = all(p.is_file() for p in (native.PDFTEXT, native.PDFIMAGES, native.PDFINFO))


class DummyWorker:
    def close(self):
        pass


@contextmanager
def running(runtime):
    thread = threading.Thread(target=runtime.serve)
    thread.start()
    try:
        wait_for(lambda: runtime.server.started, seconds=5)
        yield runtime
    finally:
        runtime.stop()
        thread.join(timeout=20)
        runtime.close()
        assert not thread.is_alive(), "fixture server did not stop"


def dummy(adapter=None):
    return asgi.Runtime(asgi.ASGIStage(adapter or TransportFixture(), TOKEN), DummyWorker(), 0)


class BlockingAdapter(TransportFixture):
    def __init__(self):
        super().__init__()
        self.entered = threading.Event()
        self.release = threading.Event()

    def analyze_file(self, raw, fmt, **kwargs):
        self.entered.set()
        if not self.release.wait(timeout=5):
            raise RuntimeError("fixture deadline")
        return super().analyze_file(raw, fmt, **kwargs)


class ASGITransportTests(unittest.TestCase):
    def test_explicit_gates_and_pinned_version(self):
        for env, enabled in [(ASGI_ENV, False), (ENV, True), ({**ASGI_ENV, "NODE_ENV": "production"}, True)]:
            with self.assertRaises(stage.StageError):
                asgi.create_stage(Path("/not-a-model"), env, enabled=enabled)
        with patch.object(asgi.importlib.metadata, "version", return_value="unreviewed"):
            with self.assertRaisesRegex(stage.StageError, "asgi_version_mismatch"):
                asgi.require_versions()

    def test_scope_body_limits_and_duplicates(self):
        fixture = TransportFixture()
        with running(dummy(fixture)) as server:
            cases = [
                (401, {"token": None}), (401, {"token": "bad"}),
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
            ]
            # GET fixture client supplies a body; h11 accepts it but stage rejects method.
            for expected, options in cases:
                with self.subTest(expected=expected, keys=list(options)):
                    status, body, headers = request(server, **options)
                    self.assertEqual(status, expected)
                    self.assertEqual(headers["cache-control"], "no-store")
                    self.assertNotIn(TOKEN, json.dumps(body))
            with raw_socket(server, b"Content-Length: 8\r\n\r\n") as sock:
                self.assertEqual(response_from_socket(sock)[0], 400)
            self.assertEqual(fixture.calls, [])
            self.assertEqual(request(server)[0], 200)

    def test_raw_header_cap_deadline_and_connection_cap(self):
        fixture = TransportFixture()
        with running(dummy(fixture)) as server:
            with socket.create_connection(("127.0.0.1", server.server_port), timeout=3) as sock:
                sock.sendall(b"POST /stage/resume/analyze HTTP/1.1\r\nX-Fill: " + b"a" * asgi.MAX_HEADERS + b"\r\n\r\n")
                self.assertEqual(response_from_socket(sock)[0], 431)
            # Deadline begins at accept, not after h11 parses a request.
            with patch.object(asgi, "READ_SECONDS", .25):
                with socket.create_connection(("127.0.0.1", server.server_port), timeout=3) as sock:
                    start = time.monotonic()
                    for _ in range(4):
                        sock.sendall(b"X")
                        time.sleep(.04)
                    self.assertEqual(response_from_socket(sock)[0], 408)
                    self.assertLess(time.monotonic() - start, 1.5)
            sockets = []
            try:
                for _ in range(asgi.CONNECTIONS):
                    sock = socket.create_connection(("127.0.0.1", server.server_port), timeout=3)
                    sockets.append(sock)
                    sock.sendall(b"POST ")
                wait_for(lambda: server.metrics.snapshot()["active"] == asgi.CONNECTIONS)
                with socket.create_connection(("127.0.0.1", server.server_port), timeout=3) as extra:
                    self.assertEqual(response_from_socket(extra)[0], 503)
                snap = server.metrics.snapshot()
                self.assertEqual(snap["peak"], asgi.CONNECTIONS)
                self.assertEqual(snap["task_peak"], 0)
            finally:
                for sock in sockets:
                    sock.close()
            wait_for(lambda: server.metrics.snapshot()["active"] == 0)
            self.assertEqual(fixture.calls, [])
            self.assertEqual(request(server)[0], 200)

    def test_body_absolute_deadline_and_upload_admission(self):
        fixture = TransportFixture()
        with running(dummy(fixture)) as server:
            with patch.object(asgi, "READ_SECONDS", .25):
                with raw_socket(server, b"\r\npartial", length=20) as partial:
                    wait_for(lambda: server.app.active is not None)
                    self.assertEqual(response_from_socket(partial), (408, {"error": "request_deadline"}))
            wait_for(lambda: server.app.active is None)
            with raw_socket(server, b"\r\n", length=8) as held:
                wait_for(lambda: server.app.active is not None)
                self.assertEqual(request(server)[0:2], (503, {"error": "stage_busy"}))
                self.assertEqual(fixture.calls, [])
                held.sendall(b"fixture!")
                self.assertEqual(response_from_socket(held)[0], 200)
            wait_for(lambda: server.app.active is None)
            self.assertEqual(request(server)[0], 200)
            self.assertEqual(len(fixture.calls), 2)

    def test_valid_raw_and_json_size_boundary_without_buffering_rejected_uploads(self):
        fixture = TransportFixture()
        with running(dummy(fixture)) as server:
            # Exercise exact maximum file bytes with a transport-only fixture;
            # a real text parser would separately abstain on this long text.
            raw = b"x" * stage.MAX_FILE_BYTES
            self.assertEqual(request(server, raw)[0], 200)
            self.assertEqual(len(fixture.calls[-1][0]), stage.MAX_FILE_BYTES)
            self.assertEqual(request(server, frame(raw, "txt"), content_type="application/json")[0], 200)
            self.assertEqual(len(fixture.calls[-1][0]), stage.MAX_FILE_BYTES)
            self.assertEqual(request(server, b"x", content_type="application/json",
                headers={"Content-Length": str(stage.MAX_JSON_BYTES + 1)})[0], 413)
            self.assertEqual(len(fixture.calls), 2)

    def test_disconnected_socket_does_not_release_running_worker(self):
        fixture = BlockingAdapter()
        with running(dummy(fixture)) as server:
            try:
                with raw_socket(server, b"\r\nfixture!", length=8):
                    self.assertTrue(fixture.entered.wait(timeout=2))
                wait_for(lambda: server.metrics.snapshot()["active"] == 0)
                self.assertIsNotNone(server.app.active)
                self.assertEqual(request(server)[0:2], (503, {"error": "stage_busy"}))
                self.assertEqual(fixture.calls, [])
            finally:
                fixture.release.set()
            wait_for(lambda: server.app.active is None)
            self.assertEqual(request(server)[0], 200)
            self.assertEqual(len(fixture.calls), 2)

    def test_cancelled_asgi_task_does_not_release_actual_executor_future(self):
        fixture = BlockingAdapter()
        app = asgi.ASGIStage(fixture, TOKEN)
        async def scenario():
            loop = asyncio.get_running_loop()
            scope = {"type": "http", "raw_path": stage.ROUTE.encode(), "query_string": b"",
                     "method": "POST", "client": ("127.0.0.1", 1), "server": ("127.0.0.1", 2),
                     "headers": [(b"host", b"127.0.0.1:2"), (b"authorization", b"Bearer " + TOKEN.encode()),
                                 (b"content-type", b"text/plain"), (b"content-length", b"8")],
                     "state": {"stage_deadline": loop.time() + 5, "stage_header_bytes": 200,
                               "stage_begin_body": lambda _: True}}
            first = True
            async def receive():
                nonlocal first
                if first:
                    first = False
                    return {"type": "http.request", "body": b"fixture!", "more_body": False}
                await asyncio.Event().wait()
            sent = []
            async def send(value):
                sent.append(value)
            task = asyncio.create_task(app(scope, receive, send))
            try:
                limit = loop.time() + 2
                while not fixture.entered.is_set():
                    self.assertLess(loop.time(), limit)
                    await asyncio.sleep(.005)
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
                self.assertIsNotNone(app.active)
                await app(scope, receive, send)
                self.assertEqual(sent[0]["status"], 503)
            finally:
                fixture.release.set()
            while app.active is not None:
                self.assertLess(loop.time(), limit + 2)
                await asyncio.sleep(.005)
        try:
            asyncio.run(scenario())
        finally:
            app.close()


@unittest.skipUnless(MODEL, "set JOBCLUSTER_ATS_STAGE_TEST_MODEL to frozen artifact")
class RealASGITests(unittest.TestCase):
    def test_real_resident_file_formats_and_abstention(self):
        path = Path(MODEL)
        model = load_model(path, stage.ARTIFACT)
        runtime = asgi.create_stage(path, ASGI_ENV, enabled=True)
        with running(runtime):
            formats = [("txt", "text/plain", TEXT.encode()), ("docx", MIME_DOCX, docx())]
            if PDF:
                formats.append(("pdf", "application/pdf", pdf()))
            for fmt, mime, raw in formats:
                status, body, _ = request(runtime, raw, content_type=mime)
                self.assertEqual(status, 200)
                expected = analyze({"resume_text": native.extract_native(raw, fmt).text,
                                    "extraction": "native_lines"}, model)
                self.assertEqual(body["report"], expected)
                self.assertIsNone(body["universal_ats_score"])
                status, body, _ = request(runtime, frame(raw, fmt, job_description=JD,
                    required_skills=REQUIRED), content_type="application/json")
                self.assertEqual(status, 200)
                self.assertEqual(body["report"], analyze({"resume_text": native.extract_native(raw, fmt).text,
                    "extraction": "native_lines", "job_description": JD, "required_skills": REQUIRED}, model))
            raw, mime = (pdf(image=True), "application/pdf") if PDF else (b"not a ZIP", MIME_DOCX)
            status, body, _ = request(runtime, raw, content_type=mime)
            self.assertEqual(status, 422)
            self.assertIsNone(body["report"])
            runtime.worker._process.kill()
            runtime.worker._process.wait(timeout=2)
            self.assertEqual(request(runtime, TEXT.encode())[0:2], (503, {"error": "stage_unavailable"}))


if __name__ == "__main__":
    unittest.main()
