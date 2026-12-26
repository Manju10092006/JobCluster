# December 26 synthetic challenge: local résumé skill extraction

**Research only; not a production release gate.** Thirty independently authored fictional résumé snippets were hand-marked by one annotator before inspecting historical examples or model predictions. This is a deliberately difficult, small challenge of the existing model, not human-adjudicated, cross-population, or real-résumé validation.

## Freeze and scope

- Source: `challenge-holdout-dec26.json`; SHA-256 `ce7b56558db80b28ed2f35ed63503665f890e3ffefe2225e0873f9c78338b069`, Git blob `52e8274918b7b607b87440ad16e2eeaa63811df2`. Labels frozen 2026-12-26T11:04:07.105Z; no challenge examples or labels used in training, selection or tuning.
- 30 snippets in ten new challenge groups, 57 exact positive spans, three all-negative documents. IDs, groups and normalized text checked against the historical dataset; no exact overlaps. This cannot establish all near-duplicate or author independence.
- Gold labels: technical tools/terms explicitly used or listed, including historical applied work. Exclude negated, copied job requirements, third-party-only use and ambiguous nontechnical meanings. Whole token-aligned, half-open Python Unicode spans. No personal data, online resumes or external corpus.
- Only the existing schema and annotation policy were read before freezing. A README search surfaced a previous aggregate metric row, not training examples or individual predictions. One annotator only; no fabricated independent reviewers/adjudicator, and the separate reviewed-holdout production manifest was not used.
- Re-created the previously selected eight-epoch, seed-17 averaged perceptron on the existing 80 historical training rows; reproduced its prior learned test metrics *before* challenge scoring. Exact repository baseline `879accc95b17fd9983113d032f3291249670ccd1`. Training fingerprint `9f2da52a06a6bba12f6ecfb42c1eb01d964f42639c177746036c2d067b58ca7c`.

## Results

Both systems are compared on per-document normalized surface-name sets (NFKC, casefold, whitespace collapse, no alias merging). Exact spans are reported **only** for the learned model; the existing rule controller does not supply offsets. TP/FP/FN are actual counts, not applicant-level correctness.

| Metric | TP | FP | FN | Precision | Recall | F1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Learned exact span | 42 | 46 | 15 | 47.73% | 73.68% | 57.93% |
| Learned normalized name | 40 | 46 | 14 | 46.51% | 74.07% | 57.14% |
| Current rules normalized name | 25 | 32 | 29 | 43.86% | 46.30% | 45.05% |

The learned model finds more expected names, especially unfamiliar named tools, but produces 46 name false positives. On names absent from the historical training vocabulary, learned precision/recall/F1 are 40.82%/62.50%/49.38% versus rules 26.32%/15.62%/19.61%. Both predict at least one false skill in two of the three negative documents. These are not confidence scores or evidence of readiness.

| Challenge group (three snippets each) | Gold spans | Learned exact TP/FP/FN | Learned exact F1 | Learned name F1 | Rules name F1 |
| --- | ---: | --- | ---: | ---: | ---: |
| ambiguous-alias | 5 | 4/4/1 | 0.6154 | 0.6154 | 0.4286 |
| build-notes | 6 | 4/2/2 | 0.6667 | 0.6667 | 0.2500 |
| history-and-coursework | 4 | 3/4/1 | 0.5455 | 0.5455 | 0.6667 |
| multilingual | 6 | 5/10/1 | 0.4762 | 0.4762 | 0.4615 |
| multiword-tools | 7 | 2/7/5 | 0.2500 | 0.2500 | 0.2667 |
| negation | 5 | 5/8/0 | 0.5556 | 0.5556 | 0.3636 |
| non-skills | 0 | 0/7/0 | 0.0000 | 0.0000 | 0.0000 |
| punctuation | 7 | 6/0/1 | 0.9231 | 0.9231 | 0.6154 |
| repeated-and-adjacent | 11 | 8/1/3 | 0.8000 | 0.8000 | 0.6667 |
| third-party-context | 6 | 5/3/1 | 0.7143 | 0.7143 | 0.6000 |

The non-skills group contains no positives, so zero F1 is the existing metric convention; seven learned false spans and six rules false names are the meaningful numbers.

### Concrete synthetic errors

- `challenge-dec26-04` explicitly excludes Java (offset 43–47) and Maven (64–69). The learned model marks both; rules mark Java and miss the explicitly used Gradle.
- `challenge-dec26-13` uses **Azure Functions** and **SQL Server**. Learned output contains only “Functions” and “SQL”; rules return “Azure” and “SQL”. Full multiword spans are missed.
- `challenge-dec26-16` explicitly uses C++, C# and .NET; the learned model gets those exact spans and current rules miss all three.
- `challenge-dec26-23` is copied vacancy requirements, explicitly not capabilities; both systems produce false names (five learned spans; four rule names).
- `challenge-dec26-27` explicitly uses Jupyter Notebook and NumPy, not Docker. Learned output splits Jupyter Notebook into two spans and includes German non-skill words and excluded Docker. Rules also identify Docker despite exclusion.

Per-group and per-surface-name counts, vocabulary partitions, and every synthetic error span are included in `challenge-report-dec26.json`.

## Reproduction

Run from the exact pinned review snapshot plus these new files, with the existing standalone ATS service's locked dependencies installed:

```sh
python -B -m unittest discover -s experiments/resume-skills -p test_challenge_evaluate.py
python -B experiments/resume-skills/challenge_evaluate.py > /tmp/jobcluster-challenge-reproduced.json
cmp experiments/resume-skills/challenge-report-dec26.json /tmp/jobcluster-challenge-reproduced.json
```

The evaluator checks Git blob identities for the existing model source, historical fixture, prior metric reference, and rules adapter/controller, and the frozen challenge SHA-256. It validates offsets and historical non-overlap. It recreates the historical model, never selects parameters on the challenge, scores exact spans/names with existing metric semantics, and calls the existing TXT rules adapter.

Observed run: Python 3.12.16 actual local model recreated twice and counts reproduced; four contract tests passed in memory. The child environment was read-only, so existing pinned historical data and challenge were loaded into Python in memory (schema validation retained; file reads mocked). The exact existing Node TXT rules adapter and ATS controller executed for all 30 synthetic documents using an in-memory scratch-file implementation; no regex reimplementation, PDF/OCR call, network, or real records. Full real scratch-file/repository dependency integration is a separate reproduction step above. No new production code, UI, model training data, or deployment changes.

## What to do next

This challenge exposes context/negation, unknown multiword boundaries and multilingual false positives. Do not tune on these frozen labels and then report the same challenge as blind. Any future candidate may use this as a regression set with its status relabeled; test model selection only on development data, then evaluate on a new, truly held-out independently annotated set with documented rights and reviewer agreement. Validate real authorized PDF/DOCX extraction and privacy, confidence/abstention, error costs and deployment separately. No score is a universal ATS measure, hiring fit, or employability estimate.
