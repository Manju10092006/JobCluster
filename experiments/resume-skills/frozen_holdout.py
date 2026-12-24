"""Offline frozen-holdout report. No training, network, or private record output."""
import argparse
from collections import Counter
import hashlib
import json
import math
from pathlib import Path
import sys
import subprocess
import skill_model as sm

LIMIT = 20_000_000


def unique_object(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError("Duplicate JSON member")
        obj[key] = value
    return obj


def reject_constant(_):
    raise ValueError("Nonstandard JSON numeric constant")


def load(path):
    with Path(path).open("rb") as stream:
        raw = stream.read(LIMIT + 1)
    if len(raw) > LIMIT:
        raise ValueError("Input exceeds offline size limit")
    return json.loads(raw, object_pairs_hook=unique_object, parse_constant=reject_constant), hashlib.sha256(raw).hexdigest()


def identifier(value):
    if not isinstance(value, str) or not value or value != value.strip():
        raise ValueError("IDs and approval references must be nonempty and trimmed")
    return value


def spans(text, value):
    if not isinstance(value, list):
        raise ValueError("Expected a list of annotation spans")
    for pair in value:
        if not isinstance(pair, list) or len(pair) != 2 or any(type(i) is not int for i in pair):
            raise ValueError("Offsets must be integer [start,end) pairs")
    sm.label_tags({"spans": value}, sm.tokens(text))
    return set(map(tuple, value))


def report(manifest, historical, model, heldout, digests, baseline=None):
    # The signed-off manifest must be sealed before inference. This checks
    # integrity and declared attestations, not their truth or signature.
    if type(manifest["version"]) is not int or manifest["version"] != 1 or manifest["kind"] not in ("synthetic", "reviewed_private"):
        raise ValueError("Unsupported manifest")
    if manifest["sha256"] != digests:
        raise ValueError("Frozen artifact digest mismatch")
    if manifest["blind_annotation"] is not True or manifest["sealed_before_inference"] is not True:
        raise ValueError("Blind annotation/seal attestations required")
    identifier(manifest["review_reference"])
    if model.get("training_sha256") != sm.training_hash(historical) or model.get("version") != sm.VERSION:
        raise ValueError("Model training fingerprint mismatch")
    weights = model["weights"]
    if not isinstance(weights, dict) or set(weights) != set(sm.TAGS):
        raise ValueError("Unexpected frozen model tag keys")
    for tag_weights in weights.values():
        if not isinstance(tag_weights, dict) or any(type(v) is not int for v in tag_weights.values()):
            raise ValueError("Frozen model feature weights must be integers")
    ids = {r["id"] for r in historical}
    groups = {r["group"] for r in historical}
    text_seen = {sm.norm(r["text"]) for r in historical}
    known_authors = manifest["historical_author_ids"]
    if set(known_authors) != ids:
        raise ValueError("Historical author mapping must cover every prior document")
    authors = {identifier(v) for v in known_authors.values()}
    sources = manifest["sources"]
    min_docs, min_groups = (manifest["minimums"][key] for key in ("documents", "groups"))
    if type(min_docs) is not int or type(min_groups) is not int or min_docs < 1 or min_groups < 1:
        raise ValueError("Positive minimum sample sizes required")
    thresholds = manifest["thresholds"]
    if set(thresholds) != {"span_precision", "span_recall", "span_f1", "name_precision", "name_recall", "name_f1"}:
        raise ValueError("Declare all exact-span and normalized-name floors")
    if any(type(v) not in (int, float) or not math.isfinite(v) or not 0 <= v <= 1 for v in thresholds.values()):
        raise ValueError("Metric floors must be finite fractions")
    if not isinstance(heldout, list) or not heldout:
        raise ValueError("Expected nonempty holdout array")
    observed_groups = set()
    prepared = []
    for row in heldout:
        doc_id, group, author = (identifier(row[k]) for k in ("id", "group", "author_id"))
        if doc_id in ids or group in groups or author in authors:
            raise ValueError("Holdout overlaps prior document, template, or author")
        ids.add(doc_id)
        observed_groups.add(group)
        text = row["text"]
        sm.tokens(text)
        normalized = sm.norm(text)
        if normalized in text_seen:
            raise ValueError("Duplicate normalized document")
        text_seen.add(normalized)
        source = sources[identifier(row["source_id"])]
        identifier(source["approval_reference"])
        if source["evaluation_permission"] is not True or source["retention_reviewed"] is not True:
            raise ValueError("Source evaluation/retention review missing")
        if manifest["kind"] == "synthetic":
            if source["rights_basis"] != "fictional_fixture":
                raise ValueError("Synthetic holdout requires fictional source")
        elif (source["rights_basis"] not in ("documented_consent", "documented_original_source_rights")
              or source["redaction_reviewed"] is not True):
            raise ValueError("Private evaluation requires documented rights and redaction review")
        reviewers = [identifier(row[k]) for k in ("reviewer_a", "reviewer_b", "adjudicator")]
        if len(set(reviewers)) != 3 or author in reviewers:
            raise ValueError("Two distinct reviewers and separate adjudicator required")
        a, b, gold = (spans(text, row[k]) for k in ("reviewer_a_spans", "reviewer_b_spans", "spans"))
        prepared.append((text, a, b, gold))
    if not any(row[3] for row in prepared):
        raise ValueError("Holdout needs adjudicated positive evidence")

    # Validate every row before running any inference.
    rule_results = None
    if baseline is not None:
        if manifest["kind"] != "synthetic":
            raise ValueError("Rules adapter supports fictional fixtures only")
        texts = [row[0] for row in prepared]
        if len(texts) > 500 or any(len(" ".join(t.split())) < 50 for t in texts):
            raise ValueError("Rules comparison requires up to 500 complete TXT fixtures")
        rule_results = baseline(texts)
        if (not isinstance(rule_results, list) or len(rule_results) != len(prepared) or
                any(not isinstance(row, list) or len(row) > 20 or any(
                    not isinstance(label, str) or not label.strip() for label in row)
                    for row in rule_results)):
            raise ValueError("Invalid rules baseline output")
    exact, named, agreement, rules = Counter(), Counter(), Counter(), Counter()
    for index, (text, a, b, gold) in enumerate(prepared):
        predicted = set(map(tuple, sm.predict(text, model)))
        sm.score(gold, predicted, exact)
        sm.score(sm.names(text, gold), sm.names(text, predicted), named)
        sm.score(a, b, agreement)
        if rule_results is not None:
            sm.score(sm.names(text, gold), {sm.norm(x) for x in rule_results[index]}, rules)
    exact_result, name_result = sm.metrics(exact), sm.metrics(named)
    # Compare raw ratios, not the rounded display metrics.
    def raw(c):
        tp, fp, fn = (c[k] for k in ("tp", "fp", "fn"))
        return {"precision": tp/(tp+fp) if tp+fp else 0,
                "recall": tp/(tp+fn) if tp+fn else 0,
                "f1": 2*tp/(2*tp+fp+fn) if 2*tp+fp+fn else 0}
    values = {prefix+"_"+k: v for prefix,c in (("span", exact), ("name", named)) for k,v in raw(c).items()}
    passed = (len(prepared) >= min_docs and len(observed_groups) >= min_groups and
              all(values[k] >= v for k, v in thresholds.items()))
    result = {
        "kind": manifest["kind"], "documents": len(prepared), "template_groups": len(observed_groups),
        "learned_exact_spans": exact_result, "learned_normalized_names": name_result,
        "pre_adjudication_span_agreement_f1": sm.metrics(agreement)["f1"],
        "declared_sample_and_metric_floors_met": passed,
        "production_release_authorized": False,
        "limitations": "Declared attestations only; verify provenance, near-duplicates, reviewer independence, freeze chronology and privacy separately. No rules comparator, uncertainty, PDF/OCR or production verification.",
    }
    if rule_results is not None:
        result["current_rules_normalized_names"] = sm.metrics(rules)
        result["comparator_policy"] = ("Document-level sets of NFKC/casefold/whitespace-normalized surface names; "
                                       "no alias merging, offset fabrication or rules span metric. "
                                       "Existing standalone TXT controller returns at most 20 skills.")
        result["limitations"] = ("Synthetic comparison only, not independent evaluation. "
                                 "Declared attestations only; verify provenance, near-duplicates, reviewer "
                                 "independence, freeze chronology and privacy separately. No uncertainty, "
                                 "PDF/OCR or production verification. Runtime and dependency integrity "
                                 "require a pinned local installation.")
    return result


def comparator_sources():
    server = sm.HERE.parent.parent / "resume-server"
    return {"rules_adapter": sm.HERE / "rules-baseline.cjs",
            "rules_controller": server / "controllers" / "atsController.js",
            "rules_package": server / "package.json",
            "rules_lock": server / "package-lock.json"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("manifest", "historical", "model", "holdout"):
        parser.add_argument("--"+key, required=True)
    parser.add_argument("--compare-rules", action="store_true", help="Synthetic TXT fixtures only")
    args = parser.parse_args()
    try:
        manifest, _ = load(args.manifest)
        historical, past_sha = load(args.historical)
        # Reuse original split validation (no learning during evaluation).
        if sm.read_dataset(args.historical) != historical:
            raise ValueError("Historical dataset changed while reading")
        model, model_sha = load(args.model)
        holdout, holdout_sha = load(args.holdout)
        _, code_sha = load_source(sm.__file__)
        _, evaluator_sha = load_source(__file__)
        digests = {
            "historical": past_sha, "model": model_sha, "holdout": holdout_sha,
            "skill_model": code_sha, "evaluator": evaluator_sha}
        if args.compare_rules:
            if manifest["kind"] != "synthetic":
                raise ValueError("Rules adapter supports fictional fixtures only")
            digests.update({key: load_source(path)[1] for key, path in comparator_sources().items()})
        result = report(manifest, historical, model, holdout, digests,
                        baseline=sm.run_baseline if args.compare_rules else None)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, IndexError, OverflowError, subprocess.SubprocessError):
        # Never echo record text, IDs, paths, traceback, or parse contents.
        print("Holdout validation failed; check local artifact integrity and manifest schema.", file=sys.stderr)
        return 2
    print(json.dumps(result, indent=2))
    return 0


def load_source(path):
    raw = Path(path).read_bytes()
    return raw, hashlib.sha256(raw).hexdigest()


if __name__ == "__main__":
    sys.exit(main())
