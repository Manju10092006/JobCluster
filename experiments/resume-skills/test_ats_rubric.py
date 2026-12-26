"""Synthetic contract tests for local ATS scoring; not accuracy evaluation."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import ats_rubric as rubric
from skill_model import read_dataset, train

HERE = Path(__file__).resolve().parent
RESUME = ("Technical Skills\nPython, PostgreSQL, and Docker\nProjects\n"
          "Built a small prototype for an imaginary client.")
JD = "Python, Postgres, Kubernetes required."


def payload(text=RESUME, source="native_lines", jd=JD, selected=None):
    value = {"resume_text": text, "extraction": source, "job_description": jd}
    if selected is not None:
        value["required_skills"] = selected
    return value


def lexical_as_predictions(text, _model):
    """Controlled predictions to isolate guards, not real model evidence."""
    return [[a, b] for _, a, b, _ in rubric.lexical_mentions(text)]


class ATSRubricTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Use the original training split only, with the epoch count previously
        # selected on the original development split. No new fit to these tests.
        cls.model = train(read_dataset(HERE / "synthetic.json"), epochs=8)

    def run_report(self, value):
        return rubric.analyze(value, self.model)

    def test_real_trained_extractor_and_separate_scores(self):
        report = self.run_report(payload(selected=["python", "postgresql", "kubernetes"]))
        self.assertEqual(report["readability"]["score"], 100)
        self.assertEqual(report["learned_candidates"]["status"], "experimental_predictions")
        spans = report["learned_candidates"]["spans"]
        matched = {s["canonical_skill"]: RESUME[s["start"]:s["end"]] for s in spans}
        self.assertEqual(matched, {"python": "Python", "postgresql": "PostgreSQL",
                                   "docker": "Docker"})
        self.assertEqual(report["job_match"]["score"], 66.7)
        statuses = {req["skill"]: req["status"] for req in report["job_match"]["requirements"]}
        self.assertEqual(statuses, {"python": "corroborated_mention",
                                    "postgresql": "corroborated_mention",
                                    "kubernetes": "not_detected"})
        self.assertNotIn("skills_missing", report["job_match"])

    def test_absent_job_or_no_explicit_requirement_selection(self):
        for jd, status in [(None, "job_description_required"),
                           ("   ", "job_description_required"),
                           (JD, "explicit_requirement_selection_required")]:
            with self.subTest(jd=jd):
                report = self.run_report(payload(jd=jd))
                self.assertIsNone(report["job_match"]["score"])
                self.assertEqual(report["job_match"]["status"], status)
                self.assertEqual(report["job_match"]["requirements"], [])
                self.assertEqual(report["readability"]["score"], 100)
        report = self.run_report(payload(jd=JD))
        self.assertEqual(report["job_match"]["reviewable_job_skill_ids"],
                         ["kubernetes", "postgresql", "python"])

    def test_unsupported_or_damaged_document_abstains_without_predicting(self):
        for text, source in [(None, "unavailable"), ("", "native_lines"), ("x"*49, "native_lines"),
                             (RESUME, "ocr"), (RESUME, "native_flattened"),
                             (RESUME + "\ufffd", "native_lines"), (RESUME + "\0", "native_lines"),
                             (RESUME + "\ud800", "native_lines"), ("12345"*30, "native_lines")]:
            with self.subTest(source=source, length=len(text or "")), \
                    patch("ats_rubric.predict", side_effect=AssertionError("must abstain")):
                report = self.run_report(payload(text, source, selected=["python"]))
                self.assertEqual(report["readability"]["status"], "unavailable")
                self.assertIsNone(report["readability"]["score"])
                self.assertEqual(report["learned_candidates"]["spans"], [])
                self.assertIsNone(report["job_match"]["score"])
                self.assertEqual(report["job_match"]["status"], "resume_text_unavailable")

    def test_plain_observed_text_is_not_claimed_as_full_format_check(self):
        report = self.run_report(payload("A short description of a fictional technical project "
                                         "with no line boundaries and no dedicated header."))
        self.assertEqual(report["readability"]["status"], "observed_text_only")
        self.assertEqual(report["readability"]["score"], 40)
        text = "Skills\nProjects\nA synthetic prototype remains in the project section."
        report = self.run_report(payload(text))
        self.assertEqual(report["readability"]["score"], 100)
        # Empty headers alone are not proof of a populated section.
        text = "Fictional candidate with a short practice document and no details\nSkills\nProjects"
        report = self.run_report(payload(text))
        self.assertEqual(report["readability"]["score"], 70)

    def test_negated_or_learning_mentions_prompt_review(self):
        for line in ["No Python experience", "currently learning Python", "without Python",
                     "I don't know Python", "beginner exposure to Python"]:
            text = "Skills\n" + line + "\nProjects\nA fictional project built for practice."
            with self.subTest(line=line), patch("ats_rubric.predict", lexical_as_predictions):
                report = self.run_report(payload(text, selected=["python"]))
                self.assertIsNone(report["job_match"]["score"])
                req = report["job_match"]["requirements"][0]
                self.assertEqual(req["status"], "review")
                self.assertEqual(req["evidence"][0]["reason"], "negated_or_learning_context")

    def test_aliases_longest_first_and_unicode_boundaries(self):
        mentions = rubric.lexical_mentions("React Native, REACT.JS, C++, C#, JavaScript, "
                                           "PostgreSQL, SQL, Java, αPythonβ, PYTHON, PYTHＯN.")
        self.assertEqual([x[0] for x in mentions],
                         ["react_native", "react", "cpp", "csharp", "javascript",
                          "postgresql", "sql", "java", "python"])

    def test_offsets_on_crlf_and_unicode_text(self):
        text = "Portfolio ☀\r\nTechnical Skills: C++, Python\r\nProjects\r\nInvented prototype."
        with patch("ats_rubric.predict", lexical_as_predictions):
            report = self.run_report(payload(text, jd="C++ and Python", selected=["cpp", "python"]))
        self.assertEqual(report["job_match"]["score"], 100.0)
        self.assertEqual(report["offset_unit"], "unicode_code_points_half_open")
        for req in report["job_match"]["requirements"]:
            span = req["evidence"][0]
            self.assertEqual(text[span["start"]:span["end"]], {"cpp": "C++", "python": "Python"}[req["skill"]])

    def test_no_evidence_from_contact_or_unconfirmed_section(self):
        for text, reason in [
            ("Skills\nhttps://example.invalid/python\nProjects\nA fictional practice prototype.",
             "link_or_contact_context"),
            ("Summary\nPython appears in a fictional quotation of the job description.",
             "section_context_unconfirmed"),
            ("Projects\nWe react to changes while building the fictional practice project.",
             "ambiguous_term_outside_skills_section"),
        ]:
            skill = "react" if "react to" in text else "python"
            with self.subTest(reason=reason), patch("ats_rubric.predict", lexical_as_predictions):
                report = self.run_report(payload(text, jd=skill, selected=[skill]))
                req = report["job_match"]["requirements"][0]
                self.assertEqual(req["evidence"][0]["reason"], reason)
                self.assertIsNone(report["job_match"]["score"])

    def test_uncorroborated_lexical_match_is_review_not_missing(self):
        with patch("ats_rubric.predict", return_value=[]):
            report = self.run_report(payload(selected=["python"]))
        req = report["job_match"]["requirements"][0]
        self.assertEqual(req["status"], "review")
        self.assertEqual(req["evidence"][0]["reason"], "learned_span_not_corroborated")
        self.assertIsNone(report["job_match"]["score"])

    def test_truncation_does_not_hide_ambiguous_evidence_from_score(self):
        text = "Skills\n" + "Python\n"*11 + "No Python\nProjects\nA synthetic example."
        with patch("ats_rubric.predict", lexical_as_predictions):
            report = self.run_report(payload(text, selected=["python"]))
        req = report["job_match"]["requirements"][0]
        self.assertEqual(req["mention_count"], 12)
        self.assertTrue(req["evidence_truncated"])
        self.assertEqual(len(req["evidence"]), rubric.MAX_EVIDENCE)
        self.assertEqual(req["status"], "review")
        self.assertIsNone(report["job_match"]["score"])

    def test_report_never_echoes_raw_text_or_unrecognized_candidate_text(self):
        marker = "INVENTED_MARKER@example.invalid"
        text = RESUME + "\n" + marker
        with patch("ats_rubric.predict", return_value=[[text.index(marker), len(text)]]):
            report = self.run_report(payload(text, jd="Private fictional employer name, Python."))
        encoded = json.dumps(report)
        self.assertNotIn(marker, encoded)
        self.assertNotIn("fictional employer", encoded)
        self.assertIsNone(report["learned_candidates"]["spans"][0]["canonical_skill"])

    def test_validation_of_selection_and_bounds(self):
        malformed = [
            payload(selected=["not_supported"]),
            payload(selected=["python", "python"]),
            payload(selected=["docker"]),  # Not present in job description.
            payload(selected=["python"], jd=None),
            payload(selected=["python"], jd="https://example.invalid/python"),
            payload(text="z"*(rubric.MAX_TEXT + 1)),
            payload(jd="z"*(rubric.MAX_TEXT + 1)),
            payload(source="unknown"),
            payload(text=None),
            payload(text=RESUME, source="unavailable"),
            {**payload(), "filename": "not permitted"},
        ]
        for value in malformed:
            with self.subTest(source=value.get("extraction")), self.assertRaises(ValueError):
                self.run_report(value)

    def test_cli_valid_json_and_generic_failure(self):
        # Real subprocess CLI, model JSON written only within an isolated temp dir.
        with tempfile.TemporaryDirectory() as directory:
            model_path = Path(directory) / "model.json"
            model_path.write_text(json.dumps(self.model), encoding="utf-8")
            command = [sys.executable, str(HERE / "ats_rubric.py"), "--model", str(model_path)]
            good = subprocess.run(command, input=json.dumps(payload(selected=["python"])),
                                  capture_output=True, text=True, check=True, timeout=15)
            self.assertEqual(json.loads(good.stdout)["job_match"]["score"], 100.0)
            self.assertEqual(good.stderr, "")
            for invalid in ['{"resume_text":"PRIVATE_MARKER","resume_text":"duplicate"}',
                            '{"resume_text":"PRIVATE_MARKER","extraction":"unknown"}',
                            "x"*(rubric.MAX_INPUT + 1)]:
                bad = subprocess.run(command, input=invalid, capture_output=True, text=True,
                                     check=False, timeout=15)
                self.assertEqual(bad.returncode, 2)
                self.assertEqual(bad.stdout, "")
                self.assertNotIn("PRIVATE_MARKER", bad.stderr)
                self.assertNotIn(str(model_path), bad.stderr)


if __name__ == "__main__":
    unittest.main()
