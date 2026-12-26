import unittest
from onet_candidate_proposals import alias_patterns, candidate_set, proposal_context

VOCAB={"schema_version":1,"release":"31.1","entries":[
    {"source_term":"Example Tool","candidate_label":"Example Tool"},
    {"source_term":"Example Tool Plus","candidate_label":"Example Tool Plus"},
    {"source_term":"Example.js","candidate_label":"Example.js"}]}
P=alias_patterns(VOCAB)
class CandidateTests(unittest.TestCase):
    def test_longest_nonoverlap(self):
        t="I built Example Tool Plus."
        self.assertEqual(candidate_set(t,P,True),{(8,25)})
    def test_boundary(self):
        self.assertEqual(candidate_set("I used Example Tools and XExample.js",P),set())
    def test_negative_proposals_distinct(self):
        t="I never used Example Tool."
        self.assertEqual(len(candidate_set(t,P)),1)
        self.assertEqual(candidate_set(t,P,True),set())
    def test_skills_heading(self):
        t="Skills:\nExample.js"
        self.assertEqual(candidate_set(t,P,True),{(8,18)})
    def test_clause(self):
        t="I used Example Tool, but I never used Example.js."
        self.assertEqual(candidate_set(t,P,True),{(7,19)})
    def test_alias_collision(self):
        with self.assertRaises(ValueError):
            alias_patterns({"schema_version":1,"release":"31.1","entries":[
                {"source_term":"Same","candidate_label":"A"},
                {"source_term":"same","candidate_label":"B"}]})
