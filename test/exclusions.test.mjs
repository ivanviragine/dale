import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createExclusionPolicy, mergeExclusions, physicalPath } from '../scripts/exclusions.js';
import { workflowConfigProblems, assertConfigContainers } from '../scripts/config-validation.js';
import { initRepo, parseJsonOutput, PROJECT_ROOT, run, tempDir, write, writeExecutable } from './helpers.mjs';

function fixture(t, exclusions = {}) {
  const scratch = tempDir('dale-exclusions-');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const global = join(scratch, 'global', 'config.json');
  const activity = join(scratch, 'activity');
  const handoffs = join(scratch, 'handoffs.json');
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  write(global, JSON.stringify({ exclusions }));
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'clickup', clickup: { listId: 'visible' } } }));
  const env = { DALE_GLOBAL_CONFIG: global, DALE_ACTIVITY_DIR: activity, DALE_HANDOFFS: handoffs, DALE_NUDGE_STATE: join(scratch, 'nudges.json'), PATH: `${bin}:${process.env.PATH}` };
  const cli = (script, args = [], input) => run(process.execPath, [join(PROJECT_ROOT, 'scripts', script), ...args], { cwd: repo, env, input: input === undefined ? undefined : JSON.stringify(input) });
  const evaluate = (code) => run(process.execPath, ['--input-type=module', '-e', code], { cwd: PROJECT_ROOT, env });
  return { scratch, repo, global, activity, handoffs, bin, env, cli, evaluate };
}

test('exclusions combine additively and doctor/setup reject malformed rules', () => {
  assert.deepEqual(mergeExclusions({ clickupTasks: ['one'], githubRepositories: ['a/b'] }, { clickupTasks: ['two', 'one'], githubRepositories: [] }), {
    clickupTasks: ['one', 'two'], clickupLists: [], githubRepositories: ['a/b'], localFolders: [],
  });
  assert.equal(workflowConfigProblems({ exclusions: { clickupTasks: [1], clickupLists: 'bad', githubRepositories: ['not-a-repo'], localFolders: [''], typo: [] } }).length, 5);
  assert.throws(() => assertConfigContainers({ exclusions: [] }, 'config'), /exclusions must be a JSON object/);
});

test('folder exclusions include descendants and symlinks, preserve sibling prefixes, and anchor each config layer', (t) => {
  const f = fixture(t, { localFolders: ['private'] });
  const privateFolder = join(f.scratch, 'private');
  mkdirSync(privateFolder);
  symlinkSync(privateFolder, join(f.scratch, 'alias'));
  const policy = createExclusionPolicy({ exclusions: { localFolders: [privateFolder] } });
  assert.ok(policy.folder(join(f.scratch, 'alias', 'new', 'file.ts')));
  assert.ok(policy.folder(privateFolder));
  assert.equal(policy.folder(`${privateFolder}-other/file.ts`), false);
  write(join(f.repo, '.dale.json'), JSON.stringify({ exclusions: { localFolders: ['secret'], clickupTasks: ['local'] } }));
  const loaded = parseJsonOutput(f.evaluate(`import { loadConfigLayers } from './scripts/project-config.js'; console.log(JSON.stringify(loadConfigLayers(${JSON.stringify(f.repo)}).config));`));
  assert.deepEqual(loaded.exclusions.localFolders, [physicalPath(join(f.scratch, 'global', 'private')), physicalPath(join(f.repo, 'secret'))]);
  write(f.global, JSON.stringify({ exclusions: { localFolders: 123 } }));
  const problems = parseJsonOutput(f.evaluate(`import { loadConfigLayers } from './scripts/project-config.js'; import { workflowConfigProblems } from './scripts/config-validation.js'; console.log(JSON.stringify(workflowConfigProblems(loadConfigLayers(${JSON.stringify(f.repo)}).config)));`));
  assert.ok(problems.some((item) => item.path === 'exclusions.localFolders'));
});

