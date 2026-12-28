'use strict';
const { performance } = require('node:perf_hooks');

// One in-flight required-dependency operation. A timed-out driver promise
// cannot safely be treated as cancelled; its slot remains occupied until
// settlement. After the initial connect succeeds, Mongoose owns reconnects.
function createMongoReadiness({
  configured, connect, ping, connected, optionalCache = () => false,
  log = console, probeMs = 5000, freshMs = 15000, attemptMs = 12000,
  minRetryMs = 1000, maxRetryMs = 30000,
} = {}) {
  if ([configured, connect, ping, connected, optionalCache].some(fn => typeof fn !== 'function') ||
      [probeMs, freshMs, attemptMs, minRetryMs, maxRetryMs].some(ms =>
        !Number.isSafeInteger(ms) || ms < 1) || freshMs < probeMs || maxRetryMs < minRetryMs) {
    throw Error('readiness_configuration');
  }
  let started = false, stopped = false, connectedOnce = false, inFlight = false;
  let lastSuccess = null, timer = null, watchdog = null, failures = 0, state = 'starting';
  const safe = fn => { try { return fn() === true; } catch { return false; } };
  const emit = (next) => {
    if (state === next) return;
    state = next;
    // Fixed state labels only: never interpolate URI, error, host or stack.
    try { log.info('Required database readiness: ' + next); } catch { /* health not dependent on logger */ }
  };
  const unavailable = reason => { lastSuccess = null; emit(reason); };
  const snapshot = () => {
    const configuredNow = safe(configured), connectedNow = safe(connected);
    // An observed disconnect/configuration loss invalidates the old proof.
    // Reconnection alone must not revive readiness without a fresh ping.
    if (!configuredNow || !connectedNow) lastSuccess = null;
    const ready = started && !stopped && configuredNow && connectedNow &&
      lastSuccess !== null && performance.now() - lastSuccess <= freshMs;
    return { ready, database: ready ? 'ready' : 'unavailable',
      cache: safe(optionalCache) ? 'ready' : 'unavailable' };
  };
  const schedule = ms => {
    if (stopped) return;
    timer = setTimeout(() => { timer = null; run(); }, ms);
    timer.unref?.();
  };
  const run = () => {
    if (stopped || inFlight) return;
    if (!safe(configured)) { unavailable('configuration_unavailable'); return; }
    inFlight = true;
    let expired = false, success = false;
    const deadline = performance.now() + attemptMs;
    const pastBudget = () => {
      if (!expired && performance.now() < deadline) return false;
      expired = true;
      if (!stopped) unavailable('operation_timeout');
      return true;
    };
    watchdog = setTimeout(() => {
      expired = true;
      unavailable('operation_timeout');
    }, attemptMs);
    watchdog.unref?.();
    Promise.resolve().then(async () => {
      // stop() may occur before this scheduled microtask begins.
      if (stopped || pastBudget() || !safe(configured)) return;
      if (!connectedOnce) {
        await connect();
        connectedOnce = true;
      }
      if (stopped || pastBudget()) return;
      // Don't create another connection after successful initial connect.
      // The Mongo driver handles recovery from runtime disconnects.
      if (!safe(configured) || !safe(connected)) throw Error();
      await ping();
      if (stopped || pastBudget() || !safe(configured) || !safe(connected)) return;
      lastSuccess = performance.now();
      success = true;
      emit('ready');
    }).catch(() => {
      if (!stopped && !expired) unavailable('unavailable');
    }).finally(() => {
      clearTimeout(watchdog); watchdog = null; inFlight = false;
      if (stopped) return;
      if (success) {
        failures = 0;
        schedule(probeMs);
      } else {
        // A definite failure (or late completion after watchdog) schedules
        // at most one bounded retry, never overlapping driver operations.
        unavailable(expired ? 'operation_timeout' : 'unavailable');
        failures = Math.min(failures + 1, 16);
        schedule(Math.min(maxRetryMs, minRetryMs * 2 ** (failures - 1)));
      }
    });
  };
  return Object.freeze({
    snapshot,
    start() {
      if (started || stopped) return;
      started = true;
      run();
    },
    stop() {
      stopped = true;
      clearTimeout(timer); timer = null;
      clearTimeout(watchdog); watchdog = null;
      lastSuccess = null;
    },
  });
}
module.exports = { createMongoReadiness };
