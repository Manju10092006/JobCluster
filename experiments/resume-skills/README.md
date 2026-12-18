# JobCluster offline skill extractor prototype

This experiment trains a small supervised token tagger locally from labelled text. It returns exact skill spans with character offsets; it never estimates employability or ranks candidates. It uses an averaged linear perceptron with word, spelling and adjacent-token features. It does not look names up in a fixed list at inference, send data to an LLM, or use a third-party API. The app, upload route, storage and scoring have not changed.

## Reproduce

Use Python 3.10+ and the Node version supported by the standalone analyzer. The model is Python standard library only. The comparator imports the existing JobCluster ATS controller, so install its locked Node dependencies once with `npm ci --ignore-scripts --prefix resume-server`. Neither training nor evaluation makes network requests after dependencies are installed.

```sh
python -m unittest discover -s experiments/resume-skills
python experiments/resume-skills/skill_model.py train --model /tmp/jobcluster-skill-model.json
python experiments/resume-skills/skill_model.py benchmark --model /tmp/jobcluster-skill-model.json
printf '%s' 'Toolbox: Python, PostgreSQL, and Docker. Built a small prototype for an imaginary client.' |
  python experiments/resume-skills/skill_model.py extract --model /tmp/jobcluster-skill-model.json
```

Use another writable local path in place of `/tmp/jobcluster-skill-model.json` on Windows. The fixture generator can reproduce `synthetic.json`. Each row uses an ID, a human-verified group identifier, a `train`, `development`, or `test` split, a full text string, and ordered nonoverlapping `[start,end)` offsets in Python Unicode characters. Labels cover technical terms explicitly used or listed as tools, not negated skills, job fit, or proficiency. Split by candidate/source/template family before model selection. The harness rejects exact duplicates, overlapping group IDs and off-token annotations; it cannot detect paraphrased duplicates or dishonest group IDs. Benchmark adapters expect 50–25,000 characters per input.

## Reproducible synthetic benchmark

Training: 80 fictional examples across seven template families. Development: six synthetic documents in two separate families. Test: 16 fictional examples in four held-out families, with 26 positive names across resumes. The model selects among 8, 16, 24, and 32 epochs using development micro-F1; exact ties choose the first (8 in this replay, with all four at 92.31%). Test examples do not affect fitting or selection. The original test set is reused for regression continuity, not an independent validation. The baseline is the existing standalone ATS controller on the same plain text, not a new imitation. Both models are scored on unique, case-insensitive skill names per document; no partial credit, aliases, or hiring weights. Exact span metrics apply only to the learned extractor because the current controller emits names, not offsets.

| Model | Correct | Extra | Missed | Precision | Recall | F1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Learned names | 25 | 9 | 1 | 73.53% | 96.15% | 83.33% |
| Current rules | 20 | 12 | 6 | 62.50% | 76.92% | 68.97% |
| Learned exact spans | 25 | 9 | 1 | 73.53% | 96.15% | 83.33% |

The learned model recovered the five held-out skill names not present in training, but it also returned eight extra names in that slice. This is a deliberately small synthetic test, not evidence of generalization to real resumes. The aggregate result is not a launch or accuracy claim. Do not ship this model as a replacement: evaluate on a separately annotated, consented/de-identified or appropriately licensed corpus before deciding whether to integrate it. Report false positives on ordinary words and unfamiliar skills, and exercise extraction errors, PDF/OCR layouts, multilingual text and latency separately. If later integrated, treat extracted text and model outputs as sensitive and do not retain or log them by default.

The versioned `synthetic-evaluation.json` includes Precision/Recall/F1 and TP/FP/FN for every skill name observed in ground truth or either output. Summary numbers can hide useful differences: Python, SQL and Docker tied here; on unseen vocabulary the learned model found five positives but returned eight extras (38.46% precision). Report these false positives rather than inferring production quality.


## Offline Linux performance benchmark

After installing the same locked dependencies, run `python experiments/resume-skills/performance_benchmark.py`. It uses only the 16 checked-in synthetic test documents and fits the selected model before starting timing. Each fresh-process sample includes interpreter startup, imports, JSON input/output, and one batch; each steady-state sample times one whole batch in a continuing process after discarding the first. For each system, every fresh result must match the final steady-state result. The two systems deliberately expose different outputs (learned spans vs rules names).

CPU includes user and system time. Fresh-process RSS is Linux `wait4` peak resident memory per child; steady RSS is the high-water mark across the whole worker, inclusive of startup and warmup, not incremental per request. The rules adapter exercises actual parsing and scoring, including synthetic temporary TXT I/O; learned inference receives text and does not perform document parsing. Results characterize this tiny fixture and toolchain only, not the deployed API, real resumés, latency SLOs, throughput, or accuracy. See `synthetic-performance-linux.json` for one measured run; rerun locally rather than treating timings as constants.

See the [blind evaluation protocol](BLIND_EVALUATION.md) for source review and the release gate.
