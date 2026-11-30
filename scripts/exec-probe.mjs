// Locating and probing a HOST executable — `codex`, `claude`, `gh`, `cup`,
// `git` — for the installers and doctor.
//
// Split out of setup-core.mjs, which had grown five unrelated jobs. This is
// the synchronous, fire-and-forget sibling of exec-async.mjs (the bounded
// pooled runner the reporting CLIs use) and of child-cli.mjs (which speaks
// this repository's own JSON envelope): here the only questions are "is this
// tool on PATH at all?", "did it exit zero?", and "what did it say?". Reading
// what it said is a caller's job — provider-specific classification (ClickUp's
// JSON envelope, `gh`'s stderr wording) stays out of this module by charter.
//
// PATH is resolved explicitly rather than by handing a bare command name to
// the OS, so nothing here can be satisfied by a shell builtin or a shell
// interpretation of the name, and `missing` stays distinguishable from
// `failed` — a diagnostic that conflates the two tells the user to fix an
// authentication problem they do not have.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { subprocessTimedOut } from './remote-timeout.mjs';

export function findExecutable(name, envPath = process.env.PATH || '') {
  for (const directory of envPath.split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Keep looking.
    }
  }
  return null;
}

// Output is captured, never inherited: an inherited stdio would let a probe
// print into a report. It is returned whole rather than dropped (#89) so a
// caller can classify WHY a probe failed — "credentials are invalid" and "the
// host is unreachable" are indistinguishable from a single boolean, and the
// probe's own timeout was invisible because `result.error` was discarded here.
// Returning the text does not license printing it: it is evidence for a
// classifier, and doctor emits only its own fixed messages.
export function runQuiet(command, args, { cwd = process.cwd(), timeout = 10_000 } = {}) {
  const executable = findExecutable(command);
  if (!executable) {
    return { ok: false, missing: true, status: null, signal: null, stdout: '', stderr: '', timedOut: false };
  }
  const result = spawnSync(executable, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: !result.error && result.status === 0,
    missing: false,
    status: Number.isInteger(result.status) ? result.status : null,
    signal: result.signal || null,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
    timedOut: subprocessTimedOut(result),
  };
}
