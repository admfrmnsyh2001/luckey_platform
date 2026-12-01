'use strict';

/** Earliest plausible lock/unlock event (2020-01-01 UTC). */
const MIN_LOCK_EVENT_MS = 1577836800000;

/**
 * True when `ms` looks like a real epoch-millisecond lock/unlock timestamp.
 */
function isValidLockEventMs(ms) {
  if (!Number.isFinite(ms)) return false;
  return ms >= MIN_LOCK_EVENT_MS && ms <= Date.now() + 86_400_000;
}

/**
 * Return normalized ms or undefined when input must not be persisted.
 */
function normalizeLockEventMs(ms) {
  if (!isValidLockEventMs(ms)) return undefined;
  return Math.round(ms);
}

module.exports = { isValidLockEventMs, normalizeLockEventMs, MIN_LOCK_EVENT_MS };