function cup(f) {
  const provider = join(f.scratch, 'provider.cjs');
  write(provider, `const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(f.scratch, 'calls'))}, JSON.stringify(args) + '\\n');
const tasks = {
 native1: { id: 'native1', custom_id: 'TEAM-1', name: 'Hidden task', status: 'open', list: { id: 'visible' } },
 native2: { id: 'native2', name: 'Hidden list', status: 'open', list: { id: 'private' } },
 native3: { id: 'native3', name: 'Allowed', status: 'open', parent: 'native2', list: { id: 'visible' } },
 native4: { id: 'native4', name: 'Hidden done', status: 'done', list: { id: 'private' } }
};
if (args[0] === 'assigned') console.log(JSON.stringify({ all: Object.values(tasks).map(task => ({...task, list: 'Same display name'})) }));
else if (args[0] === 'task') console.log(JSON.stringify(tasks[args[1]] || tasks.native1));
else { fs.writeFileSync(${JSON.stringify(join(f.scratch, 'mutated'))}, 'yes'); console.log(JSON.stringify(tasks.native3)); }
`);
  writeExecutable(f.bin, 'cup', `exec '${process.execPath}' '${provider}' "$@"`);
}

test('ClickUp exclusions filter open/done UI collections, verify list IDs, persist aliases, and block writes before mutation', (t) => {
  const f = fixture(t, { clickupTasks: ['TEAM-1'], clickupLists: ['private'] });
  cup(f);
  let result = f.cli('task-store.mjs', ['list']);
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(parseJsonOutput(result).data.map((task) => task.ref.key), ['native3']);
  assert.equal(parseJsonOutput(result).data[0].parentRef, null);
  const queried = parseJsonOutput(f.evaluate(`import { listConfiguredTasks } from './scripts/ui-task-query.mjs'; import { loadConfigLayers } from './scripts/project-config.js'; console.log(JSON.stringify(listConfiguredTasks({provider:'clickup', root:${JSON.stringify(f.repo)}, config:loadConfigLayers(${JSON.stringify(f.repo)}).config})));`));
  assert.deepEqual(queried.tasks.map((task) => task.ref.key), ['native3']);
  assert.deepEqual(queried.doneTasks, []);
  for (const [args, payload] of [
    [['get', 'clickup:native1']], [['get', 'https://app.clickup.com/t/native2']],
    [['comments', 'native2']], [['comment', 'native1'], { body: 'hidden' }],
    [['edit', 'native2'], { title: 'hidden' }], [['set-status', 'native2', 'done']],
    [['link', 'native3', 'native2']], [['create'], { title: 'hidden', project: 'private' }],
    [['create'], { title: 'hidden child', parent: 'native2' }],
  ]) {
    result = f.cli('task-store.mjs', args, payload);
    assert.equal(parseJsonOutput(result).error?.code, 'EXCLUDED', `${args}: ${result.stdout}`);
  }
  assert.equal(existsSync(join(f.scratch, 'mutated')), false);
  const policyResults = parseJsonOutput(f.evaluate(`import { createExclusionFilter } from './scripts/exclusions.js'; const p=createExclusionFilter(); console.log(JSON.stringify(['native1','native2','native3','unknown'].map(key=>p.task({provider:'clickup',key}))));`));
  assert.deepEqual(policyResults, [true, true, false, true]);
  assert.ok(readFileSync(join(f.scratch, 'calls'), 'utf8').includes('"task","native2"'));
});

