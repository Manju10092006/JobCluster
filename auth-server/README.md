# Auth Server

Node.js + Express + Passport authentication server with Google OAuth.

## Setup

1. Install dependencies:
```bash
npm install
```

2. Create a `.env` file from `.env.example`:
```bash
cp .env.example .env
```

3. Fill in your Google OAuth credentials in `.env`:
- Get credentials from [Google Cloud Console](https://console.cloud.google.com/)
- Create OAuth 2.0 Client ID
- Add authorized redirect URI: `http://localhost:8000/auth/google/callback`

4. Start the server:
```bash
npm start
```

The server will run on `http://localhost:8000`

## Endpoints

- `GET /auth/google` - Start Google OAuth flow
- `GET /auth/google/callback` - Google OAuth callback
- `GET /auth/user` - Get current logged-in user
- `GET /auth/logout` - Logout user
- `GET /health` - Health check


### OAuth logging and remaining release gate

The auth service logs fixed event names, not redirect URLs, request headers,
or raw provider errors. Do not re-enable URL or error-object logging.

The Google callback still hands off a bearer in the dashboard URL for client
compatibility. Keep production release gated on replacing that handoff (for
example, with a short-lived one-time exchange), and review browser, proxy, and
server handling separately. This logging change is not a credential rotation.

### Separate email sign-up and sign-in (isolated stage only)

Run `node --test auth-server/test/email-stage-http.test.js auth-server/test/log-boundary.test.js`
from the repository root after installing the auth server's locked dependencies.
The test exercises the real service with disposable SQLite and a synthetic
outbox. No external mail or Google requests are needed.

For an interactive local check use Node 24 on POSIX, a fresh mode-0700 directory
outside this repository, `NODE_ENV=email-loopback`,
`JOBCLUSTER_EMAIL_STAGE=true`, `JOBCLUSTER_EMAIL_STAGE_DIR` pointing to that
directory, and `JOBCLUSTER_EMAIL_STAGE_KEY` set to a freshly generated
32-byte hexadecimal key. Set `PORT` to a free non-default port and
`CLIENT_URL=http://127.0.0.1:<same port>`. Use fresh synthetic values for
the app's existing JWT and session secrets and non-production placeholders
for Google settings if you are not testing Google. Visit
`/src/pages/signup.html` or `/src/pages/signin.html` on that origin.
For the check, read the code from the owner-only outbox file in the temporary
directory. Use `@example.test` or `@example.invalid` addresses only. Delete
the stage directory after the session; expired or undelivered outbox files
may remain there until cleanup. Never proxy the stage or expose its directory.

New accounts are created only after verified signup; signin requires an
existing email account. The database stores keyed email and challenge digests
rather than the underlying email/code values. Codes expire after 10 minutes,
are single-use and rate-limited. The stage issues short-lived tokens verified
only by the stage's `/auth/me`; Google is a separate account namespace.
No production route or mail delivery is enabled. Before rollout, use a vetted
transactional mail channel, shared rate-limits and monitored delivery, and
verify same-site sessions, durable identity backups, and hosted sign-in.

### Hosted email: verification checklist (2026-12-19)

- Do not point the loopback SQLite feature at a public host. [Render's free
  service documentation](https://render.com/docs/free) describes ephemeral
  filesystems, 30-day free PostgreSQL expiry, no managed backups on free
  PostgreSQL, and blocked outbound SMTP ports on free web services.
  A test deployment may use disposable data only. For public accounts, prove
  persistence and a restore on an approved durable database, not the web
  service disk. Do not enable billing to get around this restriction.
- For app-owned codes, trial delivery only with a real, approved sender and
  the provider's HTTPS API after the approved environment is configured.
  [Resend's verified-domain documentation](https://resend.com/docs/dashboard/domains/introduction)
  describes domain ownership and DNS checks. Do not treat a host's preview
  subdomain or a provider's test sender as a verified production identity.
- Managed email-link sign-in is a different architecture. The
  [Firebase sending limits](https://firebase.google.com/docs/auth/limits#email_sending_limits)
  list five email-link sign-in emails per day on Spark; do not substitute
  its larger link-generation quota for a sending quota or claim it serves
  a 100-user sign-in test. Do not add a managed identity provider or migrate
  Google accounts as a side effect of this stage.
- On an isolated host first, check expiring single-use codes, consented
  delivery, separate signing keys and session cookies, restart and restore,
  user isolation, rate limits, sign-out, and safe diagnostics. Keep Google
  sign-up and sign-in unchanged until separately verified. Do not release the
  email option just because a health check or test outbox passes.

### Synthetic email-store recovery drill

The existing Node 24 HTTP test also stops the loopback stage, makes a SQLite
snapshot into a fresh private directory and checks its integrity. It copies no
outbox files and clears every pending challenge before startup, keeping account
IDs and quota rows. The restored service rejects consumed, expired, and
pre-restore pending codes; a newly requested code signs in to the same test
account. Both temporary stores are removed at the end.

This is a synthetic, offline recovery check, not a production backup tool.
It reuses the test key to preserve email lookup and does not test session
revocation, older point-in-time snapshots, encryption, or hosted disaster recovery.
