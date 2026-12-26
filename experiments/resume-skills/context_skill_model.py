"""Context-aware learned skill-span experiment; no runtime or network integration.

Uses the original tokenization/feature baseline and a separately trained,
averaged structured perceptron with line/heading context and legal BIO decoding.
The new development labels are authored synthetic, not an independent holdout.
"""
import argparse
from bisect import bisect_right
from collections import Counter
import hashlib
import json
from pathlib import Path
import random
import sys

import skill_model as legacy

VERSION = "jobcluster-context-bio-v1"
EPOCHS = (4, 8, 12, 16)
SEED = 17
START = "<start>"
HERE = Path(__file__).resolve().parent
TAGS = legacy.TAGS


def stable_json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":")).encode("utf-8")


def digest(value):
    return hashlib.sha256(stable_json(value)).hexdigest()


def validate(rows, allowed_splits, *, require_prefix=None):
    if not isinstance(rows, list) or not rows:
        raise ValueError("Expected nonempty documents")
    groups = {}
    ids, texts = set(), set()
    for row in rows:
        if (not isinstance(row, dict) or set(row) != {"id", "group", "split", "text", "spans"}
                or any(not isinstance(row.get(key), str) or not row[key].strip()
                       for key in ("id", "group", "split", "text"))
                or row["split"] not in allowed_splits):
            raise ValueError("Invalid document schema or split")
        if require_prefix and not row["group"].startswith(require_prefix + ("dev" if row["split"] == "development" else row["split"]) + "_"):
            raise ValueError("New group must identify its own split")
        previous = groups.setdefault(row["group"], row["split"])
        if previous != row["split"]:
            raise ValueError("Group leakage")
        canonical = legacy.norm(row["text"])
        if row["id"] in ids or canonical in texts:
            raise ValueError("Duplicate ID or text")
        ids.add(row["id"])
        texts.add(canonical)
        if not isinstance(row["spans"], list) or any(
            not isinstance(span, list) or len(span) != 2
            or any(type(value) is not int for value in span) for span in row["spans"]
        ):
            raise ValueError("Invalid span")
        legacy.label_tags(row, legacy.tokens(row["text"]))
    for split in allowed_splits:
        selected = [row for row in rows if row["split"] == split]
        if not selected or not any(row["spans"] for row in selected):
            raise ValueError("Each split must have annotated positive documents")
    return rows


def prepare(legacy_rows, new_rows):
    # Legacy test documents are not accessed for candidate selection or training.
    historical = [row for row in legacy_rows if row["split"] in {"train", "development"}]
    validate(historical, {"train", "development"})
    validate(new_rows, {"train", "development"}, require_prefix="context_")
    if {row["group"] for row in historical} & {row["group"] for row in new_rows}:
        raise ValueError("Historical/new group overlap")
    validate(historical + new_rows, {"train", "development"})
    return ([r for r in historical if r["split"] == "train"],
            [r for r in historical if r["split"] == "development"],
            [r for r in new_rows if r["split"] == "train"],
            [r for r in new_rows if r["split"] == "development"])


def context_features(text):
    ts = legacy.tokens(text)
    starts, raw_lines = [], []
    offset = 0
    for line in text.splitlines(keepends=True):
        starts.append(offset)
        raw_lines.append(line)
        offset += len(line)
    line_tokens = [[] for _ in starts]
    positions = []
    words = [legacy.norm(t.group())[:64] for t in ts]
    for i, token in enumerate(ts):
        line_no = bisect_right(starts, token.start()) - 1
        positions.append((line_no, len(line_tokens[line_no])))
        line_tokens[line_no].append(i)

    # Generic structural features, not a rule that grants/denies a skill.
    # The last short heading-like line and its lexemes become learned inputs.
    headings, previous_heading = [], ()
    for raw, indices in zip(raw_lines, line_tokens):
        line = raw.strip()
        lexemes = [words[i] for i in indices if any(ch.isalnum() for ch in words[i])]
        if (lexemes and len(lexemes) <= 6 and
                (line.endswith(":") or not any(ch in line for ch in ",.!?;"))):
            previous_heading = tuple(lexemes)
        headings.append(previous_heading)

    line_features = []
    for line_no, indices in enumerate(line_tokens):
        lexical = list(dict.fromkeys(words[i] for i in indices if any(ch.isalnum() for ch in words[i])))
        heading = headings[line_no]
        features = ["line:bag:" + word for word in lexical[:16]]
        features.extend("line:first:" + words[i] for i in indices[:3])
        features.extend("section:word:" + word for word in heading)
        if heading:
            features.append("section:phrase:" + " ".join(heading))
        features.append("line:size:" + ("short" if len(indices) <= 6 else "long"))
        line_features.append(features)

    emissions = []
    for i, (line_no, position) in enumerate(positions):
        indices = line_tokens[line_no]
        fs = list(legacy.features(ts, i, text))
        fs.extend(line_features[line_no])
        fs.append("line:position:" + ("first" if position == 0 else
                  "last" if position == len(indices)-1 else "middle"))
        for j in range(max(0, position-8), min(len(indices), position+9)):
            if j == position:
                continue
            direction = "left" if j < position else "right"
            distance = abs(j-position)
            bucket = "near" if distance <= 3 else "far"
            fs.append("rel:" + direction + ":" + bucket + ":" + words[indices[j]])
        emissions.append(tuple(dict.fromkeys(fs)))
    return ts, emissions


