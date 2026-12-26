# Isolated shared session fixture

Run from the repository root with Node 22.13+ (tested on Node 24.24.0):

```sh
npm ci --prefix auth-server --ignore-scripts --no-audit --no-fund
node --test auth-server/test/google-session-return.test.js auth-server/test/shared-session-return.test.js
```

The new test exercises two loopback Express listeners and two independent SQLite
connections. A synthetic pending session is read by the peer, rotated to a
synthetic identity, and returned as an HTTP-only host-only cookie with a clean
303 to the fixture dashboard. Both HTTP listeners and database connections are
then closed and reopened. The active session survives reopening; logout on a
peer invalidates it on the other listener. Absolute expiry is also checked.
The separate adapter test checks that delayed saves cannot revive revoked or
expired identifiers. The disposable database is removed afterward.

This is a fixture, not a deployed store. It does not import or change the
production auth entrypoint, send real email, call Google, or change any UI.
It uses ordinary HTTP on loopback, not production HTTPS/Secure cookies, and
does not verify multiple OS processes, a crash, distinct hosts, simultaneous
OAuth state redemption, real provider callbacks, or scale. Revocation
tombstones are retained for the disposable test; production would need
bounded cleanup and atomic state consumption, an approved durable store,
secure transport, session migration and fail-closed gateway tests. Do not
import this fixture into a deployed entrypoint. Keep hosted Google and email
release gates separate.
