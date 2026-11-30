#!/usr/bin/env node
import { createExclusionFilter } from './exclusions.js';
// Explicit activity command. `list` is read-only; `log` accepts only manual
// evidence kinds; `sync` reconciles local Git evidence for work done outside
// a hooked session; `reconcile` performs bounded provider reads and appends
// verified remote events. No command in this file mutates a task provider.

import { isCliEntry } from './cli-entry.mjs';
import { parseCliOptions } from './cli-args.mjs';
import { cliErrorEnvelope, EXIT_COMPLETE, EXIT_FAILURE, EXIT_PARTIAL } from './cli-exit-codes.mjs';
import activityEvents from './activity-events.js';
import { text as readStreamText } from 'node:stream/consumers';
import { reconcileRemoteActivity } from './activity-reconcile.mjs';
import { syncLocalActivity } from './activity-sync.mjs';
import { appendGlobalActivity, GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS, readActivityEvents } from './activity-store.js';
import { repoRoot } from './project-config.js';
import { currentBranch } from '../hooks/state.js';

const { EVENT_KINDS, createActivityEvent } = activityEvents;
const MANUAL_KINDS = new Set(['test-run', 'blocker-recorded', 'work-note', 'review-submitted']);
const INPUT_KEYS = new Set(['ts', 'taskRef', 'entity', 'evidence', 'note', 'category', 'outcome', 'name', 'durationMs']);

// A flag a subcommand cannot honor is a usage error, never something to
// accept and ignore: the ledger is append-only with no delete path, so
// `log --dry-run` — accepted, ignored, and written anyway — produced an
// unrecoverable "preview". `sync` already enforced this by hand; the table
// generalizes it so all four subcommands cannot drift apart again. Keep
// usage() in sync with this table exactly.
const SUBCOMMAND_FLAGS = Object.freeze({
  list: Object.freeze(['--since', '--kind']),
  log: Object.freeze(['--provider', '--task', '--tool', '--session', '--dry-run']),
  sync: Object.freeze(['--since', '--tool', '--dry-run']),
  reconcile: Object.freeze(['--provider', '--task', '--branch', '--tool', '--session', '--dry-run']),
});

function usage() {
  return [
    'Usage:',
    '  activity.mjs list [--since HOURS] [--kind KIND]',
    '  activity.mjs log <test-run|blocker-recorded|work-note|review-submitted> [--provider P --task KEY --tool TOOL --session ID] [--dry-run]',
    '  activity.mjs sync [--since HOURS] [--tool TOOL] [--dry-run]',
    '  activity.mjs reconcile [--provider P --task KEY --branch BRANCH --tool TOOL --session ID] [--dry-run]',
    'The log command reads one JSON object from stdin. Sync reads only local Git; reconcile is read-only toward GitHub/task providers.',
  ].join('\n');
}

// The shared tokenizer's schema for every flag this CLI knows. The
// per-subcommand acceptance check stays here, because that policy is what
// SUBCOMMAND_FLAGS exists to state; the tokenizer only supplies the documented
// "both --flag value and --flag=value" contract this command used to break by
// accepting the space form alone.
const OPTION_SCHEMA = Object.freeze({
  '--since': { key: 'sinceHours', kind: 'value' },
  '--kind': { key: 'filterKind', kind: 'value' },
  '--provider': { key: 'provider', kind: 'value' },
  '--task': { key: 'task', kind: 'value' },
  '--branch': { key: 'branch', kind: 'value' },
  '--tool': { key: 'tool', kind: 'value' },
  '--session': { key: 'sessionId', kind: 'value' },
  '--dry-run': { key: 'dryRun' },
});

// Which flags a subcommand accepts is checked before parsing values, so a
// rejected flag reads as "sync does not accept --task" no matter which form
// it was typed in.
function assertAcceptedFlags(command, args) {
  const accepted = SUBCOMMAND_FLAGS[command];
  for (const arg of args) {
    // Only `--`-prefixed arguments; a single-dash token is either a value
    // (`--since -5`) or an unknown option the tokenizer will reject with its
    // own message.
    if (!arg.startsWith('--')) continue;
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (!Object.hasOwn(OPTION_SCHEMA, flag)) throw new Error(`Unknown option: ${flag}`);
    if (!accepted.includes(flag)) throw new Error(`${command} does not accept ${flag}`);
  }
}

