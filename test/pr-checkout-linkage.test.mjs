import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { buildGlobalDashboard, mergeGlobalTasks } from '../scripts/ui-dashboard.mjs';
import { collectGlobalContext } from '../scripts/ui-current-work.mjs';
import { collectGlobalDashboard } from '../scripts/ui-collectors.mjs';
import { collectIncomingReviews, collectPrDefaultBranches, PR_DEFAULT_BRANCH_LIMIT } from '../scripts/ui-github.mjs';
import { collectGithubDelivery, reportingWindow } from '../scripts/work-status.mjs';
import { initRepo, mustRun, tempDir, write, writeExecutable } from './helpers.mjs';

const now = new Date('2026-11-13T12:00:00Z');
const ref = { provider: 'github', key: 'acme/app#42' };
const task = { ref, title: 'Manually linked task', state: 'open', localPaths: [] };
const branch = 'fix/plain-branch';
function location(overrides = {}) {
  return {
    worktree: '/repos/app', repositoryName: 'app', githubRepository: 'acme/app', branch,
    taskRefs: [ref], active: true,
    checkout: { ok: true, repoAvailable: true, checkedOutBranch: branch, detachedHead: false, changes: { dirty: true, files: 2 } },
    ...overrides,
  };
}
function pr(overrides = {}) {
  return {
    repository: 'acme/app', number: 43, title: 'Deliver the fix', state: 'open',
    taskRefCandidates: [], localPaths: [],
    verification: { ok: true, headRefName: branch, headRepository: 'acme/app', isCrossRepository: false },
    ...overrides,
  };
}
function project({ tasks = [task], locations = [location()], prs = [pr()], incoming = [], defaultBranches = { 'acme/app': 'main' }, taskSources = [] } = {}) {
  return buildGlobalDashboard({
    generatedAt: now.toISOString(), reportingTimeZone: 'UTC', tasks,
    localEvidence: { locations, taskSources, repositories: [], limitations: [], completeness: [] },
    delivery: { ok: true, prs }, incoming: { ok: true, reviews: incoming, limitations: [] },
    checkoutLinkage: { defaultBranches, limitations: [] },
  });
}
const cards = (dashboard) => Object.values(dashboard.groups).flatMap((group) => group.items);

test('same-repository open PR inherits its sole live checkout and cached task', () => {
  const dashboard = project();
  assert.equal(dashboard.counts.workstreams, 1);
  const [card] = cards(dashboard);
  assert.deepEqual(card.detail.taskRefs, [ref]);
  assert.deepEqual(card.detail.pullRequests.map((item) => item.number), [43]);
  assert.deepEqual(card.detail.local.map((item) => item.branch), [branch]);
  assert.equal(card.summary.dirtyFileCount, 2);
  const taskless = project({ tasks: [], locations: [location({ taskRefs: [], active: false })] });
  assert.equal(taskless.counts.workstreams, 1);
  assert.equal(taskless.counts.unassigned, 0);
  assert.equal(cards(taskless)[0].summary.dirtyFileCount, 2);
});

test('repository identity is case-insensitive and independent of checkout display names', () => {
  assert.equal(project({ locations: [location({ githubRepository: 'ACME/APP', repositoryName: 'anything' })] }).counts.workstreams, 1);
  assert.equal(project({ locations: [location({ githubRepository: 'other/app' })] }).counts.workstreams, 2);
  assert.equal(project({ locations: [location({ githubRepository: null })] }).counts.workstreams, 2);
});

test('forks and missing or failed PR verification cannot create checkout edges', () => {
  for (const verification of [
    { ...pr().verification, headRepository: 'contributor/app', isCrossRepository: true },
    { ...pr().verification, headRepository: 'contributor/app' },
    { ...pr().verification, isCrossRepository: null },
    { ...pr().verification, headRepository: null },
    { ...pr().verification, ok: false },
    { ...pr().verification, state: 'merged' },
  ]) assert.equal(project({ prs: [pr({ verification })] }).counts.workstreams, 2);
});

test('incoming reviews use the same verified same-repository branch restriction', () => {
  const incoming = { ...pr(), ...pr().verification, verification: undefined, verified: true, reviewRequestedFromViewer: true };
  assert.equal(project({ prs: [], incoming: [incoming] }).counts.workstreams, 1);
  assert.equal(project({ prs: [], incoming: [{ ...incoming, headRepository: 'fork/app', isCrossRepository: true }] }).counts.workstreams, 2);
  assert.equal(project({ prs: [pr()], incoming: [{ ...incoming, headRefName: 'fix/different' }] }).counts.workstreams, 2);
});

