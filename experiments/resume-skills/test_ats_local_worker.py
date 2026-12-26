"""Synthetic-only local worker contract tests; actual subprocess cases on POSIX."""
import hashlib
import io
import json
from pathlib import Path
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

from ats_rubric import analyze
from skill_model import train, read_dataset
import ats_local_worker as worker

HERE = Path(__file__).resolve().parent
PAYLOAD = {
    "resume_text": "Technical Skills\nPython, PostgreSQL, and Docker\nProjects\nBuilt a prototype for an imaginary client.",
    "extraction": "native_lines",
    "job_description": "Python, Postgres, Kubernetes required.",
    "required_skills": ["python", "postgresql", "kubernetes"],
}


class WorkerContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = train(read_dataset(HERE / "synthetic.json"), epochs=8)
        cls.model_raw = json.dumps(cls.model, sort_keys=True).encode()
        cls.digest = hashlib.sha256(cls.model_raw).hexdigest()

    def frames(self, raw):
        output = io.BytesIO()
        code = worker.serve(io.BytesIO(raw), output, self.model, self.digest)
        return code, [json.loads(line) for line in output.getvalue().splitlines()]

    def test_pinned_exact_model(self):
        self.assertEqual(worker.checked_model(self.model_raw, self.digest), self.model)
        with self.assertRaises(ValueError):
            worker.checked_model(self.model_raw + b" ", self.digest)
        with self.assertRaises(ValueError):
            worker.checked_model(self.model_raw, " " * 64)

    def test_matched_digest_still_requires_model_schema(self):
        corrupt = dict(self.model, weights={tag: {"bias": "bad"} for tag in ("O", "B", "I")})
        for mutant in (b"{}", b'{"version":1,"version":1}',
                       json.dumps(corrupt).encode(),
                       self.model_raw.replace(b'"version": 1', b'"version": true')):
            with self.subTest(mutant=mutant[:64]):
                with self.assertRaises(ValueError):
                    worker.checked_model(mutant, hashlib.sha256(mutant).hexdigest())

    def test_resident_protocol_equals_original_rubric(self):
        raw = worker.encode(PAYLOAD, worker.MAX_REQUEST_BYTES)
        code, frames = self.frames(raw + raw)
        self.assertEqual(code, 0)
        self.assertEqual(frames[0], {"status": "ready", "protocol": worker.PROTOCOL,
                                     "artifact_sha256": self.digest})
        self.assertEqual(frames[1:], [{"status": "ok", "report": analyze(PAYLOAD, self.model)}] * 2)
        report = frames[1]["report"]
        self.assertEqual(report["job_match"]["score"], 66.7)
        self.assertNotIn("imaginary client", json.dumps(frames))

    def test_invalid_request_is_recoverable_and_never_echoed(self):
        raw = worker.encode(PAYLOAD, worker.MAX_REQUEST_BYTES)
        code, frames = self.frames(b'{"resume_text":"PRIVATE-TEST","resume_text":null}\n'
                                   b'\xff\n{"resume_text":NaN}\n' + raw)
        self.assertEqual(code, 0)
        self.assertEqual(frames[1:4], [{"status": "error", "code": "invalid_request"}] * 3)
        self.assertEqual(frames[4]["status"], "ok")
        self.assertNotIn("PRIVATE-TEST", json.dumps(frames))

    def test_oversized_or_incomplete_frame_retires_without_processing_tail(self):
        good = worker.encode(PAYLOAD, worker.MAX_REQUEST_BYTES)
        for raw in (b"x" * (worker.MAX_REQUEST_BYTES + 1) + b"\n" + good, good[:-1]):
            code, frames = self.frames(raw)
            self.assertEqual(code, 2)
            self.assertEqual(frames[1:], [{"status": "error", "code": "invalid_frame"}])

    def test_bounded_output_never_truncates_json(self):
        with self.assertRaises(ValueError):
            worker.encode({"x": "X" * worker.MAX_REPLY_BYTES}, worker.MAX_REPLY_BYTES)

    def test_disabled_is_default(self):
        with self.assertRaisesRegex(worker.WorkerError, "^worker_disabled$"):
            worker.LocalWorker("not-opened", self.digest)


