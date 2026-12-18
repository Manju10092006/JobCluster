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