test('closed and merged PRs never hide a dirty taskless checkout', () => {
  for (const state of ['closed', 'merged']) {
    for (const refs of [[], [ref], [{ provider: 'clickup', key: 'unloaded' }]]) {
      const dashboard = project({ tasks: [], locations: [location({ taskRefs: [], active: false })], prs: [pr({ state, taskRefCandidates: refs })] });
      assert.equal(dashboard.counts.workstreams, 1);
      assert.equal(dashboard.counts.unassigned, 1);
      assert.equal(cards(dashboard)[0].summary.dirtyFileCount, 2);
      assert.deepEqual(cards(dashboard)[0].detail.pullRequests, []);
    }
  }
});

test('branch linkage requires exactly one live checkout and rejects stale or detached inspection', () => {
  assert.equal(project({ locations: [location(), location({ worktree: '/other/app' })] }).counts.workstreams, 2);
  for (const checkout of [
    { ...location().checkout, ok: false },
    { ...location().checkout, checkedOutBranch: 'fix/different' },
    { ...location().checkout, detachedHead: true },
    null,
  ]) assert.equal(project({ locations: [location({ checkout })] }).counts.workstreams, 2);
  assert.equal(project({ locations: [location({ branch: 'FIX/plain-branch' })] }).counts.workstreams, 2, 'branch names remain case-sensitive');
});

test('integration branches and the verified custom default branch stay separate', () => {
  for (const name of ['main', 'MASTER', 'Trunk', 'dev', 'DEVELOP', 'development', 'staging', 'Stage', 'release', 'release/1.0', 'production', 'PROD', 'Stable-Line']) {
    const local = location({ branch: name, checkout: { ...location().checkout, checkedOutBranch: name } });
    const pull = pr({ verification: { ...pr().verification, headRefName: name } });
    assert.equal(project({ locations: [local], prs: [pull], defaultBranches: { 'acme/app': 'stable-line' } }).counts.workstreams, 2, name);
  }
  assert.equal(project({ defaultBranches: {} }).counts.workstreams, 2, 'an unknown default branch cannot authorize a join');
});

test('conflicting and ambiguous task links do not fuse workstreams', () => {
  const otherRef = { provider: 'github', key: 'acme/app#99' };
  const otherTask = { ...task, ref: otherRef, title: 'Other task' };
  const separate = project({ tasks: [task, otherTask], prs: [pr({ taskRefCandidates: [otherRef] })] });
  assert.equal(separate.counts.workstreams, 2);
  assert.ok(cards(separate).every((item) => item.detail.tasks.length === 1));
  const ambiguous = project({ tasks: [task, otherTask], locations: [location({ taskRefs: [ref, otherRef], ambiguousTaskRefs: true })] });
  assert.equal(ambiguous.counts.workstreams, 4);
  for (const prs of [[pr({ taskRefCandidates: [ref] }), pr({ number: 44, taskRefCandidates: [otherRef] })], [pr({ number: 44, taskRefCandidates: [otherRef] }), pr({ taskRefCandidates: [ref] })]]) {
    const dashboard = project({ tasks: [task, otherTask], locations: [location({ taskRefs: [], active: false })], prs });
    assert.equal(dashboard.counts.workstreams, 3, 'two PRs cannot bridge disjoint tasks through a taskless checkout');
    assert.equal(dashboard.counts.unassigned, 1);
  }
  assert.equal(project({
    locations: [location({ taskRefs: [] })],
    prs: [pr({ taskRefCandidates: [ref] }), pr({ number: 44, taskRefCandidates: [ref] })],
  }).counts.workstreams, 1, 'PRs already sharing a task may share its sole checkout');
});

test('Markdown branch linkage respects collection scope and cannot bypass an unresolved PR reference', () => {
  const markdownRef = { provider: 'markdown', key: 'TODO.md#line-1' };
  const local = location({ taskRefs: [markdownRef] });
  const tasks = mergeGlobalTasks([{ id: 'markdown-query', provider: 'markdown', tasks: [{ ...task, ref: markdownRef }] }]);
  const taskSources = [{ id: 'markdown-query', provider: 'markdown', identity: { root: '/repos/app', path: 'TODO.md' } }];
  assert.equal(project({ tasks, locations: [local], taskSources }).counts.workstreams, 1);
  assert.equal(project({ tasks, locations: [local], taskSources, prs: [pr({ taskRefCandidates: [markdownRef] })] }).counts.workstreams, 2);
});

