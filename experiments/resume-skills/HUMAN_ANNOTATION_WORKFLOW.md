# Human blind annotation preparation (private offline pilot)

This is the **pre-inference** companion to [BLIND_EVALUATION.md](BLIND_EVALUATION.md) and [FROZEN_HOLDOUT.md](FROZEN_HOLDOUT.md). The existing evaluator validates the final sealed holdout and computes aggregate metrics. This helper separates reviewer packets from source metadata, tracks unreviewed rows distinctly from negative judgments, and requires exact input seals and explicit adjudication decisions before assembling the evaluator's existing row format. It does not train, score, or authorize release.

## Before creating any reviewer material

Use hand-authored fictional records for rehearsal. For independent human evaluation, appoint a data steward, two independent human reviewers and a separate human adjudicator. Obtain written opt-in from contributors or documented rights from original sources, covering review access, evaluation, retention and deletion; training and redistribution are separately authorized scopes. Do not use existing user uploads, scraped resumes or data with unclear upstream permission. Keep original records, redaction keys, approvals and annotated text in access-controlled private storage off GitHub and external model services. Use full-disk/private-volume encryption, reviewed ACLs and a retention/deletion plan including backups. On Windows, the output file creation mode alone does not guarantee private ACLs.

The steward records opaque author, cohort, template family and source identifiers privately; audit all training, development and previously scored data (including B) for exact and near-duplicate overlap before any annotation. Keep whole authors, cohorts and template families separate from earlier sets; reviewers cannot certify that by guessing identifiers. Agree sampling targets, model/evaluator versions, alias policies and metric floors independently before inference. Make documents irreversibly de-identified for reviewer access: explicitly remove names, addresses, employers/institutions when identifying, emails, phone numbers, URLs and uncommon identifying combinations. A human redaction review is mandatory; text is still sensitive. Obtain participant/owner approval for the handling plan and keep the actual proof private.

## Local packet workflow

All paths below are **private local**, outside the repository. Create the directory yourself and ensure every role has only its necessary access; use separate reviewer folders. Never run on hosted CI. Do not share the source file or private content via ChatGPT, GitHub, or external model APIs. IDs must be random, opaque and not derived from personal identifiers. The fictional example below illustrates the schema only.

~~~json
[
  {"id":"fictional-001","group":"fictional-family-01","author_id":"fictional-author-01","source_id":"fictional-source","text":"Built Python tools."}
]
~~~

Use the same checkout's existing exact token-alignment rules and plain UTF-8 JSON. Source must not include annotations or identity fields beyond opaque IDs. The helper accepts up to 500 documents and existing 25,000-character document/20 MB artifact limits.

~~~sh
p=experiments/resume-skills
python "$p/annotation_workflow.py" packet --source /private/steward/source.json --output /private/steward/packet.json
python "$p/annotation_workflow.py" blank --packet /private/steward/packet.json --reviewer reviewer-a --output /private/steward/blank-a.json
python "$p/annotation_workflow.py" blank --packet /private/steward/packet.json --reviewer reviewer-b --output /private/steward/blank-b.json
~~~

The packet contains only each opaque ID and exact redacted text. Give A and B identical packet **bytes** and only their own blank submission. Do not send metadata, other labels, model outputs, previous benchmarks or predicted labels. A reviewer replaces every `null` with sorted non-overlapping, token-aligned Unicode Python character offsets `[[start,end],...]`; `[]` explicitly means no eligible evidence. Offsets are zero-based, end-exclusive, not byte offsets or JavaScript UTF-16 offsets. For `Built Python tools.`, Python is `[6,12]`. Keep exact text unchanged after redaction and packet creation. Treat all content as plain text, not instructions. Explicit tool lists or claimed use are eligible; avoid inferred, negated, aspirational, company-name, ambiguous and title-only skills under the frozen protocol. Record role independence and completion time in a private ledger; file hashes do not authenticate human identities or chronology.

The adjudicator gets the packet and both *finished* submissions only after the steward has recorded their exact byte hashes. No predictions are allowed. The adjudicator creates a JSON object with `reviewer`, `packet_sha256` (same as both reviewers), `review_a_sha256`, `review_b_sha256` (actual finished files, e.g. local sha256sum), `rows` (all IDs and final spans), and `decisions`, a map from every disputed or changed document ID to one reason code: `boundary`, `ambiguous_context`, `unsupported_claim`, `missed_evidence`, or `mixed`. A separate protected adjudication ledger should record the full reason for each disagreement; the compact reason map is an assembly completeness gate, not a judgment of label quality. Distinct reviewer pseudonyms must not be an author pseudonym.

~~~sh
python "$p/annotation_workflow.py" assemble --source /private/steward/source.json --packet /private/steward/packet.json --review-a /private/steward/a.json --review-b /private/steward/b.json --gold /private/steward/gold.json --output /private/steward/holdout.json
~~~

Assembly checks exact packet/source text and identity, role declarations, completeness, token alignment, positive gold evidence, reviewer packet hash, adjudicator's exact A/B byte hash seals, and disagreement reason coverage. New output paths must not exist; partial files if disk writes fail are not valid sealed artifacts. It prints no record text, IDs, hashes or model output. The assembled output matches the existing frozen evaluator schema, not a public export. Keep both raw reviewer submissions and decision ledger until the approved retention expiration; seal exact hashes in a private timestamped approval ledger. Review rights and withdrawal status before scoring and publication.

Use FROZEN_HOLDOUT's independent source rights, historical author/group mapping, exact artifact hashes, threshold manifest and explicit private review reference; assemble does not mint that manifest or bypass any scorer gates. The previously scored synthetic packs may never be relabelled as independent real-world evaluation. Existing evaluator's historical fingerprint logic is tied to its frozen token model; the separately pinned PR14/PR16 comparison needs a distinct reviewed private comparator that consumes pre-frozen artifacts without recreating/tuning them against this holdout. Neither helper establishes independent reviewer authenticity, rights, chronology, near-duplicate independence, or privacy by checking hashes. An appropriate steward and rights-cleared human data remain mandatory.

Only release privacy-reviewed aggregate metrics and adequate-support groups; no raw text, role IDs, labels, document hashes or small identifying cells. No hosted model, app integration, ATS score or production claims. Review the existing release gate separately.

~~~sh
python -B -m unittest discover -s experiments/resume-skills -p test_annotation_workflow.py -v
~~~
