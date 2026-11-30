// THE blocked-evidence rule for every report surface.
//
// It used to live twice: standup honored the configured ClickUp blocked
// status alias (tracker.clickup.statusAliases.blocked) while today matched
// only the literals "blocked"/"blocker". A workspace whose blocked status is
// named "waiting on review" therefore appeared under standup's Blockers and
// printed no blocker line at all in today, which also ranked it below
// due-dated work because today's groupRank never saw the evidence.
//
// Labels are deliberately NOT aliased: the alias configures a ClickUp
// workflow status, and a task labelled with the alias text is not the same
// claim as a task whose provider status is that alias.

import { normalizedStatusAliasValues } from './clickup-status-aliases.mjs';
import { oneLine } from './text.mjs';

const BLOCKED_LITERALS = ['blocked', 'blocker'];

// `blockedAlias` is the configured alias value: a string or an array of
// workspace statuses. Each entry is matched on its own.
export function blockedEvidence(task, blockedAlias = null) {
  if (!task || typeof task !== 'object' || task.state === 'done') return null;
  const status = oneLine(task.status).toLowerCase();
  const statuses = new Set([...BLOCKED_LITERALS, ...normalizedStatusAliasValues(blockedAlias)]);
  if (status && statuses.has(status)) return { type: 'status', value: oneLine(task.status) };
  const label = (Array.isArray(task.labels) ? task.labels : [])
    .map(oneLine)
    .find((value) => BLOCKED_LITERALS.includes(value.toLowerCase()));
  return label ? { type: 'label', value: label } : null;
}
