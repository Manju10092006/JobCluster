# Frozen text-only holdout evaluator

This offline helper validates a declared holdout seal and computes learned skill extraction metrics from the frozen perceptron, without training, changing the rules baseline, or sending text to any service. Passing a fixture is not independent evidence or release authorization.

## Prepare in a private local workspace

Follow [BLIND_EVALUATION.md](BLIND_EVALUATION.md). Keep model code, historical data (all previously seen train/development/regression documents), frozen model, holdout and manifest in controlled storage. Finish rights review, de-identification, privately checked near-duplicate detection, and double-blind annotation/adjudication. Agree sample and metric floors independently of the holdout predictions. Record a trusted timestamped seal before running inference: the program verifies hashes but cannot prove the seal chronology or truth of attestations.

Manifest JSON fields:

- `version: 1`, `kind: "synthetic"` or `"reviewed_private"`; `review_reference` identifies the private approval record. `blind_annotation` and `sealed_before_inference` must be true.
- `sha256`: exact lowercase SHA-256 digests of the bytes of `historical`, `model`, `holdout`, `skill_model` (skill_model.py), and `evaluator` (frozen_holdout.py). Compute with a local SHA-256 tool after freezing; exclude the manifest itself. Do not publish text hashes of private datasets.
- `historical_author_ids`: mapping from **every historical document ID** to its verified pseudonymous author ID. Groups in the historical rows and heldout rows must use the same reviewed template-family identifier namespace.
- `sources`: mapping of source IDs to evaluation permission, retention review (both literal true), and an opaque `approval_reference`. `rights_basis` is `fictional_fixture` for synthetic only, or `documented_consent` / `documented_original_source_rights` for reviewed private with `redaction_reviewed: true`. These are declarations, not an authorization check against the real source records.
- `minimums`: positive integer `documents` and `groups`; `thresholds`: all six finite fractions `span_precision`, `span_recall`, `span_f1`, `name_precision`, `name_recall`, `name_f1`.

The historical JSON uses the existing benchmark schema. Holdout JSON is an array of objects containing `id`, `group`, `author_id`, `source_id`, `text`, distinct `reviewer_a` / `reviewer_b` / `adjudicator` pseudonyms (not the author), `reviewer_a_spans`, `reviewer_b_spans`, and adjudicated `spans`. All spans are ordered, non-overlapping, token-aligned Python Unicode character [start,end) offsets. Empty annotations are allowed; the complete holdout must contain positive adjudicated evidence. Reviewers must work independently without seeing predictions. See the synthetic unit test for a complete minimal manifest.

```sh
python experiments/resume-skills/frozen_holdout.py --manifest /private/manifest.json --historical /private/historical.json --model /private/model.json --holdout /private/holdout.json
python -m unittest discover -s experiments/resume-skills -p test_frozen_holdout.py -v
```

Exit 2 means invalid artifacts or declarations; exit 0 means a report was computed, **not that the quality floors passed**. Inspect `declared_sample_and_metric_floors_met`. Even if true, `production_release_authorized` is always false. Output contains aggregate micro metrics, document/template counts and pre-adjudication span agreement F1, not record IDs/text/predicted spans. Treat reports as private until privacy-reviewed, especially small samples. Do not ship based on this helper: actual external rights/provenance, group independence, near-duplicates, confidence intervals, rules comparison, PDF/OCR, operational budgets and separate integration safeguards are still required.
