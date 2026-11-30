// ClickUp status mapping (`tracker.clickup.statusAliases`) is one contract:
// whatever spelling and values a configuration uses, every consumer — reconcile
// suggestions, pending transitions, nudge suppression, `set-status`, ClickUp
// done detection, the Stop hook, reports, and the cockpit — must read it the
// same way. These tests pin that contract through the shared resolver and
// through each consumer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { PROJECT_ROOT, initRepo, mustRun, parseJsonOutput, run, tempDir, write } from './helpers.mjs';
import { deriveWorkflowSuggestions } from '../scripts/workflow-suggestions.mjs';
import { normalize as normalizeClickupTask, resolveClickupStatusTarget } from '../scripts/task-store/clickup.mjs';

const require = createRequire(import.meta.url);
const {
  DEFAULT_WORKFLOW_STATUSES, WORKFLOW_STATES, resolveWorkflowStatuses, workflowStateForKey, workflowStatusMatches, workflowStatusTarget,
} = require('../scripts/clickup-status-aliases.js');
const { normalizeClickupNudgeSuppressStatuses } = require('../scripts/config-validation.js');
const transitions = require('../hooks/transitions.js');
const { createActivityEvent } = require('../scripts/activity-events.js');

const CHECK_PROGRESS = join(PROJECT_ROOT, 'hooks', 'check-progress.js');
const MARK_CHECKED = join(PROJECT_ROOT, 'scripts', 'mark-checked.mjs');
const TRACK_EDIT = join(PROJECT_ROOT, 'hooks', 'track-edit.js');

// A workspace that renamed every state, written with the spellings people use.
const MAPPING = {
  todo: 'backlog',
  in_progress: ['working', 'in progress'],
  'In Review': 'QA',
  blocked: ['waiting on vendor'],
  done: ['shipped'],
  qa: 'QA check',
};
const CONFIG = { tracker: { provider: 'clickup', clickup: { statusAliases: MAPPING } } };

test('the resolver accepts key spellings, keeps declared order, and applies defaults only to unnamed states', () => {
  assert.deepEqual(WORKFLOW_STATES, ['todo', 'inProgress', 'blocked', 'review', 'done']);
  assert.deepEqual(resolveWorkflowStatuses(undefined), {
    todo: ['to do'], inProgress: ['in progress'], blocked: ['blocked'], review: ['in review'], done: ['done'],
  });
  assert.deepEqual(resolveWorkflowStatuses(MAPPING), {
    todo: ['backlog'], inProgress: ['working', 'in progress'], blocked: ['waiting on vendor'], review: ['QA'], done: ['shipped'],
  });
  for (const [key, state] of [['in_progress', 'inProgress'], ['In Progress', 'inProgress'], ['to-do', 'todo'], ['IN-REVIEW', 'review'], ['qa', null], ['progress', null]]) {
    assert.equal(workflowStateForKey(key), state, key);
  }
  assert.deepEqual(resolveWorkflowStatuses({ in_progress: 'variant', inProgress: 'exact' }).inProgress, ['exact', 'variant'],
    'the exact key leads, so its first value is the set-status target');
  assert.deepEqual(resolveWorkflowStatuses({ done: [] }).done, [DEFAULT_WORKFLOW_STATUSES.done], 'an empty mapping keeps the default');
  assert.deepEqual(resolveWorkflowStatuses({ in_progress: 'working' }, { defaults: false }), { inProgress: ['working'] });
  assert.equal(workflowStatusTarget(MAPPING, 'inProgress'), 'working');
  assert.equal(workflowStatusMatches('In Progress', MAPPING, 'inProgress'), true, 'every listed name counts, case-insensitively');
  assert.equal(workflowStatusMatches('in review', MAPPING, 'review'), false, 'a mapped state replaces its default');
});

test('set-status sends the mapped status for a workflow state in any spelling', () => {
  assert.equal(resolveClickupStatusTarget(MAPPING, 'inProgress'), 'working');
  assert.equal(resolveClickupStatusTarget(MAPPING, 'in_progress'), 'working');
  assert.equal(resolveClickupStatusTarget(MAPPING, 'in progress'), 'working', 'the default name is the state, not a literal status');
  assert.equal(resolveClickupStatusTarget(MAPPING, 'review'), 'QA');
  assert.equal(resolveClickupStatusTarget(MAPPING, 'done'), 'shipped');
  assert.equal(resolveClickupStatusTarget(MAPPING, 'qa'), 'QA check', 'other configured keys stay set-status shortcuts');
  assert.equal(resolveClickupStatusTarget(MAPPING, 'on hold'), 'on hold', 'anything else is sent as written');
  assert.equal(resolveClickupStatusTarget({}, 'inProgress'), 'in progress');
  assert.equal(resolveClickupStatusTarget(undefined, 'review'), 'in review');
});

