// Pull-request lifecycle -> pending task-status transitions.
//
// The contract under test: a tool call that opens, readies, drafts, or merges
// a PR records a durable, branch-scoped transition (track-lifecycle.js); the
// Stop hook keeps surfacing it — even for a linked, in-progress task whose
// drift triggers are deliberately silent — until mark-checked records task
// facts that satisfy it or the user's decision resolves it. Nothing here ever
// mutates a task.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { PROJECT_ROOT, initRepo, mustRun, parseJsonOutput, run, tempDir, write } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { observeLifecycle } = require('../hooks/pr-lifecycle.js');
const transitions = require('../hooks/transitions.js');
const { shellInvocations } = require('../hooks/shell-words.js');
const { readDirtyFiles } = require('../hooks/state.js');

const TRACK_LIFECYCLE = join(PROJECT_ROOT, 'hooks', 'track-lifecycle.js');
const CHECK_PROGRESS = join(PROJECT_ROOT, 'hooks', 'check-progress.js');
const DETECT_PAUSE = join(PROJECT_ROOT, 'hooks', 'detect-pause-command.js');
const TRACK_EDIT = join(PROJECT_ROOT, 'hooks', 'track-edit.js');
const MARK_CHECKED = join(PROJECT_ROOT, 'scripts', 'mark-checked.mjs');
const WORK_CONTEXT = join(PROJECT_ROOT, 'scripts', 'work-context.mjs');
const BRANCH = 'feat/cu-abc1234-review-flow';

function hookEnv(scratch) {
  return {
    DALE_ACTIVITY_DIR: join(scratch, 'activity'),
    DALE_GLOBAL_CONFIG: join(scratch, 'global-config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
    DALE_NUDGE_STATE: join(scratch, 'nudges.json'),
    DALE_WRITE_WARNS: join(scratch, 'warns.json'),
  };
}

function bash(command, stdout = '') {
  return { tool_name: 'Bash', tool_input: { command }, tool_response: { stdout, stderr: '', interrupted: false } };
}

// A repository with a GitHub origin, a configured provider, and (optionally)
// the task facts a progress check would have cached on the task branch.
function fixture(t, { config = { tracker: { provider: 'clickup' } }, status = 'in progress', provider = 'clickup', task = 'abc1234', branch = BRANCH } = {}) {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify(config));
  mustRun('git', ['add', '.dale.json'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'configure dale'], { cwd: repo });
  mustRun('git', ['switch', '-qc', branch], { cwd: repo });
  const env = hookEnv(scratch);
  if (status !== null) {
    mustRun(process.execPath, [MARK_CHECKED, '--provider', provider, '--task', task, '--status', status, '--state', 'open', '--due', 'null'], { cwd: repo, env });
  }
  return { scratch, repo, env };
}

function lifecycle(repo, env, payload, { host = 'claude', tool = 'claude-code', session = 'lifecycle-session' } = {}) {
  const input = JSON.stringify({ session_id: session, cwd: repo, ...payload });
  return mustRun(process.execPath, [TRACK_LIFECYCLE, `--host=${host}`, `--tool=${tool}`], { cwd: repo, input, env });
}

function stop(repo, env, { host = 'codex', session = 'stop-session' } = {}) {
  const input = JSON.stringify({ session_id: session, cwd: repo });
  return parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS, `--host=${host}`, `--tool=${host}`], { cwd: repo, input, env }));
}