def legal(previous, current):
    return current != "I" or previous in ("B", "I")


def decode(features, weights):
    if not features:
        return []
    previous = {START: 0}
    trace = []
    for fs in features:
        current, back = {}, {}
        for tag in TAGS:
            candidates = [p for p in previous if legal(p, tag)]
            if not candidates:
                continue
            local = sum(weights.get(tag, {}).get(f, 0) for f in fs)
            chosen = max(candidates,
                         key=lambda p: previous[p] + weights.get(tag, {}).get("transition:" + p, 0))
            current[tag] = previous[chosen] + local + weights.get(tag, {}).get("transition:" + chosen, 0)
            back[tag] = chosen
        trace.append(back)
        previous = current
    last = max(previous, key=previous.get)
    tags = []
    for back in reversed(trace):
        tags.append(last)
        last = back[last]
    return list(reversed(tags))


def feature_counts(features, tags):
    counts = Counter()
    prev = START
    for fs, tag in zip(features, tags):
        counts.update((tag, f) for f in fs)
        counts[(tag, "transition:" + prev)] += 1
        prev = tag
    return counts


def train(rows, *, epochs, seed=SEED):
    if type(epochs) is not int or not 1 <= epochs <= 32:
        raise ValueError("Invalid epochs")
    fit = [row for row in rows if row["split"] == "train"]
    validate(fit, {"train"})
    items = []
    for row in fit:
        ts, fs = context_features(row["text"])
        items.append((fs, legacy.label_tags(row, ts)))
    weights = {tag: {} for tag in TAGS}
    totals, timestamps = Counter(), Counter()
    rng = random.Random(seed)
    step = 0
    for _ in range(epochs):
        rng.shuffle(items)
        for fs, gold in items:
            step += 1
            inferred = decode(fs, weights)
            if inferred == gold:
                continue
            delta = feature_counts(fs, gold)
            delta.subtract(feature_counts(fs, inferred))
            # Sorted updates keep reproducibility independent of dict traversal.
            for (tag, feature), amount in sorted(delta.items()):
                if not amount:
                    continue
                key = (tag, feature)
                current = weights[tag].get(feature, 0)
                totals[key] += (step - timestamps[key]) * current
                timestamps[key] = step
                weights[tag][feature] = current + amount
    averaged = {tag: {} for tag in TAGS}
    for tag in TAGS:
        for feature, value in sorted(weights[tag].items()):
            key = (tag, feature)
            total = totals[key] + (step + 1 - timestamps[key]) * value
            if total:
                averaged[tag][feature] = total
    return {"version": VERSION, "epochs": epochs, "seed": seed,
            "document_clock": step, "training_sha256": digest(fit), "weights": averaged}


def predict(text, model):
    if model.get("version") != VERSION:
        raise ValueError("Unsupported context model")
    ts, fs = context_features(text)
    tags = decode(fs, model["weights"])
    spans = []
    for i, (token, tag) in enumerate(zip(ts, tags)):
        if tag == "B":
            spans.append([token.start(), token.end()])
        elif tag == "I" and spans and i > 0 and spans[-1][1] == ts[i-1].end():
            spans[-1][1] = token.end()
    return spans


