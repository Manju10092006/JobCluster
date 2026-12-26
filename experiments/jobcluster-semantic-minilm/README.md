# Local semantic matching: frozen hard-negative experiment

**Research only. Not integrated, trained on, or approved for production.** A genuine local CPU run of the upstream open Apache-2.0 MiniLM model tests whether a fixed semantic cosine or reciprocal rank fusion method improves the existing JobCluster lexical reranker. It does not run an LLM API, send any résumé or job-search data to a provider, alter the JobCluster UI, or change a live ranking endpoint.

## Frozen evidence

The predeclared fixture contains 8 same-author fictional queries and 40 fictional postings (5 per query), intentionally including title-copy, recruiter/trainer, role negation, seniority and incompatible experience hard negatives. Labels 0–3 and fixed metrics were frozen before model inference. The deterministically shuffled provider order is an **artificial control**, not observed Jooble ranking. No fit, fine-tuning or weight selection on this fixture.

Fixture SHA-256: `e060590cc88d617386a6c3d0261084b5d8d7568a060e8c639073bc14439e4ab2`. The lexical baseline is the exact `rankJobSearch.js` blob `029bb706564f52ff33a93bf85d60fbff9a9a74c1` from [PR 8](https://github.com/Manju10092006/JobCluster/pull/8), reproduced here only for isolated research.

| Fixed ranking | MRR | nDCG@5 | P@1 | Grade-0 first |
|---|---:|---:|---:|---:|
| Artificial shuffled order | .792 | .765 | .625 | 2/8 |
| PR8 lexical | .500 | .590 | .125 | 7/8 |
| MiniLM cosine | .521 | .645 | .125 | 7/8 |
| Equal reciprocal-rank fusion (k=60) | .542 | .628 | .125 | 7/8 |

**Negative release finding:** pure lexical and embedding overlap still promoted incompatible postings. The semantic model improved nDCG against this stressed lexical baseline but did not improve precision at rank 1 and underperformed the artificial control. These are not independent relevance judgments, real provider results, or production accuracy. Do not deploy or tune on this frozen set.

## Model provenance and local runtime

[Upstream pinned model card](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/blob/46605decb5369335a3847c9f41bb0b896c07dd1a/README.md) declares Apache-2.0. Exact revision `46605decb5369335a3847c9f41bb0b896c07dd1a` uses the declared attention-mask-aware mean pooling; a later revision's different pooling declaration was rejected before inference/download of weights. The only weight format used was verified safetensors; no pickle or remote code, no model weights included in this repository. Exact SHA-256 `53aa51172d142c89d9012cce15ae4d6cc0ca6895895114379cacb4fab128d9db`, 90,868,376 bytes. Seven metadata files have pinned upstream Git blob IDs and size.

Actual Windows CPU run Python 3.13.2, PyTorch 2.13.0+cu126 CPU mode, Transformers 5.2.0, tokenizers 0.22.2, safetensors 0.7.0, NumPy 2.2.5. Two CPU threads, 256 tokens maximum, batch cap 16. Median 48-text batch 1.103 s, median 6-text group 136 ms, model load 398 ms excluding imports, whole Python process peak about 807 MiB including runtime. Not service throughput, free Render memory fit or a 100-user capacity claim. Full observed result is `observed-windows.json` (exact original CRLF bytes, SHA-256 `299a6adf76c5d6bee3da413ce410665ed1971820fcf09be1235754db36e1a4b2`, raw Git blob `1d3eff1f5041cfca706811c2c1a1a5f6e06215aa`). The recorded Windows Git hash with LF normalization differs; `.gitattributes` preserves the original experiment bytes. The experiment's first run completed model and embeddings but JSON set serialization failed; only final output serialization was corrected, then the exact frozen scoring was rerun to clean exit.

## Reproduction

Use already installed compatible libraries in a **new disposable directory** whose basename starts `jobcluster-semantic-`. Copy only the six exact source files (do not copy the observed result over a new output) using their original byte line endings. Run standard Python with assertions enabled:

```sh
python download_mean.py
python download_mean.py --weights
python benchmark.py
```

The first two commands explicitly fetch the pinned public metadata and, separately, the one 90.9 MB safetensors artifact, with exclusive creation, exact-size and hash verification. A failed partial download requires a different empty fixture directory rather than overwriting. The inference script enforces local files/offline mode, blocks Python socket connects, verifies inputs and uses only synthetic text. It writes a new `result.json` to that disposable folder; do not add model files or generated caches to Git. This is a research script, not a hardened general download manager or sandbox.

## Next research milestone

Represent explicit role, experience and negation evidence as structured eligibility constraints **before** semantic ranking; use separate new development data, then a new independently labeled rights-cleared or consented holdout. Never tune against this now-observed fictional fixture and call it unseen. Preserve current production behavior until the improved relevance and resource footprint are independently verified.