function state(repo) {
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  const file = join(gitDir, 'dale', 'state.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
}

function pending(repo) {
  return transitions.readTransitions(state(repo));
}

function markChecked(repo, env, args) {
  return run(process.execPath, [MARK_CHECKED, ...args], { cwd: repo, env });
}

// ---------------------------------------------------------------------------
// Detection (pure)

test('gh pr lifecycle commands are recognized precisely, including inside nested shells', () => {
  const opened = observeLifecycle(bash('gh pr create --title "Ship it" --fill', 'https://github.com/Acme/Widgets/pull/42\n'), { cwd: '/work/repo' });
  assert.deepEqual(opened, [{
    event: 'pr-opened', source: 'gh pr create', repository: 'acme/widgets', headBranch: null, directory: '/work/repo',
    number: 42, url: 'https://github.com/Acme/Widgets/pull/42',
  }]);
  assert.equal(observeLifecycle(bash('gh pr new -df -H acme:feat/x', 'https://github.com/acme/widgets/pull/43'))[0].event, 'pr-opened-draft');
  assert.equal(observeLifecycle(bash('gh pr create -df -H acme:feat/x', 'https://github.com/acme/widgets/pull/43'))[0].headBranch, 'feat/x');
  assert.equal(observeLifecycle(bash('gh pr create --draft=false', 'https://github.com/acme/widgets/pull/44'))[0].event, 'pr-opened');
  assert.deepEqual(observeLifecycle(bash('gh pr ready https://github.com/acme/widgets/pull/42')).map((o) => [o.event, o.repository, o.number]),
    [['pr-ready', 'acme/widgets', 42]]);
  assert.equal(observeLifecycle(bash('bash -lc "gh pr ready --undo"'))[0].event, 'pr-draft');
  assert.equal(observeLifecycle(bash('eval gh pr ready 7'))[0].number, 7);
  assert.deepEqual(observeLifecycle(bash('cd repo && GH_PROMPT_DISABLED=1 gh pr merge 42 --squash -d')).map((o) => [o.event, o.number, o.deleteBranch]),
    [['pr-merged', 42, true]]);
  assert.equal(observeLifecycle(bash('gh pr merge feat/x'))[0].headBranch, 'feat/x');
  // An argv-array command keeps its quoting and -c boundary.
  assert.equal(observeLifecycle({ tool_name: 'Bash', tool_input: { command: ['bash', '-lc', 'gh pr ready 9'] }, tool_response: '' })[0].number, 9);
  // Cursor afterShellExecution puts the command and output at the top level.
  assert.equal(observeLifecycle({ command: 'gh pr merge 5', output: '' })[0].event, 'pr-merged');
});

test('each lifecycle event carries the directory its command ran in, or null when that is unknowable', () => {
  const directory = (command, input = {}) => observeLifecycle(
    { tool_name: 'Bash', tool_input: { command, ...input }, tool_response: { stdout: '' } },
    { cwd: '/work/main' },
  ).map((observation) => observation.directory);
  assert.deepEqual(directory('gh pr ready'), ['/work/main']);
  assert.deepEqual(directory('cd ../other && gh pr ready'), ['/work/other'], 'a leading literal cd moves the command');
  assert.deepEqual(directory('bash -lc "cd /work/b && gh pr ready" && gh pr merge 2'), ['/work/b', '/work/main'],
    'a child shell keeps its cd to itself');
  assert.deepEqual(directory('gh pr ready', { workdir: '/work/tool' }), ['/work/tool'], 'a tool-level working directory is the start');
  assert.deepEqual(directory('(cd /work/b; gh pr ready) && gh pr merge 3'), [null, null],
    'the lexer drops subshell grouping, so a cd it cannot place makes the rest unknown');
  assert.deepEqual(directory('gh pr ready && cd /work/b && gh pr merge 3'), ['/work/main', null], 'only a leading cd is trusted');
  assert.deepEqual(directory('cd "$WORKTREE" && gh pr ready'), [null], 'expansions are not evaluated');
  assert.deepEqual(directory('cd - && gh pr ready'), [null]);
  assert.deepEqual(observeLifecycle(bash('gh pr ready')).map((observation) => observation.directory), [null],
    'without a session cwd nothing is known');
});

test('only invocations that certainly ran are lifecycle events', () => {
  const events = (command) => observeLifecycle(bash(command), { cwd: '/work/main' }).map((observation) => observation.event);
  // Declined: the shell may never have reached them, yet the call succeeded.
  assert.deepEqual(events('true || gh pr merge --squash'), [], 'the right side of || after a success');
  assert.deepEqual(events('if false; then gh pr ready; fi'), [], 'a conditional body');
  assert.deepEqual(events('for b in a; do gh pr ready; done'), [], 'a loop body');
  assert.deepEqual(events('case "$x" in a) gh pr ready;; esac'), [], 'a case arm');
  assert.deepEqual(events('merge() { gh pr merge 3; }; merge'), [], 'a function body');
  assert.deepEqual(events('false && gh pr merge 3; true'), [], 'an && guard whose failure a later ; command hides');
  assert.deepEqual(events('ok && gh pr merge 3 &'), [], 'a backgrounded && list');
  assert.deepEqual(events('bash -lc "true || gh pr merge 1"'), [], 'inside a child shell too');
  // Accepted: success of the whole call implies they ran AND succeeded.
  assert.deepEqual(events('cd repo && gh pr merge 3 --squash'), ['pr-merged']);
  assert.deepEqual(events('a || b; gh pr ready'), ['pr-ready'], 'a ; ends the || list');
  assert.deepEqual(events('gh pr ready\ngh pr merge 4'), ['pr-merged'], 'only the last command of a sequence carries the status');
});

test('a command whose failure the shell can mask is not a lifecycle event', () => {
  const events = (command, stdout = '') => observeLifecycle(bash(command, stdout), { cwd: '/work/main' }).map((observation) => observation.event);
  // Ran, but its own exit status never reached the call's.
  assert.deepEqual(events('gh pr merge --squash 2>&1 | cat'), [], 'a pipe hands the status to cat');
  assert.deepEqual(events('gh pr merge 3 || true'), [], '|| replaces it');
  assert.deepEqual(events('gh pr merge 3 || echo failed'), []);
  assert.deepEqual(events('gh pr ready; echo done'), [], 'a later ; command replaces it');
  assert.deepEqual(events('gh pr merge 3 &'), [], 'a background job discards it');
  assert.deepEqual(events('! gh pr ready'), [], 'negation inverts it');
  assert.deepEqual(events('if gh pr ready; then echo ok; fi'), [], 'an if condition consumes it');
  assert.deepEqual(events('bash -lc "gh pr ready"; echo'), [], 'masking the child shell masks its commands');
  assert.deepEqual(events('{ gh pr ready; echo; }'), []);
  // Carried: the call's success is the command's.
  assert.deepEqual(events('gh pr merge 3 && echo ok'), ['pr-merged']);
  assert.deepEqual(events('echo yes | gh pr merge 3'), ['pr-merged'], 'the last stage of a pipeline carries the status');
  assert.deepEqual(events('{ gh pr ready; }'), ['pr-ready'], 'a ; that only closes a group is punctuation');
  assert.deepEqual(events('(gh pr ready)'), ['pr-ready']);
  assert.deepEqual(events('cd repo && gh pr merge 3\n'), ['pr-merged'], 'so is a trailing newline');
  assert.deepEqual(events('gh pr merge 3;'), ['pr-merged']);
  // A create can prove itself: gh prints the new PR's URL only on success.
  assert.deepEqual(events('gh pr create --fill | cat', 'https://github.com/acme/widgets/pull/9\n'), ['pr-opened']);
  assert.deepEqual(events('gh pr create --fill; echo done', 'https://github.com/acme/widgets/pull/9\ndone\n'), ['pr-opened']);
  assert.deepEqual(events('gh pr create --fill || true'), [], 'no URL, no proof');
});

test('an unauthenticated merge piped through cat leaves the task alone', (t) => {
  const { repo, env } = fixture(t);
  const result = lifecycle(repo, env, {
    tool_name: 'Bash',
    tool_input: { command: 'gh pr merge --squash 2>&1 | cat' },
    tool_response: { stdout: 'To get started with GitHub CLI, please run:  gh auth login\n', stderr: '', interrupted: false },
  });
  assert.equal(result.stdout, '');
  assert.deepEqual(pending(repo), []);
});

test('lifecycle detection records nothing for text, help, browsers, dry runs, deferred merges, or failures', () => {
  const none = (payload, why) => assert.deepEqual(observeLifecycle(payload), [], why);
  none(bash('echo gh pr create', 'gh pr create'), 'an argument that mentions gh is not an invocation');
  assert.deepEqual(
    observeLifecycle(bash('gh pr create --body "$(cat <<\'EOF\'\nthen run gh pr merge 3\nEOF\n)"', 'https://github.com/acme/widgets/pull/50')).map((o) => o.event),
    ['pr-opened'],
    'a merge mentioned in a PR body is data, while the create itself is real',
  );
  none(bash('cat > notes.md <<EOF\ngh pr merge 42\nEOF'), 'a heredoc written to a file is data');
  none(bash('gh pr merge --help', 'usage'), 'help');
  none(bash('gh pr create --web'), 'a browser create did not happen here');
  none(bash('gh pr create --dry-run', 'would create'), 'dry run');
  none(bash('gh pr merge 42 --auto --squash'), 'auto-merge only schedules');
  none(bash('gh pr merge 42 --disable-auto'), 'disabling auto-merge is not a merge');
  none(bash('gh pr merge 42', '✓ Pull request acme/widgets#42 will be added to the merge queue for main when ready'), 'a queued merge is not a merge');
  none(bash('gh pr create --fill', 'Warning: 1 uncommitted change\n'), 'gh printed no PR URL, so no PR was created');
  none({ ...bash('gh pr create --fill'), tool_response: { stdout: '', stderr: 'pull request create failed: GraphQL: No commits between main and feat' } }, 'gh failure text');
  none({ ...bash('gh pr merge 42'), tool_response: { stdout: '', stderr: '', exit_code: 1 } }, 'a non-zero exit code');
  none({ ...bash('gh pr merge 42'), tool_response: { stdout: '', interrupted: true } }, 'an interrupted command');
  none({ tool_name: 'Edit', tool_input: { command: 'gh pr merge 42' } }, 'only shell tools run shell commands');
  none(bash('gh pr ready --repo not/a/valid/repo'), 'an unparseable --repo');
});

test('GitHub MCP pull-request tools are recognized under any server prefix', () => {
  const created = observeLifecycle({
    tool_name: 'mcp__github__create_pull_request',
    tool_input: { owner: 'Acme', repo: 'Widgets', head: 'feat/cu-abc1234-x', base: 'main', title: 'x' },
    tool_response: [{ type: 'text', text: '{"id":"1","url":"https://github.com/acme/widgets/pull/44"}' }],
  });
  assert.deepEqual(created.map((o) => [o.event, o.repository, o.number, o.headBranch]), [['pr-opened', 'acme/widgets', 44, 'feat/cu-abc1234-x']]);
  assert.equal(observeLifecycle({ tool_name: 'mcp__plugin_github_github__create_pull_request', tool_input: { owner: 'a', repo: 'b', head: 'x', draft: true } })[0].event, 'pr-opened-draft');
  assert.equal(observeLifecycle({ tool_name: 'mcp__github__merge_pull_request', tool_input: { owner: 'acme', repo: 'widgets', pullNumber: 44 }, tool_response: [{ type: 'text', text: '{"merged":true}' }] })[0].number, 44);
  // Cursor's afterMCPExecution passes the bare name and a JSON-string input.
  assert.equal(observeLifecycle({ tool_name: 'update_pull_request', tool_input: '{"owner":"acme","repo":"widgets","pullNumber":44,"draft":false}', result_json: '{}' })[0].event, 'pr-ready');
  assert.equal(observeLifecycle({ tool_name: 'mcp__github__update_pull_request', tool_input: { owner: 'acme', repo: 'widgets', pullNumber: 44, draft: true } })[0].event, 'pr-draft');
  assert.deepEqual(observeLifecycle({ tool_name: 'mcp__github__update_pull_request', tool_input: { owner: 'acme', repo: 'widgets', pullNumber: 44, state: 'closed' } }), [],
    'closing or retitling says nothing about the task workflow');
  assert.deepEqual(observeLifecycle({ tool_name: 'mcp__github__create_pull_request', tool_input: { owner: 'a', repo: 'b', head: 'x' }, tool_response: { isError: true, content: [{ type: 'text', text: 'failed to create pull request' }] } }), []);
  assert.deepEqual(observeLifecycle({ tool_name: 'mcp__github__merge_pull_request', tool_input: { owner: 'a', repo: 'b', pullNumber: 1 }, tool_response: [{ type: 'text', text: '{"merged":false,"message":"not mergeable"}' }] }), []);
});

test('the shared lexer walks nested shells to the guard depth and never reads heredoc data as commands', () => {
  const names = (command) => shellInvocations(command).map(({ executable, args }) => [executable, ...args].join(' '));
  assert.deepEqual(names('sh -c "gh pr ready 1" && eval "gh pr merge 2"'), ['gh pr ready 1', 'sh -c gh pr ready 1', 'gh pr merge 2']);
  assert.deepEqual(names('bash <<EOF\ngh pr ready 3\nEOF'), ['bash', 'gh pr ready 3']);
  assert.deepEqual(names('tee out <<EOF\ngh pr ready 3\nEOF'), ['tee out']);
  assert.deepEqual(names('sudo -u me timeout 5 env A=1 gh pr ready 4'), ['gh pr ready 4']);
  // Depth bound: a third nesting level is not expanded.
  assert.deepEqual(names(`sh -c 'sh -c "sh -c \\"gh pr ready 5\\""'`).includes('gh pr ready 5'), false);
});

// ---------------------------------------------------------------------------
// Store policy (pure)

test('transition satisfaction follows provider capabilities and configured status aliases', () => {
  const clickup = { tracker: { provider: 'clickup', clickup: { statusAliases: { review: ['peer review', 'qa'], done: 'shipped', todo: 'backlog', inProgress: 'doing' } } } };
  const link = (cachedStatus, cachedState = 'open', provider = 'clickup') => ({
    taskRef: { provider, key: provider === 'github' ? 'acme/widgets#1' : 'abc1234' }, fromCache: true, cachedStatus, cachedState,
  });
  const satisfied = (event, l, config = clickup) => transitions.transitionSatisfied(event, l, config);
  assert.equal(satisfied('pr-opened', link('doing')), false);
  assert.equal(satisfied('pr-opened', link('QA')), true, 'any listed review alias satisfies, case-insensitively');
  assert.equal(satisfied('pr-ready', link('in review')), false, 'the default label is replaced by the configured aliases');
  assert.equal(satisfied('pr-opened', link('shipped')), true, 'done is terminal');
  assert.equal(satisfied('pr-opened', link('doing', 'done')), true, 'a done task has no forward transition');
  assert.equal(satisfied('pr-opened-draft', link('backlog')), false, 'a draft PR means the task is in progress');
  assert.equal(satisfied('pr-opened-draft', link('planning')), false, 'any other pre-work status is not in progress either');
  assert.equal(satisfied('pr-opened-draft', link('peer review')), false, 'nor is review: a draft is not reviewable');
  assert.equal(satisfied('pr-opened-draft', link('doing')), true);
  assert.equal(satisfied('pr-opened-draft', link('blocked')), true, 'an explicit blocker stands');
  assert.equal(satisfied('pr-opened-draft', link(null)), false, 'an unknown status is not positive evidence of progress');
  assert.equal(transitions.expectedStatusLabel('pr-opened-draft', 'clickup', clickup), 'doing');
  assert.equal(satisfied('pr-draft', link('peer review')), false, 'back to draft means back to in progress');
  assert.equal(satisfied('pr-draft', link('doing')), true);
  assert.equal(satisfied('pr-merged', link('peer review')), false);
  // Binary providers: only a merge moves the task.
  const github = { tracker: { provider: 'github' } };
  assert.equal(satisfied('pr-opened', link('open', 'open', 'github'), github), true);
  assert.equal(satisfied('pr-merged', link('open', 'open', 'github'), github), false);
  assert.equal(satisfied('pr-merged', link('closed', 'done', 'github'), github), true);
  // No provider configured and no task: DALE is not tracking this work.
  assert.equal(satisfied('pr-merged', { taskRef: null, fromCache: false, cachedStatus: null, cachedState: null }, {}), true);
  assert.equal(transitions.expectedStatusLabel('pr-opened', 'clickup', clickup), 'peer review');
  assert.equal(transitions.expectedStatusLabel('pr-merged', 'clickup', clickup), 'shipped');
});

test('one transition per branch supersedes, ages out, stays bounded, and ignores malformed rows', () => {
  const now = 1_800_000_000_000;
  const make = (branch, event, observedAt, number = 1) => ({
    branch, event, observedAt, source: 'gh', tool: 'test', sessionId: 's', pullRequest: { repository: 'acme/widgets', number, url: null },
    id: transitions.transitionId({ repoPath: '/r', branch, event, pullRequest: { number }, observedAt }), surfacedAt: {},
  });
  let current = transitions.recordTransition({}, make('feat/a', 'pr-opened', now - 10), now);
  current = transitions.recordTransition(current, make('feat/a', 'pr-merged', now - 5), now);
  assert.deepEqual(transitions.readTransitions(current, now).map((t) => t.event), ['pr-merged'], 'the newer event supersedes');
  for (let i = 0; i < transitions.MAX_TRANSITION_BRANCHES + 5; i++) {
    current = transitions.recordTransition(current, make(`feat/b-${i}`, 'pr-ready', now - 1_000 + i, i + 2), now);
  }
  const bounded = transitions.readTransitions(current, now);
  assert.equal(bounded.length, transitions.MAX_TRANSITION_BRANCHES);
  assert.deepEqual(bounded.slice(0, 2).map((row) => row.branch), ['feat/a', `feat/b-${transitions.MAX_TRANSITION_BRANCHES + 4}`], 'newest first');
  assert.equal(bounded.some((row) => row.branch === 'feat/b-0'), false, 'the oldest rows are the ones evicted');
  assert.deepEqual(transitions.readTransitions(current, now + transitions.TRANSITION_MAX_AGE_MS + 1), [], 'expired rows read as absent');
  const malformed = {
    pendingTransitionsByBranch: {
      'feat/x': { id: 'tr-zz', event: 'pr-opened', observedAt: now },
      'feat/y': { ...make('feat/y', 'pr-teleported', now), event: 'pr-teleported' },
      __proto__: make('__proto__', 'pr-opened', now),
    },
  };
  assert.deepEqual(transitions.readTransitions(malformed, now), []);
  const pr = transitions.recordPullRequest({}, 'feat/a', { repository: 'acme/widgets', number: 42, url: 'https://github.com/acme/widgets/pull/42' }, now);
  assert.equal(transitions.branchForPullRequest(pr, { repository: 'acme/widgets', number: 42 }, now), 'feat/a');
  assert.equal(transitions.branchForPullRequest(pr, { repository: 'other/repo', number: 42 }, now), null, 'a number is scoped to its repository');
  assert.equal(transitions.branchForPullRequest(pr, { number: 7 }, now), null, 'an unseen PR is never guessed onto a branch');
});

test('a transition resurfaces per session after its interval, anonymous sessions included', () => {
  const now = 1_800_000_000_000;
  const transition = { surfacedAt: {} };
  const surfaced = transitions.markSurfaced(
    transitions.recordTransition({}, { branch: 'feat/a', id: 'tr-0123456789abcdef0123', event: 'pr-opened', observedAt: now, surfacedAt: {} }, now),
    ['tr-0123456789abcdef0123'], null, now,
  );
  const [row] = transitions.readTransitions(surfaced, now);
  assert.equal(transitions.surfacedRecently(row, null, now + 1), true, 'a sessionless Stop shares one interval');
  assert.equal(transitions.surfacedRecently(row, 'other-session', now + 1), false, 'each session is told once');
  assert.equal(transitions.surfacedRecently(row, null, now + transitions.TRANSITION_RESURFACE_MS), false);
  assert.equal(transitions.surfacedRecently(transition, 's', now), false);
});

// ---------------------------------------------------------------------------
// Hooks end to end

test('opening a PR on a linked in-progress task surfaces the transition the drift checks keep silent', (t) => {
  const { repo, env } = fixture(t);
  // Before: linked and started, so the Stop hook has nothing to say.
  assert.equal(stop(repo, env).continue, true);

  const result = lifecycle(repo, env, bash('gh pr create --fill', 'https://github.com/acme/widgets/pull/42\n'));
  const output = parseJsonOutput(result);
  assert.deepEqual(Object.keys(output), ['hookSpecificOutput']);
  assert.equal(output.hookSpecificOutput.hookEventName, 'PostToolUse');
  const context = output.hookSpecificOutput.additionalContext;
  assert.match(context, /pull request acme\/widgets#42 was opened for review via `gh pr create`/);
  assert.match(context, /clickup task abc1234 is still cached as "in progress", and the workflow now expects "in review"/);
  assert.match(context, /activity\.mjs reconcile --branch feat\/cu-abc1234-review-flow --provider clickup --task abc1234/);
  assert.match(context, /mark-checked\.mjs --resolve-transition tr-[a-f0-9]{20}/);
  assert.match(context, /Never apply a status change without the user's explicit approval/);

  const [transition] = pending(repo);
  assert.equal(transition.branch, BRANCH);
  assert.equal(transition.event, 'pr-opened');
  assert.deepEqual(transition.pullRequest, { repository: 'acme/widgets', number: 42, url: 'https://github.com/acme/widgets/pull/42' });
  assert.equal(typeof transition.surfacedAt['lifecycle-session'], 'number', 'the immediate context counts as the first surfacing');
  assert.deepEqual(state(repo).pullRequestByBranch[BRANCH].number, 42);

  // The session that was just told is not told again at its own Stop...
  assert.equal(stop(repo, env, { host: 'claude', session: 'lifecycle-session' }).continue, true);
  // ...but every other session working in this checkout is, as a blocking Stop.
  const nudged = stop(repo, env, { session: 'other-session' });
  assert.equal(nudged.decision, 'block');
  assert.match(nudged.reason, /\[task\.status-transition-pending\] Observed: pull request acme\/widgets#42 was opened for review/);
  assert.match(nudged.reason, /Pending task-status transitions — surface each to the user now, whatever the nudge mode/);
  assert.match(nudged.reason, /--resolve-transition tr-[a-f0-9]{20}/);
  assert.doesNotMatch(nudged.reason, /stay silent or say so in a single line/, 'a transition is never given the silence clause');
  assert.equal(stop(repo, env, { session: 'other-session' }).continue, true, 'and then waits out its resurface interval');
});

test('Codex and Cursor lifecycle adapters stay silent and leave the first surfacing to Stop', (t) => {
  const { repo, env } = fixture(t);
  const codex = lifecycle(repo, env, bash('gh pr ready'), { host: 'codex', tool: 'codex', session: 'codex-session' });
  assert.equal(codex.stdout, '');
  assert.deepEqual(pending(repo).map((transition) => [transition.event, transition.tool, transition.surfacedAt]), [['pr-ready', 'codex', {}]]);
  const nudged = stop(repo, env, { session: 'codex-session' });
  assert.equal(nudged.decision, 'block');
  assert.match(nudged.reason, /was marked ready for review via `gh pr ready`/);

  const cursorInput = JSON.stringify({ conversation_id: 'cursor-session', workspace_roots: [repo], command: 'gh pr ready --undo', output: '' });
  const cursor = mustRun(process.execPath, [TRACK_LIFECYCLE, '--host=cursor', '--tool=cursor'], { cwd: repo, input: cursorInput, env });
  assert.equal(cursor.stdout, '');
  // In progress already satisfies "converted back to draft": nothing new is pending.
  assert.deepEqual(pending(repo), [], 'the draft event superseded ready, and in progress satisfies it');
});

test('an already-satisfied, untracked, excluded, or foreign event records nothing', (t) => {
  const review = fixture(t, { status: 'in review' });
  assert.equal(lifecycle(review.repo, review.env, bash('gh pr create --fill', 'https://github.com/acme/widgets/pull/1')).stdout, '');
  assert.deepEqual(pending(review.repo), []);
  assert.equal(state(review.repo).pullRequestByBranch[BRANCH].number, 1, 'the PR is still remembered for later merges');

  const untracked = fixture(t, { config: {}, status: null, branch: 'feat/no-task' });
  lifecycle(untracked.repo, untracked.env, bash('gh pr merge', ''));
  assert.deepEqual(pending(untracked.repo), [], 'no provider and no task: DALE is not tracking this work');

  const disabled = fixture(t, { config: { tracker: { provider: 'clickup' }, nudgesEnabled: false } });
  lifecycle(disabled.repo, disabled.env, bash('gh pr ready'));
  assert.deepEqual(pending(disabled.repo), []);

  const excluded = fixture(t, { config: { tracker: { provider: 'clickup' }, exclusions: { clickupTasks: ['abc1234'] } }, status: null });
  lifecycle(excluded.repo, excluded.env, bash('gh pr ready'));
  assert.deepEqual(pending(excluded.repo), []);

  const foreign = fixture(t);
  lifecycle(foreign.repo, foreign.env, bash('gh pr ready 9 --repo someone/else'));
  lifecycle(foreign.repo, foreign.env, bash('gh pr create --fill --repo someone/else', 'https://github.com/someone/else/pull/3'));
  assert.deepEqual(pending(foreign.repo), [], 'a PR in another repository is not this checkout\'s branch');

  const unseen = fixture(t);
  lifecycle(unseen.repo, unseen.env, bash('gh pr merge 77 --squash'));
  assert.deepEqual(pending(unseen.repo), [], 'a PR number this checkout never saw is not guessed onto the current branch');

  const paused = fixture(t);
  mustRun(process.execPath, [DETECT_PAUSE, '--host=claude'], { cwd: paused.repo, input: JSON.stringify({ session_id: 'lifecycle-session', cwd: paused.repo, prompt: 'pause dale' }), env: paused.env });
  lifecycle(paused.repo, paused.env, bash('gh pr ready'));
  assert.deepEqual(pending(paused.repo), []);
});

test('binary providers record only merges, and a merge resolves the done task through mark-checked', (t) => {
  const { repo, env } = fixture(t, { config: { tracker: { provider: 'github', github: { repository: 'acme/widgets' } } }, provider: 'github', task: 'acme/widgets#12', status: 'open', branch: 'feat/gh-12-binary' });
  lifecycle(repo, env, bash('gh pr create --fill', 'https://github.com/acme/widgets/pull/30'));
  assert.deepEqual(pending(repo), [], 'GitHub Issues have no review state to move to');
  lifecycle(repo, env, bash('gh pr merge 30 --squash'));
  const [merge] = pending(repo);
  assert.equal(merge.event, 'pr-merged');
  assert.equal(merge.pullRequest.url, 'https://github.com/acme/widgets/pull/30', 'the URL learned at create time is kept');
  const nudged = stop(repo, env);
  assert.match(nudged.reason, /github task acme\/widgets#12 is still cached as "open", and the workflow now expects "done"/);

  const kept = parseJsonOutput(markChecked(repo, env, ['--provider', 'github', '--task', 'acme/widgets#12', '--status', 'open', '--state', 'open', '--due', 'null']));
  assert.deepEqual(kept.retiredTransitions, [], 'looking at the task without moving it resolves nothing');
  assert.equal(kept.pendingTransitions.length, 1);
  const done = parseJsonOutput(markChecked(repo, env, ['--provider', 'github', '--task', 'acme/widgets#12', '--status', 'closed', '--state', 'done', '--due', 'null']));
  assert.deepEqual(done.retiredTransitions.map((transition) => transition.outcome), ['satisfied']);
  assert.deepEqual(pending(repo), []);
});

test('gh pr merge --delete-branch is attributed to the departed branch and resolved from the default branch', (t) => {
  const { repo, env } = fixture(t);
  lifecycle(repo, env, bash('gh pr create --fill', 'https://github.com/acme/widgets/pull/42'));
  mustRun(process.execPath, [MARK_CHECKED, '--provider', 'clickup', '--task', 'abc1234', '--status', 'in review', '--state', 'open', '--due', 'null'], { cwd: repo, env });
  assert.deepEqual(pending(repo), []);

  // What gh does on --delete-branch: check out the default branch, delete the PR branch.
  const defaultBranch = mustRun('git', ['rev-parse', '--abbrev-ref', '@{-1}'], { cwd: repo }).stdout.trim();
  mustRun('git', ['switch', '-q', defaultBranch], { cwd: repo });
  mustRun('git', ['branch', '-qD', BRANCH], { cwd: repo });
  lifecycle(repo, env, bash('gh pr merge --squash --delete-branch'), { host: 'codex', tool: 'codex' });
  const [merge] = pending(repo);
  assert.equal(merge.branch, BRANCH);
  assert.equal(merge.pullRequest.number, 42);

  const nudged = stop(repo, env);
  assert.match(nudged.reason, new RegExp(`branch "${BRANCH}"`));
  assert.match(nudged.reason, /was merged via `gh pr merge`.*expects "done"/);

  const resolved = parseJsonOutput(markChecked(repo, env, ['--resolve-transition', merge.id]));
  assert.equal(resolved.branch, defaultBranch);
  assert.deepEqual(resolved.retiredTransitions, [{ id: merge.id, branch: BRANCH, event: 'pr-merged', outcome: 'resolved' }]);
  assert.deepEqual(pending(repo), []);
  assert.equal(stop(repo, env, { session: 'later' }).continue, true);
});

test('a merge on the default branch with no recent departure is not attributed', (t) => {
  const { repo, env } = fixture(t);
  const defaultBranch = mustRun('git', ['rev-parse', '--abbrev-ref', '@{-1}'], { cwd: repo }).stdout.trim();
  mustRun('git', ['switch', '-q', defaultBranch], { cwd: repo });
  // The newest reflog row is a checkout to the default branch, but it came
  // from a branch with no PR context; a plain `gh pr merge` here must not
  // pin a done transition on it unless that row is the departure.
  mustRun('git', ['switch', '-qc', 'feat/unrelated'], { cwd: repo });
  mustRun('git', ['switch', '-q', defaultBranch], { cwd: repo });
  mustRun('git', ['commit', '--allow-empty', '-qm', 'later work'], { cwd: repo });
  lifecycle(repo, env, bash('gh pr merge --squash'));
  assert.deepEqual(pending(repo), [], 'the newest reflog row is a commit, not the departure');
});

test('MCP-created PRs are remembered so a later merge by number finds their branch', (t) => {
  const { repo, env } = fixture(t);
  lifecycle(repo, env, {
    tool_name: 'mcp__github__create_pull_request',
    tool_input: { owner: 'acme', repo: 'widgets', head: BRANCH, base: 'master', title: 'x', draft: true },
    tool_response: [{ type: 'text', text: '{"url":"https://github.com/acme/widgets/pull/61"}' }],
  });
  assert.deepEqual(pending(repo), [], 'a draft on an in-progress task needs no change');
  mustRun('git', ['switch', '-qc', 'feat/elsewhere'], { cwd: repo });
  lifecycle(repo, env, {
    tool_name: 'mcp__github__merge_pull_request',
    tool_input: { owner: 'acme', repo: 'widgets', pullNumber: 61 },
    tool_response: [{ type: 'text', text: '{"merged":true}' }],
  });
  const [merge] = pending(repo);
  assert.equal(merge.branch, BRANCH, 'attributed by the remembered PR number, not the current branch');
  assert.equal(merge.source, 'mcp merge_pull_request');
});

test('snooze and ignore controls apply to transition findings like any other finding', (t) => {
  const { repo, env } = fixture(t);
  lifecycle(repo, env, bash('gh pr ready'), { host: 'codex', tool: 'codex' });
  const first = stop(repo, env, { session: 'controls' });
  const findingId = first.reason.match(/finding (nudge-[a-f0-9]{20})/)[1];
  const ignored = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repo, env, input: JSON.stringify({ session_id: 'controls', cwd: repo, prompt: `ignore finding ${findingId} once` }),
  }));
  assert.match(ignored.hookSpecificOutput.additionalContext, /ignore/i);
  // Age the surfacing so only the ignore control can keep it quiet.
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  const raw = state(repo);
  for (const row of Object.values(raw.pendingTransitionsByBranch)) row.surfacedAt = {};
  write(join(gitDir, 'dale', 'state.json'), JSON.stringify(raw));
  assert.equal(stop(repo, env, { session: 'controls' }).continue, true, 'ignored for this session');
  assert.equal(stop(repo, env, { session: 'someone-else' }).decision, 'block', 'other sessions still see it');
  assert.equal(pending(repo).length, 1, 'ignoring a finding does not resolve the transition');
});

test('mark-checked validates transition IDs and retires only the resolved transition\'s finding', (t) => {
  const { repo, env } = fixture(t);
  const invalid = markChecked(repo, env, ['--resolve-transition', 'nope']);
  assert.equal(invalid.status, 2);
  assert.equal(parseJsonOutput(invalid).error.code, 'INVALID_INPUT');
  const missing = markChecked(repo, env, ['--resolve-transition', 'tr-00000000000000000000']);
  assert.equal(missing.status, 2);
  assert.equal(parseJsonOutput(missing).error.code, 'TRANSITION_NOT_FOUND');

  lifecycle(repo, env, bash('gh pr ready'), { host: 'codex', tool: 'codex' });
  stop(repo, env, { session: 'ledger' });
  const [transition] = pending(repo);
  const before = JSON.parse(readFileSync(env.DALE_NUDGE_STATE, 'utf8')).sessions.ledger.active;
  assert.equal(before.some((finding) => finding.reasons[0].code === 'task.status-transition-pending'), true);
  mustRun('git', ['switch', '-qc', 'feat/other-branch'], { cwd: repo });
  const resolved = parseJsonOutput(markChecked(repo, env, ['--resolve-transition', transition.id]));
  assert.deepEqual(resolved.retiredTransitions.map((row) => row.outcome), ['resolved']);
  const after = JSON.parse(readFileSync(env.DALE_NUDGE_STATE, 'utf8')).sessions.ledger?.active || [];
  assert.equal(after.some((finding) => finding.scope.branch === BRANCH && finding.reasons[0].code === 'task.status-transition-pending'), false);
});

test('work-context reports every pending transition in the worktree with its exact follow-up commands', (t) => {
  const { repo, env } = fixture(t);
  lifecycle(repo, env, bash('gh pr create --fill', 'https://github.com/acme/widgets/pull/42'), { host: 'codex', tool: 'codex' });
  mustRun('git', ['switch', '-qc', 'feat/next-thing'], { cwd: repo });
  // No gh on PATH: the PR hint is irrelevant here and must not reach the network.
  const context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], { cwd: repo, env: { ...env, PATH: '/usr/bin:/bin' } }));
  const [row] = context.state.pendingTransitions;
  assert.equal(row.branch, BRANCH);
  assert.equal(row.event, 'pr-opened');
  assert.equal(row.expectedStatus, 'in review');
  assert.deepEqual(row.taskRef, { provider: 'clickup', key: 'abc1234' });
  assert.match(row.commands.reconcile, /reconcile --branch feat\/cu-abc1234-review-flow --provider clickup --task abc1234\)$/);
  assert.match(row.commands.resolve, new RegExp(`--resolve-transition ${row.id}\\)$`));
});