function parseArgs(argv) {
  const [command, maybeKind, ...rest] = argv;
  // Resolve the subcommand first so an unrecognized one reads as an unknown
  // command rather than as an unknown flag for a command that does not exist.
  if (!Object.hasOwn(SUBCOMMAND_FLAGS, command)) throw new Error('Expected list, log, sync, or reconcile');
  const kind = command === 'log' ? maybeKind : null;
  const args = command === 'log' ? rest : [maybeKind, ...rest].filter((value) => value != null);
  assertAcceptedFlags(command, args);
  const { options: parsed } = parseCliOptions(args, OPTION_SCHEMA);
  const options = {
    command,
    kind,
    sinceHours: parsed.sinceHours === undefined ? null : Number(parsed.sinceHours),
    filterKind: parsed.filterKind ?? null,
    provider: parsed.provider ?? null,
    task: parsed.task ?? null,
    branch: parsed.branch ?? null,
    tool: parsed.tool ?? 'activity-cli',
    sessionId: parsed.sessionId ?? null,
    dryRun: parsed.dryRun === true,
  };
  if (command === 'log' && !MANUAL_KINDS.has(kind)) throw new Error(`Manual logging does not accept event kind: ${kind || '(empty)'}`);
  if (options.filterKind && !EVENT_KINDS.includes(options.filterKind)) throw new Error(`Unknown event kind: ${options.filterKind}`);
  if (options.sinceHours !== null && (!Number.isFinite(options.sinceHours) || options.sinceHours <= 0)) throw new Error('--since must be a positive number of hours');
  if (options.task && !options.provider) throw new Error('--task requires --provider');
  return options;
}

// Exported for tests only outside this module: the TTY guard and stdin parsing are
// asserted without a real pipe.
export async function readActivityPayload({
  isTTY = process.stdin.isTTY,
  read = () => readStreamText(process.stdin),
} = {}) {
  if (isTTY) throw new Error('The log command requires a JSON object on stdin');
  const raw = await read();
  if (Buffer.byteLength(raw) > 64 * 1024) throw new Error('Activity payload exceeds 64 KiB');
  const value = raw.trim() ? JSON.parse(raw) : {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Activity payload must be a JSON object');
  for (const key of Object.keys(value)) {
    if (!INPUT_KEYS.has(key)) throw new Error(`Activity payload contains unsupported field: ${key}`);
  }
  return value;
}

function explicitTaskRef(options, payload = {}) {
  if (options.task) return { provider: options.provider, key: options.task };
  return payload.taskRef || null;
}

function manualEvidence(kind, payload) {
  if (payload.evidence) return payload.evidence;
  if (kind === 'test-run') return { outcome: payload.outcome, name: payload.name, durationMs: payload.durationMs };
  if (kind === 'review-submitted') {
    return { state: 'COMMENTED', actor: null, relationship: 'personal-review', verifiedAt: null };
  }
  return { note: payload.note, category: payload.category };
}

async function logManual(options) {
  const payload = await readActivityPayload();
  const root = repoRoot(process.cwd());
  if (!root) throw new Error('Manual activity must be logged from a Git worktree');
  const branch = currentBranch(root);
  const event = createActivityEvent({
    kind: options.kind,
    ts: payload.ts ?? Date.now(),
    source: 'manual',
    tool: options.tool,
    sessionId: options.sessionId,
    repo: root,
    branch,
    worktree: root,
    taskRef: explicitTaskRef(options, payload),
    entity: payload.entity,
    evidence: manualEvidence(options.kind, payload),
  });
  if (createExclusionFilter().record(event)) throw Object.assign(new Error('This activity is excluded from DALE'), { code: 'EXCLUDED' });
  // Honored rather than rejected: createActivityEvent has already built the
  // row, so previewing it costs nothing — and the ledger has no delete path,
  // which makes "write anyway" the one outcome a preview must never have.
  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      appended: false,
      event,
      activityLedgerUpdated: false,
      providerMutationPerformed: false,
      mutationPerformed: false,
    };
  }
  const result = appendGlobalActivity(event);
  if (!result) throw new Error('Activity ledger could not be updated');
  return {
    ok: true,
    dryRun: false,
    appended: result.appended,
    event: result.event,
    activityLedgerUpdated: result.appended,
    providerMutationPerformed: false,
    mutationPerformed: false,
  };
}