test('excluded GitHub repositories skip task transports and all local worktrees using origin identity', (t) => {
  const f = fixture(t, { githubRepositories: ['ACME/private'] });
  run('git', ['remote', 'add', 'origin', 'git@github.com:acme/private.git'], { cwd: f.repo });
  write(join(f.repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'github', github: { repository: 'acme/private' } } }));
  writeExecutable(f.bin, 'gh', `touch '${join(f.scratch, 'gh-called')}'\nexit 1`);
  assert.deepEqual(parseJsonOutput(f.cli('task-store.mjs', ['list'])).data, []);
  for (const args of [['get', 'acme/private#42'], ['comment', 'acme/private#42']]) {
    assert.equal(parseJsonOutput(f.cli('task-store.mjs', args, { body: 'hidden' })).error.code, 'EXCLUDED');
  }
  assert.equal(existsSync(join(f.scratch, 'gh-called')), false);
  const worktree = join(f.scratch, 'linked');
  const added = run('git', ['worktree', 'add', '-b', 'test-linked', worktree], { cwd: f.repo });
  assert.equal(added.status, 0, added.stderr);
  assert.deepEqual(parseJsonOutput(f.evaluate(`import { createExclusionFilter } from './scripts/exclusions.js'; const p=createExclusionFilter(); console.log(JSON.stringify([p.record({repo:${JSON.stringify(f.repo)}}),p.record({worktree:${JSON.stringify(worktree)}})]));`)), [true, true]);
});

test('historical ledger and injected UI discovery hide exclusions without deleting stored evidence', (t) => {
  const f = fixture(t);
  for (const key of ['native1', 'native3']) {
    const result = f.cli('activity.mjs', ['log', 'work-note', '--provider', 'clickup', '--task', key], { note: key });
    assert.equal(result.status, 0, result.stdout);
  }
  write(f.global, JSON.stringify({ exclusions: { clickupTasks: ['native1'] } }));
  const listed = parseJsonOutput(f.cli('activity.mjs', ['list']));
  assert.equal(JSON.stringify(listed).includes('native1'), false);
  assert.ok(JSON.stringify(listed).includes('native3'));
  const dashboard = parseJsonOutput(f.evaluate(`import { readActivityEvents } from './scripts/activity-store.js'; import { collectGlobalContext } from './scripts/ui-current-work.mjs';
const events=readActivityEvents(); const hidden={...events[0],taskRef:{provider:'clickup',key:'native1'}};
const context=collectGlobalContext({events:[hidden,...events],handoffStore:{readable:true,snapshots:[],hiddenNewerEntries:0},inspect:()=>({ok:false,error:{code:'UNAVAILABLE',message:'fixture'}})});
console.log(JSON.stringify(context.evidence));`));
  assert.equal(JSON.stringify(dashboard).includes('native1'), false);
  const refused = parseJsonOutput(f.cli('activity.mjs', ['log', 'work-note', '--provider', 'clickup', '--task', 'native1', '--dry-run'], { note: 'hidden' }));
  assert.equal(refused.ok, false);
});

test('incoming review exclusions skip hydration and never expose excluded titles or limitations', async (t) => {
  const f = fixture(t, { githubRepositories: ['acme/private'] });
  const output = parseJsonOutput(f.evaluate(`import { collectIncomingReviews } from './scripts/ui-github.mjs';
const calls=[]; const result=await collectIncomingReviews({read:async args=>{calls.push(args);if(args[0]==='api')return {ok:true,data:{login:'me'}};if(args[0]==='search')return {ok:true,data:[{repository:{nameWithOwner:'acme/private'},number:1,title:'Secret'}]};throw Error('excluded PR must not be hydrated');}});console.log(JSON.stringify({result,calls}));`));
  assert.deepEqual(output.result.reviews, []);
  assert.deepEqual(output.result.limitations, []);
  assert.equal(output.calls.length, 2);
  assert.equal(JSON.stringify(output.result).includes('Secret'), false);
});

