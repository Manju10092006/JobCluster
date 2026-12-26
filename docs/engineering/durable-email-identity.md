# Durable verified email identity / challenge / encrypted outbox (review dependency)

This is a review-only **Mongo-backed persistence dependency** for a future
real email sign-up and sign-in alongside Google. Current main at
`a3858ef4ac7db593283f209317825af35f20373d` still has its separate Google auth
entrypoint. PR1 at `15f201c698b56652c49879de7263d244d85e5753` contains the
loopback synthetic SQLite email-code/session stage (including independent
stage signing-key rotation); PR11 at `f1692bf3e57f12ec08739db69760e186e5b2c966`
contains a proof-bound OAuth handoff stage. This dependency does not duplicate,
mount, bypass or replace those flows. No frontend, Google buttons, cookies,
session JWT issuer, current auth route, external API, provider integration,
database configuration or deployment is changed. It never sends email.

## Explicit configuration and transaction requirement

The existing main server uses Mongoose 7.8.7 / MongoDB Node driver 5.9.2 in
its locked dependencies. This module takes an **already approved connected
MongoClient** and an explicit database name from a future trusted service;
it does not connect to a host, read a production URI, or fall back to SQLite,
an in-memory store, Supabase or any other provider. No new dependency.
Require `enabled: true`, separate randomly generated 32-byte lower-case hex
lookup/HMAC and outbox/AES-GCM keys, and explicit successful initialization.
A separate future session signing key is also required at the auth integration
boundary, never reused from either store key or the existing Google JWT secret.

Initialization checks Mongo hello for replica-set or mongos transaction
support, creates uniquely named collections/indexes, and fails closed on
standalone Mongo, missing configuration or initialization failure. Use a
supported Mongo deployment with multi-document transactions, majority write
concern, adequate resources, TLS, least-privilege roles and verified durable
storage. The actual approved service and free/budget/backup constraints have
not been established; do not provision or enable billing from this experiment.
The injected client must set bounded server-selection/connect/socket timeouts.
Commands use a 4-second maxTimeMS where the driver/server supports it,
majority/snapshot transactions, primary read preference and at most three
transaction attempts/three commit acknowledgements. These are bounded retry
counts, not a hard wall-clock HTTP SLO. A transaction with unknown commit
outcome is not rerun and the result is explicitly uncertain.

```js
// Future trusted service only, after independently authorized client setup.
// No such service is connected or mounted by this patch.
const { EmailIdentityStore } = require('./server/services/emailIdentityStore');
const store = new EmailIdentityStore({
  enabled: true, client: approvedMongoClient, databaseName: approvedDatabaseName,
  lookupKey: independentLookupKey, outboxKey: independentOutboxKey,
});
await store.initialize();
```

## Stored data and invariants

Four versioned collections (`jc_email_identities_v1`,
`jc_email_challenges_v1`, `jc_email_quotas_v1`, `jc_email_outbox_v1`):

- Identity key is a domain-separated HMAC of a normalized email. Stable
  opaque `email-UUID` ID is unique and created **only after verified
  signup**. Signin needs an existing email identity. No automatic linkage to
  a Google identity, even if the email text is similar. Conservative ASCII
  mailbox subset: trim surrounding whitespace, preserve local-part case,
  normalize domain case only, no provider-specific aliases/dot/plus
  collapsing. Internationalized addresses and a broader mailbox policy are
  separate design work; deliberate case distinction avoids assuming provider
  equivalence but may permit distinct user-visible accounts.
- Challenge key is HMAC of identity and mode; digest binds the exact fresh
  cryptographically random 128-bit code to identity, mode and generation.
  One current challenge per identity/mode; 10-minute explicit expiry.
  New requests supersede older challenge/outbox generations. A successful
  consume deletes the challenge and outbox and creates or returns the
  verified identity **in one transaction**. Concurrent/replayed verification
  can never issue a second successful consume for a generation. The
  transaction rechecks expiry immediately before consuming; TTL cleanup is
  not trusted for authorization.
- Quotas are HMAC-keyed global, trusted-source and email fixed 15-minute
  buckets. Start limits 100 / 20 / 3; finish limits 300 / 50 / 8, respectively.
  All counters are read before any increment in the same transaction; an
  exhausted scope does not partially charge other scopes. Invalid code
  attempts for structurally valid email/mode/source are charged. The caller
  must provide an opaque trusted source identifier derived from an actual
  trusted network/perimeter, not request bodies or arbitrary forwarded
  headers. Raw source, email and code are not stored in plaintext or logs.
  Fixed windows allow boundary bursts, and clocks must be synchronized.
  These constants are conservative review values, not validated throughput,
  distributed abuse protection or 100-user production capacity.
- Outbox row and challenge are created in the same transaction. The envelope
  stores email, code and mode encrypted under AES-256-GCM with independent
  random 96-bit IV, authentication tag and associated data binding the
  delivery/generation ID, challenge key and original expiry timestamp.
  HMAC identity, challenge and quota domains are separately labeled.
  Encrypted envelope integrity is checked against the current challenge
  before plaintext can be returned to a trusted future delivery worker.
  The database still contains sensitive metadata and pseudonymous HMACs;
  encryption of one envelope is not database encryption/anonymous data.
  Encrypt the entire database/backups at rest and protect keys separately.

The public route (not implemented) must treat valid begin calls identically:
`{accepted:true}` means the request was processed, never that an address
exists, was queued or was delivered. Throttled, missing signin identity or
already-existing signup all share that result. A valid finish returns an
internal verified binding (or `{verified:false}`), **not a token**. Never
serialize the internal plaintext email binding or delivery envelope as a
public response. A public route must add strict body/origin/CSRF/security,
generic status and error responses, abuse monitoring, timing review,
request budgets and actual account/session authorization. Equal response
shape alone does not establish constant-time enumeration resistance.

