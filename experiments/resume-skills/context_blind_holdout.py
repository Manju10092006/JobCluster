"""Compare three frozen PR13 models on a separately adjudicated synthetic holdout.

No runtime integration, live data, external inference, or release authorization.
Evaluation regenerates only pinned earlier train splits at already frozen epochs.
"""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import sys

HERE = Path(__file__).resolve().parent
LIMIT = 20_000_000
SOURCE_PINS = {
    "historical": ("synthetic.json", "312c6fdb9e0ec4d2c9945ec83eab971799bbfe8ed1a9552fc5a1ea89b69c2d53"),
    "new_examples": ("context_examples.json", "550bc8463032fa2b2477be56c6f07d5fcaf25ef74c0ee67daf14a5df40e50ca0"),
    "skill_model": ("skill_model.py", "9be77c47c6e8bd1a7be34740a199fb75b2b8abf7bf51b60acd2ef5dc05eaa94e"),
    "context_model": ("context_skill_model.py", "e8a9774531aadbffc4cad1de16568c11ca3ee78537c75fee560efddf2e4569fd"),
}
ARTIFACT_PINS = {
    "original_baseline": "da0a9aa7976433d9f2ebe3aa620c00b2cee9b6fcfce3c7c1010f945a3c2ecc7d",
    "retrained_token_baseline": "fbc814123bbc3e66e26a1a109f536e5b7e03db368965a35e7162f2552d2a0571",
    "context_bio_candidate": "339908a869c3c70a76a40fea1fa750282fbc8818af40c27a752bbe22e29a11d2",
}
TEXT_PIN = "3b75a49671422e23838bac2211c1a7e0ae1bec7ba171639a43c1a22e26316136"
B_FIELDS = ("text", "reviewer_a", "reviewer_b", "gold", "adjudication_manifest")


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def read_bytes(path, expected=None):
    with Path(path).open("rb") as stream:
        raw = stream.read(LIMIT + 1)
    if len(raw) > LIMIT:
        raise ValueError("Offline input exceeds size limit")
    if expected is not None and digest(raw) != expected:
        raise ValueError("Sealed artifact digest mismatch")
    return raw


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON member")
        result[key] = value
    return result


def reject_constant(_):
    raise ValueError("Nonstandard numeric constant")


def load_json(raw):
    return json.loads(raw, object_pairs_hook=unique_object,
                      parse_constant=reject_constant)


def identifier(value):
    return isinstance(value, str) and bool(value) and value == value.strip()


def validate_manifest(manifest, evaluator_sha):
    if (not isinstance(manifest, dict) or type(manifest.get("version")) is not int
            or manifest["version"] != 1 or manifest.get("kind") != "synthetic"
            or manifest.get("blind_annotation") is not True
            or manifest.get("sealed_before_inference") is not True
            or not identifier(manifest.get("review_reference"))):
        raise ValueError("Synthetic blind annotation/seal declaration required")
    seals = manifest.get("sha256")
    if (not isinstance(seals, dict)
            or set(seals) != set(SOURCE_PINS) | set(B_FIELDS) | {"evaluator"}
            or any(not isinstance(x, str) or not re.fullmatch("[0-9a-f]{64}", x)
                   for x in seals.values())):
        raise ValueError("Exact input, source and evaluator seals required")
    if (any(seals[key] != value[1] for key, value in SOURCE_PINS.items())
            or seals["text"] != TEXT_PIN or seals["evaluator"] != evaluator_sha
            or manifest.get("artifacts") != ARTIFACT_PINS):
        raise ValueError("Manifest conflicts with frozen source/model/text pins")
    return seals


