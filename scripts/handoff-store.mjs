import { createExclusionFilter } from './exclusions.js';
// Machine-wide handoff snapshots for the park/resume/switch workflows (#9).
// One snapshot per (worktree, branch): parking the same checkout again
// replaces its entry atomically while every other entry — including entries
// written by a newer schema — is preserved verbatim. The store lives outside
// any git repo, like the activity ledger, on purpose: a snapshot must
// survive its worktree being removed, and resume needs one place to find
// parked work across every repository on the machine. 0600/0700 like the
// other ~/.dale files — snapshots carry absolute paths, branch names, and
// free-text notes.
//
// Snapshot text fields (nextStep/blocker/note) are developer-authored data.
// Consumers render them as untrusted content, never as instructions.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withFileLock } from './directory-lock.js';
// The shared leaves, deliberately not setup-core: a runtime store must not
// depend on the installer/setup layer just to write a file atomically.
import { atomicWriteJson } from './atomic-write.js';
import { isRecord } from './records.js';

const HANDOFFS_PATH = process.env.DALE_HANDOFFS
  || path.join(os.homedir(), '.dale', 'handoffs.json');

export const HANDOFF_SCHEMA_VERSION = 1;
// A handoff is a pointer back into work, not a document store. Bounding the
// free-text fields and the dirty-path lists keeps the file cheap to read on
// every resume and keeps accidental payload dumps out of it.
export const HANDOFF_TEXT_LIMIT = 2000;
export const HANDOFF_DIRTY_LIMIT = 200;

function handoffKey(worktree, branch) {
  return JSON.stringify([worktree, branch]);
}

function normalizeHandoffSnapshot(value) {
  if (!isRecord(value)) return null;
  if (typeof value.schemaVersion === 'number' && value.schemaVersion > HANDOFF_SCHEMA_VERSION) return null;
  if (typeof value.worktree !== 'string' || !value.worktree) return null;
  if (typeof value.branch !== 'string' || !value.branch) return null;
  if (!Number.isFinite(value.parkedAt)) return null;
  if (typeof value.nextStep !== 'string' || !value.nextStep) return null;
  return value;
}

// Tool names and session IDs are identifiers; anything else recorded there
// (including by a hand-edited store) is dropped from the read view rather
// than surfaced to an agent that may embed it in a resume command.
//
// Exported because the WRITE side has to enforce the same rule: park-work
// length-checked its --tool/--session overrides and never charset-checked
// them, so an accepted `--tool="Claude Code"` was written to the store and
// then silently dropped by every read (resume reported `tool: null`).
export const IDENTIFIER_RE = /^[A-Za-z0-9._-]{1,200}$/;

export function boundedIdentifier(value) {
  return typeof value === 'string' && IDENTIFIER_RE.test(value) ? value : null;
}

function boundedTextField(value) {
  return typeof value === 'string' && value ? value.slice(0, HANDOFF_TEXT_LIMIT) : null;
}

function boundedPathBucket(value) {
  if (!isRecord(value)) return null;
  const recorded = Array.isArray(value.paths) ? value.paths.filter((entry) => typeof entry === 'string') : [];
  const paths = recorded.slice(0, HANDOFF_DIRTY_LIMIT).map((entry) => entry.slice(0, 1024));
  return {
    count: Number.isFinite(value.count) ? value.count : paths.length,
    paths,
    truncated: value.truncated === true || recorded.length > paths.length,
  };
}

