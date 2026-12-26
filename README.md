# JobCluster

Job discovery and résumé intelligence for early-career applicants. Search and filter provider listings, keep track of opportunities, and obtain explainable résumé feedback. The existing frontend is preserved.

**Release status (26 December 2026):** the frontend job-result reliability change in [PR #9](https://github.com/Manju10092006/JobCluster/pull/9) was reported live. Full production Google sign-in, résumé upload/history, provider search and backend ownership are not verified. This repository is an actively improved portfolio project, not a certified production-ready service. Do not submit real résumés or credentials to an unverified environment.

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

These branches are not production features until merged, deployed and independently verified. The immediate release priorities are real authentication, private uploads and history, safe parser integration, dependency/security remediation, and recovery/load verification, not adding distributed infrastructure without measured need.

## Contributors

Built by [Manjunath](https://github.com/Manju10092006) and [Snehith](https://github.com/Snehith-0607).

[Manjunath on LinkedIn](https://www.linkedin.com/in/s-manjunath-reddy-51784638a/) · [Snehith on LinkedIn](https://www.linkedin.com/in/snehithb2/)