test('tracking and primary-write gates omit excluded folders within a mixed edit payload', (t) => {
  const f = fixture(t);
  const hidden = join(f.repo, 'secret', 'hidden.js');
  const visible = join(f.repo, 'visible.js');
  write(hidden, 'hidden');
  write(visible, 'visible');
  write(join(f.repo, '.dale.json'), JSON.stringify({ exclusions: { localFolders: ['secret'] }, primaryCheckoutGuard: { block: ['.js'] } }));
  const hook = (name, files) => run(process.execPath, [join(PROJECT_ROOT, 'hooks', name), '--host=cursor'], {
    cwd: f.repo, env: f.env, input: JSON.stringify({ cwd: f.repo, tool_input: { edits: files.map(file_path => ({ file_path })) } }),
  });
  assert.equal(parseJsonOutput(hook('guard-primary-writes.js', [hidden])).permission, 'allow');
  assert.equal(parseJsonOutput(hook('guard-primary-writes.js', [hidden, visible])).permission, 'deny');
  assert.equal(hook('track-edit.js', [hidden, visible]).status, 0);
  const ledger = parseJsonOutput(f.cli('activity.mjs', ['list']));
  assert.equal(JSON.stringify(ledger).includes('hidden.js'), false);
  assert.ok(JSON.stringify(ledger).includes('visible.js'));
  const dirty = parseJsonOutput(f.evaluate(`import { readDirtyFiles } from './hooks/state.js'; console.log(JSON.stringify(readDirtyFiles(${JSON.stringify(f.repo)})));`));
  assert.equal(dirty.length, 1);
  assert.ok(dirty[0].endsWith('visible.js'));
});

test('parked evidence hides excluded tasks and file paths while retaining its stored bytes', (t) => {
  const f = fixture(t, { clickupTasks: ['native1'] });
  write(join(f.repo, '.dale.json'), JSON.stringify({ exclusions: { localFolders: ['secret'] } }));
  const branch = run('git', ['branch', '--show-current'], { cwd: f.repo }).stdout.trim();
  const snapshots = {
    hidden: { schemaVersion: 1, worktree: f.repo, branch: 'feat/cu-native1-hidden', parkedAt: Date.now(), nextStep: 'Hidden note', taskRef: { provider: 'clickup', key: 'native1' } },
    allowed: { schemaVersion: 1, worktree: f.repo, branch, parkedAt: Date.now(), nextStep: 'Continue', dirty: { staged: { count: 2, paths: ['secret/hidden.js', 'visible.js'] } } },
  };
  const original = JSON.stringify({ schemaVersion: 1, snapshots });
  write(f.handoffs, original);
  const loaded = parseJsonOutput(f.evaluate(`import { loadHandoffStore } from './scripts/handoff-store.mjs'; console.log(JSON.stringify(loadHandoffStore()));`));
  assert.equal(loaded.snapshots.length, 1);
  assert.deepEqual(loaded.snapshots[0].dirty.staged.paths, ['visible.js']);
  assert.equal(loaded.snapshots[0].dirty.staged.count, 1);
  assert.equal(readFileSync(f.handoffs, 'utf8'), original);
  const recovered = parseJsonOutput(f.evaluate(`import { createExclusionFilter } from './scripts/exclusions.js'; console.log(JSON.stringify(createExclusionFilter().record({branch:'feat/cu-native1-hidden'})));`));
  assert.equal(recovered, true);
});

