"""Offline, supervised skill-span prototype. No runtime integration or network."""
import argparse
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path
import random
import re
import subprocess
import sys
import unicodedata

VERSION = 1
TAGS = ('O', 'B', 'I')
TOKEN = re.compile(r"\.?[^\W_]\w*(?:[.-][^\W_]\w*)*(?:\+\+|#)?|[^\s]")
MAX_TEXT = 25_000
HERE = Path(__file__).resolve().parent


def tokens(text):
    if not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT:
        raise ValueError("Expected nonempty text of at most 25,000 characters")
    return list(TOKEN.finditer(text))


def norm(word):
    return " ".join(unicodedata.normalize("NFKC", word).casefold().split())


def features(ts, i, text):
    token = ts[i].group()
    word = norm(token)
    prev = norm(ts[i-1].group()) if i else "<start>"
    nxt = norm(ts[i+1].group()) if i+1 < len(ts) else "<end>"
    prev2 = norm(ts[i-2].group()) if i > 1 else "<start>"
    nxt2 = norm(ts[i+2].group()) if i+2 < len(ts) else "<end>"
    shape = re.sub(r"[a-z]+", "a", re.sub(r"[A-Z]+", "A", re.sub(r"\d+", "0", token)))
    gap = text[ts[i-1].end():ts[i].start()] if i else ""
    return (
        "bias", "word:"+word, "prev:"+prev, "next:"+nxt,
        "prev2:"+prev2, "next2:"+nxt2, "shape:"+shape,
        "prefix:"+word[:3], "suffix:"+word[-3:],
        "pw:"+prev+"|"+word, "wn:"+word+"|"+nxt,
        "ctx:"+prev+"|"+nxt, "line:"+str(not i or "\n" in gap),
    )


def label_tags(row, ts):
    labels = ['O'] * len(ts)
    starts = {m.start():i for i, m in enumerate(ts)}
    ends = {m.end():i for i, m in enumerate(ts)}
    prev_end = 0
    for start, end in row["spans"]:
        if start < prev_end or start not in starts or end not in ends or starts[start] > ends[end]:
            raise ValueError("Gold annotations must be ordered, non-overlapping, and token-aligned")
        labels[starts[start]] = 'B'
        for i in range(starts[start]+1, ends[end]+1):
            labels[i] = 'I'
        prev_end = end
    return labels


def read_dataset(path):
    rows = json.loads(Path(path).read_text(encoding='utf-8'))
    if not isinstance(rows, list) or not rows:
        raise ValueError("Expected a nonempty JSON array")
    group_split, seen_text, seen_id = {}, set(), set()
    for row in rows:
        for key in ("id", "group"):
            if not isinstance(row.get(key), str) or not row[key].strip():
                raise ValueError("Every document needs an ID and template/source group")
        if row["split"] not in {"train", "development", "test"}:
            raise ValueError("Expected train, development or test")
        previous = group_split.setdefault(row["group"], row["split"])
        if previous != row["split"]:
            raise ValueError("Source group leaks across splits")
        ts = tokens(row["text"])
        canonical = norm(row["text"])
        if canonical in seen_text or row["id"] in seen_id:
            raise ValueError("Duplicate document text or ID")
        seen_text.add(canonical)
        seen_id.add(row["id"])
        label_tags(row, ts)
    for split in ("train", "development", "test"):
        if not any(row["split"] == split and row["spans"] for row in rows):
            raise ValueError("Each split must contain annotated positives")
    return rows


def guess(weights, fs):
    return max(TAGS, key=lambda tag: sum(weights.get(tag, {}).get(f, 0) for f in fs))


def train(rows, epochs=24, seed=17):
    data = []
    for row in rows:
        if row["split"] != "train":
            continue
        ts = tokens(row["text"])
        data.append([(features(ts, i, row["text"]), tag)
                     for i, tag in enumerate(label_tags(row, ts))])
    weights = {tag:defaultdict(int) for tag in TAGS}
    totals, times = defaultdict(int), defaultdict(int)
    step = 0
    rng = random.Random(seed)
    for _ in range(epochs):
        rng.shuffle(data)
        for doc in data:
            for fs, gold in doc:
                step += 1
                pred = guess(weights, fs)
                if gold == pred:
                    continue
                for tag, change in ((gold, 1), (pred, -1)):
                    for f in fs:
                        key = (tag, f)
                        totals[key] += (step-times[key])*weights[tag][f]
                        times[key] = step
                        weights[tag][f] += change
    averaged = {tag:{} for tag in TAGS}
    for tag, feature_weights in weights.items():
        for f, weight in feature_weights.items():
            key = (tag, f)
            value = totals[key] + (step + 1 - times[key])*weight
            if value:
                # Common averaging denominator cancels in the argmax.
                averaged[tag][f] = value
    return {"version":VERSION, "epochs":epochs, "seed":seed, "token_updates_clock":step,
            "weights":averaged, "training_sha256":training_hash(rows)}