test('a branch name with shell metacharacters is quoted in every suggested command', () => {
  const commands = transitions.transitionCommands(
    { id: 'tr-0123456789abcdef0123', branch: "feat/it's$(boom)" },
    '/work/my repo',
    { taskRef: null },
  );
  assert.equal(commands.reconcile.includes("--branch 'feat/it'\\''s$(boom)'"), true, commands.reconcile);
  assert.equal(commands.reconcile.startsWith("(cd '/work/my repo' && node "), true);
});

test('a command that cd-s into another worktree is attributed to that worktree\'s branch and task', (t) => {
  const { scratch, repo, env } = fixture(t);
  const other = join(scratch, 'other-worktree');
  mustRun('git', ['worktree', 'add', '-qb', 'feat/cu-def5678-other', other], { cwd: repo });
  mustRun(process.execPath, [MARK_CHECKED, '--provider', 'clickup', '--task', 'def5678', '--status', 'in progress', '--state', 'open', '--due', 'null'], { cwd: other, env });

  lifecycle(repo, env, bash(`cd ${other} && gh pr ready`), { host: 'codex', tool: 'codex' });
  assert.deepEqual(pending(repo), [], 'the session checkout\'s task is untouched');
  const [transition] = pending(other);
  assert.equal(transition.branch, 'feat/cu-def5678-other');
  assert.equal(transition.event, 'pr-ready');

  // The session's own Stop — cwd still the session checkout — surfaces the
  // transition recorded in the other worktree: it was registered there.
  const nudged = stop(repo, env, { session: 'lifecycle-session' });
  assert.equal(nudged.decision, 'block');
  assert.match(nudged.reason, /\(branch "feat\/cu-def5678-other"\)/);
  assert.match(nudged.reason, /was marked ready for review via `gh pr ready`/);

  lifecycle(repo, env, bash('cd "$OTHER" && gh pr ready'), { host: 'codex', tool: 'codex' });
  lifecycle(repo, env, bash(`(cd ${other} && true); gh pr merge --squash`), { host: 'codex', tool: 'codex' });
  assert.deepEqual(pending(repo), [], 'an unknowable directory is declined, never defaulted to the session checkout');
  assert.equal(pending(other).length, 1);
});

