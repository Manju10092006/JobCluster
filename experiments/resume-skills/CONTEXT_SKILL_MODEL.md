# Context-aware local skill-span experiment

This is a **separate offline learned-model experiment**, not a replacement for `skill_model.py`, the current ATS rubric, parser, private worker, API or UI. It uses no API key, external LLM, real applicant data or new dependencies. All labels are synthetic.

The previously trained token perceptron can extract skill-looking terms from vacancy text, third-party projects and statements of no experience, or split multiword spans. To explore whether richer learned context helps, we authored new synthetic examples and trained two separate candidates: (1) the original token model with more training data, and (2) an averaged structured perceptron with learned context and BIO transitions using the exact same additional training data. **The simpler retrained token control performed better on both development sets and is the recommended candidate for a new blind evaluation, not for production yet.** The structured context model does not demonstrate additional benefit here.

## Data and frozen selection

- Historical source: existing `synthetic.json` at PR10 head 879accc95b17fd9983113d032f3291249670ccd1, Git blob 52a7ad7c755a65c41022f5dda8051d9acf8b55f0. Preserve the original grouped splits: 80 training documents (7 groups), six development documents (2 groups), 16 historical test documents (4 groups). The original baseline uses the established eight epochs/seed 17. The known historical test is a regression set, **not a fresh blind evaluation**.
- New `context_examples.json`: 51 explicitly annotated invented training documents in 8 new groups; 18 author-created development documents in 4 distinct new groups. No shared group IDs or normalized duplicate document text across splits. The author created both sets, and the development examples reflect known error categories, so the development numbers are not independent or a real-data accuracy claim. The new label target is a **candidate-reported positive skill mention**, such as an explicit skill list or claimed project use; a copied job requirement, mentor/team-only attribution, future aspiration or negation is not a claimed skill. It is an experimental contextual interpretation of the historical skill-span task, not verified expertise, job eligibility or hiring probability.
- We did not access or score the separately frozen PR12 evaluation examples or labels. Freeze both artifacts before any new independently annotated evaluation. Do not tune against an evaluator's fresh held-out labels.
- Both retrained variants train on 131 documents (15 groups), using only historical and new training splits. The token baseline is frozen at eight epochs, seed 17, to control for added examples. The structured context candidate selects among 4/8/12/16 epochs using the equal mean of **historical development exact-span F1** and **new development exact-span F1**; ties choose the earlier, smaller epoch setting. Twelve epochs selected (0.9151 mean). The selection code does not access historical test annotations until candidate artifact and epoch are frozen. The legacy test regression cannot select/tune a candidate.
- The experiment validates exact annotation boundaries against the original tokenizer, disjoint source groups, unique IDs/text and split identity. Deterministic canonical JSON partition SHA-256s and group manifests are in `context_development_report.json`.

## What the model actually learns

The original token features remain. The additional candidate learns emission coefficients for bounded nearby left/right context words, structural line starts/ends, line lexemes, and generic short heading-like line/section context. It also learns transition coefficients with an averaged sequence-level perceptron and Viterbi decoding constrained only by legal BIO transitions (I cannot follow O/start). There is no hardcoded negation, candidate-attribution or vacancy decision rule and no handwritten ATS score. A heading heuristic supplies features; the model learns how to weight those features, and it can make mistakes. The context model uses a separate version and would require a distinct reviewed serving adapter. Existing worker and score are intentionally untouched.

## Results

All results below are **synthetic development or known regression**, not independent validation:

| Model | Historical dev exact F1 (TP/FP/FN) | New dev exact F1 (TP/FP/FN) | Historical test regression exact F1 (TP/FP/FN) |
|---|---:|---:|---:|
| Original token baseline (historical train, 8 epochs) | 0.9231 (6/1/0) | 0.5333 (20/30/5) | 0.8333 (25/9/1) |
| Retrained token baseline (combined train, 8 epochs) | 1.0000 (6/0/0) | **0.8727 (24/6/1)** | 0.9455 (26/3/0) |
| Context BIO candidate (combined train, 12 epochs) | 1.0000 (6/0/0) | 0.8302 (22/6/3) | 0.8000 (20/4/6) |