## Delivery contract (no provider implemented)

A separately approved, credential-configured, bounded mail worker may call
`claimDelivery({enabled:true})` only after its provider, sender/domain and
transport have been validated; the method otherwise rejects before claiming.
The returned plaintext is a trusted internal delivery payload, not a log,
UI or API response. The separate [bounded injectable delivery worker](email-delivery-worker.md)
implements one-shot lease/timeout/result orchestration, not a credentialed
provider adapter or dispatch loop. There are no SMTP credentials, test sends
or real mailbox access. Do not enable a
claim worker in hosted production without these independent gates.

One atomic lease (30 seconds, max three attempts) captures a current
generation and uses a fresh lease UUID. Expired leases may be reclaimed;
stale lease acknowledgement or failure cannot delete/retry another lease.
Expired or superseded challenges do not return delivery plaintext. A failed
delivery retries with bounded backoff (5/10/20 seconds as applicable); terminal
failure removes only that generation and its challenge. A successful
`acknowledgeDelivery` removes the encrypted outbox row, leaving the valid
challenge for the recipient. The worker must use an idempotency key equal to
delivery ID, enforce a send deadline shorter than its lease, and acknowledge
only confirmed provider acceptance. An acknowledgement loss/worker crash or
provider timeout can lead to duplicate sends; a superseded previously issued
mail cannot be recalled, but its code is invalid. The worker must not claim
mail delivery just because queued or provider-accepted. There is no
exactly-once email guarantee or real transport test.

## Recovery and operational gates

TTL indexes on challenges, quotas and outbox support eventual cleanup;
explicit timestamps guard verification/lease independent of TTL delay.
Monitor backlog/expiry, quota exhaustion, transaction retries and uncertainty
with fixed event names only, never raw errors, codes, addresses, keys or
payloads. Use separate key custody and access controls. Losing the stable
lookup key or replacing it without migration orphans keyed identities; losing
the outbox encryption key prevents decrypting existing pending mail. Drain or
invalidate pending challenges/outbox before rotating that key, and use a
separate independently rotatable future session key.

If transaction commit is uncertain, do not blindly repeat the transaction
or issue a session. A new begin through the usual quota/verification flow
supersedes older generations. An uncertain signup consume may already have
created the account; a subsequent verified signin can recover the same
identity without duplicate creation. For a restored older database snapshot,
stop consumers and auth first, restore into an isolated approved database,
verify integrity/identity mapping and backups, remove all pending challenges
and outbox before accepting connections, assess restored quota loss, retain
the stable lookup key, independently rotate/revoke sessions, then run a
consented staged verification. No Mongo backup/restore or session revocation
was tested here; those remain release gates. Do not restore pending verification
codes or queue mail from a historical snapshot.

## Verification

```sh
npm ci --prefix server --ignore-scripts --no-audit --no-fund
node --unhandled-rejections=strict --test server/test/email-identity-store.test.js
```

The deterministic transaction-contract fixture uses snapshots, optimistic
conflicts and injected commit/write failures. It verifies strict configuration,
index definitions, encryption/no plaintext in fixture storage, concurrent
single-use consumption, stable ID, expiry during verification, all quotas,
generation/lease/retry fencing, envelope integrity, rollback and bounded
ambiguous acknowledgement. The stacked delivery worker tests additionally
exercise explicit approval, acceptance/rejection/unknown outcomes, timeout,
late settlement and lease fencing using fake transport only. This is **not
actual Mongo transaction evidence or real mail delivery evidence**.

An optional independently disposable local Mongo replica-set smoke is provided:

```sh
JOBCLUSTER_EMAIL_MONGO_SMOKE_URI='mongodb://127.0.0.1:27019/?replicaSet=fixture-rs&directConnection=true' \
  node --unhandled-rejections=strict --test server/test/email-identity-mongo-smoke.cjs
```

Use a newly started disposable loopback Mongo replica set, not an existing
user or production database. The test accepts only exact credential-free
loopback direct-connection URI with replica-set parameter, creates a random
fixture database and drops only that database in cleanup. It checks real
atomic consume/identity persistence, encrypted outbox, stale lease fencing
and TTL index configuration, using invented `example.test` data with no send.
Without this explicitly configured test server it is skipped. A later Windows
run verified the disposable single-member transaction smoke (see below).
Multi-node failover, backup/restore, provider delivery and hosted auth remain
unverified. Require those checks and approved service
identity/configuration/cost/rollback before any route or user-facing email
sign-in is enabled.

Independent review (2026-12-26): eight deterministic tests passed. MongoDB Community 7.0.50 was obtained from the [official release archive](https://www.mongodb.com/try/download/community-edition/releases), checksum verified, and the executable version confirmed. The isolated cloud environment refused a loopback-only disposable server's startup with an operating-system permission error, before replica-set initialization. That cloud attempt could not verify real transactions. No production database or account was accessed.

### Subsequent Windows verification (2026-12-26)

The exact four pinned implementation and test blobs in stacked PR22 were checked in an isolated Windows test directory. Node 22.14.0, Mongoose 7.8.7, MongoDB driver 5.9.2 and MongoDB Community 8.2.1 (maxWireVersion 27) were used. Contract tests passed **16/16**; the optional real Mongo test passed **1/1** on a freshly initialized single-member replica set bound to loopback on a random port. The actual database assertions verified concurrent exactly-one consumption, stable identity across store instances, raw email/code absent from persisted fixture documents, stale lease fencing and TTL indexes. The disposable database, process and temporary files were cleaned up. The earlier cloud startup failure is superseded only for this local transaction smoke. No real user data, email provider, hosted sessions, backup/restore, multi-node failover or production service was tested.