test('custom-ID exclusions survive list-name-only summaries without list rules', (t) => {
  const f = fixture(t, { clickupTasks: ['TEAM-1'] });
  cup(f);
  const listed = parseJsonOutput(f.cli('task-store.mjs', ['list']));
  assert.deepEqual(listed.data.map((task) => task.ref.key), ['native2', 'native3']);
  const query = parseJsonOutput(f.evaluate(`import { listConfiguredTasks } from './scripts/ui-task-query.mjs'; import { loadConfigLayers } from './scripts/project-config.js'; console.log(JSON.stringify(listConfiguredTasks({provider:'clickup',root:${JSON.stringify(f.repo)},config:loadConfigLayers(${JSON.stringify(f.repo)}).config})));`));
  assert.deepEqual(query.tasks.map((task) => task.ref.key), ['native2', 'native3']);
  assert.equal(parseJsonOutput(f.cli('task-store.mjs', ['get', 'native1'])).error.code, 'EXCLUDED');
  const calls = readFileSync(join(f.scratch, 'calls'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(calls.every((args) => args[0] === 'assigned'), 'cached aliases reject native reads before transport');
});

test('work-context diffs remain repository-wide from subfolders and anchor excluded paths at root', (t) => {
  const f = fixture(t);
  write(join(f.repo, 'secret', 'hidden.txt'), 'old secret\n');
  write(join(f.repo, 'sub', 'visible.txt'), 'old nested\n');
  assert.equal(run('git', ['add', '.'], { cwd: f.repo }).status, 0);
  assert.equal(run('git', ['commit', '-qm', 'tracked fixture'], { cwd: f.repo }).status, 0);
  writeExecutable(f.bin, 'gh', 'exit 1');
  write(join(f.repo, 'README.md'), 'root edit\n');
  write(join(f.repo, 'secret', 'hidden.txt'), 'secret edit\n');
  write(join(f.repo, 'sub', 'visible.txt'), 'nested edit\n');
  const collect = () => parseJsonOutput(run(process.execPath, [join(PROJECT_ROOT, 'scripts', 'work-context.mjs')], { cwd: join(f.repo, 'sub'), env: f.env }));
  let context = collect();
  assert.ok(context.diffStats.unstaged.includes('README.md'));
  assert.ok(context.diffStats.unstaged.includes('secret/hidden.txt'));
  write(join(f.repo, '.dale.json'), JSON.stringify({ exclusions: { localFolders: ['secret'] } }));
  context = collect();
  assert.ok(context.diffStats.unstaged.includes('README.md'));
  assert.ok(context.diffStats.unstaged.includes('sub/visible.txt'));
  assert.equal(context.diffStats.unstaged.includes('secret/hidden.txt'), false);
  assert.equal(context.changedFiles.unstaged.includes('secret/hidden.txt'), false);
});

test('same-list children use the allowed parent list before the excluded default', (t) => {
  const f = fixture(t, { clickupLists: ['private'] });
  cup(f);
  write(join(f.repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'clickup', clickup: { listId: 'private' } }, followUpTarget: 'same-list-as-parent' }));
  const result = f.cli('task-store.mjs', ['create'], { title: 'Allowed child', parent: 'native3' });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(parseJsonOutput(result).data.project, 'visible');
  const calls = readFileSync(join(f.scratch, 'calls'), 'utf8').trim().split('\n').map(JSON.parse);
  const created = calls.find((args) => args[0] === 'create');
  assert.equal(created[created.indexOf('--list') + 1], 'visible');
});

test('an excluded Markdown default leaves explicit public task files usable', (t) => {
  const f = fixture(t);
  const id = 'abcdef1234567890abcdef1234567890';
  const secret = `- [ ] Secret <!-- dale:id=${id} -->\n`;
  write(join(f.repo, 'secret', 'TODO.md'), secret);
  write(join(f.repo, 'public', 'TODO.md'), `- [ ] Public <!-- dale:id=${id} -->\n`);
  write(join(f.repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'markdown', markdown: { path: 'secret/TODO.md' } }, exclusions: { localFolders: ['secret'] } }));
  assert.deepEqual(parseJsonOutput(f.cli('task-store.mjs', ['list'])).data, []);
  const allowed = f.cli('task-store.mjs', ['get', `public/TODO.md#${id}`]);
  assert.equal(allowed.status, 0, allowed.stdout);
  assert.equal(parseJsonOutput(allowed).data.title, 'Public');
  const created = f.cli('task-store.mjs', ['create'], { title: 'Public child', project: 'public/TODO.md' });
  assert.equal(created.status, 0, created.stdout);
  assert.equal(parseJsonOutput(f.cli('task-store.mjs', ['get', `secret/TODO.md#${id}`])).error.code, 'EXCLUDED');
  assert.equal(parseJsonOutput(f.cli('task-store.mjs', ['create'], { title: 'Secret child' })).error.code, 'EXCLUDED');
  assert.equal(readFileSync(join(f.repo, 'secret', 'TODO.md'), 'utf8'), secret);
});

