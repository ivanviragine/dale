'use strict';

const { oneLine } = require('./text.js');
const { isRecord } = require('./records.js');

// The ClickUp workflow states DALE reasons about, and the workspace status
// each one means when `tracker.clickup.statusAliases` does not name it. Every
// consumer — hooks, reconcile suggestions, pending transitions, nudge
// suppression, `set-status`, reports, and the cockpit — resolves a state
// through resolveWorkflowStatuses below, so one configuration means the same
// thing everywhere. Before this, the cockpit accepted `in_progress` and
// applied no defaults while every other reader saw only `inProgress` and
// applied them, so the same config meant two different workflows.
const WORKFLOW_STATES = Object.freeze(['todo', 'inProgress', 'blocked', 'review', 'done']);
const DEFAULT_WORKFLOW_STATUSES = Object.freeze({
  todo: 'to do',
  inProgress: 'in progress',
  blocked: 'blocked',
  review: 'in review',
  done: 'done',
});
const WORKFLOW_KEY_SPELLINGS = Object.freeze({
  todo: 'todo', inprogress: 'inProgress', blocked: 'blocked', review: 'review', inreview: 'review', done: 'done',
});

const STATUS_ALIAS_LIST_MAX = 32;
const STATUS_ALIAS_TEXT_MAX = 120;

function sanitizeAliasList(seed) {
  const list = Array.isArray(seed) ? seed : [seed];
  const seen = new Set();
  const result = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const clean = oneLine(item).slice(0, STATUS_ALIAS_TEXT_MAX);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(clean);
    }
  }
  return result.slice(0, STATUS_ALIAS_LIST_MAX);
}

function statusAliasValues(value, fallback = null) {
  const values = sanitizeAliasList(value);
  if (values.length) return values;
  return fallback !== null && fallback !== undefined ? sanitizeAliasList(fallback) : [];
}

function normalizedStatusAliasValues(value, fallback = null) {
  return [...new Set(statusAliasValues(value, fallback).map((item) => item.toLowerCase()))].slice(0, STATUS_ALIAS_LIST_MAX);
}

function primaryStatusAlias(value, fallback) {
  const values = statusAliasValues(value, fallback);
  if (values.length) return values[0];
  return typeof fallback === 'string' ? oneLine(fallback) : '';
}

function statusMatchesAlias(status, aliasValue, fallback = null) {
  const raw = oneLine(status).toLowerCase();
  if (!raw) return false;
  return normalizedStatusAliasValues(aliasValue, fallback).includes(raw);
}

function validStatusAliasConfigValue(value) {
  if (typeof value === 'string' && value.trim()) {
    return value.trim().length <= STATUS_ALIAS_TEXT_MAX;
  }
  if (!Array.isArray(value) || !value.length || value.length > STATUS_ALIAS_LIST_MAX) return false;
  return value.every((item) => (
    typeof item === 'string' && Boolean(item.trim()) && item.length <= STATUS_ALIAS_TEXT_MAX
  ));
}

// The workflow state a statusAliases KEY names, accepting the spellings people
// write (`in_progress`, `In Progress`, `to-do`, `in-review`), or null for a key
// that names no workflow state (a `set-status` shortcut such as `qa`).
function workflowStateForKey(key) {
  const compact = String(key ?? '').toLowerCase().replace(/[-_\s]/g, '');
  return Object.hasOwn(WORKFLOW_KEY_SPELLINGS, compact) ? WORKFLOW_KEY_SPELLINGS[compact] : null;
}

// Per workflow state, the configured workspace status names in order: the
// exact canonical key first, then any other spelling of the same state in
// declaration order, de-duplicated case-insensitively. The FIRST name is what
// `set-status` sends; every name counts as that state when reading a task. A
// state with no usable configured name keeps its default — a configured
// state REPLACES its default rather than extending it. `{ defaults: false }`
// returns only the states the configuration actually names.
function resolveWorkflowStatuses(statusAliases, { defaults = true } = {}) {
  const source = isRecord(statusAliases) ? statusAliases : {};
  const resolved = {};
  for (const state of WORKFLOW_STATES) {
    const keys = Object.keys(source)
      .filter((key) => workflowStateForKey(key) === state)
      .sort((a, b) => (a === state ? -1 : 0) - (b === state ? -1 : 0));
    const values = sanitizeAliasList(keys.flatMap((key) => statusAliasValues(source[key])));
    if (values.length) resolved[state] = values;
    else if (defaults) resolved[state] = [DEFAULT_WORKFLOW_STATUSES[state]];
  }
  return resolved;
}

// The status `set-status` sends for a workflow state.
function workflowStatusTarget(statusAliases, state) {
  return resolveWorkflowStatuses(statusAliases)[state]?.[0] ?? null;
}