test('a snoozed transition is recorded silently instead of re-announced mid-turn', (t) => {
  const { repo, env } = fixture(t);
  lifecycle(repo, env, bash('gh pr ready'), { host: 'codex', tool: 'codex' });
  const first = stop(repo, env, { host: 'claude', session: 'snoozer' });
  assert.equal(first.decision, 'block');
  const snoozed = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=claude'], {
    cwd: repo, env, input: JSON.stringify({ session_id: 'snoozer', cwd: repo, prompt: 'snooze this for 2 hours' }),
  }));
  assert.match(snoozed.hookSpecificOutput.additionalContext, /scoped to this session, repository, branch, and reason code/);

  const quiet = lifecycle(repo, env, bash('gh pr merge --squash'), { session: 'snoozer' });
  assert.equal(quiet.stdout, '', 'the snoozed session is not told mid-turn');
  const [merge] = pending(repo);
  assert.equal(merge.event, 'pr-merged', 'the transition is still recorded');
  assert.deepEqual(merge.surfacedAt, {}, 'and not marked surfaced, so it returns once the snooze expires');

  const told = parseJsonOutput(lifecycle(repo, env, bash('gh pr merge --squash'), { session: 'not-snoozed' }));
  assert.match(told.hookSpecificOutput.additionalContext, /was merged via `gh pr merge`/, 'other sessions are unaffected');
});

