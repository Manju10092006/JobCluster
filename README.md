# JobCluster

Job discovery and résumé intelligence for early-career applicants. Search and filter provider listings, keep track of opportunities, and obtain explainable résumé feedback. The existing frontend is preserved.

**Release status (26 December 2026):** the existing frontend visual identity is preserved. [PR #9](https://github.com/Manju10092006/JobCluster/pull/9) improves frontend request handling, and [PR #19](https://github.com/Manju10092006/JobCluster/pull/19) corrects résumé-score and saved-job presentation; both are merged and the frontend asset was verified on Vercel. Hosted end-to-end workflows are not verified. The main jobs API has failed dependency DNS/readiness checks; see the [operational runbook](docs/OPERATIONS.md). Do not submit real résumés or credentials to an unverified environment. This is an actively developed portfolio project, not a certified production-ready service.

## Architecture

| Component | Responsibility |
|---|---|
| `client/` | Static HTML, CSS and JavaScript; Vercel configuration in `client/vercel.json`. |
| `auth-server/` | Express, Passport Google OAuth and JWT issuance; email authentication is not yet a working production feature. |
| `server/` | Express main jobs API, Jooble integration, saved jobs, profile, dashboard and a separate ATS/history implementation; MongoDB with Redis caching. |
| `resume-server/` | Standalone Express ATS parser and scoring, with PDF, DOCX, TXT and image/OCR code paths. Also contains separate jobs and Redis saved-job routes. |
| `experiments/resume-skills/` | Offline learned skill-span extraction and evaluation; not the pipeline currently serving the dashboard. |
| `server/python-worker/` | Experimental Python worker/queue code. RabbitMQ/Celery and Docker files exist, but an end-to-end worker deployment is not verified. |

See the [operator runbook](docs/OPERATIONS.md) for exact endpoints, data handling, environment variable names, deployment checks, security blockers, incident response and backup/restore procedure.

## Reproduce offline checks first

Use a clean checkout. Install locked dependencies only in an isolated development workspace; do not copy production environment files or use an applicant's documents.

```bash
git clone https://github.com/Manju10092006/JobCluster.git
cd JobCluster
node --test tests/resume-score-truth.test.cjs
npm ci --ignore-scripts --prefix resume-server
python -m unittest discover -s experiments/resume-skills
```

The [NLP experiment guide](experiments/resume-skills/README.md) describes reproducible synthetic training/evaluation and performance commands. Its scores are not evidence of real-applicant accuracy or commercial ATS compatibility.

For the frontend, use a loopback static server with synthetic intercepted requests as described in the runbook. The current frontend contains hard-coded hosted API origins; **do not open it with real credentials or files from a local test server** unless outbound traffic is explicitly blocked and fixture routes are installed. Do not use the root Docker configuration as a verified installation method: it still references an unresolved Python build/worker layout.

## Engineering milestones

| Change | Evidence and scope |
|---|---|
| [PR #9: frontend search resilience](https://github.com/Manju10092006/JobCluster/pull/9) | Merged; 390px and 1440px synthetic Chromium checks for stale requests, deduplication and failure/empty states. Frontend rollout reported verified separately; no backend release implied. |
| [PR #8: bounded provider/ranking](https://github.com/Manju10092006/JobCluster/pull/8) | Draft; synthetic provider/Redis route tests, frontend contract checks and mobile/desktop browser regression. Lexical ranking within provider pages, not independent semantic relevance or production-scale evidence. |
| [PR #10: local ATS evidence experiment](https://github.com/Manju10092006/JobCluster/pull/10) | Draft; 26 rubric/worker tests and 20 native-document tests, no live integration. Separates extracted-text readability from job-skill mention coverage. |
| [PR #11: OAuth handoff](https://github.com/Manju10092006/JobCluster/pull/11) | Draft, production-disabled; 11 Node tests including loopback and synthetic browser flow. |
| [PR #12: frozen synthetic challenge](https://github.com/Manju10092006/JobCluster/pull/12) | Draft; 30 fictional snippets, learned exact span F1 57.93%; four file-backed tests. |
| [PR #13: training comparison](https://github.com/Manju10092006/JobCluster/pull/13) | Draft; eight tests, deterministic artifacts, synthetic development comparison. |
| [PR #14: second blind synthetic holdout](https://github.com/Manju10092006/JobCluster/pull/14) | Draft; 36 fictional snippets, two AI reviewers + third AI adjudication, eight tests. Retrained token candidate F1 63.69% vs original 56.62%; misses and false positives remain. Not human-reviewed real résumés. |
| [PR #19: truthful dashboard results](https://github.com/Manju10092006/JobCluster/pull/19) | Merged; actual deployed dashboard asset checked against the Git blob; original UI styling preserved. |
| [PR #25: offline CI](https://github.com/Manju10092006/JobCluster/pull/25) | Merged; hosted GitHub Actions runs passed the Node contract and isolated synthetic browser checks. |
| [PR #27: dependency DNS diagnosis](https://github.com/Manju10092006/JobCluster/pull/27) · [PR #28: restore drill](https://github.com/Manju10092006/JobCluster/pull/28) | Merged operational documentation and fixture-only tooling; two separate disposable MongoDB backup/restore runs restored all six documents and indexes with owner-query checks. Not a production backup or recovery-time result. |
| [PR #16: local NLP upload staging](https://github.com/Manju10092006/JobCluster/pull/16) | Draft; generated TXT, PDF and DOCX through a local HTTP and supervised token-tagger path; no external LLM API. Not connected to production. |
| [PR #23](https://github.com/Manju10092006/JobCluster/pull/23) · [PR #24: backpressure experiments](https://github.com/Manju10092006/JobCluster/pull/24) | Drafts; synthetic concurrent burst experiments exposed overload. Sequential retry recovery is not a 100-user production capacity claim. |
| [PR #5: multipart upload security](https://github.com/Manju10092006/JobCluster/pull/5) · [PR #20: save ownership](https://github.com/Manju10092006/JobCluster/pull/20) · [PR #29: dependency readiness](https://github.com/Manju10092006/JobCluster/pull/29) | Drafts; dependency upgrade, owner-scoped queries, and fail-closed startup/readiness tested locally and in hosted CI. Not deployed. |
| [PR #21](https://github.com/Manju10092006/JobCluster/pull/21) · [PR #22](https://github.com/Manju10092006/JobCluster/pull/22) · [PR #26: email authentication staging](https://github.com/Manju10092006/JobCluster/pull/26) | Drafts; encrypted outbox, durable verification identity, bounded delivery worker and loopback HTTP tests; no real delivery, production session issuance or accounts verified. |
| [PR #30: semantic-ranking negative benchmark](https://github.com/Manju10092006/JobCluster/pull/30) | Draft; pinned offline MiniLM model, eight synthetic ranking groups and 40 fictional jobs; poor first-result precision, so no release or market relevance claim. |

### Recovery and release evidence

- [Fixture-only MongoDB backup and restore drill](docs/engineering/mongodb-restore-drill.md): official tools, isolated Windows processes and integrity checks. Never use the fixture's unauthenticated settings on a production server.
- [Offline regression workflow](.github/workflows/offline-regressions.yml): read-only GitHub Actions checkout and synthetic browser routes; no real applicant credentials or external APIs.
- [Operations and deployment](docs/OPERATIONS.md): service ownership, secrets, dependency DNS, backup and recovery actions, and production acceptance gates.

The draft branches are not production features until merged, deployed and independently verified. The immediate release priorities are real authentication, private uploads and history, safe parser integration, dependency/security remediation, and recovery/load verification, not adding distributed infrastructure without measured need.

## Contributors

Built by [Manjunath](https://github.com/Manju10092006) and [Snehith](https://github.com/Snehith-0607).

[Manjunath on LinkedIn](https://www.linkedin.com/in/s-manjunath-reddy-51784638a/) · [Snehith on LinkedIn](https://www.linkedin.com/in/snehithb2/)
