"""Evaluate the independently authored *synthetic* challenge. No release verdict."""
import argparse
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path
import skill_model as sm

HERE = Path(__file__).resolve().parent
BASE_COMMIT = "879accc95b17fd9983113d032f3291249670ccd1"
FROZEN_SHA256 = "ce7b56558db80b28ed2f35ed63503665f890e3ffefe2225e0873f9c78338b069"
PINNED_BLOBS = {
    "skill_model.py": "3305d739f6a5a4a4ea69f39708972e14eee3c2e5",
    "synthetic.json": "52a7ad7c755a65c41022f5dda8051d9acf8b55f0",
    "synthetic-evaluation.json": "31fa0a54cb43dbc2c22793707665858a73290b58",
    "rules-baseline.cjs": "63f12538e26ab54884d549521f93695ab1d787d6",
    "../../resume-server/controllers/atsController.js": "7730aa9b5d9587867011959773a9ef62e97f11ce",
}
SYSTEMS = ("learned_exact_spans", "learned_normalized_names", "current_rules_normalized_names")


def git_blob(raw):
    return hashlib.sha1(b"blob " + str(len(raw)).encode() + b"\0" + raw).hexdigest()


def verify_inputs():
    for relative, expected in PINNED_BLOBS.items():
        if git_blob((HERE / relative).read_bytes()) != expected:
            raise ValueError("Pinned source mismatch: " + relative)


def challenge_rows(raw, historical):
    if hashlib.sha256(raw).hexdigest() != FROZEN_SHA256:
        raise ValueError("Frozen challenge changed; do not update labels after evaluation")
    rows = json.loads(raw)
    prior_ids = {r["id"] for r in historical}
    prior_groups = {r["group"] for r in historical}
    text_seen = {sm.norm(r["text"]) for r in historical}
    groups = set()
    for row in rows:
        if set(row) != {"id", "group", "text", "spans"}:
            raise ValueError("Invalid challenge row schema")
        doc_id, group, text = row["id"], row["group"], row["text"]
        if not doc_id.startswith("challenge-dec26-") or not group.startswith("challenge-dec26-"):
            raise ValueError("Invalid challenge provenance identifier")
        normalized = sm.norm(text)
        if doc_id in prior_ids or group in prior_groups or normalized in text_seen:
            raise ValueError("Exact ID/group/normalized-text overlap")
        prior_ids.add(doc_id)
        groups.add(group)
        text_seen.add(normalized)
        if len(" ".join(text.split())) < 50:
            raise ValueError("TXT comparator requires at least 50 normalized characters")
        if not isinstance(row["spans"], list) or any(
            not isinstance(pair,list) or len(pair)!=2 or any(type(n) is not int for n in pair)
            for pair in row["spans"]
        ):
            raise ValueError("Invalid offset pair")
        sm.label_tags(row, sm.tokens(text))
    if len(rows) != 30 or len(groups) != 10 or sum(len(r["spans"]) for r in rows) != 57 or sum(not r["spans"] for r in rows) != 3:
        raise ValueError("Frozen challenge structure mismatch")
    return rows


def verify_prior_model(historical, model, reference):
    # Recreate only the previously selected 8-epoch model, never reselect on challenge.
    if model["epochs"] != reference["selected_epochs"] or model["epochs"] != 8 or model["seed"] != 17:
        raise ValueError("Previously selected model configuration mismatch")
    if model["training_sha256"] != sm.training_hash(historical):
        raise ValueError("Training fingerprint mismatch")
    exact, named = Counter(), Counter()
    for row in historical:
        if row["split"] != "test":
            continue
        pred = sm.predict(row["text"], model)
        sm.score(set(map(tuple,row["spans"])),set(map(tuple,pred)),exact)
        sm.score(sm.names(row["text"],row["spans"]),sm.names(row["text"],pred),named)
    if sm.metrics(exact) != reference["results"]["learned_exact_spans"] or sm.metrics(named) != reference["results"]["learned_names"]:
        raise ValueError("Prior learned benchmark mismatch before challenge evaluation")


