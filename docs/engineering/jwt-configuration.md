# JWT release check

The sign-in service issues HS256 sessions. Configure its strong, randomly generated
`JWT_SECRET` in the secret manager and supply the same value to the Main API and
the standalone Resume API when they are intended to verify those sessions. Keep
staging and production keys separate. Do not use the example value or put a key
in the repository, browser bundle, logs or release report.

Protected middleware in both Node APIs denies access when the key is missing or
blank. Optional identity on the Main API remains anonymous. This does not turn
guest routes into authenticated routes: the standalone Resume API may still run
its public analyzer/health endpoints without configuring a session key.
A passing public health check does not prove that session verification is
configured. Before production promotion, verify each protected route with its
own authorized staging account, and verify that sign-out and unauthorized
requests are handled correctly. Rotating a shared key invalidates existing
sessions; coordinate secret changes and reauthentication across the services.

With dependencies installed in both services, run from the project root:

```sh
node --test server/test/jwt-config-http.test.js server/test/resume-history-http.test.js
```

The loopback harness exercises real middleware and synthetic local credentials;
it does not test deployed accounts, Google OAuth, or a hosted secret store.