test('a branch snooze silences a new lifecycle reason across sessions and preserves it for expiry', (t) => {
  const { repo, env } = fixture(t);
  const snooze = (session_id) => {
    const output = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=claude'], {
      cwd: repo, env, input: JSON.stringify({ session_id, cwd: repo, prompt: 'snooze this branch for 1 minute' }),
    }));
    assert.match(output.hookSpecificOutput.additionalContext, /snoozed all nudges/);
  };
  const expireSnooze = () => {
    const ledger = JSON.parse(readFileSync(env.DALE_NUDGE_STATE, 'utf8'));
    ledger.branchSnoozes[0].expiresAt = Date.now() - 1;
    ledger.branchSnoozes[0].createdAt = ledger.branchSnoozes[0].expiresAt - 60_000;
    write(env.DALE_NUDGE_STATE, JSON.stringify(ledger));
  };
  snooze('snoozer');

  const session = 'restarted';
  const quiet = lifecycle(repo, env, bash('gh pr ready'), { session });
  assert.equal(quiet.stdout, '');
  assert.equal(stop(repo, env, { session }).continue, true);
  const [transition] = pending(repo);
  assert.equal(transition.event, 'pr-ready');
  assert.deepEqual(transition.surfacedAt, {});

  expireSnooze();
  assert.match(stop(repo, env, { session }).reason, /was marked ready for review/);
  snooze(session);
  assert.equal(stop(repo, env, { session }).continue, true);
  expireSnooze();
  assert.match(stop(repo, env, { session }).reason, /was marked ready for review/);
  assert.equal(stop(repo, env, { session }).continue, true);
});