def training_hash(rows):
    training = [row for row in rows if row["split"] == "train"]
    return hashlib.sha256(json.dumps(training, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def predict(text, model):
    if model.get("version") != VERSION:
        raise ValueError("Unsupported model version")
    ts = tokens(text)
    spans = []
    for i, t in enumerate(ts):
        tag = guess(model["weights"], features(ts, i, text))
        if tag == 'O':
            continue
        if tag == 'I' and spans and i and spans[-1][1] == ts[i-1].end():
            spans[-1][1] = t.end()
        elif tag == 'B':
            spans.append([t.start(), t.end()])
    return spans


def metrics(counts):
    tp, fp, fn = (counts[key] for key in ("tp", "fp", "fn"))
    def div(x, y):
        return round(x/y, 4) if y else 0.0
    return dict(tp=tp, fp=fp, fn=fn, precision=div(tp,tp+fp),
                recall=div(tp,tp+fn), f1=div(2*tp,2*tp+fp+fn))


def score(gold, pred, counter):
    counter.update(tp=len(gold & pred), fp=len(pred - gold), fn=len(gold - pred))


def names(text, spans):
    return {norm(text[start:end]) for start, end in spans}


def choose_model(rows, candidates=(8, 16, 24, 32)):
    development = [r for r in rows if r["split"] == "development"]
    if not development:
        raise ValueError("Development split required for model selection")
    best = None
    selection = []
    for epochs in candidates:
        model = train(rows, epochs=epochs)
        counts = Counter()
        for row in development:
            text = row["text"]
            score(names(text, row["spans"]), names(text, predict(text, model)), counts)
        f1 = metrics(counts)["f1"]
        selection.append({"epochs": epochs, "f1": f1})
        if best is None or f1 > best[0]:
            best = (f1, model)
    return {**best[1], "development_selection": selection}


def benchmark(rows, model, baseline):
    if model.get("training_sha256") != training_hash(rows):
        raise ValueError("Model was not trained on this dataset's training split")
    heldout = [r for r in rows if r["split"] == "test"]
    baseline_tags = baseline([r["text"] for r in heldout])
    if len(baseline_tags) != len(heldout):
        raise ValueError("Unexpected baseline response length")
    seen = set().union(*(names(r["text"], r["spans"]) for r in rows if r["split"]=="train"))
    totals = {k: Counter() for k in ("learned_names", "current_rules_names", "learned_exact_spans")}
    by_label = {system: defaultdict(Counter) for system in ("learned", "rules")}
    by_vocab = {system:{k:Counter() for k in ("seen","unseen")} for system in ("learned", "rules")}
    for row, baseline_names in zip(heldout, baseline_tags):
        text = row["text"]
        gold, pred = row["spans"], predict(text, model)
        gold_names, pred_names, rule_names = names(text,gold), names(text,pred), {norm(x) for x in baseline_names}
        score(gold_names, pred_names, totals["learned_names"])
        score(gold_names, rule_names, totals["current_rules_names"])
        score(set(map(tuple,gold)), set(map(tuple,pred)), totals["learned_exact_spans"])
        for system, found in (("learned",pred_names), ("rules",rule_names)):
            for label in gold_names | found:
                score(gold_names & {label}, found & {label}, by_label[system][label])
            score(gold_names & seen, found & seen, by_vocab[system]["seen"])
            score(gold_names - seen, found - seen, by_vocab[system]["unseen"])
    return {
        "evaluation_documents":len(heldout),
        "training_documents":sum(r["split"] == "train" for r in rows),
        "development_documents":sum(r["split"] == "development" for r in rows),
        "groups_by_split":{split:len({r["group"] for r in rows if r["split"] == split})
                           for split in ("train", "development", "test")},
        "selected_epochs":model["epochs"],
        "development_selection":model.get("development_selection", []),
        "by_label":{system:{label:metrics(by_label[system][label]) for label in
                           sorted(set(by_label["learned"]) | set(by_label["rules"]))}
                    for system in by_label},
        "evaluation_groups":len({r["group"] for r in heldout}),
        "results":{key:metrics(value) for key,value in totals.items()},
        "by_vocabulary":{system:{key:metrics(v) for key,v in groups.items()} for system,groups in by_vocab.items()},
    }


def run_baseline(texts):
    result = subprocess.run(["node", str(HERE/"rules-baseline.cjs")], input=json.dumps(texts),
                            text=True, capture_output=True, check=True, timeout=45)
    return json.loads(result.stdout)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    for command in ("train", "benchmark"):
        arg = sub.add_parser(command)
        arg.add_argument("--data", type=Path, default=HERE/"synthetic.json")
        arg.add_argument("--model", type=Path, required=True)
    arg = sub.add_parser("extract")
    arg.add_argument("--model", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "train":
        model = choose_model(read_dataset(args.data))
        args.model.write_text(json.dumps(model, ensure_ascii=False, sort_keys=True)+"\n", encoding="utf-8")
        print("Trained local model; no evaluation labels used")
    else:
        model = json.loads(args.model.read_text(encoding="utf-8"))
        if args.command == "benchmark":
            print(json.dumps(benchmark(read_dataset(args.data),model,run_baseline),indent=2))
        else:
            text = sys.stdin.read(MAX_TEXT+1)
            print(json.dumps([dict(start=a,end=b,skill=text[a:b]) for a,b in predict(text,model)],
                             ensure_ascii=False))


if __name__ == "__main__":
    main()
