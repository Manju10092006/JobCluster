# Standalone résumé scanner: 100-client loopback check

This checks only the standalone ATS upload route on synthetic plain-text files. It starts an isolated Express instance bound to a random loopback port, with a private temporary staging folder and a hardcoded synthetic document. It cannot point at another host or production. The client runs in the same Node process as the server; network, CPU and memory measurements are not a deployment benchmark.

With Node 22 or later, from the repository root:

```sh
npm ci --ignore-scripts --prefix resume-server
node resume-server/scripts/ats-load-local.cjs
```

The script warms up once and starts 100 requests together in each of three bursts, waiting for one burst to finish before starting the next. It reports measured peak in-flight requests at the handler, latency through the full JSON response, response counts, and any leftover staging files. It fails on incorrect or missing responses or abandoned files. Peak in-flight is reported rather than enforced: the local client can spread arrival times depending on socket scheduling.

## December 17, 2026 result

Two fresh Linux cloud processes on Node 24.24.0 produced the [raw results](./ats-load-local-results.json). Across six bursts, all 600 synthetic uploads returned valid responses, with zero staging files left after each burst. One burst in each process reached 100 requests in-flight at the server; their p95 latencies were 187.56 ms and 197.46 ms. Remaining bursts had client concurrency of 100 but lower observed server overlap. Overall p95 varied from 187.56 to 345 ms.

This does **not** establish that the full app can serve 100 concurrent users. It does not exercise login, history, a database, hosted networking, PDF/DOCX parsing, OCR, or a sustained workload. A staging run should use synthetic accounts and a realistic document mix, a separate load generator, a sustained test window, and capture error rate, p95/p99 latency, resource saturation, and staging cleanup after a failure. Do not target the live service.