The new training examples appear to drive the improvement over the original baseline. The context architecture does not improve the retrained control: on new dev it has the same six false-positive spans and three misses instead of one; it also has lower recall on the historical regression. On author-created new dev, the retrained token model still misattributes **React Native** from a consultant, takes skills from an explicit non-claimed list (**Kubernetes/AWS**), credits a brochure's **Redis**, and splits **Apache** from a third-party vacancy mention. The context model similarly misattributes React Native, accepts future-learning Java/Spring Boot and quoted vacancy Java/React, and misses positively claimed Apache Kafka, natural language processing and RabbitMQ. The exact synthetic error IDs and span texts are in `context_runtime_report.json`. These examples diagnose failure, not general accuracy.

Observed warm single-process inference in the cloud on 24 synthetic development documents (6 historical + 18 new), warmed once, sequential 8 rounds (192 predictions per model), Python standard library, shared cloud CPU:

| Model | Canonical artifact bytes | Median per document | p95 per document | Median 24-doc batch |
|---|---:|---:|---:|---:|
| Original token baseline | 21,309 | 0.1743 ms | 0.4038 ms | 5.6319 ms |
| Retrained token baseline | 52,567 | 0.1918 ms | 0.4763 ms | 5.4061 ms |
| Context BIO candidate | 150,519 | 0.7043 ms | 1.7869 ms | 20.3363 ms |

These are one small local synthetic timing observations, not deployment throughput, memory RSS, parser/upload/HTTP latency or capacity for 100 users. Context is more expensive than the simpler control here. None of the measurements justifies a new broker, cache, sharded database or production architecture complexity.

## Reproducible artifacts

From repository root (Python 3.10+):

```sh
python -B experiments/resume-skills/context_skill_model.py --model /tmp/context-bio-model.json --retrained-model /tmp/retrained-token-model.json > /tmp/context-report.json
diff -u experiments/resume-skills/context_development_report.json /tmp/context-report.json
sha256sum /tmp/context-bio-model.json /tmp/retrained-token-model.json
python -B -m unittest discover -s experiments/resume-skills -p test_context_skill_model.py -v
```

The model files are local generated artifacts; no mutable trained weights are checked into the application. The deterministic canonical UTF-8 JSON byte digests (compact, sorted keys, no trailing newline) are:

- Context BIO: `339908a869c3c70a76a40fea1fa750282fbc8818af40c27a752bbe22e29a11d2`
- Retrained token control: `fbc814123bbc3e66e26a1a109f536e5b7e03db368965a35e7162f2552d2a0571`
- Original baseline (same canonical artifact encoding, eight-epoch weights): `da0a9aa7976433d9f2ebe3aa620c00b2cee9b6fcfce3c7c1010f945a3c2ecc7d`

For inference use `context_skill_model.predict(text, context_model)` or existing `skill_model.predict(text, retrained_model)` in a local experiment. Both preserve half-open Unicode code-point spans. A model output of a span is not proof of expertise. Do not feed real résumé data through an experiment or log raw text/derived reports.

Timing reproduction: train the same original (historical, eight epochs), retrained (combined, eight epochs), and context (combined, twelve epochs) from the pinned data and seed 17; take historical development followed by new development text, warm each model once, then use `time.perf_counter_ns()` around each individual predict and full 24-document iteration for 8 rounds. Compute median and sorted empirical p95 (index floor(0.95 × 192)-1). `context_runtime_report.json` preserves the observed counts, hash, size, synthetic error examples and timing; timings naturally vary by machine.

## Next gate

Freeze both candidates, obtain independent blind annotations from a reviewer not involved in either training or development and confirm exact matches/false positives/misses across negation, third-party/vacancy attribution, multiword boundaries, unseen vocabularies and diverse document formats. Preserve a provenance/license record for consented, independently reviewed real-data evaluation before real integration. Examine coverage/abstention and calibration, not just F1, and retain secure bounded local worker and parser gates. Do not promote on author-created dev numbers or known legacy regression. The existing JobCluster frontend design, live endpoints and model remain unchanged.