test('Markdown task-file exclusions filter linked historical activity and handoffs in repository context', (t) => {
  const f = fixture(t);
  const task = { provider: 'markdown', key: 'secret/TODO.md#abcdef1234567890abcdef1234567890' };
  const logged = f.cli('activity.mjs', ['log', 'work-note'], { taskRef: task, note: 'Private note' });
  assert.equal(logged.status, 0, logged.stdout);
  write(join(f.repo, '.dale.json'), JSON.stringify({ exclusions: { localFolders: ['secret'] } }));
  assert.deepEqual(parseJsonOutput(f.cli('activity.mjs', ['list'])).events, []);
  assert.equal(parseJsonOutput(f.cli('activity.mjs', ['log', 'work-note', '--dry-run'], { taskRef: task, note: 'Private note' })).ok, false);
  write(f.handoffs, JSON.stringify({ schemaVersion: 1, snapshots: { hidden: { schemaVersion: 1, worktree: f.repo, branch: 'feature', parkedAt: Date.now(), nextStep: 'Private note', taskRef: task } } }));
  const stored = parseJsonOutput(f.evaluate(`import { loadHandoffStore } from './scripts/handoff-store.mjs'; console.log(JSON.stringify(loadHandoffStore()));`));
  assert.deepEqual(stored.snapshots, []);
});


test('stored nudge explanations stop exposing work after it is excluded', (t) => {
  const f = fixture(t);
  const seeded = parseJsonOutput(f.evaluate(`import { createFinding, createReason, recordActiveFindings, activeFindings } from './hooks/nudges.js';
const sessionId='exclusion-nudge-test';
const finding=createFinding({repoPath:${JSON.stringify(f.repo)},branch:'feature',taskRef:{provider:'clickup',key:'native1'},reasons:[createReason('work.edited-files','Changed files',{count:2},'files-2')],observedAt:Date.now(),sessionId,isCwdRepo:true,config:{}});
console.log(JSON.stringify({stored:recordActiveFindings(sessionId,[finding]),visible:activeFindings(sessionId).length}));`));
  assert.deepEqual(seeded, { stored: true, visible: 1 });
  write(f.global, JSON.stringify({ exclusions: { clickupTasks: ['native1'] } }));
  const hidden = parseJsonOutput(f.evaluate(`import { activeFindings, sessionControls } from './hooks/nudges.js';console.log(JSON.stringify({active:activeFindings('exclusion-nudge-test'),controls:sessionControls('exclusion-nudge-test').active}));`));
  assert.deepEqual(hidden, { active: [], controls: [] });
});