test('resolving a transition alone leaves the current branch\'s progress evidence untouched', (t) => {
  const { repo, env } = fixture(t);
  lifecycle(repo, env, bash('gh pr ready'), { host: 'codex', tool: 'codex' });
  const [transition] = pending(repo);

  mustRun('git', ['switch', '-qc', 'feat/new-work'], { cwd: repo });
  mustRun(process.execPath, [MARK_CHECKED], { cwd: repo, env });
  const baseline = state(repo).lastSyncTime;
  const edited = join(repo, 'new-work.txt');
  write(edited, 'work in progress\n');
  mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo, env, input: JSON.stringify({ session_id: 'resolver', cwd: repo, tool_input: { file_path: edited } }),
  });
  const dirtyBefore = readDirtyFiles(repo, 'feat/new-work');
  assert.deepEqual(dirtyBefore, [edited]);

  const resolved = parseJsonOutput(markChecked(repo, env, ['--resolve-transition', transition.id]));
  assert.equal(resolved.resolutionOnly, true);
  assert.equal(resolved.branch, 'feat/new-work');
  assert.deepEqual(resolved.retiredTransitions.map((row) => [row.id, row.branch, row.outcome]), [[transition.id, BRANCH, 'resolved']]);
  assert.equal('lastSyncTime' in resolved, false, 'no progress check was recorded');
  assert.equal(state(repo).lastSyncTime, baseline, 'the current branch\'s baseline is unchanged');
  assert.deepEqual(readDirtyFiles(repo, 'feat/new-work'), dirtyBefore, 'and so is its dirty evidence');
  assert.deepEqual(pending(repo), []);

  // Resolution needs no checked-out branch at all.
  lifecycle(repo, env, bash('gh pr ready feat/new-work'), { host: 'codex', tool: 'codex' });
  const [another] = pending(repo);
  mustRun('git', ['switch', '-q', '--detach'], { cwd: repo });
  const detached = parseJsonOutput(markChecked(repo, env, ['--resolve-transition', another.id]));
  assert.equal(detached.branch, null);
  assert.deepEqual(detached.retiredTransitions.map((row) => row.id), [another.id]);
});