test('set-status sends an approved suggestion target as itself, even when its words spell another state', () => {
  // A valid mapping the setup planner accepts: the in-progress status is
  // named like the review state's default.
  const crossed = { inProgress: 'in review', review: 'code review' };
  const now = 1_786_000_000_000;
  const [suggestion] = deriveWorkflowSuggestions({
    events: [createActivityEvent({
      kind: 'pr-opened', ts: now - 1_000, source: 'github-reconcile', tool: 'test', repo: '/r', repository: 'acme/widgets',
      branch: 'feat/x', worktree: '/r', taskRef: { provider: 'clickup', key: 'abc1234' },
      entity: { type: 'pull-request', repository: 'acme/widgets', number: 7, headSha: 'a'.repeat(40) },
      evidence: { relationship: 'task-work', verifiedAt: now, state: 'OPEN', draft: true },
    })],
    task: { ref: { provider: 'clickup', key: 'abc1234' }, status: 'to do', state: 'open', capabilities: { workflowStatus: true }, verifiedAt: now },
    pullRequest: { repository: 'acme/widgets', number: 7, state: 'OPEN', isDraft: true, verifiedAt: now },
    now,
    statusAliases: crossed,
  }).suggestions;
  assert.equal(suggestion.payload.status, 'in review', 'a draft PR proposes the mapped in-progress status');
  assert.equal(resolveClickupStatusTarget(crossed, suggestion.payload.status), 'in review',
    'executing the approved suggestion writes the status the user approved, not the review state');
  assert.equal(resolveClickupStatusTarget(crossed, 'review'), 'code review', 'the state key still means the state');
  assert.equal(resolveClickupStatusTarget(crossed, 'inProgress'), 'in review');
  assert.equal(resolveClickupStatusTarget(crossed, 'In Review'), 'code review',
    'only the name exactly as mapped is literal; another spelling is still a state request');
  assert.equal(resolveClickupStatusTarget(MAPPING, 'QA'), 'QA', 'a mapped name differing only in case from a shortcut key is the status');
  assert.equal(resolveClickupStatusTarget(MAPPING, 'shipped'), 'shipped');
});

test('a repository mapping of a state overrides every inherited spelling of it', () => {
  const { mergeConfigLayers } = require('../scripts/config-merge.js');
  const merged = mergeConfigLayers(
    { tracker: { clickup: { statusAliases: { inProgress: 'working', Done: 'qa', review: 'peer check', qa: 'QA check' } } } },
    { tracker: { provider: 'clickup', clickup: { statusAliases: { in_progress: 'doing', done: 'shipped' } } } },
  ).tracker.clickup;
  assert.deepEqual(merged.statusAliases, { review: 'peer check', qa: 'QA check', in_progress: 'doing', done: 'shipped' },
    'inherited spellings of a repository-mapped state are dropped; other states and shortcuts are inherited');
  assert.equal(resolveClickupStatusTarget(merged.statusAliases, 'in_progress'), 'doing');
  assert.equal(resolveClickupStatusTarget(merged.statusAliases, 'inProgress'), 'doing', 'the repository wins under any spelling');
  const state = (status) => normalizeClickupTask({ id: 'abc1234', name: 't', status: { status } }, merged).state;
  assert.equal(state('qa'), 'open', 'an inherited done spelling no longer classifies repository tasks as done');
  assert.equal(state('shipped'), 'done');
  assert.equal(resolveClickupStatusTarget(merged.statusAliases, 'review'), 'peer check');
});

test('ClickUp done detection and nudge suppression read the same mapping', () => {
  const task = (status) => normalizeClickupTask({ id: 'abc1234', name: 't', status: { status } }, CONFIG.tracker.clickup);
  assert.equal(task('shipped').state, 'done');
  assert.equal(task('working').state, 'open');
  assert.deepEqual(normalizeClickupNudgeSuppressStatuses(CONFIG), ['working', 'in progress', 'qa', 'waiting on vendor'],
    'derived from the mapped in-progress, review, and blocked names');
});

