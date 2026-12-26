'use strict';

// Only the disposable job-search cache uses these bounds. A Promise deadline
// cannot cancel an already-issued Redis command; keep its slot occupied until
// the underlying promise really settles, even after returning a fallback.
const CACHE_WAIT_MS = 500;
const MAX_READS = 128;
const MAX_WRITES = 16;
const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_QUARANTINE = 128;
const MAX_TTL_MS = 600_000;

function createSearchCache({ redisGet, redisSet }) {
  let reads = 0;
  const writes = new Set();
  const uncertain = new Map();
  let suppressReadsUntil = 0;

  function bounded(operation, fallback, settled, timedOut = () => {}) {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        timedOut();
        resolve(fallback);
      }, CACHE_WAIT_MS);
      // Attach both handlers immediately, including for a rejection arriving
      // after the deadline. No new deadline or slot is created by late work.
      Promise.resolve().then(operation).then(
        value => { clearTimeout(timer); settled(); resolve(value); },
        () => { clearTimeout(timer); settled(); resolve(fallback); }
      );
    });
  }

  function prune() {
    const now = Date.now();
    for (const [key, until] of uncertain) {
      if (until <= now) uncertain.delete(key);
    }
    return now;
  }

  function quarantine(key, until) {
    const now = prune();
    if (until <= now) return;
    if (uncertain.has(key) || uncertain.size < MAX_QUARANTINE) {
      uncertain.set(key, Math.max(uncertain.get(key) || 0, until));
    } else {
      // Do not evict an uncertain key and silently admit its stale value.
      // Under extreme repeated SET timeouts, bypass all search cache reads
      // until the longest possible original timestamp TTL has elapsed.
      suppressReadsUntil = Math.max(suppressReadsUntil, now + MAX_TTL_MS);
    }
  }

  function fits(raw) {
    return typeof raw === 'string' && raw.length <= MAX_CACHE_BYTES &&
      Buffer.byteLength(raw, 'utf8') <= MAX_CACHE_BYTES;
  }

  function rowIsValid(job) {
    if (!job || typeof job !== 'object' || Array.isArray(job)) return false;
    const strings = ['title', 'company', 'location', 'snippet', 'type', 'url'];
    return Object.keys(job).length === 7 && strings.every(key =>
      Object.hasOwn(job, key) && typeof job[key] === 'string') &&
      Object.hasOwn(job, 'salary') && (typeof job.salary === 'string' ||
        (typeof job.salary === 'number' && Number.isFinite(job.salary)));
  }

  async function read(key, admitted = () => {}) {
    const now = prune();
    if (reads >= MAX_READS || writes.has(key) || uncertain.has(key) ||
        now < suppressReadsUntil) return null;
    reads++;
    admitted();
    const raw = await bounded(() => redisGet(key), null, () => { reads--; });
    // A write can be issued while the GET is unresolved. Ignore its value
    // if that key became uncertain before the GET completed.
    if (!fits(raw) || writes.has(key) || uncertain.has(key) ||
        Date.now() < suppressReadsUntil) return null;
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed?.jobs) || !parsed.jobs.every(rowIsValid) ||
          !Number.isSafeInteger(parsed.timestamp)) return null;
      const age = Date.now() - parsed.timestamp;
      // Enforce original creation time even if a delayed SET started its Redis
      // expiry much later. Future/invalid timestamps fail open.
      if (age < 0 || age >= (parsed.jobs.length ? MAX_TTL_MS : 60_000)) return null;
      return parsed.jobs;
    } catch {
      return null;
    }
  }

  async function write(key, jobs, ttlSeconds) {
    if (writes.size >= MAX_WRITES || writes.has(key)) return false;
    const timestamp = Date.now();
    const raw = JSON.stringify({ jobs, timestamp });
    if (!fits(raw) || !jobs.every(rowIsValid)) return false;
    writes.add(key);
    const result = await bounded(
      () => redisSet(key, raw, ttlSeconds),
      false,
      () => { writes.delete(key); },
      () => quarantine(key, timestamp + ttlSeconds * 1000)
    );
    // Only a confirmed success before its deadline clears prior uncertainty.
    // redisSafe's real SET contract resolves true; a late success never reaches
    // this branch because the returned promise already resolved false.
    if (result === true) uncertain.delete(key);
    return result === true;
  }

  return { read, write };
}

module.exports = { createSearchCache, CACHE_WAIT_MS, MAX_READS, MAX_WRITES, MAX_CACHE_BYTES };
