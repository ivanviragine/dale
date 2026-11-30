import { createExclusionPolicy } from '../exclusions.js';
import { rememberTaskLists } from '../clickup-task-lists.js';
import { withExclusions } from './common.mjs';
import { assigneeForCreate, configForProvider, isRecord, normalizeDate, requiredTitle, run, taskEnvelope, TaskStoreError } from './common.mjs';
import { primaryStatusAlias, resolveWorkflowStatuses, statusMatchesAlias, workflowStateForKey } from '../clickup-status-aliases.mjs';
import { clickupListConfig } from '../tracker-config.js';

export const capabilities = Object.freeze({
  read: true, list: true, create: true, edit: true, comments: true, links: true,
  parent: true, assignee: true, dueDate: true, estimate: true, priority: true,
  value: false, workflowStatus: true,
  createFields: Object.freeze(['title', 'description', 'project', 'assignee', 'dueDate', 'parent']),
  editFields: Object.freeze(['title', 'description', 'dueDate', 'estimateMs']),
});

// `cup update --time-estimate` takes a duration such as `1h30m`; `none` clears it. Validation
// guarantees a positive whole number of minutes, so the result is never empty.
function clickupDuration(estimateMs) {
  if (estimateMs === null) return 'none';
  const minutes = Math.round(estimateMs / 60_000);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `${hours ? `${hours}h` : ''}${rest ? `${rest}m` : ''}`;
}

function statusName(task) {
  return typeof task.status === 'string' ? task.status : task.status?.status || task.status?.name || '';
}

// `providerConfig`, not `config`: this reads tracker.clickup.*, never the
// top-level configuration. The short name invited exactly the shadowing
// mistake that would make `statusAliases` silently unreadable here.
function isDone(task, providerConfig) {
  if (statusMatchesAlias(statusName(task), resolveWorkflowStatuses(providerConfig.statusAliases).done)) return true;
  const raw = statusName(task).toLowerCase();
  return ['done', 'closed', 'complete', 'completed'].includes(raw)
    || ['done', 'closed'].includes(String(task.status?.type || '').toLowerCase());
}

// What `set-status` sends for a requested status, in this order:
// 1. A mapped workflow status name, written exactly as the mapping writes
//    it, is already a workspace status: it is what a reconcile suggestion
//    proposes and the user approves, so it is sent as itself and never
//    reinterpreted as the state its words happen to spell. With
//    `{ inProgress: "in review", review: "code review" }`, "in review" sends
//    "in review", not the review state's "code review". (A name that spells
//    its OWN state — a listed alternative "in progress" under inProgress —
//    falls through to step 2, which sends that same state's first name.)
// 2. A workflow state in any accepted spelling (`inProgress`, `in_progress`,
//    and the default names such as `in progress`) sends that state's MAPPED
//    status — the first configured name, or its default — so a workspace
//    whose in-progress status is `working` never receives a literal
//    "in progress".
// 3. Any other configured key is a shortcut for its first value; anything
//    else is sent as written.
export function resolveClickupStatusTarget(aliases, requested) {
  const resolved = resolveWorkflowStatuses(aliases);
  const state = workflowStateForKey(requested);
  const literal = String(requested ?? '').trim();
  const owners = Object.keys(resolved).filter((candidate) => resolved[candidate].includes(literal));
  if (owners.length && !owners.includes(state)) return literal;
  if (state) return resolved[state][0];
  if (!aliases || typeof aliases !== 'object') return requested;
  if (Object.hasOwn(aliases, requested)) return primaryStatusAlias(aliases[requested], requested);
  const wanted = String(requested ?? '').trim().toLowerCase();
  if (!wanted) return requested;
  const matchedKey = Object.keys(aliases).find((key) => key.toLowerCase() === wanted);
  return matchedKey ? primaryStatusAlias(aliases[matchedKey], requested) : requested;
}

function assignee(task) {
  const first = Array.isArray(task.assignees) ? task.assignees[0] : task.assignee;
  return first?.username || first?.email || first?.name || (typeof first === 'string' ? first : null);
}

function labels(task) {
  const values = task.tags || task.labels || [];
  return Array.isArray(values) ? values.map((item) => item?.name || item).filter(Boolean) : [];
}

// `cup assigned --json` summarizes `list` as its name; `cup task --json` returns the list object.
function listName(task) {
  const name = typeof task.list === 'string' ? task.list : task.list?.name;
  return typeof name === 'string' && name.trim() ? name.trim() : null;
}

