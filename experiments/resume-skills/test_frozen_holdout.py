"""Synthetic-only tests of the real frozen-holdout CLI."""
import copy
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import skill_model as sm
import frozen_holdout as fh

HERE = Path(__file__).resolve().parent


class FrozenHoldoutTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        old = [
            {"id":"train","group":"g-train","split":"train","text":"Training Python","spans":[[9,15]]},
            {"id":"dev","group":"g-dev","split":"development","text":"Development Docker","spans":[[12,18]]},
            {"id":"reg","group":"g-reg","split":"test","text":"Regression SQL","spans":[[11,14]]},
        ]
        # Intentionally simple frozen synthetic weights: predict Python and SQL.
        model = {"version":sm.VERSION,"training_sha256":sm.training_hash(old),
                 "weights":{"B":{"word:python":4,"word:sql":4},"I":{},"O":{}}}
        self.rows = [{
            "id":"fresh", "group":"g-fresh", "author_id":"author-fresh", "source_id":"fixture",
            "text":"Python SQL Rust", "reviewer_a":"r1", "reviewer_b":"r2", "adjudicator":"r3",
            "reviewer_a_spans":[[0,6],[11,15]], "reviewer_b_spans":[[0,6]], "spans":[[0,6],[11,15]]
        }]
        self.manifest = {
            "version":1, "kind":"synthetic", "review_reference":"fixture-review",
            "blind_annotation":True, "sealed_before_inference":True,
            "historical_author_ids":{"train":"author-train","dev":"author-dev","reg":"author-reg"},
            "sources":{"fixture":{"approval_reference":"synthetic-only","evaluation_permission":True,
                                  "retention_reviewed":True,"rights_basis":"fictional_fixture"}},
            "minimums":{"documents":1,"groups":1},
            "thresholds":{p+"_"+m:0.5 for p in ("span","name") for m in ("precision","recall","f1")},
        }
        self.put("historical", old)
        self.put("model", model)

    def put(self, key, obj):
        (self.root/(key+".json")).write_text(json.dumps(obj), encoding="utf-8")

    def seal(self, compare=False):
        self.put("holdout",self.rows)
        artifacts = {k:self.root/(k+".json") for k in ("historical","model","holdout")}
        artifacts.update(skill_model=HERE/"skill_model.py", evaluator=HERE/"frozen_holdout.py")
        if compare:
            artifacts.update(fh.comparator_sources())
        self.manifest["sha256"] = {k:hashlib.sha256(p.read_bytes()).hexdigest() for k,p in artifacts.items()}
        self.put("manifest",self.manifest)

    def cli(self, compare=False):
        return subprocess.run([sys.executable,str(HERE/"frozen_holdout.py")] + [
            v for k in ("manifest","historical","model","holdout") for v in ("--"+k,str(self.root/(k+".json")))] + (["--compare-rules"] if compare else []),
            capture_output=True,text=True,timeout=30)

    def rejected(self):
        self.seal()
        proc = self.cli()
        self.assertEqual(proc.returncode,2,proc.stdout)
        self.assertEqual(proc.stdout,"")
        self.assertNotIn("Python",proc.stderr)

    def test_frozen_metrics_and_privacy(self):
        self.seal()
        proc = self.cli()
        self.assertEqual(proc.returncode,0,proc.stderr)
        result = json.loads(proc.stdout)
        for metric in ("learned_exact_spans","learned_normalized_names"):
            self.assertEqual(result[metric],dict(tp=1,fp=1,fn=1,precision=.5,recall=.5,f1=.5))
        self.assertAlmostEqual(result["pre_adjudication_span_agreement_f1"],.6667)
        self.assertTrue(result["declared_sample_and_metric_floors_met"])
        self.assertFalse(result["production_release_authorized"])
        self.assertNotIn("Python",proc.stdout)
        self.assertNotIn("author-fresh",proc.stdout)

    def test_comparator_real_controller_and_privacy(self):
        self.rows[0]["text"] += ". Fictional participant worked on a small illustrative task."
        self.seal(compare=True)
        proc = self.cli(compare=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout)
        self.assertEqual(result["learned_normalized_names"],
                         dict(tp=1,fp=1,fn=1,precision=.5,recall=.5,f1=.5))
        self.assertEqual(result["current_rules_normalized_names"],
                         dict(tp=2,fp=1,fn=0,precision=.6667,recall=1.0,f1=.8))
        self.assertNotIn("current_rules_exact_spans", result)
        self.assertFalse(result["production_release_authorized"])
        for private in ("Python", "Rust", "Fictional participant", "author-fresh"):
            self.assertNotIn(private, proc.stdout + proc.stderr)

    def test_comparator_refuses_short_documents(self):
        self.seal(compare=True)
        proc = self.cli(compare=True)
        self.assertEqual((proc.returncode, proc.stdout), (2, ""))

    def test_comparator_refuses_private_declarations(self):
        self.rows[0]["text"] += ". Fictional participant worked on a small illustrative task."
        self.manifest["kind"] = "reviewed_private"
        self.manifest["sources"]["fixture"].update(rights_basis="documented_consent",
                                                    redaction_reviewed=True)
        self.seal(compare=True)
        proc = self.cli(compare=True)
        self.assertEqual((proc.returncode, proc.stdout), (2, ""))

    def test_comparator_requires_all_fingerprints(self):
        self.rows[0]["text"] += ". Fictional participant worked on a small illustrative task."
        self.seal(compare=True)
        self.manifest["sha256"]["rules_controller"] = "0" * 64
        self.put("manifest", self.manifest)
        proc = self.cli(compare=True)
        self.assertEqual((proc.returncode, proc.stdout), (2, ""))

    def test_digest_mismatch(self):
        self.seal()
        self.rows[0]["text"]="changed"
        self.put("holdout",self.rows)
        self.assertEqual(self.cli().returncode,2)

    def test_template_and_author_and_id_leakage(self):
        original = copy.deepcopy(self.rows)
        for key,value in (("group","g-dev"),("author_id","author-train"),("id","reg")):
            with self.subTest(key=key):
                self.rows = copy.deepcopy(original)
                self.rows[0][key]=value
                self.rejected()

    def test_normalized_duplicate(self):
        self.rows[0].update(text="  training PYTHON  ",spans=[],reviewer_a_spans=[],reviewer_b_spans=[])
        self.rejected()

    def test_invalid_annotation(self):
        for bounds in ([[0,5]], [[0,6],[5,10]], [[True,6]]):
            with self.subTest(bounds=bounds):
                self.rows[0]["spans"]=bounds
                self.rejected()

    def test_unreviewed_source(self):
        self.manifest["sources"]["fixture"]["evaluation_permission"]=False
        self.rejected()

    def test_private_rights_not_inferred(self):
        self.manifest["kind"]="reviewed_private"
        self.rejected()

    def test_same_reviewer(self):
        self.rows[0]["reviewer_b"]="r1"
        self.rejected()

    def test_missing_historical_author_mapping(self):
        del self.manifest["historical_author_ids"]["dev"]
        self.rejected()

    def test_threshold_not_release(self):
        self.manifest["thresholds"]["span_precision"]=.51
        self.seal()
        proc=self.cli()
        self.assertEqual(proc.returncode,0,proc.stderr)
        self.assertFalse(json.loads(proc.stdout)["declared_sample_and_metric_floors_met"])

    def test_author_is_not_reviewer(self):
        self.rows[0]["reviewer_a"]="author-fresh"
        self.rejected()

    def test_nonstandard_json_number(self):
        self.manifest["ignored_number"]=float("nan")
        self.rejected()

    def test_invalid_frozen_weights(self):
        path=self.root/"model.json"
        original=json.loads(path.read_text(encoding="utf-8"))
        for weights in ({"B":{},"O":{}}, {"B":{"word:python":1.5},"I":{},"O":{}}, {"B":{"word:python":True},"I":{},"O":{}}):
            with self.subTest(weights=weights):
                model=copy.deepcopy(original)
                model["weights"]=weights
                self.put("model",model)
                self.rejected()

    def test_duplicate_json_member(self):
        self.seal()
        p=self.root/"manifest.json"
        p.write_text(p.read_text().replace('"version": 1','"version": 1, "version": 1'),encoding="utf-8")
        self.assertEqual(self.cli().returncode,2)


if __name__ == "__main__":
    unittest.main()
