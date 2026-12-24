'use strict';

// Opt-in local staging component; never instantiate from a hosted entrypoint.
// The caller must supply a private persistent directory and a shared session store.
const { DatabaseSync } = require('node:sqlite');
const { createHash, randomBytes } = require('node:crypto');

const digest = value => createHash('sha256').update(value).digest('hex');
const validState = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

class LocalAtomicOAuthStateStore {
    constructor(filename, { ttlMs = 5 * 60_000, now = Date.now } = {}) {
        if (process.env.NODE_ENV === 'production') throw new Error('Local OAuth state store is not a hosted adapter');
        if (typeof filename !== 'string' || !filename || filename === ':memory:' ||
            !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 10 * 60_000) {
            throw new Error('Invalid local OAuth state configuration');
        }
        this.ttlMs = ttlMs;
        this.now = now;
        this.db = new DatabaseSync(filename);
        this.db.exec(`
            PRAGMA busy_timeout = 2000;
            CREATE TABLE IF NOT EXISTS google_oauth_state (
                session_hash TEXT PRIMARY KEY,
                state_hash TEXT NOT NULL,
                expires INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS google_oauth_state_expiry ON google_oauth_state(expires);
        `);
        this.prune = this.db.prepare('DELETE FROM google_oauth_state WHERE expires <= ?');
        this.issue = this.db.prepare(`
            INSERT INTO google_oauth_state (session_hash, state_hash, expires)
            VALUES (?, ?, ?)
            ON CONFLICT(session_hash) DO UPDATE SET
                state_hash = excluded.state_hash, expires = excluded.expires
        `);
        this.consume = this.db.prepare(`
            DELETE FROM google_oauth_state
            WHERE session_hash = ? AND state_hash = ? AND expires > ?
            RETURNING session_hash
        `);
    }
    // Passport OAuth2 state-store interface: store(req, meta, callback).
    store(req, _meta, done) {
        let state;
        try {
            if (!req.session || typeof req.sessionID !== 'string' || !req.sessionID) {
                throw new Error('OAuth state requires a server session');
            }
            state = randomBytes(32).toString('base64url');
            const now = this.now();
            this.prune.run(now);
            this.issue.run(digest(req.sessionID), digest(state), now + this.ttlMs);
            // Ensure express-session persists a fresh initiating session/cookie;
            // neither the raw state nor its digest is stored in the session body.
            req.session.googleStateStarted = true;
        } catch {
            return queueMicrotask(() => done(new Error('OAuth state unavailable')));
        }
        queueMicrotask(() => done(null, state));
    }
    // Passport OAuth2 state-store interface: verify(req, state, meta, callback).
    verify(req, state, _meta, done) {
        let accepted = false;
        try {
            if (req.session && req.session.googleStateStarted === true &&
                typeof req.sessionID === 'string' && req.sessionID && validState(state)) {
                // One conditional DELETE, not read-then-delete. SQLite serializes
                // writes on the same database, so only one matching row can win.
                accepted = Boolean(this.consume.get(digest(req.sessionID), digest(state), this.now()));
            }
        } catch {
            return queueMicrotask(() => done(new Error('OAuth state unavailable')));
        }
        queueMicrotask(() => accepted ? done(null, true) : done(null, false, { message: 'OAuth state unavailable' }));
    }
    close() { this.db.close(); }
}

module.exports = { LocalAtomicOAuthStateStore };
