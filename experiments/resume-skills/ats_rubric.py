"""Offline ATS text/readability and explicit job-skill evidence experiment.

This is a local, uncalibrated research adapter; it is not a production
analyzer and does not estimate proficiency or hiring probability.
"""
import argparse
from bisect import bisect_right
import json
from pathlib import Path
import re
import sys

from skill_model import MAX_TEXT, predict

VERSION = "jobcluster-offline-rubric-v1"
MAX_INPUT = 650_000
MAX_MODEL = 8_000_000
MAX_SPANS = 200
MAX_EVIDENCE = 10
SOURCES = {"native_lines", "native_flattened", "ocr", "unavailable"}

# Narrow, original software-skill review vocabulary, not an occupational ontology.
ALIASES = {
    "python": ("python",),
    "javascript": ("javascript",),
    "typescript": ("typescript",),
    "java": ("java",),
    "cpp": ("c++",),
    "csharp": ("c#",),
    "sql": ("sql",),
    "postgresql": ("postgresql", "postgres"),
    "mysql": ("mysql",),
    "mongodb": ("mongodb",),
    "redis": ("redis",),
    "elasticsearch": ("elasticsearch", "elastic search"),
    "docker": ("docker",),
    "kubernetes": ("kubernetes", "k8s"),
    "rabbitmq": ("rabbitmq",),
    "apache_kafka": ("apache kafka", "kafka"),
    "nodejs": ("node.js", "nodejs", "node js"),
    "react": ("react", "react.js", "reactjs"),
    "react_native": ("react native",),
    "fastapi": ("fastapi",),
    "django": ("django",),
    "spring_boot": ("spring boot", "springboot"),
    "github_actions": ("github actions",),
    "terraform": ("terraform",),
    "pytorch": ("pytorch",),
    "tensorflow": ("tensorflow",),
    "scikit_learn": ("scikit-learn",),
    "machine_learning": ("machine learning",),
    "natural_language_processing": ("natural language processing", "nlp"),
}
ALIAS_IDS = {
    alias: canonical for canonical, aliases in ALIASES.items() for alias in aliases
}
# Longer phrases take precedence (React Native must not credit both skills).
PATTERN = re.compile(
    r"(?<![\w+#])(?ai:" +
    "|".join(re.escape(alias).replace(r"\ ", r"[ \t]+")
             for alias in sorted(ALIAS_IDS, key=lambda item: (-len(item), item))) +
    r")(?![\w+#])"
)
NONSPACE = re.compile(r"\S+")
LINK_MARKERS = ("http://", "https://", "www.", "github.com/", "gitlab.com/", "linkedin.com/")
HEADINGS = {
    "skills": ("skills", "technical skills", "technologies", "tech stack", "toolbox"),
    "experience": ("experience", "work experience", "professional experience",
                   "employment", "work history", "internships"),
    "projects": ("projects", "personal projects", "academic projects", "portfolio"),
    "education": ("education", "qualifications", "academic background"),
    "certifications": ("certifications", "certificates", "training"),
    "summary": ("summary", "profile", "objective", "professional summary", "about me"),
    "other": ("job description", "requirements", "references", "interests", "languages",
              "awards", "publications", "volunteering", "contact", "hobbies")
}
HEAD_IDS = {name: section for section, names in HEADINGS.items() for name in names}
HEADER = re.compile(
    r"^[ \t]*(?P<name>(?ai:" +
    "|".join(re.escape(name) for name in sorted(HEAD_IDS, key=lambda item: (-len(item), item))) +
    r"))[ \t]*(?::[ \t]*(?P<body>.*))?[ \t]*$"
)
NEGATED = re.compile(
    r"\b(?:no|not|never|without|lack(?:ing|s)?|unfamiliar|learning|interested|"
    r"aspir(?:e|ing)|seeking|want(?:s|ed)? to learn|plan(?:s|ning)? to learn|"
    r"not yet|beginner|exposure)\b|n['’]t\b", re.I
)
GOOD_SECTIONS = {"skills", "experience", "projects"}
# A lower-case verb such as "react to changes" is not framework evidence.
CONTEXT_SENSITIVE = {"react", "java", "python", "django", "apache_kafka"}


