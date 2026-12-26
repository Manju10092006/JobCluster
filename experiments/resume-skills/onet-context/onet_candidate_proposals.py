"""Offline candidate-proposal experiment. This is not an owned-skill extractor."""
import argparse
import hashlib
import json
from pathlib import Path
import re
from collections import Counter
import skill_model as token
import context_skill_model as structured

PINNED_VOCAB = "8e520ed92a45e3327b1f566cc765f290b1fdcd854ec7062b0e825e299494c774"
SOURCE_PINS = {
    "skill_model.py":"9be77c47c6e8bd1a7be34740a199fb75b2b8abf7bf51b60acd2ef5dc05eaa94e",
    "context_skill_model.py":"e8a9774531aadbffc4cad1de16568c11ca3ee78537c75fee560efddf2e4569fd",
    "synthetic.json":"312c6fdb9e0ec4d2c9945ec83eab971799bbfe8ed1a9552fc5a1ea89b69c2d53",
    "context_examples.json":"550bc8463032fa2b2477be56c6f07d5fcaf25ef74c0ee67daf14a5df40e50ca0",
}
PINNED_TOKEN = "fbc814123bbc3e66e26a1a109f536e5b7e03db368965a35e7162f2552d2a0571"
# Explicit generic cues. Never treat as proof of ownership; even an allowed
# candidate requires separately evaluated contextual inference.
POSITIVE = re.compile(r"\b(?:used|built|implemented|developed|configured|maintained|deployed|trained|migrated|administered|operated|installed|repaired|created|integrated|managed|designed|wrote|worked with)\b",re.I)
BLOCK = re.compile(r"\b(?:not|never|no|without|yet|will|hope|plan|want|future|upcoming|learn|desired|preferred|required|vacancy|recruiter|job posting|position description|teammate|partner|architect|speaker|professor|mentioned|demonstrated|brochure|copied)\b",re.I)
SKILLS_HEADING = re.compile(r"^(?:technical skills|technical toolkit|skills|technologies|tools|stack)\s*:?$",re.I)
SECTION = re.compile(r"^[\w -]{2,40}:\s*$")
CLAUSE = re.compile(r"[,;.!?](?=\s)|\n")
# Do not split a comma-separated skill list: context is the *whole line*,
# split only on explicit multi-clause separators. Period within Node.js is not a separator.
BOUNDARY = re.compile(r";|(?<!\w)\.(?=\s)|[!?](?=\s)|\n|\b(?:but|while|whereas)\b",re.I)

def sha(raw):
    return hashlib.sha256(raw).hexdigest()

def read_pinned(path, expected):
    with Path(path).open("rb") as f:
        raw=f.read(20_000_001)
    if len(raw)>20_000_000 or sha(raw)!=expected:
        raise ValueError("sealed source does not match")
    return raw

def alias_patterns(vocabulary):
    if vocabulary.get("schema_version")!=1 or vocabulary.get("release")!="31.1":
        raise ValueError("unexpected vocabulary")
    entries=vocabulary["entries"]
    if not isinstance(entries,list) or not 0<len(entries)<=24:
        raise ValueError("unexpected entry count")
    alias={}
    for item in entries:
        label=item["candidate_label"]
        for term in (item["source_term"],label):
            if not isinstance(term,str) or not term or len(term)>150:
                raise ValueError("invalid alias")
            key=term.casefold()
            prior=alias.setdefault(key,label)
            if prior!=label: raise ValueError("alias collision")
    return [(re.compile(r"(?<![\w.])"+re.escape(key)+r"(?![\w]|\.[\w])",re.I),label)
            for key,label in sorted(alias.items(),key=lambda x:(-len(x[0]),x[0]))]

def proposals(text, patterns):
    token.tokens(text) # enforce existing text bound
    seen=[]
    for rule,label in patterns:
        for m in rule.finditer(text):
            if any(m.start()<end and start<m.end() for start,end,_ in seen):
                continue
            seen.append((m.start(),m.end(),label))
    return sorted(seen)

def proposal_context(text, start, end):
    # Current line and local clause; last explicit heading only, not global text.
    line_start=text.rfind("\n",0,start)+1
    line_end=text.find("\n",end)
    if line_end<0: line_end=len(text)
    heading=""
    for line in text[:line_start].splitlines():
        if SKILLS_HEADING.fullmatch(line.strip()) or SECTION.fullmatch(line.strip()):
            heading=line.strip()
    line=text[line_start:line_end]
    left=start-line_start; right=end-line_start
    previous=[m.end() for m in BOUNDARY.finditer(line) if m.end()<=left]
    following=[m.start() for m in BOUNDARY.finditer(line) if m.start()>=right]
    clause=line[max(previous,default=0):min(following,default=len(line))]
    if BLOCK.search(clause): return "uncertain_or_nonowner"
    if POSITIVE.search(clause) or SKILLS_HEADING.fullmatch(heading):
        return "context_candidate"
    return "uncertain_or_nonowner"