test('default-branch lookup deduplicates eligible repositories and skips forks and unmatched work', async () => {
  const calls = [];
  const result = await collectPrDefaultBranches({
    prs: [pr(), pr({ number: 44 }), pr({ verification: { ...pr().verification, isCrossRepository: true } }), pr({ repository: 'other/app' })],
    locations: [location()],
    read: async (args) => {
      calls.push(args);
      return { ok: true, data: { nameWithOwner: 'ACME/APP', defaultBranchRef: { name: 'stable' } } };
    },
  });
  assert.deepEqual(calls, [['repo', 'view', 'acme/app', '--json', 'nameWithOwner,defaultBranchRef']]);
  assert.deepEqual(result, { defaultBranches: { 'acme/app': 'stable' }, limitations: [] });
});

test('default-branch lookups bound count and elapsed time and reject unavailable or wrong-repository metadata', async () => {
  const prs = Array.from({ length: PR_DEFAULT_BRANCH_LIMIT + 2 }, (_, index) => pr({
    repository: `acme/app${index}`, verification: { ...pr().verification, headRepository: `acme/app${index}` },
  }));
  const locations = prs.map((pull) => location({ githubRepository: pull.repository }));
  let calls = 0;
  const capped = await collectPrDefaultBranches({ prs, locations, read: async (args) => {
    calls++;
    return { ok: true, data: { nameWithOwner: args[2], defaultBranchRef: { name: 'main' } } };
  } });
  assert.equal(calls, PR_DEFAULT_BRANCH_LIMIT);
  assert.equal(capped.limitations[0].code, 'DEFAULT_BRANCH_QUERY_BOUND');
  let clock = 0;
  calls = 0;
  const timed = await collectPrDefaultBranches({ prs, locations, timeoutMs: 10, now: () => clock, read: async () => {
    calls++;
    clock = 11;
    return { ok: false };
  } });
  assert.equal(calls, 1);
  assert.deepEqual(timed.defaultBranches, {});
  for (const reply of [{ ok: false }, { ok: true, data: { nameWithOwner: 'other/app', defaultBranchRef: { name: 'main' } } }, { ok: true, data: { nameWithOwner: 'acme/app', defaultBranchRef: null } }]) {
    const result = await collectPrDefaultBranches({ prs: [pr()], locations: [location()], read: async () => reply });
    assert.deepEqual(result.defaultBranches, {});
    assert.equal(result.limitations[0].code, 'DEFAULT_BRANCH_UNAVAILABLE');
  }
});

test('incoming-review hydration fetches and preserves verified head identity', async () => {
  const result = await collectIncomingReviews({ read: async (args) => {
    if (args[0] === 'api') return { ok: true, data: { login: 'me' } };
    if (args[0] === 'search') return { ok: true, data: [pr()] };
    assert.ok(args.at(-1).split(',').includes('headRepository'));
    assert.ok(args.at(-1).split(',').includes('isCrossRepository'));
    return { ok: true, data: { number: 43, state: 'OPEN', headRefName: branch, headRepository: { nameWithOwner: 'acme/app' }, isCrossRepository: false, reviewRequests: [{ login: 'me' }], statusCheckRollup: [] } };
  } });
  assert.equal(result.reviews[0].verified, true);
  assert.equal(result.reviews[0].headRepository, 'acme/app');
  assert.equal(result.reviews[0].isCrossRepository, false);
  assert.equal(project({ prs: [], incoming: result.reviews }).counts.workstreams, 1);
});

test('incoming-review hydration cannot use a response for another PR', async () => {
  const result = await collectIncomingReviews({ read: async (args) => {
    if (args[0] === 'api') return { ok: true, data: { login: 'me' } };
    if (args[0] === 'search') return { ok: true, data: [pr()] };
    return { ok: true, data: { number: 99, state: 'OPEN', headRefName: branch, headRepository: { nameWithOwner: 'acme/app' }, isCrossRepository: false, reviewRequests: [{ login: 'me' }], statusCheckRollup: [] } };
  } });
  assert.equal(result.ok, false);
  assert.deepEqual(result.reviews, []);
  assert.equal(result.limitations[0].code, 'INVALID_SHAPE');
});

