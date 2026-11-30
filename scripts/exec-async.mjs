// One AbortController-timed execFile runner for every async collector
// subprocess. The async execFile API has no ETIMEDOUT of its own, so the
// timer here is what makes a timeout unambiguous — when the budget elapses
// and the child also happens to fail in the same instant, budget-elapsed
// attribution deliberately wins the race.
//
// Hardening carried once for every caller:
// - stdin is closed immediately: a future stdin-reading child sees EOF
//   instead of deadlocking against a never-written pipe.
// - a child that ignores SIGTERM gets SIGKILL two seconds after the abort,
//   so the advertised bound is real, not advisory.

import { execFile } from 'node:child_process';

const DEFAULT_SUBPROCESS_TIMEOUT_MS = 60_000;
const SIGKILL_FOLLOWUP_MS = 2_000;

// Bounded worker pool: results keep item order; a worker picks up the next
// index as soon as it finishes, so one slow item never blocks the queue —
// only the caller's overall deadline can. It lives beside the bounded
// subprocess runner because every caller so far pairs the two: a pool of
// bounded children plus a phase deadline is how a collector stays bounded
// no matter how many items the ledger hands it.
export async function mapWithConcurrency(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await task(items[index], index);
    }
  }));
  return results;
}

export function runBoundedSubprocess(command, args, {
  cwd = process.cwd(),
  timeoutMs = DEFAULT_SUBPROCESS_TIMEOUT_MS,
  maxBuffer = 25 * 1024 * 1024,
  input = null,
} = {}) {
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) ? Math.max(1, timeoutMs) : DEFAULT_SUBPROCESS_TIMEOUT_MS;
  return new Promise((resolve) => {
    const controller = new AbortController();
    let followUp = null;
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
    const child = execFile(command, args, {
      encoding: 'utf8',
      cwd,
      signal: controller.signal,
      killSignal: 'SIGTERM',
      maxBuffer,
    }, (error, stdout, stderr) => {
      clearTimeout(timer);
      if (followUp) clearTimeout(followUp);
      if (error && controller.signal.aborted) {
        resolve({ timedOut: true, error, stdout, stderr });
        return;
      }
      resolve({ timedOut: false, error, stdout, stderr });
    });
    // A child can exit between spawn and the write, making its stdin emit
    // EPIPE independently of execFile's completion callback. The callback is
    // the transport result; the stream error must not crash the collector.
    child.stdin?.on('error', () => {});
    try { child.stdin?.end(input == null ? undefined : input); } catch { /* child completion reports the failure */ }
    controller.signal.addEventListener('abort', () => {
      followUp = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }, SIGKILL_FOLLOWUP_MS);
      followUp.unref?.();
    });
  });
}

// Mutates an execFile error toward the spawnSync-era metadata shape the
// collectors' error envelopes were built on: numeric exec exit codes move
// to .status (errorMetadata reads exitCode from there) while string codes
// like ENOENT stay put; stdio is attached for message derivation.
export function normalizeExecError(error, stdout, stderr) {
  if (!error) return error;
  error.stdout = stdout;
  error.stderr = stderr;
  if (Number.isInteger(error.code)) {
    error.status = error.code;
    error.code = undefined;
  }
  return error;
}
