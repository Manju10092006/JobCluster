import copy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from make_fixtures import fixtures
from skill_model import (benchmark, choose_model, features, label_tags, metrics, predict, read_dataset, tokens, train)


class SkillModelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rows = fixtures()
        cls.model = train(cls.rows)

    def test_fixture_artifact_matches_generator(self):
        self.assertEqual(read_dataset(Path(__file__).with_name("synthetic.json")), self.rows)

    def test_source_group_cannot_leak(self):
        rows = copy.deepcopy(self.rows)
        rows[-1]["group"] = rows[0]["group"]
        with TemporaryDirectory() as tmp:
            path = Path(tmp)/"leak.json"
            path.write_text(json.dumps(rows), encoding="utf-8")
            with self.assertRaisesRegex(ValueError,"leaks"):
                read_dataset(path)

    def test_invalid_annotations_fail_closed(self):
        text = "Used Python 3 with Docker."
        with self.assertRaisesRegex(ValueError,"token-aligned"):
            label_tags({"spans":[[6,11]]},tokens(text))

    def test_heldout_changes_do_not_change_learned_weights(self):
        rows = copy.deepcopy(self.rows)
        for row in rows:
            if row["split"] == "test":
                row["spans"] = []
        self.assertEqual(train(rows), self.model)

    def test_test_labels_cannot_change_model_selection(self):
        rows = copy.deepcopy(self.rows)
        for row in rows:
            if row["split"] == "test":
                row["spans"] = []
        self.assertEqual(choose_model(rows), choose_model(self.rows))

    def test_label_counts_reconcile_to_total(self):
        result = benchmark(self.rows, self.model, lambda docs: [[] for _ in docs])
        self.assertEqual(result["development_documents"], 6)
        self.assertEqual(result["groups_by_split"], {"train": 7, "development": 2, "test": 4})
        for key in ("tp", "fp", "fn"):
            self.assertEqual(sum(x[key] for x in result["by_label"]["learned"].values()),
                             result["results"]["learned_names"][key])

    def test_annotations_actually_control_training(self):
        row = copy.deepcopy(self.rows[0])
        learned = train([row])
        self.assertEqual(predict(row["text"],learned),row["spans"])
        row["spans"] = []
        self.assertEqual(predict(row["text"],train([row])),[])

    def test_span_offsets_preserve_skill_spelling(self):
        text = "Toolbox: C++, FastAPI, and Linux. Built a small prototype for an imaginary client."
        self.assertEqual([text[a:b] for a,b in predict(text,self.model)],["C++","FastAPI","Linux"])
        self.assertTrue(features(tokens(text),0,text))

    def test_empty_metrics_and_actual_test_count(self):
        from collections import Counter
        self.assertEqual(metrics(Counter())["f1"],0)
        result = benchmark(self.rows,self.model,lambda docs: [[] for _ in docs])
        self.assertEqual((result["training_documents"],result["evaluation_documents"]), (80,16))
        self.assertEqual(result["results"]["current_rules_names"]["tp"],0)


if __name__ == "__main__":
    unittest.main()