for (const provider of ['github', 'clickup', 'markdown']) test(`global discovery resolves ${provider} checkout identity within the existing Git budget`, (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider } }));
  write(join(repo, '.git/dale/state.json'), JSON.stringify({ taskRefByBranch: { [branch]: ref } }));
  const options = {
    now: now.getTime(), events: [{ id: 'edit', kind: 'file-edit', ts: now.getTime(), repo, worktree: repo, branch, evidence: { path: join(repo, 'README.md') } }],
    handoffStore: { readable: true, snapshots: [], hiddenNewerEntries: 0 },
    inspect: () => ({ ...location().checkout, repoRoot: repo, gitDir: join(repo, '.git') }),
  };
  const context = collectGlobalContext(options);
  assert.equal(context.evidence.locations[0].githubRepository, 'acme/app');
  assert.deepEqual(context.evidence.locations[0].taskRefs, [ref]);
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider, github: { repository: 'configured/app' } } }));
  assert.equal(collectGlobalContext(options).evidence.locations[0].githubRepository, 'configured/app');
});

test('real branch cache, targeted PR hydration, default lookup and dashboard join work together', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const bin = join(scratch, 'bin');
  mustRun('git', ['checkout', '-qb', branch], { cwd: repo });
  mustRun('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'github', github: { repository: 'acme/app' } } }));
  write(join(repo, '.git/dale/state.json'), JSON.stringify({ taskRefByBranch: { [branch]: ref } }));
  const raw = { ...pr(), body: '', headRefName: branch, headRepository: { nameWithOwner: 'acme/app' }, isCrossRepository: false, reviewRequests: [], statusCheckRollup: [], closingIssuesReferences: [], updatedAt: now.toISOString() };
  writeExecutable(bin, 'gh', `case "$1" in
search) printf '%s\\n' '${JSON.stringify([raw])}' ;;
pr) case "$*" in *headRepository,isCrossRepository*) ;; *) exit 9 ;; esac
  printf '%s\\n' '${JSON.stringify(raw)}' ;;
repo) printf '%s\\n' '{"nameWithOwner":"acme/app","defaultBranchRef":{"name":"main"}}' ;;
*) exit 10 ;;
esac`);
  const priorPath = process.env.PATH;
  process.env.PATH = `${bin}:${priorPath}`;
  t.after(() => { process.env.PATH = priorPath; });
  const context = collectGlobalContext({
    now: now.getTime(), events: [{ id: 'edit', kind: 'file-edit', ts: now.getTime(), repo, worktree: repo, branch, evidence: { path: join(repo, 'README.md') } }],
    handoffStore: { readable: true, snapshots: [], hiddenNewerEntries: 0 },
  });
  const delivery = await collectGithubDelivery({
    cwd: repo, window: reportingWindow({ now, days: 1, timeZone: 'UTC' }), now, tasks: [task],
    localEvidence: { forTask: () => [] }, allOpenPrs: true,
    taskIdPatternEvidence: { patterns: [], warnings: [] },
  });
  assert.equal(delivery.ok, true);
  assert.equal(delivery.prs[0].verification.headRepository, 'acme/app');
  assert.equal(delivery.prs[0].verification.isCrossRepository, false);
  assert.deepEqual(delivery.prs[0].taskRefCandidates, []);
  assert.deepEqual(delivery.prs[0].localPaths, []);
  const dashboard = await collectGlobalDashboard({
    cwd: repo, now, context, noCalendar: true, reportingContext: { timeZone: 'UTC' },
    collectTaskQuery: async (query) => ({ id: query.id, provider: query.provider, provenance: [], tasks: [task], ok: true }),
    collectDelivery: async () => delivery,
    collectReviews: async () => ({ ok: true, reviews: [], limitations: [] }),
  });
  assert.equal(dashboard.counts.workstreams, 1);
  assert.deepEqual(cards(dashboard)[0].detail.taskRefs, [ref]);
  assert.equal(cards(dashboard)[0].detail.local[0].worktree, realpathSync(repo));
  const unavailable = await collectGlobalDashboard({
    cwd: repo, now, context, noCalendar: true, reportingContext: { timeZone: 'UTC' },
    collectTaskQuery: async (query) => ({ id: query.id, provider: query.provider, provenance: [], tasks: [task], ok: true }),
    collectDelivery: async () => delivery,
    collectReviews: async () => ({ ok: true, reviews: [], limitations: [] }),
    collectDefaultBranches: async () => { throw new Error('offline'); },
  });
  assert.equal(unavailable.counts.workstreams, 2);
  assert.ok(unavailable.limitations.some((item) => item.code === 'DEFAULT_BRANCH_UNAVAILABLE'));
});
