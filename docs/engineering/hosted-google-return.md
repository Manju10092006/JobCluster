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
