# Local atomic Google OAuth state

The local staging adapter uses Passport OAuth2's custom `store` option, a shared private SQLite file, and a conditional DELETE with RETURNING. It binds the random state to the initiating server session, enforces absolute expiration, stores only digests and retains one current state per session. The initiating cookie is persisted without placing state in the session body. It is not wired to the live entrypoint. Use it only with an isolated synthetic provider fixture. Never enable this local file adapter on ephemeral or multi-host deployments; the same atomic consume operation must be implemented by an approved durable shared database, together with secure same-origin sessions, provider and callback validation, rate limiting, retention bounds, monitoring and a production readiness check. SQLite's synchronous locking and expiry cleanup are not a hosted scale claim.

Run on Node 22.13+ after installing locked auth-server dependencies:
```sh
node --test auth-server/test/local-atomic-oauth-state.test.js
```
The tests use fake provider exchange/profile methods and loopback listeners, not a real Google account.
