// The public result contract for DALE's reporting and planning CLIs: how a
// command reports its outcome, in one place, because the exit code and the
// failure body are one decision and used to be made separately per command.

import { isRecord } from './records.js';

// Exit codes. A partial result still contains usable evidence; an invocation
// or internal failure does not.
export const EXIT_COMPLETE = 0;
export const EXIT_PARTIAL = 1;
export const EXIT_FAILURE = 2;

// The one structured failure body, for every CLI whose success output is
// JSON: `{ ok: false, error: { code, message, ... } }` on STDOUT, paired with
// EXIT_FAILURE. Four shapes used to be in play — this one, the same object on
// stderr, a bare `{ error: "message" }` with no `ok` and no `code`, and plain
// text — so a caller could not parse a DALE command's failure without knowing
// which command it had run.
//
// stdout, not stderr: a machine consumer reads one stream for the result, and
// `ok` is what tells it which kind of result it got. Human-facing text
// (a usage banner, a rendered report's diagnostic) still belongs on stderr,
// and a CLI whose SUCCESS output is prose keeps writing prose there —
// wrapping a rendering failure in a JSON envelope no one parses would be
// consistency for its own sake.
export function cliErrorEnvelope(error, { code = 'CLI_ERROR', ...extra } = {}) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const errorCode = error instanceof Error && typeof error.code === 'string' ? error.code : code;
  const details = error instanceof Error && isRecord(error.details) ? error.details : null;
  return {
    ok: false,
    error: {
      code: errorCode,
      message: (message || 'command failed').slice(0, 1_000),
      ...(details ? { details } : {}),
    },
    ...extra,
  };
}
