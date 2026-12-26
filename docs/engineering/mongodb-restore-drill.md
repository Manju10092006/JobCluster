# JobCluster MongoDB backup and restore drill

This is a verified **synthetic disaster-recovery exercise**, not a backup of the hosted application. No existing database, user data, credentials, account, cloud service or application runtime was accessed.

## Evidence — 26 December 2026

Source schema audit: public main `d6d0f1b8e90cdcbcfab95456eb3f94c243db88b4`, [SavedJob](../../server/models/SavedJob.js) and [ResumeHistory](../../server/models/ResumeHistory.js); owner filtering patterns from their controllers. Fixture collection names and indexes follow those models. The fixture uses two fictional owners and no uploaded files.

| Check | Actual result |
|---|---|
| MongoDB server / database tools / PyMongo | 8.2.1 / 100.13.0 / 4.15.3 |
| Isolation | Two fresh standalone processes on separately selected high loopback ports; each owning PID and loopback-only listener checked before connecting. Two unique database names and new storage directories. No default port or existing MongoDB instance used. |
| Source dataset | 3 saved jobs + 3 resume histories; owner A has 2 each, owner B has 1 each; both owners may save the same job ID. |
| Official backup / restore | `mongodump` gzip archive, `mongorestore` into a different empty target instance/database with explicit namespace include/from/to mapping and stop-on-error. 6 restored, 0 failed. Ran twice successfully. |
| Integrity | Canonical BSON Extended JSON SHA-256 of all retrieved documents matched after restore on both runs: `8997f07ae1f11739243bbde55f3123f96f7b5e99012a3ecd087474c4a97415cb`. Counts and normalized index names/key order/unique options matched. |
| Compound unique constraint | Restored saved-job `{ userId: 1, jobId: 1 }` index rejected a duplicate for the same owner; the shared job ID remained valid for separate owners. |
| Owner-scoped data queries | Owner-filtered counts, exact saved-job lookup, history descending sort, cross-owner history ID and saved-job-only lookup returned expected results; data-layer query checks only, not HTTP authentication or full tenant validation. |
| Cleanup | Both owned disposable processes terminated, all clients closed, exact unique fixture scratch directory and archive removed. Cleanup verified on both runs. |

Archive manifest (synthetic, deleted after verification; digest independently rechecked before cleanup):

| Run | Bytes | Archive SHA-256 | Dump / restore |
|---|---:|---|---|
| 1 | 918 | `11f2fd768021e8437c3cc75cfb7512c96360c025cbe6c1118df4e6cae7c3994b` | 0.267 s / 0.496 s |
| 2 (reusable script) | 918 | `ca7b132b2ac1c9e78c5e2de3cce0e963cdad2c8e9cdc4d1f6aa5d35cc4927b78` | 0.174 s / 0.416 s |

Archive bytes/digests can differ between runs due to namespace and metadata; the canonical document digest remained identical. These timings describe six tiny fixture documents, not a production RTO or throughput estimate.

## Reproduce the disposable drill

On Windows with the MongoDB 8.2 server, database tools and Python PyMongo/psutil already installed at the checked paths, run from an isolated checkout:

```powershell
python -I -B scripts/mongodb-restore-drill-windows.py --fixture-only
```

The script accepts no external URI, credentials or database name. It starts only temporary loopback MongoDB servers with auth disabled for the synthetic drill, verifies ownership, uses explicitly selected namespaces and never passes `--drop` to mongorestore. It removes its unique scratch directory after stopping its own processes, including after a normal test failure. **Do not adapt the no-auth settings, terminate logic, or fixture paths for a production server.** Do not install software, enable paid services or run a live recovery merely to reproduce this test.

## Real incident and recovery gates

This drill does not prove that the hosted DB is reachable, that its backups exist, that a live snapshot is consistent, or that any user can restore their data. A hosted DB DNS/connectivity failure is a separate release blocker, not a reason to reset storage. Use the existing authorized provider dashboard/config checks first; never change credentials or DNS blindly.

Before production backup/restore:

1. Confirm the actual database/storage owner, topology, authorized URI, runtime/model versions, secret storage, encryption at rest/in transit, backup access permissions, retention and deletion policy. Establish approved backup frequency, offsite/encrypted destination and recovery-point/recovery-time targets based on measured workload. None of these hosted arrangements was verified here.
2. Identify all canonical data. Saved jobs and resume histories are MongoDB collections; history can reference a file via `storedFilepath` and may include sensitive full JSON. MongoDB dump alone does not include uploaded files/object storage, authentication records in other services, Redis/cache state, secrets, or application configuration. Inventory these separately and coordinate recovery. Do not place backups in GitHub or a public location.
3. Quiesce writers through an authorized maintenance procedure before taking a logically consistent backup, or use the provider's verified consistent snapshot/oplog mechanism appropriate to its topology. The test used quiescent standalone fixtures; no replica-set point-in-time recovery was tested. Record UTC timestamp, namespace, version, digest, size, authorized location and result. Avoid exposing records, tokens or credential-bearing URIs in logs.
4. Restore into a new isolated, empty destination with approved encryption/ACLs and compatible versions. Never overwrite a live database as a first response. Validate archive checksum, namespace, counts, index definitions/constraints, scoped read/delete/write paths under real authentication with controlled synthetic test users, uploaded-file references, and cache invalidation/rebuild policy. A successful restore command alone is not an application-readiness check.
5. Record measured recovery duration and recovered snapshot timestamp/data gap, compare with approved targets, and only consider cutover once data preservation and compatibility are approved. Keep previous storage recoverable. In the event of partial restore, fail closed, preserve evidence, and do not claim the app is recovered until real checks pass.

A production backup schedule, encrypted remote backup, alerting, restore exercise on real-sized authorized data, full authenticated workflow and live recovery were not established in this synthetic drill.