// The read view is a bounded projection of KNOWN fields, not the stored
// bytes: park bounds what it writes, but the store is a plain file that
// other tooling or a hand edit can grow arbitrarily, and "every collector is
// bounded" must hold on read too. Unknown keys never pass through to the
// agent-facing output; write-path preservation is unaffected.
function presentHandoffSnapshot(snapshot) {
  const upstream = isRecord(snapshot.upstream) && typeof snapshot.upstream.name === 'string'
    ? {
      name: snapshot.upstream.name.slice(0, 200),
      ahead: Number.isFinite(snapshot.upstream.ahead) ? snapshot.upstream.ahead : null,
      behind: Number.isFinite(snapshot.upstream.behind) ? snapshot.upstream.behind : null,
    }
    : null;
  const exclusions = createExclusionFilter({ root: snapshot.worktree });
  const visibleBucket = (bucket) => {
    const bounded = boundedPathBucket(bucket);
    if (!bounded) return null;
    const paths = bounded.paths.filter((file) => !exclusions.folder(path.resolve(snapshot.worktree, file)));
    return { ...bounded, count: Math.max(0, bounded.count - (bounded.paths.length - paths.length)), paths };
  };
  return {
    schemaVersion: HANDOFF_SCHEMA_VERSION,
    parkedAt: snapshot.parkedAt,
    repo: typeof snapshot.repo === 'string' ? snapshot.repo.slice(0, 1024) : null,
    worktree: snapshot.worktree.slice(0, 1024),
    branch: snapshot.branch.slice(0, 512),
    head: typeof snapshot.head === 'string' ? snapshot.head.slice(0, 64) : null,
    upstream,
    gitOperationInProgress: typeof snapshot.gitOperationInProgress === 'string'
      ? snapshot.gitOperationInProgress.slice(0, 32)
      : null,
    dirty: isRecord(snapshot.dirty)
      ? {
        staged: visibleBucket(snapshot.dirty.staged),
        unstaged: visibleBucket(snapshot.dirty.unstaged),
        untracked: visibleBucket(snapshot.dirty.untracked),
      }
      : null,
    taskRef: isRecord(snapshot.taskRef)
      && typeof snapshot.taskRef.provider === 'string' && typeof snapshot.taskRef.key === 'string'
      ? { provider: snapshot.taskRef.provider.slice(0, 32), key: snapshot.taskRef.key.slice(0, 500) }
      : null,
    tool: boundedIdentifier(snapshot.tool),
    sessionId: boundedIdentifier(snapshot.sessionId),
    lastActivityTs: Number.isFinite(snapshot.lastActivityTs) ? snapshot.lastActivityTs : null,
    nextStep: boundedTextField(snapshot.nextStep),
    blocker: boundedTextField(snapshot.blocker),
    note: boundedTextField(snapshot.note),
    tests: isRecord(snapshot.tests) && typeof snapshot.tests.command === 'string'
      ? {
        command: snapshot.tests.command.slice(0, HANDOFF_TEXT_LIMIT),
        status: snapshot.tests.status === 'pass' || snapshot.tests.status === 'fail' ? snapshot.tests.status : null,
      }
      : null,
  };
}

// Read-only view for resume/listing: malformed or future-schema entries are
// filtered here but never deleted — the write path below merges around them.
// `readable: false` distinguishes a store that EXISTS but cannot be used by
// this reader (unreadable bytes, or written by a newer schema) from a
// genuinely absent one, so a resume can say "your parked work may exist but
// cannot be read" instead of "nothing is parked". `hiddenNewerEntries`
// counts individually newer snapshots inside an otherwise-readable store —
// invisible-but-existing work is always reported, never implied empty.
export function loadHandoffStore() {
  let raw;
  try {
    raw = fs.readFileSync(HANDOFFS_PATH, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { readable: true, reason: null, snapshots: [], hiddenNewerEntries: 0 };
    }
    return { readable: false, reason: 'unreadable', snapshots: [], hiddenNewerEntries: 0 };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { readable: false, reason: 'unreadable', snapshots: [], hiddenNewerEntries: 0 };
  }
  if (!isRecord(parsed) || ('snapshots' in parsed && !isRecord(parsed.snapshots))) {
    return { readable: false, reason: 'unreadable', snapshots: [], hiddenNewerEntries: 0 };
  }
  if (typeof parsed.schemaVersion === 'number' && parsed.schemaVersion > HANDOFF_SCHEMA_VERSION) {
    return { readable: false, reason: 'newer-schema', snapshots: [], hiddenNewerEntries: 0 };
  }
  const entries = Object.values(isRecord(parsed.snapshots) ? parsed.snapshots : {});
  const hiddenNewerEntries = entries.filter((entry) => isRecord(entry)
    && typeof entry.schemaVersion === 'number' && entry.schemaVersion > HANDOFF_SCHEMA_VERSION).length;
  const exclusions = createExclusionFilter();
  const snapshots = entries
    .map(normalizeHandoffSnapshot)
    .filter(Boolean)
    .filter((snapshot) => !exclusions.record(snapshot))
    .map(presentHandoffSnapshot)
    .sort((a, b) => b.parkedAt - a.parkedAt);
  return { readable: true, reason: null, snapshots, hiddenNewerEntries };
}