def validate_payload(payload):
    if not isinstance(payload, dict):
        raise ValueError("Expected one JSON object")
    if set(payload) - {"resume_text", "extraction", "job_description", "required_skills"}:
        raise ValueError("Unexpected input field")
    if "resume_text" not in payload or "extraction" not in payload:
        raise ValueError("resume_text and extraction are required")
    text, source = payload["resume_text"], payload["extraction"]
    if not isinstance(source, str) or source not in SOURCES:
        raise ValueError("Unknown extraction status")
    if text is not None and (not isinstance(text, str) or len(text) > MAX_TEXT):
        raise ValueError("resume_text must be null or bounded text")
    if text is None and source != "unavailable":
        raise ValueError("Null text requires unavailable extraction")
    if source == "unavailable" and text not in (None, ""):
        raise ValueError("Unavailable extraction must not supply text")
    jd = payload.get("job_description")
    if jd is not None and (not isinstance(jd, str) or len(jd) > MAX_TEXT):
        raise ValueError("job_description must be null or bounded text")
    selected = payload.get("required_skills", [])
    if not isinstance(selected, list) or any(
        not isinstance(item, str) or item not in ALIASES for item in selected
    ):
        raise ValueError("required_skills must contain supported canonical IDs")
    if len(selected) != len(set(selected)):
        raise ValueError("required_skills must be unique")
    if selected and not (jd and jd.strip()):
        raise ValueError("Selected requirements need a job description")
    return text or "", source, jd or "", sorted(selected)


def clean_enough(text):
    """Conservative gate, not a parser confidence estimator."""
    return (
        len(text.strip()) >= 50
        and sum(char.isalpha() for char in text) >= 20
        and not any(
            char == "\ufffd" or (ord(char) < 32 and char not in "\n\r\t")
            or 0x7F <= ord(char) <= 0x9F or 0xD800 <= ord(char) <= 0xDFFF
            for char in text
        )
    )


def structure(text):
    """Track original offsets and inspect section headers at line boundaries."""
    lines, offsets, nonempty_sections = [], [], set()
    section = None
    offset = 0
    for raw in text.splitlines(keepends=True):
        line = raw.rstrip("\r\n")
        heading = HEADER.fullmatch(line)
        if heading:
            section = HEAD_IDS[heading.group("name").lower()]
            body = heading.group("body") or ""
            if body.strip():
                nonempty_sections.add(section)
        elif section and line.strip():
            nonempty_sections.add(section)
        offsets.append(offset)
        lines.append((line, section))
        offset += len(raw)
    return lines, offsets, nonempty_sections


def readability(text, source, lines, nonempty_sections):
    reason = None
    if source != "native_lines":
        reason = "native_line_preserving_extraction_required"
    elif not clean_enough(text):
        reason = "insufficient_or_damaged_text"
    if reason:
        return {"status": "unavailable", "score": None, "reason": reason, "checks": []}
    # Original, deliberately simple weighted diagnostic; none of these are
    # empirical estimates of a third-party ATS's behavior.
    checks = [
        {"id": "sufficient_clean_extracted_text", "points": 40, "maximum": 40},
        {"id": "multiple_nonempty_lines",
         "points": 30 if sum(bool(line.strip()) for line, _ in lines) >= 2 else 0,
         "maximum": 30},
        {"id": "recognized_header_with_content",
         "points": 30 if nonempty_sections - {"other"} else 0, "maximum": 30},
    ]
    return {"status": "observed_text_only", "score": sum(c["points"] for c in checks),
            "reason": None, "checks": checks}


def lexical_mentions(text):
    # URL/email hits are treated as ambiguous rather than evidence.
    links = []
    # Inspect each whitespace-delimited token exactly once; avoid greedy
    # email regex retries across long punctuation-heavy strings.
    for token in NONSPACE.finditer(text):
        lower = token.group().lower()
        if "@" in lower or any(marker in lower for marker in LINK_MARKERS):
            links.append(token.span())
    link_offsets = [a for a, _ in links]
    matches = []
    for match in PATTERN.finditer(text):
        start, end = match.span()
        j = bisect_right(link_offsets, start) - 1
        in_link = (j >= 0 and links[j][1] > start) or (
            j + 1 < len(links) and links[j + 1][0] < end
        )
        skill = ALIAS_IDS[" ".join(match.group().lower().split())]
        matches.append((skill, start, end, in_link))
    return matches