function listEvents(options) {
  const now = Date.now();
  const cutoff = options.sinceHours == null
    ? now - GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS
    : now - options.sinceHours * 60 * 60 * 1000;
  const events = readActivityEvents({ sinceTs: cutoff, beforeTs: now + 1 })
    .filter((event) => !options.filterKind || event.kind === options.filterKind);
  return {
    ok: true,
    schemaVersion: 1,
    eventCount: events.length,
    events,
    activityLedgerUpdated: false,
    providerMutationPerformed: false,
    mutationPerformed: false,
  };
}

function reconcile(options) {
  const taskRef = options.task ? { provider: options.provider, key: options.task } : null;
  const result = reconcileRemoteActivity({
    cwd: process.cwd(), branch: options.branch, taskRef, tool: options.tool, sessionId: options.sessionId,
  });
  const writes = options.dryRun
    ? result.events.map((event) => ({ event, appended: false }))
    // Ambiguous PR evidence is still true and worth recording unlinked. PR
    // event identity excludes taskRef; if the branch is later linked, the
    // appender records a refreshed snapshot with the same stable ID and ledger
    // readers select that newest attribution without rewriting history.
    : result.events.map((event) => appendGlobalActivity(event));
  if (writes.some((write) => !write)) throw new Error('Activity ledger could not be updated');
  const visibleWrites = writes.filter((write) => !write.excluded && write.event);
  return {
    ok: true,
    dryRun: options.dryRun,
    eventWrites: visibleWrites.map(({ event, appended }) => ({ id: event.id, kind: event.kind, appended })),
    ...result,
    // This means provider mutation. Reconciliation may append local evidence,
    // but it never performs the operation carried by a suggestion.
    activityLedgerUpdated: visibleWrites.some((write) => write.appended),
    providerMutationPerformed: false,
    mutationPerformed: false,
  };
}

function runActivity(argv) {
  const options = parseArgs(argv);
  if (options.command === 'list') return listEvents(options);
  if (options.command === 'log') return logManual(options);
  if (options.command === 'sync') {
    // The flags sync cannot honor are rejected by SUBCOMMAND_FLAGS above; the
    // hand-rolled loop that used to live here is gone so the two cannot drift.
    return syncLocalActivity({
      cwd: process.cwd(),
      sinceHours: options.sinceHours,
      dryRun: options.dryRun,
      // Sync records work no host observed, so the default identity says
      // exactly that rather than borrowing the CLI's own name.
      tool: options.tool === 'activity-cli' ? 'manual' : options.tool,
    });
  }
  return reconcile(options);
}

// Every way this command can come back with usable-but-incomplete evidence.
// `counts.failed` was the only one checked, and reconcile results carry no
// counts at all — so a reconcile that could not verify the task or the pull
// request, and a sync that could not read the working tree, both exited 0 and
// read as complete.
function exitCodeFor(result) {
  if (result?.counts?.failed > 0) return EXIT_PARTIAL;
  // reconcile: TASK_UNRESOLVED / PULL_REQUEST_UNRESOLVED limitations.
  if (result?.partial === true) return EXIT_PARTIAL;
  // sync: either working-tree changes or commit history could not be collected.
  if (result?.workingTreeAvailable === false || result?.commitsAvailable === false) return EXIT_PARTIAL;
  return EXIT_COMPLETE;
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    console.log(usage());
    process.exitCode = EXIT_COMPLETE;
    return;
  }
  try {
    const result = await runActivity(argv);
    console.log(JSON.stringify(result, null, 2));
    // Evidence that could not be written is a partial result, not a success:
    // the caller must be able to tell that work went unrecorded.
    process.exitCode = exitCodeFor(result);
  } catch (error) {
    // The shared structured envelope, on stdout with the rest of this
    // command's machine-readable output. Bad argv and an unwritable ledger
    // are failures, not partial results: exit 2, not 1.
    console.log(JSON.stringify(cliErrorEnvelope(error, {
      code: 'ACTIVITY_ERROR',
      activityLedgerUpdated: null,
      providerMutationPerformed: false,
      mutationPerformed: false,
    }), null, 2));
    console.error(usage());
    process.exitCode = EXIT_FAILURE;
  }
}

if (isCliEntry(import.meta.url)) await main();