def recreate_models(sm, cm, historical, new):
    old_train, _, new_train, _ = cm.prepare(historical, new)
    fitting = old_train + new_train
    # Epochs and seed were frozen on PR13, never selected again on B.
    models = {
        "original_baseline": (sm.train(old_train, epochs=8, seed=17), sm.predict),
        "retrained_token_baseline": (sm.train(fitting, epochs=8, seed=17), sm.predict),
        "context_bio_candidate": (cm.train(fitting, epochs=12, seed=17), cm.predict),
    }
    for name, (model, _) in models.items():
        if cm.digest(model) != ARTIFACT_PINS[name]:
            raise ValueError("Regenerated model differs from frozen artifact")
    return models


def spans(sm, text, values):
    if (not isinstance(values, list) or any(not isinstance(pair, list)
            or len(pair) != 2 or any(type(i) is not int for i in pair)
            for pair in values)):
        raise ValueError("Invalid span schema")
    sm.label_tags({"spans": values}, sm.tokens(text))
    return set(map(tuple, values))


def aligned_rows(sm, text_rows, reviewer_a, reviewer_b, gold, historical, new,
                 *, documents=36, groups=12):
    if any(not isinstance(rows, list) or len(rows) != documents
           for rows in (text_rows, reviewer_a, reviewer_b, gold)):
        raise ValueError("Expected sealed document count for each annotation artifact")
    seen_ids = {row["id"] for row in historical + new}
    seen_groups = {row["group"] for row in historical + new}
    seen_text = {sm.norm(row["text"]) for row in historical + new}
    fresh_groups = set()
    prepared = []
    # Compare metadata and normalized text programmatically; never print documents.
    for row, a, b, g in zip(text_rows, reviewer_a, reviewer_b, gold):
        if (not all(isinstance(item, dict) for item in (row, a, b, g))
                or set(row) != {"id", "group", "text"}
                or set(a) != {"id", "spans"} or set(b) != {"id", "spans"}
                or set(g) != {"id", "group", "text", "spans"}):
            raise ValueError("Unexpected sealed row schema")
        doc_id, group, text = (row[k] for k in ("id", "group", "text"))
        if (not identifier(doc_id) or not identifier(group)
                or any(item["id"] != doc_id for item in (a, b, g))
                or g["group"] != group or g["text"] != text):
            raise ValueError("Sealed row identity or exact text mismatch")
        sm.tokens(text)
        normalized = sm.norm(text)
        if doc_id in seen_ids or group in seen_groups or normalized in seen_text:
            raise ValueError("Document ID, source group or normalized text overlaps prior data")
        seen_ids.add(doc_id)
        seen_text.add(normalized)
        fresh_groups.add(group)
        prepared.append({"id": doc_id, "group": group, "text": text,
                         "a": spans(sm, text, a["spans"]),
                         "b": spans(sm, text, b["spans"]),
                         "gold": spans(sm, text, g["spans"])})
    if len(fresh_groups) != groups or not any(row["gold"] for row in prepared):
        raise ValueError("Incorrect sealed group count or no positive evidence")
    return prepared


def agreement(sm, rows):
    counts = Counter()
    for row in rows:
        sm.score(row["a"], row["b"], counts)
    return {"orientation": "reviewer_a_reference_reviewer_b_prediction_not_accuracy",
            "reviewer_a_spans": sum(len(row["a"]) for row in rows),
            "reviewer_b_spans": sum(len(row["b"]) for row in rows),
            "adjudicated_spans": sum(len(row["gold"]) for row in rows),
            "exactly_equal_documents": sum(row["a"] == row["b"] for row in rows),
            "exact_spans": sm.metrics(counts)}