test('the immediate notice is a real finding the user can explain, snooze, or ignore at once', (t) => {
  const { repo, env } = fixture(t);
  const notice = parseJsonOutput(lifecycle(repo, env, bash('gh pr ready'), { session: 'fresh-claude' }));
  const context = notice.hookSpecificOutput.additionalContext;
  const findingId = context.match(/finding (nudge-[a-f0-9]{20})/)[1];
  assert.match(context, /\[task\.status-transition-pending\] Observed: pull request for branch .* was marked ready for review/);
  assert.match(context, /Available actions: `explain dale`; `snooze finding nudge-[a-f0-9]{20} for 2 hours`; `ignore finding nudge-[a-f0-9]{20} once`/);
  assert.match(context, /Handle this before ending your turn:\n- Transition tr-[a-f0-9]{20}/);

  // The Stop that ends this turn skips it for the resurface interval…
  assert.equal(stop(repo, env, { host: 'claude', session: 'fresh-claude' }).continue, true);
  // …but the controls can still select the notice the user just received.
  const prompt = (text) => parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=claude'], {
    cwd: repo, env, input: JSON.stringify({ session_id: 'fresh-claude', cwd: repo, prompt: text }),
  })).hookSpecificOutput.additionalContext;
  assert.match(prompt('explain dale'), new RegExp(`${findingId}[\\s\\S]*"transitionId":"tr-[a-f0-9]{20}"`));
  assert.match(prompt('snooze this for 2 hours'), /scoped to this session, repository, branch, and reason code/);

  // It is the same finding the Stop hook raises for this transition.
  const other = stop(repo, env, { host: 'claude', session: 'another-session' });
  assert.equal(other.reason.match(/finding (nudge-[a-f0-9]{20})/)[1], findingId);
});

test('recording the immediate notice keeps an unresolved drift finding in the same repository', (t) => {
  // The Stop writer replaces a repository's findings; the mid-turn writer must not.
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const script = [
    "const nudges = require(process.argv[1]);",
    "const now = Date.now();",
    "const scope = { repoPath: '/work/repo', branch: 'feat/x', sessionId: 'merge-session', taskRef: null, observedAt: now, isCwdRepo: true, staleLink: false, nudgeMode: 'remind', config: {} };",
    "const drift = nudges.createFinding({ ...scope, reasons: [nudges.createReason('work.edited-files', '5 files changed', { changedFileCount: 5 }, 'baseline:1')] });",
    "const transition = nudges.createFinding({ ...scope, reasons: [nudges.createReason('task.status-transition-pending', 'pull request ready', { transitionId: 'tr-1' }, 'transition:tr-1')] });",
    "nudges.recordActiveFindings('merge-session', [drift], now);",
    "nudges.recordActiveFindings('merge-session', [transition], now, { replace: false });",
    "const merged = nudges.activeFindings('merge-session', now).map((finding) => finding.reasons[0].code).sort();",
    "nudges.recordActiveFindings('merge-session', [transition], now);",
    "const replaced = nudges.activeFindings('merge-session', now).map((finding) => finding.reasons[0].code).sort();",
    "process.stdout.write(JSON.stringify({ merged, replaced }));",
  ].join('\n');
  const result = mustRun(process.execPath, ['-e', script, join(PROJECT_ROOT, 'hooks', 'nudges.js')], {
    env: { DALE_NUDGE_STATE: join(scratch, 'nudges.json') },
  });
  assert.deepEqual(JSON.parse(result.stdout), {
    merged: ['task.status-transition-pending', 'work.edited-files'],
    replaced: ['task.status-transition-pending'],
  });
});

test('a superseded or satisfied transition takes its finding out of the ledger', (t) => {
  const { repo, env } = fixture(t);
  const active = () => {
    const ledger = JSON.parse(readFileSync(env.DALE_NUDGE_STATE, 'utf8'));
    return (ledger.sessions['supersede']?.active || [])
      .filter((finding) => finding.reasons.some((reason) => reason.code === 'task.status-transition-pending'))
      .map((finding) => finding.reasons[0].evidence.event);
  };
  lifecycle(repo, env, bash('gh pr create --fill', 'https://github.com/acme/widgets/pull/42'), { session: 'supersede' });
  assert.deepEqual(active(), ['pr-opened']);
  lifecycle(repo, env, bash('gh pr merge 42 --squash'), { session: 'supersede' });
  assert.deepEqual(pending(repo).map((transition) => transition.event), ['pr-merged']);
  assert.deepEqual(active(), ['pr-merged'], 'only the outstanding transition is selectable');
  const snoozed = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=claude'], {
    cwd: repo, env, input: JSON.stringify({ session_id: 'supersede', cwd: repo, prompt: 'snooze this for 2 hours' }),
  }));
  assert.match(snoozed.hookSpecificOutput.additionalContext, /scoped to this session, repository, branch, and reason code/);

  // An already-satisfied newer event removes the transition, and its finding.
  const other = fixture(t);
  lifecycle(other.repo, other.env, bash('gh pr ready'), { session: 'supersede' });
  const otherActive = () => (JSON.parse(readFileSync(other.env.DALE_NUDGE_STATE, 'utf8')).sessions['supersede']?.active || [])
    .filter((finding) => finding.reasons.some((reason) => reason.code === 'task.status-transition-pending'));
  assert.equal(otherActive().length, 1);
  lifecycle(other.repo, other.env, bash('gh pr ready --undo'), { session: 'supersede' });
  assert.deepEqual(pending(other.repo), []);
  assert.deepEqual(otherActive(), []);
});

