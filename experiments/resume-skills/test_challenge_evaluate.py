"""Offline regressions for the already-frozen synthetic challenge."""
import hashlib
import json
import unittest
from collections import Counter
from pathlib import Path

import challenge_evaluate as ce
import skill_model as sm


class ChallengeEvaluationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        ce.verify_inputs()
        cls.historical=sm.read_dataset(ce.HERE/"synthetic.json")
        cls.raw=(ce.HERE/"challenge-holdout-dec26.json").read_bytes()
        cls.rows=ce.challenge_rows(cls.raw,cls.historical)
        cls.expected=json.loads((ce.HERE/"challenge-report-dec26.json").read_text(encoding="utf-8"))
        cls.model=sm.train(cls.historical,epochs=8,seed=17)

    def test_frozen_digest_and_shape(self):
        self.assertEqual(hashlib.sha256(self.raw).hexdigest(),ce.FROZEN_SHA256)
        self.assertEqual(len(self.rows),30)
        self.assertEqual(len({r["group"] for r in self.rows}),10)
        self.assertEqual(sum(len(r["spans"]) for r in self.rows),57)
        self.assertEqual(sum(not r["spans"] for r in self.rows),3)
        with self.assertRaisesRegex(ValueError,"Frozen challenge changed"):
            ce.challenge_rows(self.raw+b"\n",self.historical)

    def test_prior_overlap_rejected(self):
        for key in ("id","group","text"):
            historical=[*self.historical,{**self.historical[0],key:self.rows[0][key]}]
            with self.assertRaisesRegex(ValueError,"overlap"):
                ce.challenge_rows(self.raw,historical)

    def test_prior_learned_and_frozen_challenge_metrics(self):
        reference=json.loads((ce.HERE/"synthetic-evaluation.json").read_text(encoding="utf-8"))
        ce.verify_prior_model(self.historical,self.model,reference)
        exact,named=Counter(),Counter()
        for row in self.rows:
            gold=set(map(tuple,row["spans"]))
            predicted=set(map(tuple,sm.predict(row["text"],self.model)))
            sm.score(gold,predicted,exact)
            sm.score(sm.names(row["text"],gold),sm.names(row["text"],predicted),named)
        self.assertEqual(sm.metrics(exact),self.expected["aggregate"]["learned_exact_spans"])
        self.assertEqual(sm.metrics(named),self.expected["aggregate"]["learned_normalized_names"])
        self.assertFalse(self.expected["production_release_authorized"])

    def test_malformed_rule_output_rejected(self):
        for value in ([],[[""]]*30,[["x"]*21]*30):
            with self.assertRaisesRegex(ValueError,"Invalid existing-rules"):
                ce.evaluate(self.rows,self.historical,self.model,value)


if __name__=="__main__":
    unittest.main()
