// Versioned activity-event model shared by hook (CommonJS) and CLI (ESM)
// callers. This module is intentionally pure: it validates and normalizes
// evidence but never reads a provider or writes an activity ledger.

const { createHash } = require('node:crypto');
const { MAX_TASK_REF_KEY_LENGTH, PROVIDERS, tryCanonicalTaskRef } = require('./task-refs.js');
const { isRecord } = require('./records.js');

const ACTIVITY_SCHEMA_VERSION = 1;
const EVENT_KINDS = Object.freeze([
  'file-edit',
  'commit',
  'test-run',
  'pr-opened',
  'pr-ready',
  'review-requested',
  'review-submitted',
  'review-changes-requested',
  'review-approved',
  'ci-passed',
  'ci-failed',
  'pr-merged',
  'blocker-recorded',
  'work-note',
]);
const EVENT_KIND_SET = new Set(EVENT_KINDS);
// 'legacy' stays ACCEPTED in stored rows — 0.3 normalized kind-less input
// at append time and wrote source:'legacy' into shards and pending files —
// even though nothing writes it and the input path that produced it is
// gone. Rejecting it would silently drop durable evidence on read.
const SOURCES = new Set(['hook', 'git-reconcile', 'github-reconcile', 'manual', 'legacy']);
const REVIEW_STATES = new Set(['REQUESTED', 'COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED', 'PENDING']);
const RELATIONSHIPS = new Set(['task-work', 'task-review', 'personal-review', 'external', 'unknown']);
const NOTE_CATEGORIES = new Set(['note', 'research', 'meeting', 'review', 'blocker', 'other']);
const TEST_OUTCOMES = new Set(['passed', 'failed', 'cancelled', 'skipped', 'unknown']);
// 'file' stays a TOLERATED stored key: 0.3 writers attached it as an
// output alias AFTER computing event IDs, so every 0.3-written shard row
// carries it — removing it from this whitelist would strand those rows
// wholesale (assertKnownKeys rejects the whole event).
const TOP_LEVEL_KEYS = new Set([
  'schemaVersion', 'id', 'kind', 'ts', 'source', 'tool', 'sessionId', 'repo',
  'repository', 'branch', 'worktree', 'taskRef', 'entity', 'evidence', 'file',
]);

class ActivityEventError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ActivityEventError';
    this.code = code;
    this.details = details;
  }
}

function assertKnownKeys(value, allowed, location) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new ActivityEventError('UNKNOWN_FIELD', `${location} contains unsupported field: ${key}`);
    }
  }
}

function optionalString(value, field, { max = 2_000, pattern = null, trim = true } = {}) {
  if (value == null) return null;
  const empty = typeof value === 'string' && (trim ? !value.trim() : value.length === 0);
  if (typeof value !== 'string' || empty || value.length > max || value.includes('\0')) {
    throw new ActivityEventError('INVALID_FIELD', `${field} must be a non-empty string of at most ${max} characters`);
  }
  const normalized = trim ? value.trim() : value;
  if (pattern && !pattern.test(normalized)) {
    throw new ActivityEventError('INVALID_FIELD', `${field} has an invalid format`);
  }
  return normalized;
}

// Schema-boundary wrapper over the shared canonicalization in task-refs.js:
// field validation and error typing live here; the canonical form (github
// owner/repo lowercasing, clickup lowercasing, shorthand handling) has one
// implementation.
function canonicalTaskRef(taskRef) {
  if (taskRef == null) return null;
  if (!isRecord(taskRef)) throw new ActivityEventError('INVALID_TASK_REF', 'taskRef must be an object or null');
  assertKnownKeys(taskRef, new Set(['provider', 'key']), 'taskRef');
  const provider = String(taskRef.provider || '').toLowerCase();
  const key = typeof taskRef.key === 'string' ? taskRef.key.trim() : '';
  if (!PROVIDERS.includes(provider) || !key || key.length > MAX_TASK_REF_KEY_LENGTH || key.includes('\0')) {
    throw new ActivityEventError('INVALID_TASK_REF', 'taskRef must contain a supported provider and non-empty key');
  }
  const canonical = tryCanonicalTaskRef({ provider, key });
  if (!canonical) {
    throw new ActivityEventError('INVALID_TASK_REF', 'GitHub task refs must be #number or owner/repo#number');
  }
  return canonical;
}

