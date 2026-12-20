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
