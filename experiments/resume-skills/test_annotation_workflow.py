import copy
import unittest
from unittest.mock import patch
from contextlib import redirect_stdout, redirect_stderr
from io import StringIO
import annotation_workflow as aw


class AnnotationWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.source = [
            {"id": "fixture-1", "group": "fresh-1", "author_id": "author-1",
             "source_id": "fictional", "text": "🚀 Built Python tools."},
            {"id": "fixture-2", "group": "fresh-2", "author_id": "author-2",
             "source_id": "fictional", "text": "Hopes to learn Rust."},
        ]
        self.packet = aw.reviewer_packet(self.source)
        self.seal = aw.digest(aw.canonical(self.packet))
        self.a = aw.blank(self.packet, self.seal, "reviewer-a")
        self.b = aw.blank(self.packet, self.seal, "reviewer-b")
        self.a["rows"][0]["spans"] = [[8, 14]]
        self.b["rows"][0]["spans"] = []
        self.a["rows"][1]["spans"] = []
        self.b["rows"][1]["spans"] = []
        self.gold = {"reviewer": "reviewer-gold", "packet_sha256": self.seal,
                     "review_a_sha256": aw.digest(aw.canonical(self.a)),
                     "review_b_sha256": aw.digest(aw.canonical(self.b)),
                     "rows": copy.deepcopy(self.a["rows"]),
                     "decisions": {"fixture-1": "missed_evidence"}}

    def run_join(self):
        return aw.assemble(self.source, self.packet, self.seal, self.a,
                           aw.digest(aw.canonical(self.a)), self.b,
                           aw.digest(aw.canonical(self.b)), self.gold)

    def test_packet_omits_metadata_and_blank_is_not_negative(self):
        self.assertEqual(set(self.packet[0]), {"id", "text"})
        self.assertIsNone(aw.blank(self.packet, self.seal, "other")["rows"][0]["spans"])

    def test_join_compatible_with_frozen_schema_and_unicode_offsets(self):
        rows = self.run_join()
        self.assertEqual(rows[0]["text"][8:14], "Python")
        self.assertEqual(rows[0]["spans"], [[8, 14]])
        self.assertEqual(rows[1]["spans"], [])
        self.assertEqual(rows[0]["reviewer_b_spans"], [])

    def test_reject_unreviewed(self):
        self.a["rows"][0]["spans"] = None
        with self.assertRaises(ValueError):
            self.run_join()

    def test_reject_misaligned_offsets(self):
        self.a["rows"][0]["spans"] = [[9, 14]]
        with self.assertRaises(ValueError):
            self.run_join()

    def test_reject_reviewer_packet_substitution(self):
        self.a["packet_sha256"] = "0" * 64
        with self.assertRaises(ValueError):
            self.run_join()

    def test_reject_changed_source_or_packet(self):
        self.source[0]["text"] += " New text."
        with self.assertRaises(ValueError):
            self.run_join()

    def test_reject_duplicate_documents(self):
        with self.assertRaises(ValueError):
            aw.reviewer_packet(self.source + [self.source[0]])

    def test_reject_duplicate_annotation_ids(self):
        self.a["rows"][1]["id"] = "fixture-1"
        with self.assertRaises(ValueError):
            self.run_join()

    def test_reject_adjudication_seal_mismatch(self):
        self.gold["review_b_sha256"] = "0" * 64
        with self.assertRaises(ValueError):
            self.run_join()

    def test_reject_role_conflicts(self):
        self.gold["reviewer"] = "reviewer-a"
        with self.assertRaises(ValueError):
            self.run_join()
        self.gold["reviewer"] = "author-1"
        with self.assertRaises(ValueError):
            self.run_join()

    def test_require_reason_for_changed_or_disputed_documents(self):
        self.gold["decisions"] = {}
        with self.assertRaises(ValueError):
            self.run_join()
        self.gold["decisions"] = {"fixture-1": "unapproved label"}
        with self.assertRaises(ValueError):
            self.run_join()

    def test_reject_all_negative_gold(self):
        self.gold["rows"][0]["spans"] = []
        with self.assertRaises(ValueError):
            self.run_join()

    def test_cli_packet_produces_only_minimal_packet_without_stdout(self):
        with patch.object(aw.fh, "load", return_value=(self.source, "source-digest")), \
                patch.object(aw, "write_new") as output, redirect_stdout(StringIO()) as stream:
            result = aw.main(["packet", "--source", "fixture", "--output", "new"])
        self.assertEqual(result, 0)
        self.assertEqual(stream.getvalue(), "")
        output.assert_called_once_with("new", self.packet)

    def test_cli_invalid_file_prints_generic_error_and_never_writes(self):
        with patch.object(aw.fh, "load", return_value=([{"id": "secret-like-fictional"}], "digest")), \
                patch.object(aw, "write_new") as output, redirect_stderr(StringIO()) as stream:
            result = aw.main(["packet", "--source", "fixture", "--output", "new"])
        self.assertEqual(result, 2)
        self.assertNotIn("secret-like-fictional", stream.getvalue())
        output.assert_not_called()

    def test_file_backed_cli_end_to_end(self):
        import json
        import os
        from pathlib import Path
        import stat
        import subprocess
        import sys
        import tempfile

        script = Path(aw.__file__).resolve()
        with tempfile.TemporaryDirectory(prefix="fictional-annotation-") as folder:
            root = Path(folder)

            def write(name, value):
                (root / name).write_bytes(aw.canonical(value))

            def read(name):
                return json.loads((root / name).read_bytes())

            def sha(name):
                return aw.digest((root / name).read_bytes())

            def run(mode, paths, expected=0):
                args = [sys.executable, "-B", str(script), mode]
                for key, val in paths:
                    args.extend(["--" + key, str(val)])
                result = subprocess.run(args, capture_output=True, text=True, timeout=30)
                self.assertEqual(result.returncode, expected)
                self.assertEqual(result.stdout, "")
                self.assertEqual(result.stderr, "" if expected == 0 else
                                 "Annotation preparation failed; inspect the private inputs and output locally.\n")

            write("source.json", self.source)
            run("packet", [("source", root / "source.json"), ("output", root / "packet.json")])
            self.assertEqual(read("packet.json"), self.packet)
            for label in ("a", "b"):
                name = "blank-" + label + ".json"
                run("blank", [("packet", root / "packet.json"), ("reviewer", "reviewer-" + label),
                              ("output", root / name)])
                template = read(name)
                self.assertEqual(template["packet_sha256"], sha("packet.json"))
                self.assertTrue(all(row["spans"] is None for row in template["rows"]))
                template["rows"][0]["spans"] = [[8, 14]] if label == "a" else []
                template["rows"][1]["spans"] = []
                write(label + ".json", template)
            gold = {"reviewer": "reviewer-gold", "packet_sha256": sha("packet.json"),
                    "review_a_sha256": sha("a.json"), "review_b_sha256": sha("b.json"),
                    "rows": read("a.json")["rows"], "decisions": {"fixture-1": "missed_evidence"}}
            write("gold.json", gold)
            paths = [(name, root / file) for name, file in [
                ("source", "source.json"), ("packet", "packet.json"), ("review-a", "a.json"),
                ("review-b", "b.json"), ("gold", "gold.json")]]
            output = root / "holdout.json"
            run("assemble", paths + [("output", output)])
            self.assertEqual(read("holdout.json"), self.run_join())
            if os.name == "posix":
                for name in ("packet.json", "blank-a.json", "blank-b.json", "holdout.json"):
                    self.assertEqual(stat.S_IMODE((root / name).stat().st_mode), 0o600)
            sealed = sha("holdout.json")
            run("assemble", paths + [("output", output)], expected=2)
            self.assertEqual(sha("holdout.json"), sealed)
            gold["review_b_sha256"] = "0" * 64
            write("gold.json", gold)
            run("assemble", paths + [("output", root / "invalid.json")], expected=2)
            self.assertFalse((root / "invalid.json").exists())



if __name__ == "__main__":
    unittest.main()
