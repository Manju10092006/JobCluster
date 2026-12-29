# Private frozen-model comparison: prerequisites and acceptance gates

The goal is a fair, pre-registered comparison of the original local token model and the frozen PR16 retrained model on independently human-reviewed, rights-cleared résumé text. This document is a design and provenance audit, not an evaluation result. Do not retrain, select or tune models using the sealed holdout.

## Minimum known historical exposure inventory

| Fictional source | Exact source revision | Records / groups |
| --- | --- | --- |
| `synthetic.json` | main `39b516b6ab08d6926e289edc17dfedf6718a6587` | 102 / 13 |
| `context_examples.json` | PR13 `0eaee05a765574d65fb5bdb236f00e66b4a6e8f2` | 69 / 12 |
| `challenge-holdout-dec26.json` | PR12 `7dd7a2e5b48d5564d044947128f81a133b441640` | 30 / 10 |
| `blind-b-text.json` | PR14 `9de4873bcdee9cfa013ecd7ec5b92c68f31a4f44` | 36 / 12 |

An exact source-byte audit found 237 unique document identifiers and 47 groups across these four known fictional files. This is a minimum exclusion inventory, not proof of complete historical exposure, independent authorship, or real-world accuracy. Neither previously scored challenge is eligible for a fresh independent test. The four schemas do not contain author and cohort IDs.

Training fingerprints were independently computed from the existing training partitions, without retraining or inference:

- Original: 80 training rows / seven groups; `9f2da52a06a6bba12f6ecfb42c1eb01d964f42639c177746036c2d067b58ca7c`.
- Retrained: 131 training rows / 15 groups; `f9c418214b866f0f553a7503f98164358a4cc68fbb70ecd58272ecb0f4780d63`.
- PR14 pins original artifact SHA-256 `da0a9aa7976433d9f2ebe3aa620c00b2cee9b6fcfce3c7c1010f945a3c2ecc7d`; PR16 pins retrained artifact SHA-256 `fbc814123bbc3e66e26a1a109f536e5b7e03db368965a35e7162f2552d2a0571`. Actual original artifact bytes were not verified in this audit.

## Before implementing or running the comparator

1. Verify the exact pre-existing artifacts, tokenizer, interpreter/dependency set, weights schema, byte digests and separate actual training fingerprints. No training entrypoint, model fallback or mutable weights during evaluation.
2. Maintain a complete historical exclusion inventory independently from either training partition. Include every prior train, development, scored, regression and decision-informing text, including local experiments; obtain authentic author/cohort/template mapping. Predeclare exact and near-duplicate checks and handling of uncertain group membership. Never invent historical author metadata or combine challenge data into a model's fingerprint.
3. Assemble independent blind human annotations through [HUMAN_ANNOTATION_WORKFLOW.md](HUMAN_ANNOTATION_WORKFLOW.md). Verify source rights/opt-in, redaction, retention, roles, adjudication evidence, private review approval and pre-inference seals. Keep all records, identifiers, raw hashes and approval evidence offline in access-controlled private storage; only privacy-reviewed aggregate results may be published.
4. Reuse the existing frozen evaluator's common validation without weakening its original CLI. Its current single-model history binds the training fingerprint and exclusion set together, so calling it twice with incomplete historical sets is not equivalent to a fair two-model comparison. Validate both frozen artifacts **and** the complete exclusion inventory before either predictor runs. Score the same frozen holdout, report paired aggregate exact-span and normalized-name metrics and pre-adjudication agreement. Predeclare minimum independent groups and metric floors; conditional uncertainty estimates require sufficient independent groups.
5. Verify with small fictional fixtures before private operation: invalid or missing source/history/role/seal/artifact/schema/rights/annotation evidence must yield zero inference calls; valid fixture runs both only after gates. Test expected metric failure, generic errors and aggregate-only output without record data. Preserve existing scorer regressions. Keep `production_release_authorized: false`.

**Current decision:** actual original model artifact bytes, complete historical author/cohort metadata and independently human-reviewed rights-cleared holdout are not established. The stronger comparator is intentionally not implemented or claimed. This is the path to an independent evaluation, not a vendor ATS score, proof of skills, hiring prediction, or authorization for deployment.
