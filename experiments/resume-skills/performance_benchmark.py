"""Process and warm batch timings for the checked-in synthetic regression fixtures (Linux)."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import statistics
import subprocess
import sys
import tempfile
import time

from skill_model import HERE, choose_model, predict, read_dataset


def summary(values):
    return {"median": round(statistics.median(values), 4),
            "min": round(min(values), 4), "max": round(max(values), 4)}


def python_worker(model_path, warmups, repeats):
    model = json.loads(Path(model_path).read_text(encoding="utf-8"))
    texts = json.load(sys.stdin)
    walls, cpus = [], []
    for iteration in range(warmups + repeats):
        start, cpu = time.perf_counter(), time.process_time()
        result = [predict(text, model) for text in texts]
        if iteration >= warmups:
            walls.append((time.perf_counter() - start) * 1000)
            cpus.append((time.process_time() - cpu) * 1000)
    digest = hashlib.sha256(json.dumps(result).encode()).hexdigest()
    print(json.dumps({"wall_ms": walls, "cpu_ms": cpus, "result_sha256": digest}))


def worker(command, payload):
    # Temp files avoid pipe deadlocks while wait4 collects this child's own CPU/RSS.
    with tempfile.TemporaryFile() as stdin, tempfile.TemporaryFile() as stdout:
        stdin.write(payload)
        stdin.seek(0)
        start = time.perf_counter()
        child = subprocess.Popen(command, stdin=stdin, stdout=stdout)
        _, status, usage = os.wait4(child.pid, 0)
        child.returncode = os.waitstatus_to_exitcode(status)
        duration = (time.perf_counter() - start) * 1000
        if child.returncode:
            raise RuntimeError(f"Benchmark worker failed: {child.returncode}")
        stdout.seek(0)
        return ({"wall_ms": duration, "cpu_ms": (usage.ru_utime + usage.ru_stime) * 1000,
                 "peak_rss_kib": usage.ru_maxrss}, json.load(stdout))


def benchmark(cold_runs, warm_runs):
    if platform.system() != "Linux":
        raise RuntimeError("This benchmark requires Linux wait4 and KiB RSS reporting")
    rows = read_dataset(HERE / "synthetic.json")
    texts = [row["text"] for row in rows if row["split"] == "test"]
    payload = json.dumps(texts).encode("utf-8")
    report = {"synthetic_only": True, "test_documents": len(texts), "fresh_runs": cold_runs,
              "steady_runs": warm_runs, "steady_discarded_warmups": 1,
              "platform": {"system": platform.system(), "machine": platform.machine(),
                           "cpu_count_visible": os.cpu_count(), "python": platform.python_version(),
                           "node": subprocess.check_output(["node", "--version"], text=True).strip()},
              "results": {}}
    with tempfile.TemporaryDirectory() as folder:
        model_path = Path(folder) / "synthetic-model.json"
        model = choose_model(rows)
        model_path.write_text(json.dumps(model), encoding="utf-8")
        report["selected_epochs"] = model["epochs"]
        systems = {"learned": [sys.executable, __file__, "--worker", str(model_path)],
                   "rules": ["node", str(HERE / "rules-benchmark-worker.cjs")]}
        for name, command in systems.items():
            cold = [worker(command + ["0", "1"], payload) for _ in range(cold_runs)]
            peak, steady = worker(command + ["1", str(warm_runs)], payload)
            if any(child["result_sha256"] != steady["result_sha256"] for _, child in cold):
                raise RuntimeError(f"{name} produced different results across process modes")
            report["results"][name] = {
                "fresh_process": {key: summary([sample[key] for sample, _ in cold])
                                  for key in ("wall_ms", "cpu_ms", "peak_rss_kib")},
                "steady_batch": {**{key: summary(steady[key]) for key in ("wall_ms", "cpu_ms")},
                                 "whole_worker_peak_rss_kib": peak["peak_rss_kib"]}}
    return report


def main():
    if len(sys.argv) == 5 and sys.argv[1] == "--worker":
        python_worker(sys.argv[2], int(sys.argv[3]), int(sys.argv[4]))
        return
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fresh-runs", type=int, default=5, choices=range(1, 51))
    parser.add_argument("--steady-runs", type=int, default=15, choices=range(1, 101))
    options = parser.parse_args()
    print(json.dumps(benchmark(options.fresh_runs, options.steady_runs), indent=2))


if __name__ == "__main__":
    main()