test('reconcile suggestions and pending transitions agree on every mapped state', () => {
  const now = 1_786_000_000_000;
  const task = (status) => ({ ref: { provider: 'clickup', key: 'abc1234' }, status, state: 'open', capabilities: { workflowStatus: true }, verifiedAt: now });
  const event = (kind, evidence) => createActivityEvent({
    kind, ts: now - 1_000, source: 'github-reconcile', tool: 'test', repo: '/r', repository: 'acme/widgets', branch: 'feat/x', worktree: '/r',
    taskRef: { provider: 'clickup', key: 'abc1234' },
    entity: { type: 'pull-request', repository: 'acme/widgets', number: 7, headSha: 'a'.repeat(40) },
    evidence: { relationship: 'task-work', verifiedAt: now, ...evidence },
  });
  const pr = (state, isDraft) => ({ repository: 'acme/widgets', number: 7, state, isDraft, verifiedAt: now });
  const suggest = (status, events, pullRequest) => deriveWorkflowSuggestions({ events, task: task(status), pullRequest, now, statusAliases: MAPPING })
    .suggestions.map((suggestion) => suggestion.payload.status);

  assert.deepEqual(suggest('working', [event('pr-ready', { state: 'OPEN', draft: false })], pr('OPEN', false)), ['QA']);
  assert.deepEqual(suggest('QA', [event('pr-opened', { state: 'OPEN', draft: true })], pr('OPEN', true)), ['working']);
  assert.deepEqual(suggest('backlog', [event('pr-opened', { state: 'OPEN', draft: true })], pr('OPEN', true)), ['working']);
  assert.deepEqual(suggest('QA', [event('pr-merged', { state: 'MERGED', draft: false })], pr('MERGED', false)), ['shipped']);
  assert.deepEqual(suggest('shipped', [event('pr-merged', { state: 'MERGED', draft: false })], pr('MERGED', false)), [], 'done is terminal');

  const link = (cachedStatus) => ({ taskRef: { provider: 'clickup', key: 'abc1234' }, fromCache: true, cachedStatus, cachedState: 'open' });
  const satisfied = (event, status) => transitions.transitionSatisfied(event, link(status), CONFIG);
  assert.equal(satisfied('pr-opened', 'QA'), true);
  assert.equal(satisfied('pr-opened', 'in review'), false, 'the default name no longer means review here');
  assert.equal(satisfied('pr-opened-draft', 'in progress'), true, 'a listed alternative counts');
  assert.equal(satisfied('pr-opened-draft', 'backlog'), false);
  assert.equal(satisfied('pr-draft', 'waiting on vendor'), true);
  assert.equal(satisfied('pr-merged', 'shipped'), true);
  assert.equal(transitions.expectedStatusLabel('pr-opened', 'clickup', CONFIG), 'QA');
  assert.equal(transitions.expectedStatusLabel('pr-opened-draft', 'clickup', CONFIG), 'working');
  assert.equal(transitions.expectedStatusLabel('pr-merged', 'clickup', CONFIG), 'shipped');
});

test('the Stop hook reads a spelled-out mapping when deciding whether linked work has started', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  write(join(repo, '.dale.json'), JSON.stringify({
    tracker: { provider: 'clickup', clickup: { statusAliases: { in_progress: 'working' } } },
    nudgeDirtyFileThreshold: 1,
    nudgeMinutesThreshold: 100_000,
  }));
  mustRun('git', ['add', '.dale.json'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'configure'], { cwd: repo });
  mustRun('git', ['switch', '-qc', 'feat/cu-abc1234-mapped'], { cwd: repo });
  const env = {
    DALE_ACTIVITY_DIR: join(scratch, 'activity'),
    DALE_GLOBAL_CONFIG: join(scratch, 'global.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
    DALE_NUDGE_STATE: join(scratch, 'nudges.json'),
  };
  const edit = (name) => {
    const file = join(repo, name);
    write(file, 'work\n');
    mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], { cwd: repo, env, input: JSON.stringify({ session_id: 'map', cwd: repo, tool_input: { file_path: file } }) });
  };
  const stop = () => parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS, '--host=codex', '--tool=codex'], { cwd: repo, env, input: JSON.stringify({ session_id: 'map', cwd: repo }) }));
  const cache = (status) => mustRun(process.execPath, [MARK_CHECKED, '--provider', 'clickup', '--task', 'abc1234', '--status', status, '--state', 'open', '--due', 'null'], { cwd: repo, env });

  cache('working');
  edit('a.txt');
  assert.equal(stop().continue, true, '"working" is this workspace\'s in progress: started work stays quiet');

  cache('in progress');
  edit('b.txt');
  const nudged = stop();
  assert.equal(nudged.decision, 'block', 'the replaced default is not in progress here, so the edit is drift');
  assert.match(nudged.reason, /\[work\.edited-files\]/);
  assert.equal(JSON.parse(readFileSync(env.DALE_NUDGE_STATE, 'utf8')).sessions.map.active.length, 1);
});

