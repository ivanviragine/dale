// Talking to a sibling DALE CLI: the budget to allow it, and how to read its
// reply. Three collectors — work-status, standup, and activity-reconcile —
// each spawned task-store or work-context and hand-rolled both halves.
//
// The budget was where that hurt: two of the three allowed the child its own
// remote budget PLUS headroom, and the third allowed exactly the child's
// budget, so a parent killed a task-store child that legitimately spent its
// full remote allowance. That is a timeout the child could never win.

import { isRecord } from './records.js';
import { normalizeExecError } from './exec-async.mjs';
import { remoteTimeoutMs, transportErrorMetadata } from './remote-timeout.mjs';

// Node startup, module loading, and serializing a large JSON document all
// happen outside the child's own transport budget, so a parent that allows
// only that budget is guaranteed to kill a slow-but-succeeding child.
export const CHILD_CLI_HEADROOM_MS = 5_000;

export function childCliTimeoutMs(env = process.env) {
  return remoteTimeoutMs(env) + CHILD_CLI_HEADROOM_MS;
}

// runBoundedSubprocess's result shape -> spawnSync's, which is what the
// transport envelope and the reply reader below are written against.
export function childResultFromAsync(result) {
  normalizeExecError(result.error, result.stdout, result.stderr);
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
    status: result.error ? (Number.isInteger(result.error.status) ? result.error.status : null) : 0,
    signal: result.error?.signal ?? null,
    timedOut: Boolean(result.timedOut),
  };
}

// One reading of a sibling CLI's reply.
//
// The order matters and is the reason this is shared: a DALE CLI reports a
// structured failure on stdout AND exits nonzero, so the envelope has to be
// parsed BEFORE a nonzero exit is called a transport failure — otherwise a
// perfectly clear "task not found" is reported as "the command failed".
//
// Returns `{ ok, envelope, error }`: `envelope` is whatever the child printed
// (parsed), so a caller can unwrap `data` however its own contract requires.
export function readCliReply(result, transport, timeoutMs) {
  let envelope = null;
  let parseError = null;
  try {
    envelope = JSON.parse(String(result.stdout ?? ''));
  } catch (error) {
    parseError = error;
  }
  const exitCode = Number.isInteger(result.status) ? result.status : null;
  if (isRecord(envelope) && envelope.ok === false && isRecord(envelope.error)) {
    return { ok: false, envelope, error: { ...envelope.error, exitCode: envelope.error.exitCode ?? exitCode } };
  }
  if (result.error || result.status !== 0) {
    return { ok: false, envelope, error: transportErrorMetadata(result, transport, timeoutMs) };
  }
  if (parseError) {
    return {
      ok: false,
      envelope: null,
      error: {
        code: 'INVALID_JSON', transport, exitCode: 0, signal: null, message: parseError.message,
      },
    };
  }
  return { ok: true, envelope, error: null };
}