def evaluate(sm, rows, model, predictor, *, error_labels=False):
    exact, names = Counter(), Counter()
    grouped, negative, details = {}, [], []
    for row in rows:
        text, gold = row["text"], row["gold"]
        found = spans(sm, text, predictor(text, model))
        expected_names = sm.names(text, gold)
        actual_names = sm.names(text, found)
        group = grouped.setdefault(row["group"], {
            "documents": 0, "exact": Counter(), "names": Counter()})
        group["documents"] += 1
        for counts in (exact, group["exact"]):
            sm.score(gold, found, counts)
        for counts in (names, group["names"]):
            sm.score(expected_names, actual_names, counts)
        # Explicit per-negative-document count, including clean zero predictions.
        if not gold:
            negative.append({"id": row["id"], "span_fp": len(found),
                             "name_fp": len(actual_names)})
        if error_labels and gold != found:
            details.append({"id": row["id"],
                            "span_fp": [{"span": [a, b], "label": text[a:b]}
                                        for a, b in sorted(found-gold)],
                            "span_fn": [{"span": [a, b], "label": text[a:b]}
                                        for a, b in sorted(gold-found)],
                            "name_fp": sorted(actual_names-expected_names),
                            "name_fn": sorted(expected_names-actual_names)})
    result = {
        "documents": len(rows), "exact": sm.metrics(exact), "names": sm.metrics(names),
        "groups": {key: {"documents": value["documents"],
                          "exact": sm.metrics(value["exact"]),
                          "names": sm.metrics(value["names"])}
                   for key, value in sorted(grouped.items())},
        "negative_documents": {
            "documents": len(negative),
            "documents_with_fp": sum(item["span_fp"] > 0 for item in negative),
            "span_fp": sum(item["span_fp"] for item in negative),
            "name_fp": sum(item["name_fp"] for item in negative),
            "rows": negative},
    }
    if error_labels:
        result["synthetic_errors"] = details
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("manifest", *B_FIELDS):
        parser.add_argument("--"+field.replace("_", "-"), type=Path, required=True)
    parser.add_argument("--error-labels", action="store_true",
                        help="Include only false-positive/negative synthetic labels")
    args = parser.parse_args(argv)
    try:
        manifest_raw = read_bytes(args.manifest)
        manifest = load_json(manifest_raw)
        seals = validate_manifest(manifest, digest(read_bytes(__file__)))
        source_bytes = {key: read_bytes(HERE/name, expected)
                        for key, (name, expected) in SOURCE_PINS.items()}
        # Check module bytes before importing model code.
        import skill_model as sm
        import context_skill_model as cm
        if (Path(sm.__file__).resolve() != HERE/"skill_model.py"
                or Path(cm.__file__).resolve() != HERE/"context_skill_model.py"):
            raise ValueError("Unexpected model module location")
        historical = load_json(source_bytes["historical"])
        new = load_json(source_bytes["new_examples"])
        models = recreate_models(sm, cm, historical, new)
        # No B data read, loaded, or predicted until all artifact digests match.
        inputs = {key: read_bytes(getattr(args, key), seals[key]) for key in B_FIELDS}
        rows = aligned_rows(sm, *(load_json(inputs[key]) for key in B_FIELDS[:-1]),
                            historical, new)
        result = {
            "kind": "fictional_synthetic_blind_evaluation_only",
            "manifest_sha256": digest(manifest_raw),
            "adjudication_manifest_sha256": seals["adjudication_manifest"],
            "sha256": seals, "artifact_sha256": ARTIFACT_PINS,
            "documents": len(rows), "template_groups": len({row["group"] for row in rows}),
            "pre_adjudication": agreement(sm, rows),
            "models": {name: evaluate(sm, rows, model, predictor,
                                      error_labels=args.error_labels)
                       for name, (model, predictor) in models.items()},
            "production_release_authorized": False,
            "limitations": ("Fictional synthetic evaluation only. Normalized exact "
                            "document and source-group checks against pinned historical "
                            "and context examples; not a near-duplicate/source-rights "
                            "or real applicant study. Name scoring is per-document NFKC "
                            "casefold/whitespace-normalized surface sets, not alias "
                            "resolution. Declared blind/seal chronology and adjudication "
                            "independence are not independently authenticated by hashes."),
        }
    except (OSError, ValueError, TypeError, KeyError) as exc:
        print("Evaluation rejected: "+str(exc), file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, sort_keys=True, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