function normalizePullRequestEntity(entity) {
  if (!isRecord(entity)) throw new ActivityEventError('INVALID_ENTITY', 'Pull-request events require an entity object');
  assertKnownKeys(entity, new Set(['type', 'repository', 'number', 'headSha', 'reviewId']), 'entity');
  if (entity.type !== 'pull-request') throw new ActivityEventError('INVALID_ENTITY', 'Pull-request entity.type must be pull-request');
  const repository = optionalString(entity.repository, 'entity.repository', {
    max: 300,
    pattern: /^[^#/\s]+\/[^#/\s]+$/,
  });
  if (!repository) throw new ActivityEventError('INVALID_ENTITY', 'entity.repository is required');
  if (!Number.isInteger(entity.number) || entity.number < 1) {
    throw new ActivityEventError('INVALID_ENTITY', 'entity.number must be a positive integer');
  }
  const headSha = entity.headSha == null
    ? null
    : optionalString(entity.headSha, 'entity.headSha', { max: 64, pattern: /^[0-9a-f]{7,64}$/i }).toLowerCase();
  const reviewId = entity.reviewId == null ? null : optionalString(String(entity.reviewId), 'entity.reviewId', { max: 200 });
  return { type: 'pull-request', repository: repository.toLowerCase(), number: entity.number, headSha, reviewId };
}

function normalizeEntity(kind, entity) {
  if (kind === 'commit') {
    if (!isRecord(entity)) throw new ActivityEventError('INVALID_ENTITY', 'Commit events require an entity object');
    assertKnownKeys(entity, new Set(['type', 'sha']), 'entity');
    if (entity.type !== 'commit') throw new ActivityEventError('INVALID_ENTITY', 'Commit entity.type must be commit');
    return {
      type: 'commit',
      sha: optionalString(entity.sha, 'entity.sha', { max: 64, pattern: /^[0-9a-f]{40,64}$/i }).toLowerCase(),
    };
  }
  if (kind.startsWith('pr-') || kind.startsWith('review-') || kind.startsWith('ci-')) {
    return normalizePullRequestEntity(entity);
  }
  if (entity == null) return null;
  if (!isRecord(entity)) throw new ActivityEventError('INVALID_ENTITY', 'entity must be an object or null');
  assertKnownKeys(entity, new Set(['type', 'name']), 'entity');
  return {
    type: optionalString(entity.type, 'entity.type', { max: 80 }),
    name: entity.name == null ? null : optionalString(entity.name, 'entity.name', { max: 300 }),
  };
}

function relationship(value) {
  const normalized = value == null ? 'unknown' : String(value).toLowerCase();
  if (!RELATIONSHIPS.has(normalized)) {
    throw new ActivityEventError('INVALID_EVIDENCE', `Unsupported evidence.relationship: ${value}`);
  }
  return normalized;
}

function verifiedAt(value) {
  if (value == null) return null;
  if (!Number.isFinite(value) || value < 0) {
    throw new ActivityEventError('INVALID_EVIDENCE', 'evidence.verifiedAt must be a non-negative epoch timestamp');
  }
  return Math.trunc(value);
}

function normalizeEvidence(kind, evidence) {
  if (!isRecord(evidence)) evidence = {};
  if (kind === 'file-edit') {
    assertKnownKeys(evidence, new Set(['path']), 'evidence');
    const path = optionalString(evidence.path, 'evidence.path', { max: 8_192, trim: false });
    // With the top-level file alias gone, a path-less file-edit could only
    // come from a caller still writing the old shape — reject it loudly
    // instead of storing evidence with a null path.
    if (path === null) throw new ActivityEventError('INVALID_EVIDENCE', 'file-edit events require evidence.path');
    return { path };
  }
  if (kind === 'commit') {
    assertKnownKeys(evidence, new Set(['committedAt']), 'evidence');
    const committedAt = evidence.committedAt == null
      ? null
      : optionalString(evidence.committedAt, 'evidence.committedAt', { max: 64 });
    if (committedAt !== null && !Number.isFinite(Date.parse(committedAt))) {
      throw new ActivityEventError('INVALID_EVIDENCE', 'evidence.committedAt must be an ISO-compatible timestamp');
    }
    return { committedAt };
  }
  if (kind === 'test-run') {
    assertKnownKeys(evidence, new Set(['outcome', 'name', 'durationMs']), 'evidence');
    const outcome = String(evidence.outcome || '').toLowerCase();
    if (!TEST_OUTCOMES.has(outcome)) throw new ActivityEventError('INVALID_EVIDENCE', `Unsupported test outcome: ${evidence.outcome}`);
    const name = evidence.name == null ? null : optionalString(evidence.name, 'evidence.name', { max: 300 });
    const durationMs = evidence.durationMs == null ? null : Number(evidence.durationMs);
    if (durationMs !== null && (!Number.isFinite(durationMs) || durationMs < 0)) {
      throw new ActivityEventError('INVALID_EVIDENCE', 'evidence.durationMs must be non-negative');
    }
    return { outcome, name, durationMs };
  }
  if (kind === 'blocker-recorded' || kind === 'work-note') {
    assertKnownKeys(evidence, new Set(['note', 'category']), 'evidence');
    const note = optionalString(evidence.note, 'evidence.note', { max: 2_000 });
    if (kind === 'blocker-recorded' && note === null) {
      throw new ActivityEventError('INVALID_EVIDENCE', 'blocker-recorded events require a non-empty evidence.note');
    }
    const defaultCategory = kind === 'blocker-recorded' ? 'blocker' : 'note';
    const category = String(evidence.category || defaultCategory).toLowerCase();
    if (!NOTE_CATEGORIES.has(category)) throw new ActivityEventError('INVALID_EVIDENCE', `Unsupported note category: ${category}`);
    if (kind === 'blocker-recorded' && category !== 'blocker') {
      throw new ActivityEventError('INVALID_EVIDENCE', 'blocker-recorded events must use the blocker category');
    }
    return { note, category };
  }

  const allowed = new Set(['state', 'draft', 'actor', 'relationship', 'verifiedAt', 'result']);
  assertKnownKeys(evidence, allowed, 'evidence');
  const normalized = {
    state: evidence.state == null ? null : optionalString(evidence.state, 'evidence.state', { max: 80 }).toUpperCase(),
    draft: evidence.draft == null ? null : Boolean(evidence.draft),
    actor: evidence.actor == null ? null : optionalString(evidence.actor, 'evidence.actor', { max: 200 }),
    relationship: relationship(evidence.relationship),
    verifiedAt: verifiedAt(evidence.verifiedAt),
    result: evidence.result == null ? null : optionalString(evidence.result, 'evidence.result', { max: 80 }).toLowerCase(),
  };
  if (kind === 'pr-opened' && normalized.state !== 'OPEN') {
    throw new ActivityEventError('INVALID_EVIDENCE', 'pr-opened evidence.state must be OPEN');
  }
  if (kind === 'pr-ready' && (normalized.state !== 'OPEN' || normalized.draft !== false)) {
    throw new ActivityEventError('INVALID_EVIDENCE', 'pr-ready evidence must describe a non-draft OPEN pull request');
  }
  if (kind === 'pr-merged' && normalized.state !== 'MERGED') {
    throw new ActivityEventError('INVALID_EVIDENCE', 'pr-merged evidence.state must be MERGED');
  }
  if (kind.startsWith('review-')) {
    if (!REVIEW_STATES.has(normalized.state)) {
      throw new ActivityEventError('INVALID_EVIDENCE', `Unsupported review state: ${normalized.state}`);
    }
    if (kind === 'review-approved' && normalized.state !== 'APPROVED') {
      throw new ActivityEventError('INVALID_EVIDENCE', 'review-approved evidence.state must be APPROVED');
    }
    if (kind === 'review-changes-requested' && normalized.state !== 'CHANGES_REQUESTED') {
      throw new ActivityEventError('INVALID_EVIDENCE', 'review-changes-requested evidence.state must be CHANGES_REQUESTED');
    }
  }
  if (kind === 'ci-passed' && normalized.result !== 'passed') {
    throw new ActivityEventError('INVALID_EVIDENCE', 'ci-passed evidence.result must be passed');
  }
  if (kind === 'ci-failed' && normalized.result !== 'failed') {
    throw new ActivityEventError('INVALID_EVIDENCE', 'ci-failed evidence.result must be failed');
  }
  return normalized;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function identityFor(event) {
  const base = {
    schemaVersion: event.schemaVersion,
    kind: event.kind,
    repo: event.repo,
    repository: event.repository,
    branch: event.branch,
    taskRef: event.taskRef,
    entity: event.entity,
  };
  if (event.kind === 'commit') {
    return { schemaVersion: event.schemaVersion, kind: event.kind, repo: event.repo, repository: event.repository, entity: event.entity };
  }
  if (event.kind.startsWith('pr-')) {
    return {
      schemaVersion: event.schemaVersion,
      kind: event.kind,
      entity: { type: 'pull-request', repository: event.entity.repository, number: event.entity.number },
    };
  }
  if (event.kind.startsWith('review-')) {
    return {
      schemaVersion: event.schemaVersion,
      kind: event.kind,
      entity: {
        type: 'pull-request', repository: event.entity.repository, number: event.entity.number,
        reviewId: event.entity.reviewId || `${event.ts}:${event.evidence.actor || 'unknown'}`,
      },
    };
  }
  if (event.kind.startsWith('ci-')) {
    return {
      schemaVersion: event.schemaVersion,
      kind: event.kind,
      entity: {
        type: 'pull-request', repository: event.entity.repository, number: event.entity.number,
        headSha: event.entity.headSha,
      },
    };
  }
  return { ...base, ts: event.ts, tool: event.tool, sessionId: event.sessionId, evidence: event.evidence };
}

function eventIdFor(event) {
  return `ev1_${createHash('sha256').update(stableJson(identityFor(event))).digest('hex').slice(0, 32)}`;
}

function createActivityEvent(input) {
  if (!isRecord(input)) throw new ActivityEventError('INVALID_EVENT', 'Activity event must be an object');
  const kind = String(input.kind || '');
  if (!EVENT_KIND_SET.has(kind)) throw new ActivityEventError('INVALID_KIND', `Unsupported activity event kind: ${kind || '(empty)'}`);
  if (!Number.isFinite(input.ts) || input.ts < 0) {
    throw new ActivityEventError('INVALID_TIMESTAMP', 'ts must be a non-negative epoch timestamp');
  }
  const source = String(input.source || 'manual');
  if (!SOURCES.has(source)) throw new ActivityEventError('INVALID_SOURCE', `Unsupported activity source: ${source}`);
  const event = {
    schemaVersion: ACTIVITY_SCHEMA_VERSION,
    id: null,
    kind,
    ts: Math.trunc(input.ts),
    source,
    tool: input.tool == null ? null : optionalString(input.tool, 'tool', { max: 100 }),
    sessionId: input.sessionId == null ? null : optionalString(input.sessionId, 'sessionId', { max: 500 }),
    repo: input.repo == null ? null : optionalString(input.repo, 'repo', { max: 8_192, trim: false }),
    repository: input.repository == null
      ? null
      : optionalString(input.repository, 'repository', { max: 300, pattern: /^[^#/\s]+\/[^#/\s]+$/ }).toLowerCase(),
    branch: input.branch == null ? null : optionalString(input.branch, 'branch', { max: 1_024 }),
    worktree: input.worktree == null ? null : optionalString(input.worktree, 'worktree', { max: 8_192, trim: false }),
    taskRef: canonicalTaskRef(input.taskRef),
    entity: normalizeEntity(kind, input.entity),
    evidence: normalizeEvidence(kind, input.evidence),
  };
  if (kind.startsWith('ci-') && !event.entity.headSha) {
    throw new ActivityEventError('INVALID_ENTITY', 'CI events require entity.headSha');
  }
  event.id = input.id == null ? eventIdFor(event) : optionalString(input.id, 'id', {
    max: 128,
    pattern: /^[a-z0-9][a-z0-9._:-]{7,127}$/i,
  });
  return event;
}

function validateActivityEvent(input) {
  if (!isRecord(input)) throw new ActivityEventError('INVALID_EVENT', 'Activity event must be an object');
  assertKnownKeys(input, TOP_LEVEL_KEYS, 'event');
  if (input.schemaVersion !== ACTIVITY_SCHEMA_VERSION) {
    throw new ActivityEventError('UNSUPPORTED_SCHEMA', `Unsupported activity schema version: ${input.schemaVersion}`);
  }
  const event = createActivityEvent(input);
  if (event.id.startsWith('ev1_')) {
    const expected = eventIdFor({ ...event, id: null });
    if (event.id !== expected) throw new ActivityEventError('INVALID_EVENT_ID', 'Event ID does not match its canonical evidence');
  }
  return event;
}

function normalizeActivityEntry(input) {
  if (!isRecord(input)) throw new ActivityEventError('INVALID_EVENT', 'Activity entry must be an object');
  if (input.schemaVersion != null) return validateActivityEvent(input);
  if (input.kind != null) return createActivityEvent(input);
  // Kind-less pre-schema rows are no longer readable: schema-v1 UTC shards
  // with evidence.path are the only persisted form.
  throw new ActivityEventError('INVALID_EVENT', 'Activity entries require a kind or schemaVersion');
}

function deduplicateActivityEvents(events) {
  const byId = new Map();
  for (const input of events) {
    const event = normalizeActivityEntry(input);
    if (!byId.has(event.id)) byId.set(event.id, event);
  }
  return [...byId.values()].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
}

// Commit event identity deliberately includes the checkout path (see
// identityFor): two checkouts are two places work happened, and the identity
// scheme is not something to change casually. The consequence is that a
// commit hook-recorded in a linked worktree and later swept by `activity
// sync` running in the primary checkout mints a DIFFERENT id for the SAME
// commit, so the ledger's never-re-append guarantee holds per path, not per
// commit — and the reports counted one commit as activity in two "repos".
//
// The fix is reader-side, by decision: the ledger keeps both rows
// (append-only preserved, sync semantics untouched) and the summary/report
// layers count each commit sha once.
//
// The survivor is chosen by the SAME rule the append side already follows —
// richer attribution wins, so the reader never drops a hook's tool/session
// for a sweep's anonymous row. A session ID is the discriminator because
// both producers record a commit at its committer time (so timestamps tie)
// and only the hook has a session. Timestamp and then ID break any
// remaining tie, keeping the choice independent of shard read order.
function commitAttributionRank(event) {
  return event.sessionId ? 0 : 1;
}

function outranksCommit(candidate, incumbent) {
  const candidateRank = commitAttributionRank(candidate);
  const incumbentRank = commitAttributionRank(incumbent);
  if (candidateRank !== incumbentRank) return candidateRank < incumbentRank;
  if (candidate.ts !== incumbent.ts) return candidate.ts < incumbent.ts;
  return String(candidate.id) < String(incumbent.id);
}

// A session is not richer on every axis: a hook row can carry a session and
// no taskRef while another persisted observation on the same branch has task
// evidence. Dropping the loser outright reported such a commit as untracked
// work. So the survivor inherits a taskRef it lacks, rather than the ref
// deciding the survivor and costing the tool/session. Current `activity sync`
// observations never donate this context to a historical commit: they record
// both branch and taskRef as null. The rule remains for append-only legacy
// rows and any future producer with independently verified branch evidence.
//
// The donor must be on the SAME branch: a row from another branch has no
// evidence that its task belongs to this commit. A survivor with no branch
// has no scope to match, so it inherits nothing.
// Only taskRef is merged, and only when absent: every other differing field
// (tool, session, branch, repo) describes the run that recorded that row, and
// belongs to it alone.
function taskRefDonorFor(survivor, group) {
  if (survivor.taskRef || !survivor.branch) return null;
  let donor = null;
  for (const event of group) {
    if (event === survivor || !event.taskRef || event.branch !== survivor.branch) continue;
    if (!donor || outranksCommit(event, donor)) donor = event;
  }
  return donor;
}

function collapseCrossCheckoutCommits(events) {
  const groups = new Map();
  for (const event of events) {
    if (event?.kind !== 'commit' || !event.entity?.sha) continue;
    const group = groups.get(event.entity.sha);
    if (group) group.push(event);
    else groups.set(event.entity.sha, [event]);
  }
  if (!groups.size) return events;
  const winners = new Map();
  const enriched = new Map();
  for (const [sha, group] of groups) {
    let winner = group[0];
    for (const event of group) if (outranksCommit(event, winner)) winner = event;
    winners.set(sha, winner);
    const donor = taskRefDonorFor(winner, group);
    // taskRef is outside a commit's identity (see identityFor), so the
    // enriched row still hashes to the ID it was persisted under.
    if (donor) enriched.set(winner, { ...winner, taskRef: donor.taskRef });
  }
  return events
    .filter((event) => event?.kind !== 'commit'
      || !event.entity?.sha
      || winners.get(event.entity.sha) === event)
    .map((event) => enriched.get(event) || event);
}

function activityFilePath(event) {
  return event?.kind === 'file-edit' ? event.evidence?.path || null : null;
}

module.exports = {
  EVENT_KINDS,
  // ActivityEventError and validateActivityEvent are exported for tests only:
  // the per-field rejection codes are asserted directly, not through an append.
  ActivityEventError,
  canonicalTaskRef,
  createActivityEvent,
  validateActivityEvent,
  normalizeActivityEntry,
  deduplicateActivityEvents,
  collapseCrossCheckoutCommits,
  activityFilePath,
};
