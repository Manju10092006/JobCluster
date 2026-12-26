'use strict';

// Isolated synthetic-only HTTP composition. Deliberately not imported by either
// deployed server, does not deliver mail, verify sessions or activate real auth.
const http = require('node:http');
const { performance } = require('node:perf_hooks');
const { normalizeEmail } = require('./emailIdentityStore');

const STAGE = 'jobcluster-email-http-fixture';
const COOKIE = '__Host-jc-email-fixture';
const SESSION_MS = 15 * 60_000;
const BODY_LIMIT = 2048;
const BODY_MS = 5000;
const REQUEST_MS = 10000;
const MAX_ACTIVE = 4;
const MAX_CONNECTIONS = 16;
const ACCOUNT = /^email-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Exactly 32 opaque bytes encoded as unpadded canonical base64url. The trusted
// issuer owns random generation, persistence, owner binding and expiry.
function opaque(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === 32 && bytes.toString('base64url') === value;
}
function exact(value, fields) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === fields.slice().sort().join(','));
}
function requestInput(value, finish) {
  const fields = finish ? ['email', 'mode', 'code'] : ['email', 'mode'];
  if (!exact(value, fields) || !['signup', 'signin'].includes(value.mode)) return null;
  let email;
  try { email = normalizeEmail(value.email); } catch { return null; }
  if (!/@example\.(?:test|invalid)$/.test(email)) return null;
  // Malformed-but-bounded code strings still go through the durable quota;
  // never accept a caller-supplied trusted source or session identifier.
  if (finish && (typeof value.code !== 'string' || value.code.length > 128)) return null;
  return finish ? { email, mode: value.mode, code: value.code } : { email, mode: value.mode };
}
function headers(req, origin) {
  const counts = new Map();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase();
    counts.set(name, (counts.get(name) || 0) + 1);
    if (name.startsWith('x-forwarded-') || name === 'forwarded' ||
        name === 'x-real-ip' || name === 'authorization' || name === 'cookie' ||
        name === 'transfer-encoding' || name === 'content-encoding' ||
        name === 'expect' || name === 'upgrade') return 403;
  }
  if (req.socket.remoteAddress !== '127.0.0.1' ||
      counts.get('host') !== 1 || counts.get('origin') !== 1 ||
      req.headers.host !== new URL(origin).host || req.headers.origin !== origin) return 403;
  if (counts.get('sec-fetch-site') > 1 ||
      (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) return 403;
  if (counts.get('content-type') !== 1 ||
      !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'])) return 415;
  const length = req.headers['content-length'];
  if (counts.get('content-length') !== 1 || typeof length !== 'string' || !/^[1-9][0-9]*$/.test(length)) return 400;
  if (length.length > 4 || Number(length) > BODY_LIMIT) return 413;
  return 0;
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    // An aborted socket can emit a late request error after timeout cleanup.
    req.on('error', () => {});
    const done = (status, value) => {
      clearTimeout(timer);
      req.removeListener('data', data);
      req.removeListener('end', end);
      req.removeListener('aborted', aborted);
      req.removeListener('error', aborted);
      if (status) { req.pause(); reject(status); }
      else resolve(value);
    };
    const data = chunk => {
      length += chunk.length;
      if (length > BODY_LIMIT) { done(413); return; }
      chunks.push(chunk);
    };
    const end = () => {
      // Strict UTF-8. Buffer.toString would silently replace malformed bytes.
      try {
        if (length !== Number(req.headers['content-length'])) { done(400); return; }
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length));
        done(0, JSON.parse(text));
      } catch { done(400); }
    };
    const aborted = () => done(400);
    const timer = setTimeout(() => done(408), BODY_MS);
    req.on('data', data);
    req.once('end', end);
    req.once('aborted', aborted);
    req.once('error', aborted);
  });
}
function reply(res, status, body, cookie) {
  if (res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(body);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store', 'Pragma': 'no-cache', 'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff', Connection: 'close',
  };
  if (cookie) headers['Set-Cookie'] = cookie;
  res.writeHead(status, headers);
  res.end(text);
}
const denied = { error: 'Request denied' };
const unavailable = { error: 'Email authentication unavailable' };
const invalid = { error: 'Invalid request' };
const notVerified = { error: 'Invalid or expired code' };

/**
 * Explicit opt-in, dedicated localhost fixture. No app route is mounted.
 * A session issuer is required even for start; no fake successful login or
 * fallback bearer token. It receives only the proven owner + fixed lifetime.
 * Adapter result is internal; this module never reads/verifies session cookies.
 */
