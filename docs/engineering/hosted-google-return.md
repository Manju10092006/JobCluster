# Hosted Google return preflight

Use the exact candidate commit and run from the repository root:

```sh
node --test auth-server/test/release-route-contract.test.js auth-server/test/log-boundary.test.js
JOBCLUSTER_CHECK_HOSTED_GOOGLE=1 node --test auth-server/test/log-boundary.test.js
```

The second command is an opt-in release gate, expected to fail for the current
configuration. It calls the actual callback handler inside the offline test
harness with a synthetic credential and reports fixed blocker names, not the
redirect URL or its parameters. It does not contact Google, Render or Vercel.

The repository's callback uses the extensionless dashboard path while the
client rewrite sends that path to the landing document. Separately, the
callback includes a bearer token in its initial URL; deleting the parameter
in browser JavaScript cannot undo its exposure to the initial request.
Changing just the rewrite is not a safe fix. Replace URL bearer delivery with
a reviewed server-managed session handoff, then verify a clean callback reaches
the existing dashboard. Keep the Google controls and visual layout unchanged.

The routing model covers only this repository's simple literals and current
catch-all. Passing does not prove Vercel's deployed configuration, real OAuth,
session isolation or production readiness. Verify the configured project root,
preview routes, hosted session behavior and log handling separately before
promotion. Do not use real credentials in this local test.

### Isolated post-provider session handoff

`node --test auth-server/test/google-session-return.test.js` runs a real
loopback Express server using the existing `express-session` dependency. It
starts with a disposable pre-authentication session, injects only a synthetic
already-verified identity, then rotates and explicitly saves the session before
returning a clean dashboard path. It checks the old session and a signed-out
visitor cannot read the dashboard. The cookie is host-only and HttpOnly. It
is not Secure only because this isolated test uses loopback HTTP.

This fixture is not a deployed route, provider test, OAuth state validation,
or deployed browser test. MemoryStore is test-only and never suitable for
production. Before integrating, verify OAuth state and identity through the
real provider in staging, select a canonical origin that can set and read the
same Secure cookie, attach a durable shared session store, and verify routing,
sign-out, expiry, and account isolation. The existing hosted preflight remains
blocked until the actual callback and hosting configuration are migrated.

### OAuth state on the actual callback route

With the locked auth-server dependencies installed, run:

    node --test auth-server/test/google-state-http.test.js

The test mounts the actual Express entrypoint with the real Passport Google
strategy and substitutes only the provider responses and application token.
It checks that the initiating session carries a one-use state, invalid or
missing state never reaches provider token exchange, and a matching callback
still reaches the existing application redirect. It does not contact Google.
A top-level GET return can carry the SameSite=Lax session cookie.

This does not replace the current URL bearer handoff or verify hosted sign-in.
A canonical HTTPS origin, Secure cookies, shared session storage across
instances, and the hosted redirect gate remain separate release requirements.

### Canonical HTTPS topology and cookie configuration

`node --test auth-server/test/canonical-google-topology.test.js` checks
the narrow route/cookie model. Separately run its actual source gate:

```sh
JOBCLUSTER_CHECK_CANONICAL_GOOGLE=1 JOBCLUSTER_EXPECT_AUTH_UPSTREAM_ORIGIN=https://backend.example node --test auth-server/test/log-boundary.test.js
```

Use the intended nonsecret HTTPS auth service origin in place of the example
when a candidate deployment configuration exists. This synthetic harness sets
a canonical callback URL at the frontend origin, captures the actual Passport
callback configuration and Express session options, and reads both real Google
controls and the actual Vercel rewrites. It does not assert deployed env values
or contact any service.

The model requires both unchanged-looking Google controls to start at relative
`/auth/google`. Literal auth start, callback, failure, current-user, and logout
paths must each proxy to the exact corresponding auth-service HTTPS path before
the broad landing rewrite. Unmodeled routing features fail closed. The
session cookie must be Secure, HttpOnly, host-only, root-scoped and SameSite=Lax;
the configured store must explicitly have a session-store interface rather than
implicit/explicit MemoryStore. This gate is expected to fail on the current
review branch: direct external Google links, no auth proxy rules, insecure
cookie and implicit MemoryStore. It is separate from the existing no-token
dashboard callback gate. Do not switch the existing links or routing to these
candidate settings until the real callback and server-owned account/session
forwarding are implemented together.

Passing only proves the modeled static topology and configuration shape, not
proxy behavior, trusted forwarding, durable storage, session rotation, logout
method/origin protection, OAuth provider registration or real identity. Verify
all of those plus the separate email signup/signin release path in isolated
staging before changing production; local synthetic email endpoints remain
disabled in production.