test('the mapping diagnosis surfaces what the runtime would silently tolerate', () => {
  const { diagnoseStatusMapping } = require('../scripts/clickup-status-aliases.js');
  const clean = diagnoseStatusMapping({ inProgress: 'working', done: ['shipped'], qa: 'QA check' });
  assert.deepEqual(clean.warnings, []);
  assert.deepEqual(clean.shortcuts, ['qa'], 'a non-state key is a legitimate set-status shortcut');
  assert.deepEqual(clean.mapping.inProgress, { statuses: ['working'], source: 'configured' });
  assert.deepEqual(clean.mapping.review, { statuses: ['in review'], source: 'default' });

  const messy = diagnoseStatusMapping({ in_progress: 'working', inProgress: 'doing', reviewing: 'QA', done: ['shipped', 'doing'] });
  assert.equal(messy.warnings.length, 4);
  assert.match(messy.warnings.join('\n'), /"in_progress" is read as "inProgress"; rename it/);
  assert.match(messy.warnings.join('\n'), /configured under 2 spellings/);
  assert.match(messy.warnings.join('\n'), /"reviewing" is not a workflow state.*did you mean "review"\?/);
  assert.match(messy.warnings.join('\n'), /"doing" is mapped to both "inProgress" and "done"/);

  // A status spelled exactly like another state's key, or exactly like a
  // shortcut key, takes over that set-status request, so doctor says so.
  const takeover = diagnoseStatusMapping({ inProgress: 'review', review: ['code review', 'qa'], qa: 'QA check' });
  assert.equal(takeover.warnings.length, 2, takeover.warnings.join('\n'));
  assert.match(takeover.warnings.join('\n'), /Status "review" is mapped to "inProgress" but is spelled exactly like the workflow state "review"/);
  assert.match(takeover.warnings.join('\n'), /shortcut "qa" is also a mapped "review" status.*not the shortcut's "QA check"/);
  assert.deepEqual(diagnoseStatusMapping({ inProgress: 'in review', review: 'code review' }).warnings, [],
    'a name that only resembles another state is sent as itself and is not ambiguous');
});

test('doctor reports the effective ClickUp status mapping and warns about a misspelled one', (t) => {
  const DOCTOR = join(PROJECT_ROOT, 'scripts', 'doctor.mjs');
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const home = join(scratch, 'home');
  write(join(home, '.keep'), '');
  const doctor = () => parseJsonOutput(run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json']))
    .checks.find((entry) => entry.id === 'config.clickup-status-mapping');

  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'clickup', clickup: { statusAliases: { inProgress: 'working', done: 'shipped' } } } }));
  const clean = doctor();
  assert.equal(clean.status, 'pass');
  assert.equal(clean.message, 'ClickUp status mapping: todo → "to do" (default); inProgress → "working"; blocked → "blocked" (default); review → "in review" (default); done → "shipped".');
  assert.deepEqual(clean.details.mapping.inProgress, { statuses: ['working'], source: 'configured' });

  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'clickup', clickup: { statusAliases: { in_progress: 'working' } } } }));
  const misspelled = doctor();
  assert.equal(misspelled.status, 'warn');
  assert.match(misspelled.details.limitations[0], /"in_progress" is read as "inProgress"/);
  assert.match(misspelled.repair, /\$setup-dale/);

  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'github', github: { repository: 'acme/widgets' } } }));
  assert.equal(doctor(), undefined, 'not shown when ClickUp is neither the provider nor mapped');
});
