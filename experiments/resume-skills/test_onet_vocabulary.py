import csv
import io
import unittest
from onet_vocabulary import HEADER, parse_csv, select_candidates, build

def fixture(rows, header=HEADER):
    b=io.StringIO(newline="")
    w=csv.writer(b)
    w.writerow(header)
    w.writerows(rows)
    return b.getvalue().encode("utf-8")

ROW=["15-1252.00","Developer","Example Tool","2.B.1","Tools","Y","N"]

class TestVocabulary(unittest.TestCase):
    def test_exact_duplicate_source_occurrences(self):
        t=parse_csv(fixture([ROW,ROW]),2)
        self.assertEqual(select_candidates(t,{"Example Tool":"Example Tool"}),
                         [{"source_term":"Example Tool","candidate_label":"Example Tool",
                           "source_occurrence_count":2}])
    def test_missing_source_fails(self):
        with self.assertRaises(ValueError):
            select_candidates(parse_csv(fixture([ROW]),1),{"Example":"Example"})
    def test_duplicate_candidate_labels_rejected(self):
        with self.assertRaises(ValueError):
            select_candidates({"Source A":1,"Source B":2},{"Source A":"Name","Source B":"name"})
    def test_exact_header(self):
        with self.assertRaises(ValueError):
            parse_csv(fixture([ROW],HEADER[::-1]),1)
    def test_truncated_and_excess_rows(self):
        for n in (0,2):
            with self.assertRaises(ValueError): parse_csv(fixture([ROW]),n)
    def test_malformed_flags(self):
        bad=ROW.copy(); bad[6]="maybe"
        with self.assertRaises(ValueError): parse_csv(fixture([bad]),1)
    def test_wrong_column_count(self):
        with self.assertRaises(ValueError): parse_csv(fixture([ROW[:-1]]),1)
    def test_control_character(self):
        bad=ROW.copy(); bad[2]="tool\nname"
        with self.assertRaises(ValueError): parse_csv(fixture([bad]),1)
    def test_digest_fails_before_parse(self):
        with self.assertRaisesRegex(ValueError,"digest"): build(fixture([ROW]))

if __name__ == "__main__":
    unittest.main()