test('a Stop that reports drift keeps a cooled-down transition finding in the ledger', (t) => {
  // Linked and in progress, with the started-work reconcile due right away:
  // the Stop has a drift finding to report in the same repository.
  const { repo, env } = fixture(t, { config: { tracker: { provider: 'clickup' }, nudgeStartedMinutesThreshold: 0 } });
  const notice = parseJsonOutput(lifecycle(repo, env, bash('gh pr ready'), { session: 'cooldown' }));
  const transitionFinding = notice.hookSpecificOutput.additionalContext.match(/finding (nudge-[a-f0-9]{20})/)[1];

  const nudged = stop(repo, env, { host: 'claude', session: 'cooldown' });
  assert.equal(nudged.decision, 'block');
  assert.match(nudged.reason, /\[work\.reconcile-overdue\]/);
  assert.doesNotMatch(nudged.reason, /task\.status-transition-pending/, 'the transition is not delivered twice');

  const active = JSON.parse(readFileSync(env.DALE_NUDGE_STATE, 'utf8')).sessions.cooldown.active;
  assert.deepEqual(active.map((finding) => finding.reasons[0].code).sort(), ['task.status-transition-pending', 'work.reconcile-overdue']);
  assert.equal(active.some((finding) => finding.id === transitionFinding), true, 'the advertised finding ID still resolves');
  const snoozed = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=claude'], {
    cwd: repo, env, input: JSON.stringify({ session_id: 'cooldown', cwd: repo, prompt: `snooze finding ${transitionFinding} for 2 hours` }),
  }));
  assert.match(snoozed.hookSpecificOutput.additionalContext, /scoped to this session, repository, branch, and reason code/);
});

test('GH_REPO decides which repository a gh lifecycle command targets', () => {
  const repos = (command) => observeLifecycle(bash(command), { cwd: '/work/main' }).map((observation) => observation.repository);
  assert.deepEqual(repos('GH_REPO=elsewhere/other gh pr ready'), ['elsewhere/other']);
  assert.deepEqual(repos('env GH_REPO=elsewhere/other gh pr merge 3'), ['elsewhere/other']);
  assert.deepEqual(repos('export GH_REPO=elsewhere/other; gh pr ready'), ['elsewhere/other']);
  assert.deepEqual(repos('GH_REPO=elsewhere/other bash -lc "gh pr ready"'), ['elsewhere/other'], 'a child shell inherits it');
  assert.deepEqual(repos('GH_REPO=elsewhere/other gh pr ready --repo acme/widgets'), ['acme/widgets'], '--repo wins');
  assert.deepEqual(repos('export GH_REPO=elsewhere/other; unset GH_REPO; gh pr ready'), [null]);
  assert.deepEqual(repos('GH_REPO= gh pr ready'), [null], 'an empty GH_REPO is unset');
  assert.deepEqual(repos('GH_REPO=$TARGET gh pr ready'), [], 'an unknowable override declines the event');
  assert.deepEqual(repos('GH_REPO=elsewhere/other; gh pr ready'), [], 'so does a bare assignment');
});

test('a GH_REPO override for another repository never reaches the local task', (t) => {
  const { repo, env } = fixture(t);
  assert.equal(lifecycle(repo, env, bash('GH_REPO=elsewhere/other gh pr ready')).stdout, '');
  assert.deepEqual(pending(repo), []);
  lifecycle(repo, env, bash('GH_REPO=acme/widgets gh pr ready'), { host: 'codex', tool: 'codex' });
  assert.deepEqual(pending(repo).map((transition) => transition.event), ['pr-ready'], 'an override naming this checkout still counts');
});

test('a PR created and merged in one call ends as the merge, using the number the create reported', (t) => {
  const { repo, env } = fixture(t);
  const output = 'https://github.com/acme/widgets/pull/42\n';
  const notice = parseJsonOutput(lifecycle(repo, env, bash('gh pr create --fill && gh pr merge 42 --squash', output), { session: 'one-call' }));
  const [transition] = pending(repo);
  assert.equal(transition.event, 'pr-merged');
  assert.equal(transition.pullRequest.url, 'https://github.com/acme/widgets/pull/42');
  const context = notice.hookSpecificOutput.additionalContext;
  assert.match(context, /— 1 finding:/, 'the superseded create is not announced');
  assert.match(context, /was merged via `gh pr merge`/);
  assert.doesNotMatch(context, /opened for review/);
  const active = JSON.parse(readFileSync(env.DALE_NUDGE_STATE, 'utf8')).sessions['one-call'].active;
  assert.deepEqual(active.map((finding) => finding.reasons[0].evidence.event), ['pr-merged']);
});

test('a later branch switch in the same call voids current-branch attribution', () => {
  const moved = (command) => observeLifecycle(bash(command, 'https://github.com/acme/widgets/pull/9\n'), { cwd: '/work/main' })
    .map((observation) => [observation.event, observation.branchMovedAfter === true]);
  assert.deepEqual(moved('gh pr ready && git switch feat/B'), [['pr-ready', true]]);
  assert.deepEqual(moved('gh pr ready && git -C . checkout feat/B'), [['pr-ready', true]]);
  assert.deepEqual(moved('gh pr ready && git branch -m renamed'), [['pr-ready', true]]);
  assert.deepEqual(moved('gh pr ready && gh pr checkout 12'), [['pr-ready', true]]);
  assert.deepEqual(moved('gh pr create --fill && git switch main'), [['pr-opened', true]]);
  assert.deepEqual(moved('git switch feat/B && gh pr ready'), [['pr-ready', false]], 'a switch BEFORE gh leaves the final branch correct');
  assert.deepEqual(moved('gh pr ready && git status && git branch --list'), [['pr-ready', false]]);
});

test('gh pr ready followed by a switch to another task branch updates neither task', (t) => {
  const { repo, env } = fixture(t);
  mustRun('git', ['switch', '-qc', 'feat/cu-def5678-b'], { cwd: repo });
  mustRun(process.execPath, [MARK_CHECKED, '--provider', 'clickup', '--task', 'def5678', '--status', 'in progress', '--state', 'open', '--due', 'null'], { cwd: repo, env });
  // The hook runs after the call, already on B; gh ran on BRANCH (A).
  const result = lifecycle(repo, env, bash(`gh pr ready && git switch feat/cu-def5678-b`));
  assert.equal(result.stdout, '');
  assert.deepEqual(pending(repo), [], 'A\'s event is not pinned on B\'s task');

  lifecycle(repo, env, bash('git switch feat/cu-def5678-b && gh pr ready'), { host: 'codex', tool: 'codex' });
  assert.deepEqual(pending(repo).map((transition) => [transition.branch, transition.event]), [['feat/cu-def5678-b', 'pr-ready']],
    'a switch before gh is still attributed to the branch gh ran on');
});