test('workspace-scoped ClickUp URLs, SSH origin ports, hydrated PR branches, and cached alias merges honor exclusions', (t) => {
  const f = fixture(t, {
    clickupTasks: ['https://app.clickup.com/t/90123456/TEAM-1'],
    githubRepositories: [' acme/private '],
  });
  const policy = createExclusionPolicy({
    exclusions: {
      clickupTasks: ['https://app.clickup.com/t/90123456/TEAM-1'],
      githubRepositories: [' acme/private '],
    },
  });
  assert.equal(policy.task({ provider: 'clickup', key: 'TEAM-1' }), true);
  assert.equal(policy.task({ provider: 'clickup', key: 'https://app.clickup.com/t/90123456/TEAM-1?foo=1' }), true);
  assert.equal(policy.repository(' acme/private '), true);
  assert.equal(policy.record({ headRefName: 'feat/cu-TEAM-1-secret' }), true);
  assert.equal(policy.record({ verification: { headRefName: 'feat/cu-TEAM-1-secret' } }), true);

  run('git', ['remote', 'add', 'origin', 'ssh://git@github.com:22/acme/private.git'], { cwd: f.repo });
  write(join(f.repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'github', github: { repository: 'not-a-repo' } } }));
  const repoChecks = parseJsonOutput(f.evaluate(`import { createExclusionFilter } from './scripts/exclusions.js';
import { providerCollectionKey } from './scripts/ui-current-work.mjs';
import { loadConfigLayers } from './scripts/project-config.js';
const p = createExclusionFilter();
const config = loadConfigLayers(${JSON.stringify(f.repo)}).config;
console.log(JSON.stringify({
  excludedRepo: p.record({ repo: ${JSON.stringify(f.repo)} }),
  collectionKey: providerCollectionKey({ config, root: ${JSON.stringify(f.repo)} }),
}));`));
  assert.deepEqual(repoChecks, { excludedRepo: true, collectionKey: null });

  const reviewResult = parseJsonOutput(f.evaluate(`import { collectIncomingReviews } from './scripts/ui-github.mjs';
const result = await collectIncomingReviews({ read: async (args) => {
  if (args[0] === 'api') return { ok: true, data: { login: 'me' } };
  if (args[0] === 'search') return { ok: true, data: [{ repository: { nameWithOwner: 'acme/public' }, number: 9, title: 'Review me' }] };
  return { ok: true, data: { number: 9, title: 'Review me', url: 'https://github.com/acme/public/pull/9', headRefName: 'feat/cu-TEAM-1-hidden', headRepository: { nameWithOwner: 'acme/public' }, reviewRequests: [{ login: 'me' }], updatedAt: '2026-11-01T00:00:00Z' } };
} });
console.log(JSON.stringify(result));`));
  assert.deepEqual(reviewResult.reviews, []);

  const cacheResult = parseJsonOutput(f.evaluate(`import { rememberTaskLists, taskList } from './scripts/clickup-task-lists.js';
rememberTaskLists([{ id: 'native9', custom_id: 'TEAM-9', list: { id: 'list-a' } }]);
rememberTaskLists([{ id: 'native9', ref: { key: 'native9' }, list: { id: 'list-b' } }]);
const nativeEntry = taskList('native9');
const customEntry = taskList('TEAM-9');
console.log(JSON.stringify({
  nativeList: nativeEntry?.list,
  customList: customEntry?.list,
  nativeAliases: (nativeEntry?.aliases || []).slice().sort(),
  customAliases: (customEntry?.aliases || []).slice().sort(),
}));`));
  assert.deepEqual(cacheResult, {
    nativeList: 'list-b',
    customList: 'list-b',
    nativeAliases: ['native9', 'team-9'],
    customAliases: ['native9', 'team-9'],
  });
});

