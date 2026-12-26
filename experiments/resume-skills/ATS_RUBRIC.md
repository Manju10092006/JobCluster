# Offline ATS evidence rubric (v1; experiment only)

This is an original, local research adapter to the supervised skill-span prototype in this directory. It uses the existing trained averaged perceptron (`skill_model.py`) and an intentionally narrow, explicit alias registry. **No network, API key, LLM, new dependency, résumé upload route, database or frontend change.** It is not calibrated against a commercial ATS, is not a hiring eligibility or interview likelihood score, and is not ready to serve real résumé traffic.

## Why two scores?

Public descriptions illustrate the distinction, not the proprietary algorithms:

- [Jobscan tutorial](https://www.jobscan.co/jobscan-tutorial): selected job description matching and separate formatting feedback.
- [Resume Worded score help](https://help.resumeworded.com/article/33-how-is-my-score-calculated): weighted résumé feedback rather than averaging all checks.
- [Lever resume parsing](https://help.lever.co/s/article/Understanding-Resume-Parsing): extracting text and fields, with image-only files not handled by its native parser.
- [Greenhouse candidate FAQ](https://support.greenhouse.io/hc/en-us/articles/43418495049499-MyGreenhouse-FAQ-for-Candidates): parsing is fallible and users should review autofilled fields.

These are design references checked December 26, 2026. No applicant data was submitted to any of them. Commercial scoring weights are not reproduced; our fixed weights are engineering choices for a small diagnostic and are not measured performance.

### Readability: observed extracted text, not PDF layout quality

Input must be nonempty native extracted text **with original line boundaries intentionally preserved** (`extraction: native_lines`). A source marked OCR, flattened, unavailable, or text shorter than 50 stripped characters, fewer than 20 letters or containing replacement/control/surrogate characters abstains, rather than returning a misleading zero. This gate is intentionally conservative, not a language or meaningfulness detector.

For admissible input, the versioned diagnostic sums:

| Check | Points |
| --- | ---: |
| Sufficient text passes the gate above | 40 |
| Two or more nonempty lines | 30 |
| At least one recognizable heading has nonempty body text | 30 |

A missing heading or formatting signal earns zero for that check; no requirement for years of experience, number of skills, private contact information, graduation year or demographic data. A perfect 100 only means these three basic text checks passed. The diagnostic cannot measure column ordering, fonts, images, tables, page boundaries or hidden text, and cannot guarantee an ATS parses a document as desired. It never invents dates, qualifications, contact fields or achievements.

The current standalone controller `resume-server/controllers/atsController.js` collapses whitespace, so its existing extraction output **must not be declared native_lines**; a separately verified line-preserving parser and extraction provenance are prerequisites for any runtime integration.

### Job relevance: corroborated selected skill mention coverage

1. A supplied job description is scanned for known aliases, yielding *reviewable candidate skill IDs* only. It does not claim the employer requires every mention. Short/ambiguous skills like plain C, R and Go are deliberately excluded. The supported software vocabulary is finite (see `ALIASES`).
2. The caller explicitly selects canonical IDs from that candidate set; without those selections or a job description, no score is calculated. Unknown or unmentioned selected IDs are rejected. This avoids claiming that preconditions or optional skills have been inferred correctly.
3. The learned model emits exact candidate spans. Separately, a Unicode-boundary, longest-phrase-first matcher extracts known aliases. A corroborated mention requires the same exact span from both, in an identifiable skills, projects or experience section. A link/contact token, simple same-line negation or learning context, a context-sensitive term outside the skills section, or an uncorroborated alias is sent to review. A skill with any review occurrence is not scored. No exact alias occurrence means `not_detected` (not proof the applicant lacks that ability).
4. If the selected set contains any review result, the score is null, not an apparent numeric qualification. Otherwise the score is `100 × number_of_corroborated_distinct_selected_skill_mentions / number_of_selected_skills`, rounded to one decimal. Duplicate mentions cannot inflate it. It is textual evidence coverage, not semantic understanding, verified expertise or a hiring decision.

Example: a synthetic native-text résumé lists Python and PostgreSQL, but does not mention Kubernetes. The selected job criteria are Python, Postgres and Kubernetes. The locally trained model corroborates exact Python/PostgreSQL spans. The diagnostic reports 100 for these text format checks and 66.7 for explicit skill-mention coverage, with Kubernetes `not_detected`. Independent readability and match results neither average together nor use a commercial ATS formula.

The actual model is trained on the pre-existing synthetic training split; its false-positive/generalization limitations from [README](README.md) and [BLIND_EVALUATION](BLIND_EVALUATION.md) still apply. Rule/learned agreement mitigates some false positives but is not independently validated. Context and language handling are limited, especially negation across lines, ambiguous product names, unknown aliases, non-English documents, long skill phrases, and copied job text. No true proficiency, experience duration, education alignment, recruiter feedback, semantic embeddings, or employer requirements are inferred. Keep ambiguity visible; do not convert these outputs to production ATS claims.

## Run locally

From repository root, with Python 3.10+; the rubric and extractor require only the standard library. Use a trusted locally trained model file in an isolated temporary directory; no uploaded model input.

```sh
python experiments/resume-skills/skill_model.py train --model /tmp/jobcluster-rubric-model.json
python experiments/resume-skills/ats_rubric.py --model /tmp/jobcluster-rubric-model.json <<'JSON'
{
  "resume_text": "Technical Skills\nPython, PostgreSQL, and Docker\nProjects\nBuilt a small prototype for an imaginary client.",
  "extraction": "native_lines",
  "job_description": "Python, Postgres, Kubernetes required.",
  "required_skills": ["python", "postgresql", "kubernetes"]
}
JSON
python -m unittest discover -s experiments/resume-skills -p test_ats_rubric.py
```

Choose a different writable local model path on Windows. The tests train the actual previous model from the training split at the previously selected eight epochs. A real-model example verifies both scores and offsets. Controlled predictions isolate the context and corroboration gates. The CLI test executes a subprocess using a disposable model path. These are synthetic contract regressions, not independent accuracy evaluation.

The report contains fixed canonical identifiers, statuses, counts and half-open offsets in Python Unicode code points. It **does not echo raw résumé or job text**, including unrecognized learned spans. Do not treat offsets or skill outputs as anonymous; they remain sensitive derived data. A consumer written in JavaScript must convert code-point offsets before slicing UTF-16 strings. The adapter does not write or persist input; the local caller controls input and output storage. Inputs are limited to 25,000 characters per text and a bounded JSON envelope. Output shows at most 200 learned spans and ten evidence offsets per requirement, with explicit counts and truncation; scoring evaluates *all* occurrences, including hidden ambiguous ones. CLI errors are fixed generic messages, with no path or text echo.

## Before any production use

- Establish provenance and authorization for independent, grouped, annotated holdout data and compare the existing rules, learned model, and conservative agreement method. Track abstention/coverage, precision/recall, unseen-vocabulary and alias confusions alongside parser/readability errors. Do not select weights or tune gates on the final holdout.
- Test native PDF/DOCX extraction with real-but-authorized diverse layouts and OCR separately; only score diagnostic checks backed by actual document evidence. Never claim parsing success based on line breaks alone.
- Evaluate job relevance with independently judged job/resume pairs and explicit skill requirements, including negated, ambiguous and multilingual text. A coverage number is not semantic ranking or interview probability.
- Define a bounded, private local serving path, verified model artifact, ownership and deletion, no raw résumé logs/retention, worker concurrency/timeouts/backpressure, and integration/load/regression tests. Preserve the existing frontend appearance and current API until rollout gates pass.