def evaluate(rows, model, predictor):
    exact = Counter()
    names = Counter()
    groups = {}
    for row in rows:
        text = row["text"]
        gold, found = row["spans"], predictor(text, model)
        group = groups.setdefault(row["group"], {"exact": Counter(), "names": Counter(), "documents": 0})
        group["documents"] += 1
        reference = set(map(tuple, gold))
        output = set(map(tuple, found))
        legacy.score(reference, output, exact)
        legacy.score(reference, output, group["exact"])
        reference_names, output_names = legacy.names(text, gold), legacy.names(text, found)
        legacy.score(reference_names, output_names, names)
        legacy.score(reference_names, output_names, group["names"])
    # Legacy metrics fail if a key is absent from a plain dict; Counter defaults 0.
    return {"documents": len(rows), "exact": legacy.metrics(exact), "names": legacy.metrics(names),
            "groups": {key: {"documents": group["documents"], "exact": legacy.metrics(group["exact"]),
                             "names": legacy.metrics(group["names"])}
                       for key, group in sorted(groups.items())}}


def choose_candidate(train_rows, historical_dev, new_dev):
    best, trials = None, []
    for epochs in EPOCHS:
        model = train(train_rows, epochs=epochs)
        old_f1 = evaluate(historical_dev, model, predict)["exact"]["f1"]
        new_f1 = evaluate(new_dev, model, predict)["exact"]["f1"]
        objective = round((old_f1+new_f1)/2, 6)
        trials.append({"epochs": epochs, "historical_dev_exact_f1": old_f1,
                       "new_dev_exact_f1": new_f1, "equal_dev_mean": objective})
        if best is None or objective > best[0]:
            best = objective, model
    return best[1], trials


def experiment(legacy_rows, new_rows):
    old_train, old_dev, new_train, new_dev = prepare(legacy_rows, new_rows)
    combined_train = old_train + new_train
    # Frozen historical configuration; retrained baseline controls for extra labels.
    original = legacy.train(old_train, epochs=8, seed=SEED)
    retrained = legacy.train(combined_train, epochs=8, seed=SEED)
    candidate, trials = choose_candidate(combined_train, old_dev, new_dev)
    artifact = digest(candidate)
    # Only AFTER candidate/epoch/model digest frozen, read legacy test rows.
    old_test = [row for row in legacy_rows if row["split"] == "test"]
    validate(legacy_rows + new_rows, {"train", "development", "test"})
    models = {"original_baseline": (original, legacy.predict),
              "retrained_token_baseline": (retrained, legacy.predict),
              "context_bio_candidate": (candidate, predict)}
    result = {
        "experiment": VERSION,
        "method": "averaged_structured_perceptron_legal_bio",
        "data_scope": "historical_synthetic_train_dev_and_new_author_synthetic_train_dev",
        "legacy_test_scope": "known_regression_only_not_independent",
        "selection": {"objective": "equal_mean_of_two_dev_exact_f1", "seed": SEED,
                      "epochs": candidate["epochs"], "trials": trials},
        "artifact_sha256": artifact,
        "baseline_artifact_sha256": {"original_baseline": digest(original),
                                     "retrained_token_baseline": digest(retrained)},
        "partition_hashes": {name: digest(rows) for name, rows in (
            ("historical_train", old_train), ("historical_development", old_dev),
            ("new_train", new_train), ("new_development", new_dev),
            ("historical_test_regression", old_test))},
        "partitions": {name: {"documents": len(rows), "groups": sorted({r["group"] for r in rows})}
                       for name, rows in (("historical_train", old_train),
                       ("historical_development", old_dev), ("new_train", new_train),
                       ("new_development", new_dev), ("historical_test_regression", old_test))},
        "results": {name: {split: evaluate(rows, model, predictor)
                          for split, rows in (("historical_development", old_dev),
                            ("new_development", new_dev), ("historical_test_regression", old_test))}
                    for name, (model, predictor) in models.items()},
    }
    return candidate, result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--historical", type=Path, default=HERE/"synthetic.json")
    parser.add_argument("--new", type=Path, default=HERE/"context_examples.json")
    parser.add_argument("--model", type=Path, help="Optional local experimental model output")
    parser.add_argument("--retrained-model", type=Path, help="Optional local control model output")
    args = parser.parse_args(argv)
    historical = json.loads(args.historical.read_text(encoding="utf-8"))
    new = json.loads(args.new.read_text(encoding="utf-8"))
    model, result = experiment(historical, new)
    if args.model:
        args.model.write_bytes(stable_json(model))
    if args.retrained_model:
        old_train, _, new_train, _ = prepare(historical, new)
        control = legacy.train(old_train + new_train, epochs=8, seed=SEED)
        args.retrained_model.write_bytes(stable_json(control))
    print(json.dumps(result, indent=2, sort_keys=True, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
