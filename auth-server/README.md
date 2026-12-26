# Authentication service

Express + Passport Google OAuth and JWT issuance. See the [operator runbook](../docs/OPERATIONS.md) for configuration names, endpoint mapping, secret handling and release gates. The current browser callback places a JWT in a URL; this is **not ready for real account use**. Separate genuine email sign-in and sign-up and a secure callback/session architecture remain necessary. Do not submit passwords to the current simulated email forms.

The Node entrypoint is `server.js`. The auth routes are GET /auth/google, /auth/google/callback, /auth/me, /auth/logout, /auth/google/failure and /health. /auth/user and GitHub sign-in are not mounted in this entrypoint.

For synthetic review only, use isolated loopback setup with no production secrets or provider traffic. [PR #11](https://github.com/Manju10092006/JobCluster/pull/11) contains a separate production-disabled proof-bound OAuth handoff experiment; it does not establish real Google sign-in or durable sessions.

Install locked dependencies with `npm ci --ignore-scripts --prefix auth-server` from the repository root. Do not launch the current auth service on a public interface or use a real account before its release gates are satisfied.
