"""Reproduce the frozen synthetic context model experiment and its controls."""
import copy
import json
from pathlib import Path
import unittest

import skill_model as legacy
import context_skill_model as context

HERE = Path(__file__).resolve().parent


class ContextModelTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.historical = json.loads((HERE/"synthetic.json").read_text(encoding="utf-8"))
        cls.new = json.loads((HERE/"context_examples.json").read_text(encoding="utf-8"))
        cls.old_train, cls.old_dev, cls.new_train, cls.new_dev = context.prepare(cls.historical, cls.new)

    def test_pinned_partitions_and_disjoint_groups(self):
        self.assertEqual([len(x) for x in (self.old_train,self.old_dev,self.new_train,self.new_dev)],
                         [80,6,51,18])
        groups = [{row["group"] for row in rows} for rows in
                  (self.old_train,self.old_dev,self.new_train,self.new_dev)]
        self.assertEqual([len(x) for x in groups], [7,2,8,4])
        for i, group in enumerate(groups):
            for other in groups[i+1:]:
                self.assertFalse(group & other)

    def test_prepare_does_not_access_historical_test_labels(self):
        # The selection path uses only split metadata of historical test rows.
        changed = self.old_train + self.old_dev + [{"split":"test"}]
        self.assertEqual(context.prepare(changed, self.new),
                         (self.old_train,self.old_dev,self.new_train,self.new_dev))

    def test_group_and_duplicate_leakage_rejected(self):
        mutated = copy.deepcopy(self.new)
        mutated[0]["group"] = self.new_dev[0]["group"]
        with self.assertRaises(ValueError):
            context.prepare(self.historical,mutated)
        mutated = copy.deepcopy(self.new)
        mutated[0]["text"] = self.old_train[0]["text"]
        mutated[0]["spans"] = self.old_train[0]["spans"]
        with self.assertRaisesRegex(ValueError,"Duplicate"):
            context.prepare(self.historical,mutated)

    def test_offsets_and_context_structural_features(self):
        text = "Technical Skills:\nRésumé: Python and SQL.\nProjects:\nI used Docker."
        tokens, features = context.context_features(text)
        index = next(i for i,t in enumerate(tokens) if t.group()=="Python")
        self.assertEqual(text[tokens[index].start():tokens[index].end()],"Python")
        self.assertIn("section:word:skills",features[index])
        self.assertTrue(any(f.startswith("rel:right:") for f in features[index]))
        self.assertEqual(len(tokens),len(features))

    def test_BIO_transition_is_legal_even_with_large_I_weight(self):
        weights={"O":{},"B":{},"I":{"bias":100}}
        result=context.decode([("bias",),("bias",)],weights)
        self.assertEqual(result,["B","I"])
        self.assertTrue(all(context.legal(p,t) for p,t in zip([context.START]+result,result)))

    def test_structured_train_is_deterministic_and_learns_features(self):
        rows=self.new_train[:8]
        first=context.train(rows,epochs=2)
        second=context.train(rows,epochs=2)
        self.assertEqual(context.digest(first),context.digest(second))
        self.assertEqual(first["document_clock"],16)
        keys=set().union(*(set(weights) for weights in first["weights"].values()))
        self.assertTrue(any(k.startswith("transition:") for k in keys))
        self.assertTrue(any(k.startswith(("line:bag:","section:","rel:")) for k in keys))
        self.assertEqual(first["training_sha256"],context.digest(rows))

    def test_candidate_prediction_uses_exact_spans(self):
        rows=self.new_train[:8]
        model=context.train(rows,epochs=4)
        text=rows[0]["text"]
        span=context.predict(text,model)
        boundaries={t.start() for t in legacy.tokens(text)}|{t.end() for t in legacy.tokens(text)}
        self.assertTrue(span)
        self.assertTrue(all(a in boundaries and b in boundaries and a<b for a,b in span))
        with self.assertRaises(ValueError):
            context.predict(text,{"version":"wrong"})

    def test_report_reproduces_frozen_dev_selection_and_known_regression(self):
        candidate,result=context.experiment(self.historical,self.new)
        expected=json.loads((HERE/"context_development_report.json").read_text(encoding="utf-8"))
        self.assertEqual(result,expected)
        self.assertEqual(result["artifact_sha256"],context.digest(candidate))
        self.assertEqual(candidate["epochs"],12)
        self.assertEqual(result["legacy_test_scope"],"known_regression_only_not_independent")
        self.assertGreater(result["results"]["retrained_token_baseline"]["new_development"]["exact"]["f1"],
                           result["results"]["context_bio_candidate"]["new_development"]["exact"]["f1"])


if __name__=="__main__":
    unittest.main()
