import unittest
import sys
from performance_benchmark import benchmark, summary


class PerformanceTests(unittest.TestCase):
    def test_summary_median_and_extremes(self):
        self.assertEqual(summary([7, 1, 3]), {"median": 3, "min": 1, "max": 7})

    @unittest.skipUnless(sys.platform.startswith("linux"), "uses Linux wait4 RSS")
    def test_reproducible_contract_for_both_real_workers(self):
        report = benchmark(1, 2)
        self.assertTrue(report["synthetic_only"])
        self.assertEqual(report["test_documents"], 16)
        self.assertEqual(report["steady_discarded_warmups"], 1)
        for result in report["results"].values():
            for field in ("wall_ms", "cpu_ms", "peak_rss_kib"):
                self.assertGreater(result["fresh_process"][field]["median"], 0)
            self.assertGreater(result["steady_batch"]["whole_worker_peak_rss_kib"], 0)
