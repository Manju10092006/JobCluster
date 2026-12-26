# Bounded injectable email delivery worker (review-only)

Stacked on durable store review PR21 `30ff64b85122c91317a5084e1f4272b2a0def314`.
This is one-shot orchestration for the encrypted Mongo outbox, not an SMTP
implementation, mail-provider adapter, background service, auth route, session
issuer or production activation. No new dependency, external request, real
address, credential, real send, Google change or UI change. It never treats
an accepted begin request or queued outbox row as delivery.

## Explicit activation contract

A future trusted operator/service must independently authorize and configure
the existing durable store (including actual Mongo replica-set transaction
smoke), then a vetted sender/domain, provider credentials and transport with
explicit deadline and idempotency behavior. This module cannot inspect or
verify provider credentials and has no built-in provider. Do not supply a
transport until those independent gates pass; missing transport or either
explicit enable/approval flag refuses construction before any claim.

```js
// Future trusted service, NOT executed by this patch or the tests with real mail.
const { EmailDeliveryWorker } = require('./server/services/emailDeliveryWorker');
const worker = new EmailDeliveryWorker({
  store: approvedInitializedStore,
  transport: approvedConfiguredTransport,
  enabled: true,
  approvedTransport: true,
  sendMs: 10_000,
});
const status = await worker.runOnce(); // no timer/loop/scheduler is installed
```

The approved adapter must implement the following narrow interface:

- `sendVerification({to, mode, code, expiresAt}, {signal, idempotencyKey})`
  (expiration ISO string, cooperative AbortSignal, stable generation ID as
  idempotency key). The lease ID, lookup HMAC key, encryption key and any
  future session secret are never passed. Plaintext code/address is transient
  sensitive internal data; the adapter must not log it or store it outside the
  authorized delivery contract. Never expose the worker or its payload via a
  public route. The adapter must be asynchronous, respect cancellation,
  enforce its own finite network timeout and map definite provider outcomes
  to the following exact minimal return shapes.
- `{status: 'accepted'}` means actual provider acceptance only, not arrival
  in a mailbox, not ownership verification, and not a successful sign-in.
- `{status: 'rejected', retryable: true|false}` means definite non-acceptance
  confirmed by the adapter. A retryable rejection uses the durable store's
  current generation lease/retry limits; terminal rejection invalidates that
  generation only. A recorded rejection is not a promise a retry remains.
- Any thrown error, timeout, malformed response, missing response, generic
  truthy result or uncertain acceptance is treated as **unknown**, never as
  accepted or as a definitive rejection. Do not return a raw provider object,
  response body, recipient, token or error details.

The worker returns fixed operational status strings only. Status is for
internal monitoring, not the user-facing begin result or mailbox evidence.
There is no raw exception logging.

## Bounds and fencing

Each instance admits one active call and at most one transport attempt per
`runOnce`. No automatic processing loop or internal retry. The transport
budget is min(configured timeout, original lease/challenge time remaining
minus a 500 ms reserve); configured timeout is 1–10,000 ms, default 10,000.
Before entering the adapter, recheck the absolute lease/expiry boundary and
monotonic send budget, so a late-scheduled microtask cannot start an expired
send. On budget timeout signal abort; an accepted promise arriving after the
deadline is no longer trusted for acknowledgement. If the adapter ignores
abort or never settles, the caller returns unknown but **this particular
worker instance stays busy until the actual transport promise settles**.
No accumulation of detached sends in one instance. A late rejection is
handled; a late acceptance is ignored. Cooperative cancellation cannot recall
a request already sent or interrupt synchronous CPU blocking. This is not a
hard OS execution deadline. Store operations have their own command/driver
limits; total `runOnce` duration includes them.

Only a known timely acceptance invokes the store's exact
`acknowledgeDelivery({deliveryId,leaseId})`; only a known timely definitive
rejection invokes its exact `failDelivery` with the terminal flag. Check
both original lease and challenge expiration again before either mutation;
the store independently fences the matching generation and lease. A
false/uncertain store result is unrecorded, never a reason to retry the
mutation here. Unknown claim acknowledgement does not dispatch. An ambiguous
transport outcome leaves the original lease untouched until expiry, avoiding
an early retry. Store-level bounded reclaim may later redeliver the same
generation if valid and remaining attempts permit. A claim superseded after
it was obtained can still reach a provider; the older code is invalid and
stale ack/fail is fenced, but mail already sent cannot be recalled.

This is **not exactly-once delivery**. Provider acceptance with lost
acknowledgement, provider-side work after client cancellation, worker crash
or lease expiration can cause duplicate sends. A future provider should
support stable generation idempotency keys, and the caller should bound the
number of workers globally; this per-instance lock alone does not establish
distributed concurrency or delivery quality. Disable/review an indefinitely
busy worker rather than silently spawning replacements. Synchronize clocks
and monitor expired leases, ambiguous outcomes, claims, retries, queue age
and provider quota using fixed non-sensitive counters. No live monitoring
or operational service is installed.

| Status | Meaning |
|---|---|
| idle | No currently claimable row returned; not proof queue empty/delivered. |
| busy | This worker already has a call or unsettled transport attempt. |
| claim_unavailable | Claim failed or its acknowledgement is uncertain; no send. |
| claim_unusable | Malformed claim or insufficient unexpired time; no send. |
| transport_unknown | Acceptance uncertain; original lease left intact. |
| accepted_by_transport_recorded | Explicit provider acceptance and fenced outbox ack recorded; not mailbox delivery. |
| accepted_by_transport_unrecorded | Provider reported acceptance but lease/expiry/ack prevented recording. |
| definite_rejection_recorded | Definitive non-acceptance recorded by store; retry or terminal per store limits. |
| definite_rejection_unrecorded | Definitive non-acceptance not recorded; no mutation retry here. |

## Verification and remaining gates

```sh
node --unhandled-rejections=strict --test server/test/email-identity-store.test.js
```

The combined deterministic tests use the exact durable store transaction
fixture and invented `example.test` addresses only. They cover the previous
eight durable-store cases plus eight worker cases: fail-closed enable and
approval, strict acceptance, bounded retry/terminal rejection, stable
idempotency key, abort and late settlement including rejection, busy slot,
near expiry/late scheduling and lease fencing, uncertain claim/ack/fail.
Sixteen tests passed in the review run. There was no real transport, email,
provider or network request. The earlier cloud replica-set startup failed.
A subsequent authorized isolated Windows run on MongoDB 8.2.1 passed 16/16
contract tests and 1/1 actual disposable single-member replica-set smoke in
this stack. This verifies the store's local transactions, not real delivery
or hosted readiness. See durable-email-identity.md for exact scope and limits.

Before adding a real provider or auth route: verify the approved durable
Mongo service and backup/restore/failure behavior, choose a credentialed and
authorized sender/provider within no-new-cost constraints, implement and
verify the adapter's actual acceptance/idempotency/deadline behavior with
approved consented test mail only, require independent future session secrets,
same-site authenticated sessions and authorization, trusted source and abuse
controls, and perform staged end-to-end verification/rollback. Keep Google
and existing UI unchanged. No public email option is enabled by this worker.
