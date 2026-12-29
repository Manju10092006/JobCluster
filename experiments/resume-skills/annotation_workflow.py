"""Prepare and assemble private human-review packets, without model inference."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import frozen_holdout as fh
import skill_model as sm

LIMIT_ROWS = 500


def canonical(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True,
                       separators=(",", ":")) + "\n").encode("utf-8")


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def check_rows(rows):
    if not isinstance(rows, list) or not 1 <= len(rows) <= LIMIT_ROWS:
        raise ValueError("Invalid document count")
    ids, normalized = set(), set()
    for row in rows:
        if set(row) != {"id", "group", "author_id", "source_id", "text"}:
            raise ValueError("Invalid private document schema")
        for field in ("id", "group", "author_id", "source_id"):
            fh.identifier(row[field])
        sm.tokens(row["text"])
        norm = sm.norm(row["text"])
        if row["id"] in ids or norm in normalized:
            raise ValueError("Duplicate private document")
        ids.add(row["id"])
        normalized.add(norm)


def reviewer_packet(rows):
    check_rows(rows)
    return [{"id": row["id"], "text": row["text"]} for row in rows]


def validate_packet(rows, packet):
    if packet != reviewer_packet(rows):
        raise ValueError("Packet mismatch with private source")


def blank(packet, packet_sha, reviewer):
    fh.identifier(reviewer)
    return {"reviewer": reviewer, "packet_sha256": packet_sha,
            "rows": [{"id": row["id"], "spans": None} for row in packet]}


def review_rows(review, packet, packet_sha):
    if set(review) != {"reviewer", "packet_sha256", "rows"} or review["packet_sha256"] != packet_sha:
        raise ValueError("Reviewer packet seal mismatch")
    fh.identifier(review["reviewer"])
    return annotation_rows(review["rows"], packet)


def annotation_rows(rows, packet):
    if not isinstance(rows, list) or len(rows) != len(packet):
        raise ValueError("Incomplete annotations")
    by_id = {}
    for row in rows:
        if set(row) != {"id", "spans"} or row["id"] in by_id:
            raise ValueError("Duplicate or invalid annotation row")
        by_id[row["id"]] = row["spans"]
    if set(by_id) != {row["id"] for row in packet}:
        raise ValueError("Annotation document identity mismatch")
    for row in packet:
        # Null means unreviewed; [] is an actual negative judgment.
        fh.spans(row["text"], by_id[row["id"]])
    return by_id


def assemble(source, packet, packet_sha, a, a_sha, b, b_sha, gold):
    validate_packet(source, packet)
    ar, br = review_rows(a, packet, packet_sha), review_rows(b, packet, packet_sha)
    if (set(gold) != {"reviewer", "packet_sha256", "review_a_sha256", "review_b_sha256", "rows", "decisions"}
            or gold["packet_sha256"] != packet_sha
            or gold["review_a_sha256"] != a_sha or gold["review_b_sha256"] != b_sha):
        raise ValueError("Adjudication seal mismatch")
    reviewers = {fh.identifier(x["reviewer"]) for x in (a, b, gold)}
    if len(reviewers) != 3 or reviewers & {row["author_id"] for row in source}:
        raise ValueError("Distinct independent role declarations required")
    gr = annotation_rows(gold["rows"], packet)
    changed = {row["id"] for row in packet if not ar[row["id"]] == br[row["id"]] == gr[row["id"]]}
    decisions = gold["decisions"]
    if not isinstance(decisions, dict) or set(decisions) != changed:
        raise ValueError("Document-level adjudication reason codes required")
    allowed = {"boundary", "ambiguous_context", "unsupported_claim", "missed_evidence", "mixed"}
    if any(reason not in allowed for reason in decisions.values()):
        raise ValueError("Unknown adjudication reason")
    if not any(gr.values()):
        raise ValueError("No adjudicated positive evidence")
    return [dict(row, reviewer_a=a["reviewer"], reviewer_b=b["reviewer"],
                 adjudicator=gold["reviewer"], reviewer_a_spans=ar[row["id"]],
                 reviewer_b_spans=br[row["id"]], spans=gr[row["id"]]) for row in source]


def write_new(path, value):
    raw = canonical(value)
    if len(raw) > fh.LIMIT:
        raise ValueError("Output exceeds offline size limit")
    # Never overwrite existing artifacts. Parent directory must already be
    # private; platform ACLs and retention are external responsibilities.
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as stream:
        stream.write(raw)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="mode", required=True)
    p = sub.add_parser("packet")
    p.add_argument("--source", required=True)
    p.add_argument("--output", required=True)
    p = sub.add_parser("blank")
    for field in ("packet", "reviewer", "output"):
        p.add_argument("--" + field, required=True)
    p = sub.add_parser("assemble")
    for field in ("source", "packet", "review-a", "review-b", "gold", "output"):
        p.add_argument("--" + field, required=True)
    args = parser.parse_args(argv)
    try:
        if args.mode == "packet":
            source, _ = fh.load(args.source)
            value = reviewer_packet(source)
        elif args.mode == "blank":
            packet, seal = fh.load(args.packet)
            # Validate a role-specific packet's exact minimal schema.
            if not isinstance(packet, list) or not 1 <= len(packet) <= LIMIT_ROWS:
                raise ValueError("Invalid packet count")
            ids = set()
            for row in packet:
                if set(row) != {"id", "text"} or fh.identifier(row["id"]) in ids:
                    raise ValueError("Invalid reviewer packet")
                ids.add(row["id"])
                sm.tokens(row["text"])
            value = blank(packet, seal, args.reviewer)
        else:
            source, _ = fh.load(args.source)
            packet, seal = fh.load(args.packet)
            a, a_sha = fh.load(args.review_a)
            b, b_sha = fh.load(args.review_b)
            gold, _ = fh.load(args.gold)
            value = assemble(source, packet, seal, a, a_sha, b, b_sha, gold)
        write_new(args.output, value)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, UnicodeError):
        print("Annotation preparation failed; inspect the private inputs and output locally.", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
