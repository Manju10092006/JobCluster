'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');

const STAGE = 'email-loopback';
const WINDOW_MS = 15 * 60_000;
const LIFE_MS = 10 * 60_000;
const SESSION_CONTEXT = 'jobcluster-email-loopback-session-v2';

function validEmail(email) {
    return typeof email === 'string' && email.length <= 120 &&
        /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@example\.(test|invalid)$/.test(email);
}

function sessionSigningKey(env) {
    // Identity/challenge lookup must survive a restore; sessions must be
    // independently rotatable, without orphaning the persisted accounts.
    const secret = env.JOBCLUSTER_EMAIL_STAGE_SESSION_KEY;
    if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret) ||
        [env.JOBCLUSTER_EMAIL_STAGE_KEY, env.JWT_SECRET, env.SESSION_SECRET].includes(secret)) {
        throw new Error('Email stage requires an independent random 32-byte session key');
    }
    return createHmac('sha256', Buffer.from(secret, 'hex')).update(SESSION_CONTEXT).digest();
}

function enabled(env) {
    return env.NODE_ENV === STAGE && env.JOBCLUSTER_EMAIL_STAGE === 'true';
}

function openStore(env, servedRoot) {
    const { DatabaseSync } = require('node:sqlite');
    const dir = fs.realpathSync(env.JOBCLUSTER_EMAIL_STAGE_DIR);
    const root = fs.realpathSync(servedRoot);
    const relative = path.relative(root, dir);
    const stat = fs.statSync(dir);
    if (!relative || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) ||
        !stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) {
        throw new Error('Email stage requires a private directory outside the served tree');
    }
    const secret = env.JOBCLUSTER_EMAIL_STAGE_KEY;
    if (!/^[a-f0-9]{64}$/.test(secret || '')) throw new Error('Email stage requires a random 32-byte key');
    const file = path.join(dir, 'accounts.sqlite');
    const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
    try {
        const fileStat = fs.fstatSync(fd);
        if (!fileStat.isFile() || (fileStat.mode & 0o077) !== 0 || fileStat.nlink !== 1) throw new Error('Unsafe stage database');
    } finally { fs.closeSync(fd); }
    const db = new DatabaseSync(file);
    db.exec(`
      PRAGMA busy_timeout = 2000;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS account (mail TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS challenge (
          mail TEXT NOT NULL, mode TEXT NOT NULL, digest TEXT NOT NULL,
          expires INTEGER NOT NULL, PRIMARY KEY (mail, mode));
      CREATE TABLE IF NOT EXISTS quota (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL);
    `);
    const hmac = (...values) => createHmac('sha256', Buffer.from(secret, 'hex')).update(JSON.stringify(values)).digest('hex');
    const tx = fn => {
        db.exec('BEGIN IMMEDIATE');
        try {
            const result = fn();
            db.exec('COMMIT');
            return result;
        } catch (err) {
            db.exec('ROLLBACK');
            throw err;
        }
    };
    const prune = now => {
        db.prepare('DELETE FROM quota WHERE expires <= ?').run(now);
        db.prepare('DELETE FROM challenge WHERE expires <= ?').run(now);
    };
    const charge = (key, limit, now) => Boolean(db.prepare(`
      INSERT INTO quota (bucket, count, expires) VALUES (?, 1, ?)
      ON CONFLICT (bucket) DO UPDATE SET count=count+1 WHERE count < ?
      RETURNING count`).get(key, now + WINDOW_MS, limit));
    return { db, dir, hmac, tx, prune, charge };
}

