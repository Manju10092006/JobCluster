# Context-aware O*NET candidate proposals (research only)

This experiment is **not integrated into the résumé scanner**. It tests whether a small, attributed O*NET vocabulary can propose possible technical mentions in context. The existing trained token model remains the only final entity-output comparator; candidate retrieval is never skill possession, ATS suitability, or hiring probability.

## Reproduce

Use Python 3 and two separate, isolated checkouts: this research branch and the exact PR13 training source at `0eaee05a765574d65fb5bdb236f00e66b4a6e8f2`. The importer checks every training source digest, the vocabulary digest, and regenerated retrained-token digest. Do not import any private résumé data, frozen A/B evaluation data, or real user history.

From the directory containing this README:

```sh
export PYTHONPATH=/path/to/pinned-pr13/experiments/resume-skills:.
python -B -m unittest discover -s . -p test_onet_candidate_proposals.py -v
python -B onet_candidate_proposals.py \
  --pr13-dir /path/to/pinned-pr13/experiments/resume-skills \
  --vocab ../data/onet_31_1_candidates.json \
  --fixture onet_candidate_fixture.json > reproduced-report.json
cmp reproduced-report.json report.json
```

The fictional 30-snippet fixture (10 groups, 24 exact gold spans) and candidate rule were authored in the same session and frozen before inference, not independently annotated. Six unit tests passed and the checked-in report was reproduced byte-for-byte from the exact source.

| Measure | Observed |
| --- | ---: |
| Final token model exact span F1 | 0.6800 |
| Final token model precision / recall | 0.6538 / 0.7083 |
| Raw lexicon retrieval gold hits / spurious suggestions | 21 / 16 |
| Context-gated proposal retrieval gold hits / spurious suggestions | 19 / 0 |
| Gold hits proposed that the token model missed | 7 |
| Of those, normalized unseen training names | 6 |

The hypothetical coverage union retrieves 24 of 24 gold spans but still includes nine false model spans. This is **not a final output or an improvement in final precision**, and 0 spurious gated proposals in this small same-author sample is not proof of reliability. An overly broad future-learning cue catches “Scikit-learn” and misses both owner claims in that clause. This failure is retained transparently; don't tune on the frozen fixture. The separately proposed [human evaluation protocol](../HUMAN_EVALUATION.md) defines a path to consented independent review. No external inference, real applicant data, ATS accuracy claim, app/UI change, or deployment.
