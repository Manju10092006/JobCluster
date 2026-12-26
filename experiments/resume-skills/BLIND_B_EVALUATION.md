# Blind synthetic model comparison B — December 26, 2026

This is a second, separately frozen fictional skill-span benchmark, not a release authorization, real résumé study, or human-annotated dataset. It contains 36 synthetic snippets from 12 challenge groups; two AI annotators independently labeled the same text-only artifact before model predictions, and a third AI adjudicated disagreements before scoring. The final 100 technical skill spans and two all-negative documents are frozen. The source and both reviewer files remain separate; their hashes, agreement and decisions are recorded in the adjudication manifest and report. First/second reviewer exact-span agreement is 92.00% precision, 97.87% recall and 94.85% F1 (orientation only, not model accuracy); 30/36 documents agreed exactly.

## Reproducible results

The exact three models from PR13 were regenerated from pinned historical and new training partitions only, with fixed epochs and seed, and byte hashes checked before opening the final holdout for inference. None of these three models was trained, tuned, or reselected with B. The evaluator checks exact normalized-document/id/group overlap against those pinned earlier datasets; this is not a near-duplicate, source-rights, human-review or population check.

| Frozen learned model | Exact span precision | Recall | F1 | False positives | False negatives |
| --- | ---: | ---: | ---: | ---: | ---: |
| Original token baseline | 52.10% | 62.00% | 56.62% | 57 | 38 |
| Retrained token baseline | 72.15% | 57.00% | 63.69% | 22 | 43 |
| Structured context BIO candidate | 79.17% | 38.00% | 51.35% | 10 | 62 |

Normalized skill-name F1 is 56.88%, 63.69%, and 51.35%, respectively. The retrained token baseline has the best exact-span F1 on this synthetic set: compared with the original, 35 fewer false positives, but five more false negatives. The more complex context candidate is more precise but misses too many gold spans. Both revised models still produce one false span in one of two all-negative documents, and the original produces three across both documents.

**Decision:** retain the retrained model as the simpler experimental candidate, not a production scanner. The holdout is now scored and must never be treated as a fresh blind test if it informs subsequent development. Independent, rights-cleared and human-reviewed examples, robust PDF/DOCX/OCR behavior, calibrated abstention/error controls, and deployment performance still need separate verification. No score here is a universal ATS, hiring probability, or employability measure.

## Run

From the exact PR13 base and these review files, using Python 3.12+:

```sh
python -B -m unittest discover -s experiments/resume-skills -p test_context_blind_holdout.py -v
p=experiments/resume-skills
python -B "$p/context_blind_holdout.py" --manifest "$p/blind-b-evaluation-manifest.json" --text "$p/blind-b-text.json" --reviewer-a "$p/blind-b-reviewer-a.json" --reviewer-b "$p/blind-b-reviewer-b.json" --gold "$p/blind-b-gold.json" --adjudication-manifest "$p/blind-b-adjudication-manifest.json" > /tmp/blind-b-reproduced.json
cmp /tmp/blind-b-reproduced.json "$p/blind-b-evaluation-report.json"
```

Actual file-backed execution: all eight evaluator contract tests passed, two successful evaluator runs produced byte-identical report SHA-256 `d1986e5a3b9708281034b5b768bbc059d6f92f2e0d8a7562d80f60dec3c6bfe1`. No external inference or private résumé, no worker integration or production deployment.