function mountEmailStage(app, express, { env, servedRoot, now = Date.now }) {
    const isEnabled = enabled(env);
    const origin = isEnabled ? new URL(env.CLIENT_URL) : null;
    if (isEnabled && (origin.origin !== env.CLIENT_URL || origin.protocol !== 'http:' ||
        origin.hostname !== '127.0.0.1' || origin.port !== env.PORT)) {
        throw new Error('Email stage requires matching loopback client and server origins');
    }
    const signingKey = isEnabled ? sessionSigningKey(env) : null;
    const store = isEnabled ? openStore(env, servedRoot) : null;
    const local = req => Boolean(store && req.socket.remoteAddress === '127.0.0.1' &&
        req.get('host') === origin.host && !req.get('forwarded') && !req.get('x-forwarded-for') &&
        !req.get('x-forwarded-host') && !req.get('x-forwarded-proto'));
    const noStore = res => res.set('Cache-Control', 'no-store');
    app.get('/auth/email/status', (req, res) => noStore(res).json({ enabled: local(req) }));
    if (!store) return null;
    const { db, dir, hmac, tx, prune, charge } = store;
    const jwt = require('jsonwebtoken');
    const audience = 'jobcluster-email-loopback';
    const stageToken = (account, email) => jwt.sign(
        { id: account.id, email, name: 'Email user' }, signingKey,
        { algorithm: 'HS256', audience, issuer: SESSION_CONTEXT, expiresIn: '15m' });
    const verifyStageToken = (token, req) => {
        if (!local(req)) return null;
        try {
            const claims = jwt.verify(token, signingKey, {
                algorithms: ['HS256'], audience, issuer: SESSION_CONTEXT,
            });
            if (!claims || typeof claims !== 'object' || !validEmail(claims.email) ||
                typeof claims.id !== 'string' || claims.name !== 'Email user' ||
                !Number.isSafeInteger(claims.exp)) return null;
            // Signature alone cannot establish that an account still exists
            // after restoring an older snapshot. Check the keyed email-to-ID
            // binding in the current owner store on every stage verification.
            const account = db.prepare('SELECT id FROM account WHERE mail=?').get(hmac('email', claims.email));
            if (!account || account.id !== claims.id) return null;
            return { id: account.id, email: claims.email, name: claims.name };
        } catch { return null; }
    };

    const run = handler => [
        (req, res, next) => {
            noStore(res);
            if (!local(req) || req.get('origin') !== origin.origin) return res.status(403).json({ error: 'Request denied' });
            if (!req.is('application/json')) return res.status(415).json({ error: 'JSON required' });
            next();
        },
        express.json({ limit: '2kb' }),
        (req, res) => {
            const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
            const mode = req.body?.mode;
            // Sink is intentionally restricted to synthetic addresses, not real mailboxes.
            if (!validEmail(email) ||
                (mode !== 'signup' && mode !== 'signin')) return res.status(400).json({ error: 'Invalid email or mode' });
            try { return handler(req, res, email, mode, hmac('email', email), now()); }
            catch { return res.status(503).json({ error: 'Email authentication unavailable' }); }
        }
    ];
    app.post('/auth/email/start', ...run((_req, res, email, mode, mail, time) => {
        const code = tx(() => {
            prune(time);
            if (!charge('start-global', 30, time) || !charge(hmac('start', mail), 3, time)) return null;
            const account = db.prepare('SELECT id FROM account WHERE mail=?').get(mail);
            if (Boolean(account) !== (mode === 'signin')) return null;
            const fresh = randomBytes(16).toString('hex');
            db.prepare('INSERT OR REPLACE INTO challenge VALUES (?, ?, ?, ?)').run(mail, mode, hmac('challenge', mail, mode, fresh), time + LIFE_MS);
            return fresh;
        });
        if (code) {
            // Owner-readable synthetic mail sink, never sent in API responses or logs.
            const pending = path.join(dir, 'pending-' + randomUUID() + '.json');
            const destination = path.join(dir, 'outbox-' + mail + '.json');
            try {
                fs.writeFileSync(pending, JSON.stringify({ email, mode, code, expires: time + LIFE_MS }), { flag: 'wx', mode: 0o600 });
                fs.renameSync(pending, destination);
            } catch {
                fs.rmSync(pending, { force: true });
                db.prepare('DELETE FROM challenge WHERE mail=? AND mode=?').run(mail, mode);
                // Keep the public response identical to a missing or throttled account.
            }
        }
        return res.status(202).json({ accepted: true });
    }));
    app.post('/auth/email/finish', ...run((req, res, email, mode, mail, time) => {
        const code = typeof req.body?.code === 'string' ? req.body.code.trim().toLowerCase() : '';
        const token = tx(() => {
            prune(time);
            if (!charge('finish-global', 100, time) || !charge(hmac('finish', mail), 8, time) ||
                !/^[a-f0-9]{32}$/.test(code)) return null;
            if (!db.prepare('DELETE FROM challenge WHERE mail=? AND mode=? AND digest=?').run(
                mail, mode, hmac('challenge', mail, mode, code)).changes) return null;
            let account = db.prepare('SELECT id FROM account WHERE mail=?').get(mail);
            if (mode === 'signup') {
                if (account) return null;
                account = { id: 'email-' + randomUUID() };
                db.prepare('INSERT INTO account VALUES (?, ?)').run(mail, account.id);
            }
            return account ? stageToken(account, email) : null;
        });
        if (!token) return res.status(401).json({ error: 'Invalid or expired code' });
        try { fs.rmSync(path.join(dir, 'outbox-' + mail + '.json'), { force: true }); } catch { /* code already consumed */ }
        return res.json({ token });
    }));
    return { verifyStageToken };
}

module.exports = { enabled, mountEmailStage };