async function startEmailHttpStage(options = {}) {
  const { enabled = false, environment, store, sessionIssuer, approvedSessionIssuer = false,
    port = 0 } = options;
  if (enabled !== true) return null;
  if (environment !== STAGE || process.env.NODE_ENV === 'production' ||
      approvedSessionIssuer !== true || typeof store?.begin !== 'function' ||
      typeof store?.finish !== 'function' || typeof sessionIssuer?.issue !== 'function' ||
      !Number.isInteger(port) || port < 0 || port > 65535) throw Error('email_http_stage_configuration');
  let origin;
  let active = 0;
  const server = http.createServer({ maxHeaderSize: 8192, headersTimeout: BODY_MS,
    requestTimeout: REQUEST_MS, connectionsCheckingInterval: 1000, keepAliveTimeout: 1 },
  (req, res) => {
    // No other routes, query strings, redirects or CORS. Node's parser owns
    // pre-header rejection; host-level transport capacity remains unproven.
    if (req.method !== 'POST' || !['/auth/email/start', '/auth/email/finish'].includes(req.url)) {
      reply(res, 404, denied); return;
    }
    const bad = headers(req, origin);
    if (bad) { reply(res, bad, bad === 403 ? denied : invalid); return; }
    if (active >= MAX_ACTIVE) { reply(res, 503, unavailable); return; }
    active++;
    const deadline = performance.now() + REQUEST_MS;
    let closed = false;
    res.once('close', () => { closed = true; });
    // Timeout does not cancel Mongo or an injected issuer. Keep the request
    // permit until its underlying promise settles. Never issue after timeout.
    const timer = setTimeout(() => reply(res, 503, unavailable), REQUEST_MS);
    const live = () => !closed && !res.writableEnded && !res.destroyed && performance.now() < deadline;
    (async () => {
      let input;
      try { input = requestInput(await readBody(req), req.url.endsWith('/finish')); }
      catch (status) { reply(res, Number.isInteger(status) ? status : 400, invalid); return; }
      if (!input) { reply(res, 400, invalid); return; }
      if (!live()) return;
      // Physical socket is the only source in this fixture; not req.ip,
      // untrusted proxy headers, a caller claim, a cookie or an email address.
      const source = req.socket.remoteAddress;
      if (req.url.endsWith('/start')) {
        const result = await store.begin({ ...input, source });
        if (!exact(result, ['accepted']) || result.accepted !== true) throw Error();
        // Acceptance intentionally reveals no account existence or queue state.
        if (live()) reply(res, 202, { accepted: true });
        return;
      }
      const result = await store.finish({ ...input, source });
      if (!live()) return;
      if (exact(result, ['verified']) && result.verified === false) {
        reply(res, 401, notVerified); return;
      }
      if (!exact(result, ['verified', 'accountId', 'email']) || result.verified !== true ||
          typeof result.accountId !== 'string' || !ACCOUNT.test(result.accountId) || result.email !== input.email) throw Error();
      // No session until committed store success, no email/code forwarded to
      // issuer. No existing cookie is accepted, and issuer must mint fresh ID.
      const issued = await sessionIssuer.issue({ accountId: result.accountId,
        authenticationMethod: 'email', lifetimeMs: SESSION_MS });
      if (!exact(issued, ['handle']) || !opaque(issued.handle)) throw Error();
      if (!live()) return; // orphaned issuance must expire in issuer storage
      const cookie = COOKIE + '=' + issued.handle +
        '; Path=/; Max-Age=900; HttpOnly; Secure; SameSite=Strict';
      reply(res, 200, { verified: true }, cookie);
    })().catch(() => {
      // No request, code, identity, provider, store or session-error logging.
      if (live()) reply(res, 503, unavailable);
    }).finally(() => { clearTimeout(timer); active--; });
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.maxRequestsPerSocket = 1;
  // Give the fixed response deadline precedence over idle socket teardown.
  server.setTimeout(REQUEST_MS + 1000, socket => socket.destroy());
  // Suppress automatic 100 Continue before request validation, upgrade and
  // CONNECT tunneling. No request bodies are processed by these paths.
  const closeSocket = (_req, socket) => socket.destroy();
  server.on('upgrade', closeSocket);
  server.on('connect', closeSocket);
  const denyExpectation = (_req, res) => reply(res, 403, denied);
  server.on('checkContinue', denyExpectation);
  server.on('checkExpectation', denyExpectation);
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      origin = 'http://127.0.0.1:' + server.address().port;
      resolve();
    });
  });
  return Object.freeze({ origin, close: async () => {
    const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await closed;
  } });
}
module.exports = { startEmailHttpStage, STAGE, COOKIE, BODY_LIMIT, MAX_ACTIVE, SESSION_MS };