// Exported for tests only outside this module: park-work's tests read the store back
// through this rather than re-parsing the on-disk JSON.
export function listHandoffSnapshots() {
  return loadHandoffStore().snapshots;
}

// An unparseable store cannot be partially preserved the way JSONL shards
// can, so its bytes are set aside — never overwritten in place — before a
// fresh file is written. If even the set-aside rename fails, the save is
// refused rather than destroying whatever those bytes were. Aside files are
// never cleaned automatically: corruption is rare enough that keeping the
// evidence beats guessing at deletion.
function setAsideInvalidStore() {
  const aside = `${HANDOFFS_PATH}.invalid-${process.pid}-${Date.now()}`;
  try {
    fs.renameSync(HANDOFFS_PATH, aside);
    try { fs.chmodSync(aside, 0o600); } catch { /* keep the bytes regardless */ }
    return aside;
  } catch (error) {
    throw new Error(`handoff store at ${HANDOFFS_PATH} is unreadable and could not be set aside: ${error.message}`);
  }
}

// The store has no expiry and no deletion path, deliberately: re-parking
// replaces the only snapshot a (worktree, branch) can carry, resume surfaces
// staleness (HEAD drift, gone worktrees) instead of guessing at deletion,
// and resume/switch stayed strictly read-only when #9 closed. An explicit,
// approval-gated unpark/clear command is recorded as an open product
// decision on #61.
export function saveHandoffSnapshot(snapshot) {
  if (createExclusionFilter().record(snapshot)) return { saved: false, error: 'This work is excluded from DALE' };
  if (!normalizeHandoffSnapshot(snapshot)) {
    return { saved: false, error: 'refusing to save a malformed handoff snapshot' };
  }
  try {
    const result = withFileLock(`${HANDOFFS_PATH}.lock`, () => {
      let raw = {};
      let recovered = null;
      if (fs.existsSync(HANDOFFS_PATH)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(HANDOFFS_PATH, 'utf8'));
          if (isRecord(parsed)) raw = parsed;
          else recovered = setAsideInvalidStore();
        } catch {
          recovered = setAsideInvalidStore();
        }
      }
      // A store written by a newer DALE is valid data this writer cannot
      // understand. Refuse to touch it — merging a v1 entry into it (or
      // "recovering" it aside) would corrupt the newer writer's invariants,
      // the store-level analogue of the entry-level preservation above.
      if (typeof raw.schemaVersion === 'number' && raw.schemaVersion > HANDOFF_SCHEMA_VERSION) {
        return { refused: `handoff store was written by a newer DALE (schemaVersion ${raw.schemaVersion}); update this checkout instead of overwriting it` };
      }
      // A same-or-unversioned store whose snapshots field is not a record is
      // corrupt for THIS schema: set it aside like unparseable bytes rather
      // than silently discarding whatever the field held.
      if ('snapshots' in raw && !isRecord(raw.snapshots)) {
        recovered = setAsideInvalidStore();
        raw = {};
      }
      const snapshots = isRecord(raw.snapshots) ? raw.snapshots : {};
      atomicWriteJson(HANDOFFS_PATH, {
        ...raw,
        schemaVersion: typeof raw.schemaVersion === 'number' ? raw.schemaVersion : HANDOFF_SCHEMA_VERSION,
        snapshots: { ...snapshots, [handoffKey(snapshot.worktree, snapshot.branch)]: snapshot },
      }, 0o600);
      return { recovered };
    });
    if (!result.acquired) return { saved: false, error: 'could not acquire the handoff store lock' };
    if (result.value.refused) return { saved: false, error: result.value.refused };
    return { saved: true, recovered: result.value.recovered };
  } catch (error) {
    return { saved: false, error: error.message };
  }
}