test('mark-checked subdirectories, localFolders-only branch caches, work-context --task URLs, and park-work enabled:false honor exclusions', (t) => {
  const f = fixture(t);
  const sub = join(f.repo, 'sub');
  mkdirSync(sub, { recursive: true });
  write(join(f.repo, 'secret', 'TODO.md'), '- [ ] Hidden <!-- dale:id=abcdef1234567890abcdef1234567890 -->\n');
  write(join(f.repo, '.dale.json'), JSON.stringify({
    tracker: { provider: 'github', github: { repository: 'acme/public' } },
    exclusions: { localFolders: ['secret'], clickupTasks: ['TEAM-1'] },
  }));

  // mark-checked from a subdirectory must load <repo>/.dale.json exclusions.
  const subMark = run(process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'mark-checked.mjs'),
    '--provider', 'clickup', '--task', 'TEAM-1', '--status', 'open', '--state', 'open', '--due', 'null',
  ], { cwd: sub, env: f.env });
  assert.equal(subMark.status, 2);
  assert.equal(parseJsonOutput(subMark).error.code, 'EXCLUDED');

  // work-context with an explicit ClickUp URL --task when tracker.provider is github must refuse EXCLUDED before gh.
  writeExecutable(f.bin, 'gh', `touch '${join(f.scratch, 'gh-should-not-run')}'\nexit 1`);
  const wcUrl = f.cli('work-context.mjs', ['--task', 'https://app.clickup.com/t/TEAM-1']);
  assert.equal(wcUrl.status, 2);
  assert.equal(parseJsonOutput(wcUrl).error.code, 'EXCLUDED');
  assert.equal(existsSync(join(f.scratch, 'gh-should-not-run')), false);

  // Branch cached to a Markdown task inside an excluded localFolders dir must be excluded even with no other rules.
  const mdBranch = 'feat/cached-secret-md';
  assert.equal(run('git', ['checkout', '-qb', mdBranch], { cwd: f.repo }).status, 0);
  write(join(f.repo, '.dale.json'), JSON.stringify({ exclusions: { localFolders: ['secret'] } }));
  const cacheSeed = f.evaluate(`import { updateState } from './hooks/state.js';
updateState(${JSON.stringify(f.repo)}, (s) => ({ ...s, taskRefByBranch: { ${JSON.stringify(mdBranch)}: { provider: 'markdown', key: 'secret/TODO.md#abcdef1234567890abcdef1234567890' } } }));`);
  assert.equal(cacheSeed.status, 0, cacheSeed.stderr);
  const mdPolicyCheck = parseJsonOutput(f.evaluate(`import { createExclusionFilter } from './scripts/exclusions.js';
const p = createExclusionFilter();
console.log(JSON.stringify({
  branchExcluded: p.record({ repo: ${JSON.stringify(f.repo)}, branch: ${JSON.stringify(mdBranch)} }),
  deletedWorktreeFallback: p.record({ worktree: ${JSON.stringify(join(f.scratch, 'deleted-wt'))}, repo: ${JSON.stringify(f.repo)}, branch: ${JSON.stringify(mdBranch)} }),
  otherRepoAllowed: createExclusionFilter({ root: ${JSON.stringify(f.repo)} }).record({ repo: ${JSON.stringify(join(f.scratch, 'other-repo'))}, taskRef: { provider: 'markdown', key: 'secret/TODO.md#abcdef1234567890abcdef1234567890' } }),
}));`));
  assert.deepEqual(mdPolicyCheck, { branchExcluded: true, deletedWorktreeFallback: true, otherRepoAllowed: false });

  // enabled: false blocks both work-context and park-work.
  assert.equal(run('git', ['checkout', '-qb', 'feat/disabled-repo'], { cwd: f.repo }).status, 0);
  write(join(f.repo, '.dale.json'), JSON.stringify({ enabled: false }));
  const disabledWc = f.cli('work-context.mjs');
  assert.equal(disabledWc.status, 2);
  assert.equal(parseJsonOutput(disabledWc).error.code, 'EXCLUDED');
  const disabledPark = f.cli('park-work.mjs', ['--next-step=Should refuse']);
  assert.equal(disabledPark.status, 2);
  assert.match(parseJsonOutput(disabledPark).error.message, /disabled/i);

  // park-work in a linked worktree outside an excluded primary repo folder must refuse.
  write(join(f.repo, '.dale.json'), JSON.stringify({}));
  write(f.global, JSON.stringify({ exclusions: { localFolders: [f.repo] } }));
  const linked = join(f.scratch, 'linked-outside');
  assert.equal(run('git', ['worktree', 'add', '-b', 'feat/linked-outside', linked], { cwd: f.repo }).status, 0);
  const parkedLinked = run(process.execPath, [join(PROJECT_ROOT, 'scripts', 'park-work.mjs'), '--next-step=Hidden primary'], {
    cwd: linked, env: f.env,
  });
  assert.equal(parkedLinked.status, 2);
  assert.match(parseJsonOutput(parkedLinked).error.message, /excluded/i);
});