export function normalize(task, config = {}) {
  if (!isRecord(task)) throw new TaskStoreError('INVALID_SHAPE', 'cup returned an invalid task');
  const id = task.id || task.task_id || task.custom_id;
  if (!id) throw new TaskStoreError('INVALID_SHAPE', 'cup task has no id');
  return taskEnvelope({
    provider: 'clickup', key: id, title: task.name || task.title,
    description: task.description || task.text_content || '', status: statusName(task),
    state: isDone(task, config) ? 'done' : 'open', assignee: assignee(task),
    dueDate: normalizeDate(task.due_date), estimateMs: task.time_estimate,
    priority: task.priority?.priority || task.priority?.name || task.priority || null,
    url: task.url || `https://app.clickup.com/t/${id}`,
    parentRef: task.parent ? { provider: 'clickup', key: String(task.parent) } : null,
    labels: labels(task), capabilities,
    extra: {
      project: task.list?.id || task.list_id || null,
      listName: listName(task),
      rawStatusType: task.status?.type || null,
    },
  });
}

// Every resolved key below is handed to `cup` as a POSITIONAL argument. An
// unvalidated key that starts with `-` is parsed as an option instead —
// `task-store.mjs get "clickup:-h"` became `cup task -h --json`, and the URL
// form (app.clickup.com/t/-h) reached the same place. cli-args.mjs rejects
// only a bare leading-dash argv token, so both the `clickup:`-prefixed and
// URL-wrapped spellings sailed past it, and task-ids.mjs can mint such a
// candidate from an untrusted branch name or PR body that a skill then
// "validates" by calling this adapter.
//
// ClickUp native IDs (86a1b2c3d) and custom IDs (ABC-123) both start with an
// alphanumeric, so requiring one costs no legitimate reference while matching
// the GitHub adapter's splitKey strictness — the two stores drifted apart on
// exactly this point.
const CLICKUP_KEY = /^[a-z0-9][a-z0-9_-]*$/i;