def evaluate(rows, historical, model, baseline):
    if not isinstance(baseline,list) or len(baseline)!=len(rows) or any(
        not isinstance(row,list) or len(row)>20 or any(type(x) is not str or not x.strip() for x in row)
        for row in baseline
    ):
        raise ValueError("Invalid existing-rules TXT output")
    totals = {key: Counter() for key in SYSTEMS}
    group_counts = defaultdict(lambda:{key:Counter() for key in SYSTEMS})
    group_docs, group_gold_spans = Counter(), Counter()
    by_label = {key: defaultdict(Counter) for key in SYSTEMS[1:]}
    vocabulary = {key: {part: Counter() for part in ("seen", "unseen")} for key in SYSTEMS[1:]}
    seen = set().union(*(sm.names(r["text"],r["spans"]) for r in historical if r["split"]=="train"))
    errors = []
    negative = Counter()
    for row, rules in zip(rows,baseline):
        text, group = row["text"],row["group"]
        gold = set(map(tuple,row["spans"]))
        pred = set(map(tuple,sm.predict(text,model)))
        gold_names, pred_names = sm.names(text,gold),sm.names(text,pred)
        rule_names = {sm.norm(value) for value in rules}
        pairs = {
            SYSTEMS[0]:(gold,pred),
            SYSTEMS[1]:(gold_names,pred_names),
            SYSTEMS[2]:(gold_names,rule_names),
        }
        group_docs[group]+=1
        group_gold_spans[group]+=len(gold)
        for key,(target,found) in pairs.items():
            sm.score(target,found,totals[key])
            sm.score(target,found,group_counts[group][key])
            if key != SYSTEMS[0]:
                for label in target | found:
                    sm.score(target & {label},found & {label},by_label[key][label])
                sm.score(target & seen,found & seen,vocabulary[key]["seen"])
                sm.score(target - seen,found - seen,vocabulary[key]["unseen"])
            if not gold:
                negative["documents"] += 0
                negative[key+"_with_false_positive"] += bool(found)
        if not gold:
            negative["documents"] += 1
        def excerpt(spans):
            return [{"span":[a,b],"surface":text[a:b]} for a,b in sorted(spans)]
        errors.append({
            "id":row["id"],
            "learned_exact_false_positives":excerpt(pred-gold),
            "learned_exact_false_negatives":excerpt(gold-pred),
            "learned_name_false_positives":sorted(pred_names-gold_names),
            "learned_name_false_negatives":sorted(gold_names-pred_names),
            "rules_name_false_positives":sorted(rule_names-gold_names),
            "rules_name_false_negatives":sorted(gold_names-rule_names),
        })
    labels = sorted(set().union(*(set(counters) for counters in by_label.values())))
    model_digest = hashlib.sha256(json.dumps(model,ensure_ascii=False,sort_keys=True).encode()).hexdigest()
    return {
        "kind":"single-annotator independently authored synthetic challenge only",
        "base_commit":BASE_COMMIT,
        "frozen_challenge_sha256":FROZEN_SHA256,
        "documents":len(rows),"groups":len(group_docs),"gold_exact_spans":sum(group_gold_spans.values()),
        "model":{"epochs":model["epochs"],"seed":model["seed"],"training_sha256":model["training_sha256"],"canonical_model_sha256":model_digest},
        "pinned_git_blobs":PINNED_BLOBS,
        "aggregate":{key:sm.metrics(counts) for key,counts in totals.items()},
        "by_group":{group:{"documents":group_docs[group],"gold_exact_spans":group_gold_spans[group],
            **{key:sm.metrics(counts) for key,counts in group_counts[group].items()}}
            for group in sorted(group_counts)},
        "by_normalized_surface_name":{key:{label:sm.metrics(counters[label]) for label in labels}
            for key,counters in by_label.items()},
        "by_prior_training_vocabulary":{key:{part:sm.metrics(counts) for part,counts in partitions.items()}
            for key,partitions in vocabulary.items()},
        "negative_documents":dict(negative),
        "synthetic_error_details":errors,
        "production_release_authorized":False,
        "limitations":"Single annotator; no reviewer adjudication, real resumes, population accuracy, document-layout/OCR or production validation. Purposefully adversarial short TXT snippets, not representative. Exact learned spans; both systems compared on per-document normalized surface names only; no alias merging or rules offsets. No tuning or training on challenge.",
    }


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output",type=Path,help="Write a new explicitly named output file; defaults to stdout")
    args=parser.parse_args()
    verify_inputs()
    historical=sm.read_dataset(HERE/"synthetic.json")
    rows=challenge_rows((HERE/"challenge-holdout-dec26.json").read_bytes(),historical)
    model=sm.train(historical,epochs=8,seed=17)
    verify_prior_model(historical,model,json.loads((HERE/"synthetic-evaluation.json").read_text(encoding="utf-8")))
    rule_results=sm.run_baseline([r["text"] for r in rows])
    report=evaluate(rows,historical,model,rule_results)
    encoded=json.dumps(report,ensure_ascii=False,sort_keys=True,separators=(",",":"))+"\n"
    if args.output:
        with args.output.open("x",encoding="utf-8") as stream:
            stream.write(encoded)
    else:
        print(encoded,end="")


if __name__=="__main__":
    main()
