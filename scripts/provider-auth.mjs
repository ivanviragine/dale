// Classifying a provider CLI authentication probe — `cup auth`, `gh auth
// status` — into the state doctor reports.
//
// This does not belong in exec-probe.mjs, whose charter is deliberately
// provider-agnostic ("is this tool on PATH at all?" / "did it exit zero?");
// ClickUp's JSON envelope shape would break it. It is the same generalization
// classifyGoogleAccessFailure already made for Calendar, and it exists for the
// same reason (#89): a one-bit probe told a user inside a network-denied
// sandbox that a perfectly good credential was "missing or invalid", and sent
// them off to re-enter it.
//
// PINNED DECISION — auth markers are tested BEFORE network markers. Text that
// matches both resolves to the auth branch. Misreading a real credential
// failure as a network blip hides a fix only the user can make and downgrades
// a `fail` to a `warn`; the reverse mistake is the bug being fixed here, but
// it merely leaves the louder, pre-existing behavior in place. There is also
// deliberately NO `unknown` state: an unclassifiable failure resolves to
// `unauthenticated`, which is exactly today's behavior, so this classifier can
// only move a failure off the credentials branch when a marker positively says
// so.
//
// Marker lists stay specific — whole phrases and whole-token error codes. A
// bare `timeout`, `proxy`, or `certificate` substring is too loose: each
// appears in ordinary help and status text, and a marker that fires on
// unrelated output converts a real `fail` into a silent `warn`, the one
// regression this must not introduce.

import { isRecord } from './records.js';
import { compact } from './text.mjs';

// The same one-line bound subprocessErrorMessage applies. It is deliberately
// NOT applied to the payload handed to JSON.parse: truncating a large stdout
// before parsing would turn a valid envelope into a parse failure and drop
// doctor silently onto the fallback path.
const CLASSIFICATION_BOUND = 1_000;

const AUTH_REJECTION_MARKERS = [
  /\b401\b/,
  /\b403\b/,
  /\bunauthorized\b/i,
  /\bunauthenticated\b/i,
  /invalid token/i,
  /token expired/i,
  /\brevoked\b/i,
  /\binvalid_grant\b/i,
  /\bcup init\b/i,
  /\bgh auth login\b/i,
  /not logged in/i,
];

// Node's vocabulary (`cup` is a Node CLI) …
const NETWORK_FAILURE_MARKERS = [
  /fetch failed/i,
  // `request failed` is genuine transport wording on its own ("request
  // failed: Client network socket disconnected before secure TLS connection
  // was established"), but axios — the HTTP client most Node CLIs reach for —
  // reports a response it DID receive as "Request failed with status code
  // 404". A status proves the host answered, so the credential was checked
  // and neither the doctor's `unreachable` nor task-store's "the request never
  // reached the service" repair is true. The exclusion is scoped to this
  // phrase rather than vetoing any text that quotes a status: a proxy tunnel
  // failure legitimately carries one ("tunneling socket could not be
  // established, statusCode=407") and must still read as unreachable.
  /request failed(?!\s+with\s+(?:\w+\s+){0,2}status\b)/i,
  /\bgetaddrinfo\b/i,
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EPIPE|ETIMEDOUT)\b/i,
  /network is unreachable/i,
  /socket hang up/i,
  /timed out/i,
  /unable to verify the first certificate/i,
  /self signed certificate/i,
  /unable to get local issuer certificate/i,
  /tunneling socket could not be established/i,
  // … and Go's, because `gh` is a Go program and shares none of the above:
  // its dial failures read "i/o timeout", "no such host", "connection
  // refused". Without these the GitHub half of this classifier would almost
  // never fire on a real offline machine.
  /no such host/i,
  /could not resolve host/i,
  /connection refused/i,
  /connection reset by peer/i,
  /no route to host/i,
  /i\/o timeout/i,
  /certificate signed by unknown authority/i,
  // gh's own offline hint, which it appends to API connection failures.
  /check your internet connection/i,
];

export function isAuthRejectionText(text) {
  const value = String(text ?? '');
  return AUTH_REJECTION_MARKERS.some((marker) => marker.test(value));
}

export function isNetworkFailureText(text) {
  const value = String(text ?? '');
  return NETWORK_FAILURE_MARKERS.some((marker) => marker.test(value));
}

// The `cup auth --json` envelope, or null when stdout is not one — an older
// `cup` that rejects the flag, a banner, or a truncated write. `authenticated`
// must be a real boolean: a payload missing it answers nothing.
export function clickupAuthPayload(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text.startsWith('{')) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return isRecord(parsed) && typeof parsed.authenticated === 'boolean' ? parsed : null;
}

// Whether a `cup auth --json` probe should be retried as plain `cup auth`.
// True only when the probe actually RAN and ANSWERED with something that is
// not an envelope — an older `cup` that rejects the flag. After a timeout or a
// missing executable the answer is false: a blind re-run would spend
// runQuiet's whole budget twice on exactly the sandboxed, unreachable case
// this classifier exists to make fast.
export function needsPlainAuthFallback(probe) {
  if (probe?.missing || probe?.timedOut) return false;
  return clickupAuthPayload(probe?.stdout) === null;
}

function classificationText(...parts) {
  return compact(parts.filter(Boolean).join(' '), CLASSIFICATION_BOUND);
}

function classifyFailure(text, timedOut) {
  if (isAuthRejectionText(text)) return 'unauthenticated';
  if (timedOut || isNetworkFailureText(text)) return 'unreachable';
  return 'unauthenticated';
}

// Both classifiers take an extended runQuiet result
// ({ ok, missing, status, signal, stdout, stderr, timedOut }) and return one of
// `missing` | `authenticated` | `unreachable` | `unauthenticated`.
export function classifyClickupAuth(probe) {
  if (probe?.missing) return 'missing';
  // A well-formed payload is trusted over the exit status in BOTH directions:
  // `cup` may report authenticated:false while exiting zero, or the reverse.
  const payload = clickupAuthPayload(probe?.stdout);
  if (payload) {
    return payload.authenticated
      ? 'authenticated'
      : classifyFailure(classificationText(payload.error, probe?.stderr), probe?.timedOut);
  }
  if (probe?.ok) return 'authenticated';
  return classifyFailure(classificationText(probe?.stderr, probe?.stdout), probe?.timedOut);
}

export function classifyGithubAuth(probe) {
  if (probe?.missing) return 'missing';
  if (probe?.ok) return 'authenticated';
  // `gh auth status` has no --json; it reports on stderr.
  return classifyFailure(classificationText(probe?.stderr, probe?.stdout), probe?.timedOut);
}
