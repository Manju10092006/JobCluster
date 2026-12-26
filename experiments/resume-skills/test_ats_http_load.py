"""Unit regressions for the synthetic HTTP load harness (no service startup)."""
import http.client
import json
import threading
import unittest

import ats_http_load as load
import native_documents as native


class FakeResponse:
    def __init__(self, status, body, cache="no-store"):
        self.status = status
        self.body = json.dumps(body).encode()
        self.cache = cache

    def read(self, size):
        return self.body[:size]

    def getheader(self, name):
        return self.cache if name == "Cache-Control" else None


class LoadHarnessTests(unittest.TestCase):
    def test_nearest_rank_latency_and_empty(self):
        self.assertEqual(load.latency([]), {"p50_ms": None, "p95_ms": None,
                                           "p99_ms": None, "max_ms": None})
        self.assertEqual(load.latency([5.0, 1.0, 2.0, 3.0]), {
            "p50_ms": 2.0, "p95_ms": 5.0, "p99_ms": 5.0, "max_ms": 5.0})

    def test_deterministic_unique_real_fixture_bytes(self):
        for fmt in ("txt", "docx", "pdf"):
            first = load.fixture(2, fmt)
            self.assertEqual(first, load.fixture(2, fmt))
            self.assertNotEqual(load.sha(first), load.sha(load.fixture(3, fmt)))
            if fmt != "pdf" or all(p.is_file() for p in (native.PDFTEXT, native.PDFIMAGES, native.PDFINFO)):
                extracted = native.extract_native(first, fmt)
                self.assertIn("Technical Skills\nPython, PostgreSQL, and Docker", extracted.text)

    def test_only_exact_valid_and_fixed_503_are_accepted(self):
        expected = {"universal_ats_score": None, "report": {"fixture": True}}
        self.assertEqual(load.response_outcome(FakeResponse(200, expected), expected), (200, "valid_completed"))
        self.assertEqual(load.response_outcome(FakeResponse(200, {"score": 100}), expected), (200, "report_mismatch"))
        self.assertEqual(load.response_outcome(FakeResponse(503, {"error": "stage_busy"}), expected),
                         (503, "intentional_overload"))
        self.assertEqual(load.response_outcome(FakeResponse(503, {"error": "stage_unavailable"}), expected),
                         (503, "unexpected_http"))
        self.assertEqual(load.response_outcome(FakeResponse(200, expected, "public"), expected),
                         (200, "unexpected_protocol"))
        self.assertEqual(load.transport_outcome(http.client.RemoteDisconnected()), "transport_disconnected")
        self.assertEqual(load.transport_outcome(ConnectionResetError()), "transport_reset")
        self.assertEqual(load.transport_outcome(TimeoutError()), "transport_timeout")

    def test_accounting_checks_results_and_worker_counts(self):
        rows = [{"id": "a", "outcome": "valid_completed"},
                {"id": "b", "outcome": "intentional_overload"},
                {"id": "c", "outcome": "transport_reset"}]
        snap = {"failed": {}, "peak": 1, "started": {"a": 1}, "completed": {"a": 1}}
        load.check_accounting(["a", "b", "c"], rows, snap)
        with self.assertRaises(AssertionError):
            load.check_accounting(["a", "b", "c"], [rows[0], rows[0], rows[2]], snap)
        with self.assertRaises(AssertionError):
            load.check_accounting(["a", "b", "c"], rows, {**snap, "peak": 2})
        with self.assertRaises(AssertionError):
            load.check_accounting(["a", "b", "c"], rows,
                                  {**snap, "started": {"a": 2}, "completed": {"a": 2}})
        with self.assertRaises(AssertionError):
            load.check_accounting(["a", "b", "c"], rows,
                                  {**snap, "started": {"a": 1, "b": 1}, "completed": {"a": 1, "b": 1}})

    def test_counter_preserves_existing_socket_semaphore(self):
        counter = load.ConnectionCounter(threading.BoundedSemaphore(4))
        self.assertTrue(all(counter.acquire(False) for _ in range(4)))
        self.assertFalse(counter.acquire(False))
        self.assertEqual(counter.snapshot(), {"active": 4, "peak": 4, "rejected": 1})
        for _ in range(4):
            counter.release()
        counter.reset()
        self.assertEqual(counter.snapshot(), {"active": 0, "peak": 0, "rejected": 0})


if __name__ == "__main__":
    unittest.main()
