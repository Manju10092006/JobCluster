"""Build a review-only technical candidate vocabulary from O*NET 31.1.
Exact source and data license in accompanying provenance; no resume claims.
"""
import csv
import hashlib
import io
import re
import json
import sys
from collections import Counter
from pathlib import Path

SOURCE_URL = "https://www.onetcenter.org/dl_files/database/db_31_1_csv/software_skills.csv"
SOURCE_SHA256 = "74d3f02019cac94044b066a70c04acad15e051d8921516d78f63f5c4124d393a"
SOURCE_BYTES = 3554236
SOURCE_ROWS = 31821
HEADER = ("O*NET-SOC Code", "Title", "Workplace Example", "Element ID", "Element Name", "Hot Technology", "In Demand")
MAX_BYTES = 8_000_000
# Exact published workplace examples, selected for unambiguous technical naming.
# Canonical spelling is authored locally (not additional ONET source fields).
CURATED = {
    "Ansible software": "Ansible",
    "Apache Airflow": "Apache Airflow",
    "Apache Kafka": "Apache Kafka",
    "Apache Spark": "Apache Spark",
    "Docker": "Docker",
    "Elasticsearch": "Elasticsearch",
    "GitHub": "GitHub",
    "GitLab": "GitLab",
    "Jenkins CI": "Jenkins",
    "Kubernetes": "Kubernetes",
    "MongoDB": "MongoDB",
    "MySQL": "MySQL",
    "Node.js": "Node.js",
    "PostgreSQL": "PostgreSQL",
    "PyTorch": "PyTorch",
    "RabbitMQ": "RabbitMQ",
    "Redis": "Redis",
    "SQLite": "SQLite",
    "Scikit-learn": "scikit-learn",
    "TensorFlow": "TensorFlow",
    "TypeScript": "TypeScript",
    "JavaScript": "JavaScript",
    "Kali Linux": "Kali Linux",
    "Red Hat Enterprise Linux": "Red Hat Enterprise Linux",
}
ATTRIBUTION = ("Contains modified information from the O*NET 31.1 Database by the "
               "U.S. Department of Labor, Employment and Training Administration "
               "(USDOL/ETA), CC BY 4.0. O*NET® is a trademark of USDOL/ETA. "
               "JobCluster curated the workplace-example terms and adapted spellings; "
               "USDOL/ETA has not approved, endorsed or tested the modifications.")
LICENSE_URL = "https://creativecommons.org/licenses/by/4.0/"

def parse_csv(data, expected_rows):
    """Validate a bounded exact schema, not a downloaded executable or user data."""
    if not isinstance(data, bytes) or not data or len(data) > MAX_BYTES:
        raise ValueError("source byte limit")
    stream = io.StringIO(data.decode("utf-8-sig"), newline="")
    reader = csv.reader(stream, strict=True)
    if tuple(next(reader, ())) != HEADER:
        raise ValueError("unexpected header")
    terms = Counter()
    n = 0
    for row in reader:
        n += 1
        if n > expected_rows:
            raise ValueError("unexpected row count")
        if (len(row) != 7 or not all(row)
                or not re.fullmatch(r"[0-9]{2}-[0-9]{4}\.[0-9]{2}", row[0])
                or any(len(field) > 150 for field in row[1:5])
                or any(ord(ch) < 32 for field in row for ch in field)
                or row[5] not in ("Y", "N") or row[6] not in ("Y", "N")):
            raise ValueError("malformed source row")
        terms[row[2]] += 1
    if n != expected_rows:
        raise ValueError("unexpected row count")
    return terms

def select_candidates(terms, selection=CURATED):
    """Mapping is deliberately exact: no fuzzy alias or possession inference."""
    out=[]
    seen=set()
    for source, canonical in sorted(selection.items()):
        if source not in terms or not terms[source]:
            raise ValueError("curated source term absent")
        key=canonical.casefold()
        if key in seen:
            raise ValueError("duplicate candidate label")
        seen.add(key)
        out.append({"source_term":source,"candidate_label":canonical,
                    "source_occurrence_count":terms[source]})
    return out

def build(data):
    if len(data) != SOURCE_BYTES or hashlib.sha256(data).hexdigest() != SOURCE_SHA256:
        raise ValueError("unexpected source bytes or digest")
    terms = parse_csv(data, SOURCE_ROWS)
    entries = select_candidates(terms)
    return {"schema_version":1,"release":"31.1","source_url":SOURCE_URL,
            "source_sha256":SOURCE_SHA256,"source_bytes":SOURCE_BYTES,
            "source_rows":SOURCE_ROWS,"distinct_workplace_examples":len(terms),
            "license":"CC BY 4.0","license_url":LICENSE_URL,"attribution":ATTRIBUTION,
            "use":"candidate vocabulary only; not resume possession, model or evaluation",
            "entries":entries}

def main(argv=None):
    args=sys.argv[1:] if argv is None else argv
    if len(args)!=1:
        raise SystemExit("usage: onet_vocabulary.py PATH_TO_PINNED_CSV")
    with Path(args[0]).open("rb") as stream:
        data=stream.read(MAX_BYTES+1)
    print(json.dumps(build(data), ensure_ascii=False, indent=2))

if __name__ == "__main__":
    main()
