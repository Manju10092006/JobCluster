# JobCluster résumé skill evaluation: data and release gate

This protocol covers extraction of explicit technical skill evidence from résumés.
It is not an employment score, résumé-writing assessment, or proxy for a vendor's
ATS. No public résumé file was downloaded or incorporated in this review.

## What the candidate sources actually cover

| Candidate | Evidence | Decision |
| --- | --- | --- |
| European Commission ESCO | [Official classification download](https://esco.ec.europa.eu/en/use-esco/download) and [reuse statement](https://esco.ec.europa.eu/en/use-esco/download/privacy-statement). Occupation and skill labels, not annotated résumés. | Consider a pinned release as a normalization vocabulary, with provenance and attribution. Publish an alias map separately from the gold labels. Never score it as a résumé test. |
| SkillSpan | [NAACL paper](https://aclanthology.org/2022.naacl-main.366/) and [author repository](https://github.com/kris927b/SkillSpan). Its examples come from job postings. | Candidate for job-description tests after per-source rights review. Not an in-domain résumé holdout. Keep job requirements and candidate evidence on different tracks. |
| dotin annotated résumé corpus | [Paper, §2.1](https://rua.ua.es/server/api/core/bitstreams/ad3f405a-53a2-4487-a96f-5c2a2b935ad2/content#page=2) traces data to Indeed-derived DataTurks résumés and a Kaggle résumé dataset. [README](https://github.com/dotin-inc/resume-dataset-NER-annotations/blob/master/README.md) says names and emails were replaced, and the [repository licence](https://github.com/dotin-inc/resume-dataset-NER-annotations/blob/master/LICENSE) is CC0. | Do not import. This review did not establish permission from the original sources or sufficient de-identification of remaining history, employers, institutions, links and free text. |

| Careerflow ResumeBench v2 | [Dataset card](https://huggingface.co/datasets/Careerflow/ResumeBench) and [author evaluation framework](https://github.com/careerflow/ResumeBench). CC BY 4.0 is listed on the dataset card, but actual files require accepting access terms. The full corpus mixes real-world anonymized, handwritten and synthetic documents; reference labels are structured fields, not exact technical-skill spans. | Metadata only. Do not import the mixed subset without verifying the access terms, source and permissions per document. A clearly identified, authorized synthetic subset could test layout and field extraction separately; do not treat field annotations as token-level skill truth. |
| AuraATS Synthetic Resume NER v2 | [Author dataset card, §§16–18](https://huggingface.co/datasets/sanaullah7964/AuraATS-Synthetic-Resume-NER-12K-v2#18-licensing). Procedurally generated plain text with automated labels, no independent human adjudication and no explicit reuse license. | Do not import or redistribute. Even with permission, report only external synthetic stress tests, not independent real-world validation. |


## Independent evaluation sequence

1. **Approve first.** Keep an access-controlled source record with source owner,
   scope of permission/consent (evaluation, training and redistribution are
   separate), retention, and withdrawal/deletion contacts. Prefer voluntarily
   supplied, locally redacted text under express opt-in, or obtain documented
   original-source rights. Do not use account uploads or raw personal documents
   from other features. Keep résumés, annotations, hashes of raw text and linkage
   keys out of the public repository. Treat redacted text as sensitive too.
2. **Freeze before seeing results.** Write the sampling and labelling rules,
   count needed pilot groups, and assign whole candidates, source cohorts and
   template families to a single split. Check normalized and near-duplicate text
   across splits privately. Lock model, rule version, vocabulary/alias mapping,
   thresholds and metric definition before evaluating the sealed holdout. Use
   a fresh holdout if decisions were tuned after seeing results.
3. **Label evidence, not suitability.** Two reviewers annotate exact
   `[start,end)` character spans in the redacted text without seeing predictions;
   report pre-adjudication agreement and record disagreement rules. Separate
   positive usage/listing, negation, aspiration, employer names, certifications
   without enough evidence, and ordinary words that resemble tool names.
   Never infer proficiency or fill missing skills from title, demographic data,
   school or employer. Compare unique normalized names with the controller; use
   exact spans as an additional metric only for extractors that emit offsets.
4. **Report uncertainty and operational limits.** Publish only privacy-reviewed
   aggregates: per-group/slice support, exact and normalized name precision,
   recall and F1, error categories and paired uncertainty clustered by résumé
   group if there are enough groups. Include difficult words, unfamiliar names,
   formatting, fresher and non-fresher scenarios. Run PDF/OCR and multilingual
   input tests separately from clean-text extraction. Record workload, runtime
   and peak memory separately from model quality. Do not report small cells
   that identify contributors.
5. **Decide before production.** Agree explicit quality, false-positive and
   resource budgets before opening the holdout. If evidence is weak or fallback
   behavior is untested, keep the learned extractor offline and retain the
   current rules. If later released, show evidence spans for user correction,
   suppress unvalidated candidate ranking, and keep inputs and annotations out
   of logs and default retention. Use a separate approved integration and
   rollback plan.

The versioned synthetic pack remains a regression suite, not the sealed
holdout or evidence of real-world accuracy. No candidate source above replaces
the need for independently annotated, provenance-cleared résumé evidence.
