'use strict';

// Local fixture only; never import this adapter from a deployed entry point.
// Requires Node 22.13+ with node:sqlite. No real identities or secrets.
const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const { Store } = require('express-session');

class FixtureSessionStore extends Store {
    constructor(filename, { ttlMs = 60_000, now = Date.now } = {}) {
        super();
        if (process.env.NODE_ENV === 'production') throw new Error('Fixture cannot run in production');
        if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error('Invalid fixture TTL');
        this.now = now;
        this.ttlMs = ttlMs;
        this.db = new DatabaseSync(filename);
        this.db.exec(`
            PRAGMA busy_timeout = 2000;
            CREATE TABLE IF NOT EXISTS fixture_sessions (
                sid_hash TEXT PRIMARY KEY,
                body TEXT,
                expires INTEGER NOT NULL,
                revoked INTEGER NOT NULL DEFAULT 0
            );
        `);
        this.read = this.db.prepare('SELECT body FROM fixture_sessions WHERE sid_hash = ? AND revoked = 0 AND expires > ?');
        // Absolute expiration, preserved across writes. Tombstones are retained for the
        // lifetime of this disposable fixture; stale requests cannot resurrect a SID.
        this.write = this.db.prepare(`
            INSERT INTO fixture_sessions (sid_hash, body, expires) VALUES (?, ?, ?)
            ON CONFLICT(sid_hash) DO UPDATE SET body = excluded.body
            WHERE revoked = 0 AND expires > ?
        `);
        this.revoke = this.db.prepare(`
            INSERT INTO fixture_sessions (sid_hash, body, expires, revoked) VALUES (?, NULL, ?, 1)
            ON CONFLICT(sid_hash) DO UPDATE SET body = NULL, revoked = 1
        `);
    }
    key(sid) {
        return createHash('sha256').update(sid).digest('hex');
    }
    complete(callback, operation) {
        let result;
        try { result = operation(); } catch (err) { return queueMicrotask(() => callback(err)); }
        queueMicrotask(() => callback(null, result));
    }
    get(sid, callback) {
        this.complete(callback, () => {
            const row = this.read.get(this.key(sid), this.now());
            return row ? JSON.parse(row.body) : null;
        });
    }
    set(sid, value, callback = () => {}) {
        this.complete(callback, () => {
            const now = this.now();
            this.write.run(this.key(sid), JSON.stringify(value), now + this.ttlMs, now);
        });
    }
    destroy(sid, callback = () => {}) {
        this.complete(callback, () => this.revoke.run(this.key(sid), this.now()));
    }
    touch(_sid, _value, callback = () => {}) {
        // No sliding expiration: reading cannot extend absolute lifetime or revive a session.
        queueMicrotask(() => callback(null));
    }
    close() { this.db.close(); }
}

module.exports = { FixtureSessionStore };