export function resolveRef(input) {
  const value = String(input || '').replace(/^clickup:/i, '');
  const match = value.match(/app\.clickup\.com\/t\/([^/?#\s]+)(?:\/([^/?#\s]+))?/i);
  const key = match ? (match[2] ?? match[1]) : value;
  if (!CLICKUP_KEY.test(key)) {
    throw new TaskStoreError('INVALID_REF', `Invalid ClickUp task reference: ${input}`);
  }
  return key;
}

export function createAdapter({ root, config }) {
  const providerConfig = configForProvider(config, 'clickup');
  const exclusions = createExclusionPolicy(config, { root });
  const trackMembership = exclusions.hasClickupLists || (config.exclusions?.clickupTasks?.length > 0);
  const verified = (raw) => {
    if (trackMembership) rememberTaskLists([raw]);
    return normalize(raw, providerConfig);
  };
  return withExclusions({
    provider: 'clickup', capabilities,
    resolve: resolveRef,
    get(key) {
      return verified(run('cup', ['task', resolveRef(key), '--json'], { cwd: root, validate: isRecord }));
    },
    list() {
      const grouped = run('cup', ['assigned', '--json'], {
        cwd: root,
        validate: (value) => isRecord(value) && Object.values(value).every((items) => Array.isArray(items)),
      });
      let rawTasks = Object.values(grouped).flat();
      // assigned summaries can contain only a list name. Resolve IDs only
      // when list exclusions need them, and fail rather than guess by name.
      if (exclusions.hasClickupLists) rawTasks = rawTasks.map((task) => task.list?.id || task.list_id ? task
        : run('cup', ['task', resolveRef(task.id || task.task_id || task.custom_id), '--json'], { cwd: root, validate: isRecord }));
      if (trackMembership) rememberTaskLists(rawTasks);
      const seen = new Set();
      const allTasks = rawTasks.map((task) => normalize(task, providerConfig));
      const tasks = allTasks
        .filter((task) => task.state === 'open')
        .filter((task) => {
          if (seen.has(task.ref.key)) return false;
          seen.add(task.ref.key);
          return true;
        });
      const doneSeen = new Set();
      const doneTasks = allTasks
        .filter((task) => task.state === 'done')
        .filter((task) => {
          if (doneSeen.has(task.ref.key)) return false;
          doneSeen.add(task.ref.key);
          return true;
        });
      // `cup assigned` decides its own result bound and does not expose it,
      // so saturation is not detectable here the way it is for gh's --limit.
      return { tasks, doneTasks, truncated: false };
    },
    comments(key) {
      const value = run('cup', ['comments', resolveRef(key), '--json'], {
        cwd: root,
        validate: (v) => (
          (Array.isArray(v) && v.every(isRecord))
          || (isRecord(v) && Array.isArray(v.comments) && v.comments.every(isRecord))
        ),
      });
      const items = Array.isArray(value) ? value : value.comments;
      return items.map((item) => ({
        id: String(item.id || ''), author: item.user?.username || item.author || '',
        body: item.comment_text || item.text || item.body || '', createdAt: normalizeDate(item.date || item.created_at),
      }));
    },
    create(payload) {
      let project = payload.project;
      if (!project && payload.parent && config.followUpTarget === 'same-list-as-parent') {
        // Fail closed on an UNREADABLE parent — stale, invalid, unauthorized,
        // or temporarily unavailable — because falling back would mask the
        // failure and could create the task in an unintended list.
        //
        // A parent that reads back fine but carries no list is a different
        // case and deliberately falls through to the configured default list
        // below (pinned by the "Fallback child" case in test/task-store.test.mjs):
        // there is nothing ambiguous to protect against, and refusing would
        // block follow-up creation on every listless parent.
        project = this.get(payload.parent).project;
      }
      // The accepted config spellings live in tracker-config.js so doctor and
      // config-validation read exactly what this adapter reads.
      project ||= clickupListConfig(providerConfig);
      if (exclusions.list(project)) throw new TaskStoreError('EXCLUDED', 'This list is excluded from DALE');
      if (!project) throw new TaskStoreError('PROJECT_REQUIRED', 'ClickUp creation requires a list id');
      const title = requiredTitle(payload.title, 'ClickUp task title');
      const args = ['create', '--list', String(project), '--name', title];
      const requestedAssignee = assigneeForCreate(payload, 'me');
      if (requestedAssignee) args.push('--assignee', requestedAssignee);
      if (payload.description) args.push('--description', String(payload.description));
      if (payload.dueDate) args.push('--due-date', String(payload.dueDate));
      if (payload.parent) args.push('--parent', resolveRef(payload.parent));
      args.push('--json');
      const created = run('cup', args, { cwd: root, validate: isRecord });
      return verified({ ...created, list: { ...created.list, id: created.list?.id || project } });
    },
    edit(key, payload) {
      const args = ['update', resolveRef(key)];
      if (Object.hasOwn(payload, 'title')) args.push('--name', requiredTitle(payload.title, 'ClickUp task title'));
      if (Object.hasOwn(payload, 'description')) {
        args.push('--description', payload.description == null ? '' : String(payload.description));
      }
      if (payload.dueDate !== undefined) args.push('--due-date', payload.dueDate === null ? 'clear' : String(payload.dueDate));
      if (Object.hasOwn(payload, 'estimateMs')) args.push('--time-estimate', clickupDuration(payload.estimateMs));
      // No "did anything get added?" check here: common.mjs rejects an empty
      // edit payload for every provider before an adapter is reached, and a
      // positional-count assertion only looks load-bearing until the argv
      // prefix grows by one.
      args.push('--json');
      const updated = run('cup', args, { cwd: root, validate: isRecord });
      // `cup update --json` reports only `{ id, name }`, so normalizing it would show every other
      // field (estimate, due date, status) as empty right after a successful edit. Read the task back.
      return verified(run('cup', ['task', resolveRef(updated.id || key), '--json'], { cwd: root, validate: isRecord }));
    },
    setStatus(key, requested) {
      const aliases = providerConfig.statusAliases || {};
      const target = resolveClickupStatusTarget(aliases, requested);
      run('cup', ['update', resolveRef(key), '--status', String(target)], { cwd: root });
      return this.get(key);
    },
    comment(key, payload) {
      run('cup', ['comment', resolveRef(key), '--message', String(payload.body || '')], { cwd: root });
      return { added: true };
    },
    link(key, payload) {
      run('cup', ['link', resolveRef(key), resolveRef(payload.other)], { cwd: root });
      return { linked: true, kind: 'related' };
    },
  }, { root, config });
}
