"""Small fictional contract tests; no blind B rows or model predictions accessed."""
import copy
from io import BytesIO
import json
import unittest
from unittest.mock import patch

import context_blind_holdout as ev
import skill_model as sm


def pair(text, label):
    start = text.index(label)
    return [start, start + len(label)]


def fixture():
    rows = [
        {"id": "fixture-a", "group": "fresh-1", "text": "Used Zig and Lua — sample."},
        {"id": "fixture-negative", "group": "fresh-1", "text": "Team mentioned Lua only."},
        {"id": "fixture-b", "group": "fresh-2", "text": "Built with C++."},
    ]
    gold = [[pair(rows[0]["text"], x) for x in ("Zig", "Lua")], [],
            [pair(rows[2]["text"], "C++")]]
    first = [{"id": r["id"], "spans": copy.deepcopy(s)} for r, s in zip(rows, gold)]
    second = copy.deepcopy(first)
    second[0]["spans"] = [pair(rows[0]["text"], "Zig")]
    adjudicated = [{**r, "spans": copy.deepcopy(s)} for r, s in zip(rows, gold)]
    history = [{"id": "old", "group": "old-group", "text": "Prior fixture only."}]
    new = [{"id": "new", "group": "known-group", "text": "Known example."}]
    return rows, first, second, adjudicated, history, new


def prepare(data):
    return ev.aligned_rows(sm, *data, documents=3, groups=2)


class BlindContextTests(unittest.TestCase):
    def test_exact_alignment_and_reviewer_agreement(self):
        rows = prepare(fixture())
        agreement = ev.agreement(sm, rows)
        self.assertEqual(agreement["reviewer_a_spans"], 3)
        self.assertEqual(agreement["reviewer_b_spans"], 2)
        self.assertEqual(agreement["adjudicated_spans"], 3)
        self.assertEqual(agreement["exactly_equal_documents"], 2)
        self.assertEqual(agreement["exact_spans"]["f1"], .8)

    def test_reject_mismatched_text_or_reviewer_ids(self):
        for key, value in [("text", "Changed"), ("group", "wrong")]:
            data = fixture()
            data[3][0][key] = value
            with self.assertRaisesRegex(ValueError, "identity or exact text"):
                prepare(data)
        data = fixture()
        data[1][0]["id"] = "bad"
        with self.assertRaisesRegex(ValueError, "identity or exact text"):
            prepare(data)

    def test_reject_prior_overlaps_and_duplicate_documents(self):
        for previous, key, value in [(4, "id", "fixture-a"),
                                      (5, "group", "fresh-1"),
                                      (4, "text", "USED ZIG AND LUA — SAMPLE.")]:
            data = fixture()
            data[previous][0][key] = value
            with self.assertRaisesRegex(ValueError, "overlaps prior data"):
                prepare(data)
        data = fixture()
        data[0][2]["text"] = data[0][0]["text"]
        data[3][2]["text"] = data[0][0]["text"]
        with self.assertRaisesRegex(ValueError, "overlaps prior data"):
            prepare(data)

    def test_reject_off_token_and_noninteger_span(self):
        for value in ([6, 8], [True, 2]):
            data = fixture()
            data[1][0]["spans"] = [value]
            with self.assertRaises(ValueError):
                prepare(data)

    def test_report_exact_names_group_and_all_negative_documents(self):
        rows = prepare(fixture())
        predictions = {rows[0]["text"]: [pair(rows[0]["text"], "Zig")],
                       rows[1]["text"]: [pair(rows[1]["text"], "Lua")],
                       rows[2]["text"]: [pair(rows[2]["text"], "C++")]}
        predictor = lambda text, model: predictions[text]
        out = ev.evaluate(sm, rows, None, predictor)
        self.assertEqual(out["exact"], out["names"])
        self.assertEqual((out["exact"]["tp"], out["exact"]["fp"], out["exact"]["fn"]), (2, 1, 1))
        self.assertEqual(out["groups"]["fresh-1"]["exact"]["fp"], 1)
        self.assertEqual(out["negative_documents"]["rows"],
                         [{"id": "fixture-negative", "span_fp": 1, "name_fp": 1}])
        self.assertNotIn("synthetic_errors", out)
        self.assertNotIn("Team mentioned", json.dumps(out))
        out = ev.evaluate(sm, rows, None, predictor, error_labels=True)
        self.assertEqual(out["synthetic_errors"][1]["span_fp"][0]["label"], "Lua")
        predictions[rows[1]["text"]] = []
        clean = ev.evaluate(sm, rows, None, predictor)
        self.assertEqual(clean["negative_documents"]["rows"][0]["span_fp"], 0)

    def test_manifest_fixed_pins_and_tampered_artifacts(self):
        evaluator_sha = "a"*64
        seals = {key: value[1] for key, value in ev.SOURCE_PINS.items()}
        seals.update({key: "b"*64 for key in ev.B_FIELDS})
        seals.update(text=ev.TEXT_PIN, evaluator=evaluator_sha)
        manifest = {"version": 1, "kind": "synthetic", "blind_annotation": True,
                    "sealed_before_inference": True, "review_reference": "fictional",
                    "sha256": seals, "artifacts": dict(ev.ARTIFACT_PINS)}
        self.assertEqual(ev.validate_manifest(manifest, evaluator_sha), seals)
        manifest["artifacts"]["context_bio_candidate"] = "c"*64
        with self.assertRaisesRegex(ValueError, "conflicts with frozen"):
            ev.validate_manifest(manifest, evaluator_sha)
        manifest["artifacts"] = dict(ev.ARTIFACT_PINS)
        manifest["sha256"]["text"] = "d"*64
        with self.assertRaisesRegex(ValueError, "conflicts with frozen"):
            ev.validate_manifest(manifest, evaluator_sha)

    def test_hash_and_duplicate_json_rejected(self):
        with patch("pathlib.Path.open", return_value=BytesIO(b"{}")):
            with self.assertRaisesRegex(ValueError, "digest mismatch"):
                ev.read_bytes("unused", "c"*64)
        with self.assertRaisesRegex(ValueError, "Duplicate JSON"):
            ev.load_json(b'{"id":"one","id":"two"}')
        with self.assertRaisesRegex(ValueError, "Nonstandard"):
            ev.load_json(b'{"x":NaN}')

    def test_artifact_regeneration_only_predefined_epochs(self):
        old, new = [{"split":"train", "id":"legacy"}], [{"split":"train", "id":"context"}]
        class FakeLegacy:
            predict = None
            def train(self, rows, *, epochs, seed):
                self.calls.append((rows, epochs, seed))
                return rows
            calls = []
        class FakeContext:
            predict = None
            def prepare(self, historical, fresh):
                return old, [], new, []
            def train(self, rows, *, epochs, seed):
                self.calls.append((rows, epochs, seed))
                return "context"
            def digest(self, model):
                return ("ctx" if model == "context" else
                        "old" if model == old else "retrained")
            calls = []
        legacy, context = FakeLegacy(), FakeContext()
        pins = {"original_baseline":"old", "retrained_token_baseline":"retrained",
                "context_bio_candidate":"ctx"}
        with patch.object(ev, "ARTIFACT_PINS", pins):
            ev.recreate_models(legacy, context, [], [])
        self.assertEqual(legacy.calls, [(old, 8, 17), (old+new, 8, 17)])
        self.assertEqual(context.calls, [(old+new, 12, 17)])
        with self.assertRaisesRegex(ValueError, "differs from frozen artifact"):
            ev.recreate_models(legacy, context, [], [])


if __name__ == "__main__":
    unittest.main()