def report(text, source, jd, selected, model):
    lines, offsets, sections = structure(text)
    format_result = readability(text, source, lines, sections)
    jd_hits = [(skill, start, end) for skill, start, end, link in lexical_mentions(jd)
               if not link]
    candidates = sorted({skill for skill, _, _ in jd_hits})
    if set(selected) - set(candidates):
        raise ValueError("Selected skills must be mentioned in the supplied job description")
    result = {
        "version": VERSION,
        "offset_unit": "unicode_code_points_half_open",
        "readability": format_result,
        "learned_candidates": {"status": "unavailable", "total": 0, "spans": [],
                               "truncated": False},
        "job_match": {"status": "unavailable", "score": None,
                      "reviewable_job_skill_ids": candidates, "requirements": []},
    }
    job = result["job_match"]
    if not jd.strip():
        job["status"] = "job_description_required"
    elif not selected:
        job["status"] = "explicit_requirement_selection_required"
    if format_result["status"] != "observed_text_only":
        if selected:
            job["status"] = "resume_text_unavailable"
        return result

    # Use the actual locally trained sequence model, not an LLM or API.
    # Learned spans are hypotheses and can be false positives. Raw text is
    # never copied into the report, including unrecognized predicted spans.
    learned = {tuple(span) for span in predict(text, model)}
    ordered_spans = sorted(learned)
    hits = lexical_mentions(text)
    aliases_by_span = {(a, b): label for label, a, b, link in hits if not link}
    result["learned_candidates"] = {
        "status": "experimental_predictions",
        "total": len(ordered_spans),
        "spans": [{"start": a, "end": b, "canonical_skill": aliases_by_span.get((a, b))}
                  for a, b in ordered_spans[:MAX_SPANS]],
        "truncated": len(ordered_spans) > MAX_SPANS,
    }
    if not selected:
        return result

    for skill in selected:
        matches = []
        for label, start, end, link in hits:
            if label != skill:
                continue
            n = bisect_right(offsets, start) - 1
            line, section = lines[n]
            reason = None
            if link:
                reason = "link_or_contact_context"
            elif section not in GOOD_SECTIONS:
                reason = "section_context_unconfirmed"
            elif NEGATED.search(line):
                reason = "negated_or_learning_context"
            elif skill in CONTEXT_SENSITIVE and section != "skills":
                reason = "ambiguous_term_outside_skills_section"
            elif (start, end) not in learned:
                reason = "learned_span_not_corroborated"
            matches.append({"start": start, "end": end,
                            "status": "review" if reason else "corroborated_mention",
                            "reason": reason})
        # Any ambiguous occurrence blocks a numeric score. This intentionally
        # sacrifices coverage; no attempt is made to disambiguate proficiency.
        status = ("not_detected" if not matches else
                  "review" if any(item["status"] == "review" for item in matches)
                  else "corroborated_mention")
        job["requirements"].append({
            "skill": skill, "status": status, "mention_count": len(matches),
            "evidence": matches[:MAX_EVIDENCE],
            "evidence_truncated": len(matches) > MAX_EVIDENCE,
        })
    if any(req["status"] == "review" for req in job["requirements"]):
        job["status"] = "ambiguous_evidence_needs_review"
    else:
        job["status"] = "selected_skill_mention_coverage"
        count = sum(req["status"] == "corroborated_mention" for req in job["requirements"])
        job["score"] = round(100 * count / len(selected), 1)
    return result


def analyze(payload, model):
    return report(*validate_payload(payload), model)


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON key")
        result[key] = value
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True, type=Path,
                        help="Trusted local skill_model.py training output")
    args = parser.parse_args()
    try:
        raw = sys.stdin.read(MAX_INPUT + 1)
        if len(raw) > MAX_INPUT:
            raise ValueError("Input too large")
        with args.model.open(encoding="utf-8") as stream:
            model_raw = stream.read(MAX_MODEL + 1)
        if len(model_raw) > MAX_MODEL:
            raise ValueError("Model too large")
        payload = json.loads(raw, object_pairs_hook=unique_object)
        model = json.loads(model_raw, object_pairs_hook=unique_object)
        print(json.dumps(analyze(payload, model), ensure_ascii=True))
    except (ValueError, TypeError, KeyError, AttributeError, OSError, RecursionError):
        # Do not echo paths, text, skill selections, or tracebacks.
        print("ATS rubric could not read or validate the input/model.", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
