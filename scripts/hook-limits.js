'use strict';

// Shared hook lifecycle limits. Keep this module dependency-free so pause
// state, repository reconciliation, and the session-repository registry can
// agree on retention without introducing a require cycle.
const PAUSE_EXPIRY_MS = 24 * 60 * 60 * 1_000;
const CURSOR_TTL_MS = 24 * 60 * 60 * 1_000;
const LIFECYCLE_RETENTION_MARGIN_MS = 60 * 60 * 1_000;
const PAUSE_EPOCH_RETENTION_MS = PAUSE_EXPIRY_MS + CURSOR_TTL_MS + LIFECYCLE_RETENTION_MARGIN_MS;

// A prompt hook has a 5s host cap. Pause reconciliation gets the first bounded
// slice; transition publication retains its own lock allowance and output tail.
const PAUSE_RECONCILE_BUDGET_MS = 2_000;
const PAUSE_TRANSITION_LOCK_TIMEOUT_MS = 1_000;

// Stop never begins another checkout when there is too little budget left for
// one useful probe/append unit plus valid host output.
const MIN_CHECKOUT_RECONCILE_ALLOWANCE_MS = 250;
const MAX_CHECKOUT_SLICE_MS = 1_500;

module.exports = {
  PAUSE_EXPIRY_MS,
  CURSOR_TTL_MS,
  PAUSE_EPOCH_RETENTION_MS,
  PAUSE_RECONCILE_BUDGET_MS,
  PAUSE_TRANSITION_LOCK_TIMEOUT_MS,
  MIN_CHECKOUT_RECONCILE_ALLOWANCE_MS,
  MAX_CHECKOUT_SLICE_MS,
};