@unittest.skipUnless(os.name == "posix", "POSIX pipes experiment")
class WorkerSubprocess(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = train(read_dataset(HERE / "synthetic.json"), epochs=8)
        cls.raw = json.dumps(cls.model, sort_keys=True).encode()
        cls.digest = hashlib.sha256(cls.raw).hexdigest()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "test-model.json"
        self.path.write_bytes(self.raw)

    def test_worker_process_resident_and_returns_reference(self):
        with worker.LocalWorker(self.path, self.digest, enabled=True) as proc:
            self.path.unlink()  # Existing verified resident artifact, no re-open.
            self.assertEqual(proc.analyze(PAYLOAD), analyze(PAYLOAD, self.model))
            changed = dict(PAYLOAD, required_skills=["python"])
            self.assertEqual(proc.analyze(changed), analyze(changed, self.model))
        self.assertIsNotNone(proc._process.poll())

    def test_startup_rejects_wrong_digest_or_symlink(self):
        with self.assertRaisesRegex(worker.WorkerError, "^worker_startup$"):
            worker.LocalWorker(self.path, "0" * 64, enabled=True)
        link = self.path.with_suffix(".link")
        link.symlink_to(self.path)
        with self.assertRaisesRegex(worker.WorkerError, "^worker_startup$"):
            worker.LocalWorker(link, self.digest, enabled=True)

    def test_busy_rejected_and_admitted_request_completes(self):
        with worker.LocalWorker(self.path, self.digest, enabled=True) as proc:
            entered, release = threading.Event(), threading.Event()
            original = proc._write
            results = []

            def delayed(frame, deadline):
                entered.set()
                if not release.wait(2):
                    raise AssertionError("test gate timeout")
                return original(frame, deadline)

            def request():
                try:
                    results.append(proc.analyze(PAYLOAD))
                except Exception as error:
                    results.append(error)

            with patch.object(proc, "_write", side_effect=delayed):
                thread = threading.Thread(target=request)
                thread.start()
                try:
                    self.assertTrue(entered.wait(2))
                    with self.assertRaisesRegex(worker.WorkerBusy, "^worker_busy$"):
                        proc.analyze(PAYLOAD)
                finally:
                    release.set()
                    thread.join(4)
            self.assertFalse(thread.is_alive())
            self.assertEqual(results, [analyze(PAYLOAD, self.model)])

    def test_deadline_kills_and_retires_without_fallback(self):
        with worker.LocalWorker(self.path, self.digest, enabled=True,
                                request_seconds=1e-9) as proc:
            with self.assertRaisesRegex(worker.WorkerError, "^worker_deadline$"):
                proc.analyze(PAYLOAD)
            self.assertTrue(proc._closed)
            self.assertIsNotNone(proc._process.poll())
            with self.assertRaisesRegex(worker.WorkerError, "^worker_unavailable$"):
                proc.analyze(PAYLOAD)

    def test_invalid_caller_payload_does_not_consume_worker(self):
        with worker.LocalWorker(self.path, self.digest, enabled=True) as proc:
            with self.assertRaisesRegex(worker.WorkerError, "^invalid_request$"):
                proc.analyze(dict(PAYLOAD, required_skills=["python"] * 500))
            with self.assertRaisesRegex(worker.WorkerError, "^invalid_request$"):
                proc.analyze(dict(PAYLOAD, required_skills=["java"]))
            self.assertEqual(proc.analyze(PAYLOAD), analyze(PAYLOAD, self.model))

    def test_command_line_requires_explicit_opt_in(self):
        result = subprocess.run([sys.executable, "-B", str(worker.WORKER_SCRIPT),
                                 "--model", str(self.path), "--sha256", self.digest],
                                input=b"", capture_output=True, timeout=5)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(result.stderr, b"")


if __name__ == "__main__":
    unittest.main()
