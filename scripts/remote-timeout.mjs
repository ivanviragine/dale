const DEFAULT_REMOTE_TIMEOUT_MS = 60_000;
const MIN_REMOTE_TIMEOUT_MS = 10;
const MAX_REMOTE_TIMEOUT_MS = 10 * 60_000;

export function remoteTimeoutMs(env = process.env) {
  const configured = Number(env.DALE_REMOTE_TIMEOUT_MS);
  return Number.isInteger(configured)
    && configured >= MIN_REMOTE_TIMEOUT_MS
    && configured <= MAX_REMOTE_TIMEOUT_MS
    ? configured
    : DEFAULT_REMOTE_TIMEOUT_MS;
}

export function subprocessTimedOut(resultOrError) {
  if (resultOrError?.timedOut === true) return true;
  const error = resultOrError?.error || resultOrError;
  return error?.code === 'ETIMEDOUT' || error?.errno === 'ETIMEDOUT';
}

export function timeoutMetadata(transport, timeoutMs, resultOrError = null) {
  const error = resultOrError?.error || resultOrError;
  return {
    code: 'TRANSPORT_TIMEOUT',
    transport,
    timeoutMs,
    exitCode: null,
    signal: resultOrError?.signal || error?.signal || null,
    message: `${transport} timed out after ${timeoutMs}ms`,
  };
}

// Accepts either a spawnSync result ({ error, status, signal, stdout, stderr })
// or a thrown execFile/execFileSync error carrying the same fields, so the
// sync and async collectors derive one message from one rule.
//
// Preference order is stderr, then stdout, then the Node-level error message:
// a subprocess that failed and said why said it on stderr; a provider CLI that
// printed a JSON error envelope and exited nonzero said it on stdout; and the
// spawn-level message ("spawnSync git ENOENT") is the only thing left when the
// child never ran. The 1,000-character bound is unconditional — this text ends
// up inside JSON evidence documents and error envelopes that agents read.
export function subprocessErrorMessage(resultOrError, fallbackMessage = 'command failed') {
  const error = resultOrError?.error || resultOrError;
  const stderr = String(resultOrError?.stderr || '').trim();
  const stdout = String(resultOrError?.stdout || '').trim();
  return String(stderr || stdout || error?.message || fallbackMessage).slice(0, 1_000);
}

// The one subprocess transport-failure envelope. Every collector used to
// carry its own copy of this object literal wrapped around the same
// subprocessTimedOut check, and the copies had drifted: different fallback
// codes, an optional `transport`, and one unbounded message.
//
// Pinned decisions:
// - a TIMEOUT is reported as a timeout, never as a generic transport error,
//   so callers can tell "budget elapsed" from "the tool refused";
// - `code` is the child's own string code when it has one (ENOENT and
//   friends) and 'TRANSPORT_ERROR' otherwise. A numeric exec code is an exit
//   status, not a code, and belongs in exitCode;
// - `transport` is always present: an envelope that does not name what failed
//   is not actionable evidence.
export function transportErrorMetadata(resultOrError, transport, timeoutMs, fallbackMessage = `${transport} failed`) {
  if (Number.isFinite(timeoutMs) && subprocessTimedOut(resultOrError)) {
    return timeoutMetadata(transport, timeoutMs, resultOrError);
  }
  const error = resultOrError?.error || resultOrError;
  return {
    code: typeof error?.code === 'string' ? error.code : 'TRANSPORT_ERROR',
    transport,
    exitCode: Number.isInteger(resultOrError?.status) ? resultOrError.status : null,
    signal: resultOrError?.signal || error?.signal || null,
    message: subprocessErrorMessage(resultOrError, fallbackMessage),
  };
}