def candidate_set(text,patterns,filtered=False):
    return {(s,e) for s,e,_ in proposals(text,patterns)
            if not filtered or proposal_context(text,s,e)=="context_candidate"}

def fixture_rows(path):
    with Path(path).open("rb") as f: raw=f.read(128_001)
    if len(raw)>128_000: raise ValueError("fixture limit")
    rows=json.loads(raw)
    if not isinstance(rows,list) or not 0<len(rows)<=100:
        raise ValueError("fixture count")
    ids=set(); normalized=set()
    for row in rows:
        if set(row)!={"id","group","text","spans"} or row["id"] in ids or token.norm(row["text"]) in normalized:
            raise ValueError("fixture schema")
        ids.add(row["id"]); normalized.add(token.norm(row["text"]))
        token.label_tags(row,token.tokens(row["text"]))
    return rows,sha(raw)

def evaluate(rows, model, patterns, training):
    train_text={token.norm(r["text"]) for r in training}
    train_groups={r["group"] for r in training}
    train_names=set().union(*(token.names(r["text"],r["spans"]) for r in training))
    totals={k:Counter() for k in ("final_model","all_lexicon_candidates","context_candidates","coverage_union_not_output")}
    groups={}
    extra=Counter()
    neg=Counter()
    for row in rows:
        text=row["text"]
        if token.norm(text) in train_text or row["group"] in train_groups:
            raise ValueError("exact training duplicate or group overlap")
        gold=set(map(tuple,row["spans"]))
        baseline=set(map(tuple,token.predict(text,model)))
        raw=candidate_set(text,patterns)
        gated=candidate_set(text,patterns,True)
        systems={"final_model":baseline,"all_lexicon_candidates":raw,"context_candidates":gated,
                 "coverage_union_not_output":baseline|gated}
        group=groups.setdefault(row["group"],{k:Counter() for k in totals})
        for key,found in systems.items():
            token.score(gold,found,totals[key])
            token.score(gold,found,group[key])
            if not gold and found: neg[key]+=1
        unseen={sp for sp in gold if token.norm(text[sp[0]:sp[1]]) not in train_names}
        extra.update(gold_not_seen_in_training=len(unseen),
                     new_true_candidates=len((gated-baseline)&gold),
                     new_false_candidates=len((gated-baseline)-gold),
                     new_true_unseen_candidates=len((gated-baseline)&unseen),
                     gold_covered_by_lexicon=len(raw&gold),
                     gold_covered_by_context=len(gated&gold))
    # Candidate comparison uses exact retrieval coverage and count of spurious
    # proposals, NOT final entity precision or a recommendation to union outputs.
    def report(key,c):
        if key=="final_model": return token.metrics(c)
        return {"gold_exact_hits":c["tp"],"spurious_candidates":c["fp"],
                "gold_missed":c["fn"],"candidate_recall":round(c["tp"]/(c["tp"]+c["fn"]),4) if c["tp"]+c["fn"] else None}
    return {"scope":"authored fictional fixture; not independently annotated and not real resume validation",
            "documents":len(rows),"groups":len(groups),
            "totals":{k:report(k,v) for k,v in totals.items()},
            "by_group":{g:{k:report(k,v) for k,v in c.items()} for g,c in groups.items()},
            "negative_docs_with_any_output":dict(neg),"additional_proposal_counts":dict(extra)}

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pr13-dir",required=True,type=Path)
    parser.add_argument("--vocab",required=True,type=Path)
    parser.add_argument("--fixture",required=True,type=Path)
    args=parser.parse_args()
    source={name:read_pinned(args.pr13_dir/name,pin) for name,pin in SOURCE_PINS.items()}
    # Verify imported implementations too; no arbitrary replacement module.
    if sha(Path(token.__file__).read_bytes())!=SOURCE_PINS["skill_model.py"] or sha(Path(structured.__file__).read_bytes())!=SOURCE_PINS["context_skill_model.py"]:
        raise ValueError("imported source mismatch")
    old=json.loads(source["synthetic.json"]); new=json.loads(source["context_examples.json"])
    old_train,_,new_train,_=structured.prepare(old,new)
    training=old_train+new_train
    model=token.train(training,epochs=8,seed=17)
    if structured.digest(model)!=PINNED_TOKEN:
        raise ValueError("artifact digest mismatch")
    vocabulary=json.loads(read_pinned(args.vocab,PINNED_VOCAB))
    rows,fixture_sha=fixture_rows(args.fixture)
    result=evaluate(rows,model,alias_patterns(vocabulary),training)
    result.update(fixture_sha256=fixture_sha,model_sha256=PINNED_TOKEN,vocabulary_sha256=PINNED_VOCAB)
    print(json.dumps(result,sort_keys=True,indent=2))
if __name__=="__main__":
    main()