// Whether a raw task status is one of a workflow state's names.
function workflowStatusMatches(status, statusAliases, state) {
  const raw = oneLine(status).toLowerCase();
  if (!raw) return false;
  return (resolveWorkflowStatuses(statusAliases)[state] || []).some((name) => name.toLowerCase() === raw);
}

// What a configured mapping MEANS, and what about it a user should fix, for
// doctor and setup. Every problem here is something the runtime silently
// tolerates (it resolves a variant spelling, merges duplicates, ignores an
// unknown key), which is exactly why it must be surfaced somewhere.
function diagnoseStatusMapping(statusAliases) {
  const source = isRecord(statusAliases) ? statusAliases : {};
  const resolved = resolveWorkflowStatuses(source);
  const configured = resolveWorkflowStatuses(source, { defaults: false });
  const mapping = Object.fromEntries(WORKFLOW_STATES.map((state) => [state, {
    statuses: resolved[state],
    source: Object.hasOwn(configured, state) ? 'configured' : 'default',
  }]));
  const warnings = [];
  const shortcuts = [];
  for (const state of WORKFLOW_STATES) {
    const keys = Object.keys(source).filter((key) => workflowStateForKey(key) === state);
    for (const key of keys.filter((candidate) => candidate !== state)) {
      warnings.push(`statusAliases key ${JSON.stringify(key)} is read as ${JSON.stringify(state)}; rename it to ${JSON.stringify(state)}.`);
    }
    if (keys.length > 1) {
      warnings.push(`${JSON.stringify(state)} is configured under ${keys.length} spellings (${keys.map((key) => JSON.stringify(key)).join(', ')}); their statuses are merged with ${JSON.stringify(keys.includes(state) ? state : keys[0])} first. Keep one key.`);
    }
  }
  for (const key of Object.keys(source).filter((candidate) => !workflowStateForKey(candidate))) {
    const compact = key.toLowerCase().replace(/[-_\s]/g, '');
    const likely = WORKFLOW_STATES.find((state) => {
      const target = state.toLowerCase();
      return compact.length >= 4 && (target.includes(compact) || compact.includes(target));
    });
    if (likely) {
      warnings.push(`statusAliases key ${JSON.stringify(key)} is not a workflow state, so DALE's workflow logic ignores it; did you mean ${JSON.stringify(likely)}?`);
    } else {
      shortcuts.push(key);
    }
  }
  const owner = new Map();
  for (const state of WORKFLOW_STATES) {
    for (const name of resolved[state]) {
      const normalized = name.toLowerCase();
      if (owner.has(normalized) && owner.get(normalized) !== state) {
        warnings.push(`Status ${JSON.stringify(name)} is mapped to both ${JSON.stringify(owner.get(normalized))} and ${JSON.stringify(state)}; a status can mean only one workflow state.`);
      } else {
        owner.set(normalized, state);
      }
    }
  }
  // Requests `set-status` would read two ways. A mapped status name written
  // exactly as configured is sent as itself (it is what a reconcile
  // suggestion proposes), so a status spelled exactly like ANOTHER state's
  // key, or exactly like a shortcut key, takes over that request.
  for (const state of WORKFLOW_STATES) {
    for (const name of resolved[state]) {
      if (WORKFLOW_STATES.includes(name) && name !== state) {
        warnings.push(`Status ${JSON.stringify(name)} is mapped to ${JSON.stringify(state)} but is spelled exactly like the workflow state ${JSON.stringify(name)}, so \`set-status <ref> ${name}\` sends this ${state} status, not the ${name} state; rename the status in ClickUp or map ${JSON.stringify(state)} to another name.`);
      }
      if (shortcuts.includes(name)) {
        warnings.push(`set-status shortcut ${JSON.stringify(name)} is also a mapped ${JSON.stringify(state)} status, so \`set-status <ref> ${name}\` sends that status, not the shortcut's ${JSON.stringify(statusAliasValues(source[name])[0] ?? '')}; rename the shortcut key.`);
      }
    }
  }
  return { mapping, warnings, shortcuts };
}

module.exports = {
  DEFAULT_WORKFLOW_STATUSES,
  WORKFLOW_STATES,
  STATUS_ALIAS_LIST_MAX,
  STATUS_ALIAS_TEXT_MAX,
  normalizedStatusAliasValues,
  primaryStatusAlias,
  statusAliasValues,
  statusMatchesAlias,
  validStatusAliasConfigValue,
  diagnoseStatusMapping,
  resolveWorkflowStatuses,
  workflowStateForKey,
  workflowStatusMatches,
  workflowStatusTarget,
};
