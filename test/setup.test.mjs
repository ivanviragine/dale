import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';

import {
  PROJECT_ROOT,
  initRepo,
  mustRun,
  parseJsonOutput,
  run,
  tempDir,
  write,
  writeExecutable,
} from './helpers.mjs';
import { buildDoctorReport, renderReport } from '../scripts/doctor.mjs';

const SETUP_CONFIG = join(PROJECT_ROOT, 'scripts', 'setup-config.mjs');
const SETUP_INSTALL = join(PROJECT_ROOT, 'scripts', 'setup-install.mjs');
const DOCTOR = join(PROJECT_ROOT, 'scripts', 'doctor.mjs');

function planConfig(args, options = {}) {
  return parseJsonOutput(mustRun(process.execPath, [SETUP_CONFIG, 'plan', ...args], options));
}

function applyConfig(plan, options = {}) {
  return run(process.execPath, [SETUP_CONFIG, 'apply'], { ...options, input: JSON.stringify(plan) });
}

function planInstall(args, options = {}) {
  return parseJsonOutput(mustRun(process.execPath, [SETUP_INSTALL, 'plan', ...args], options));
}

function snapshotTree(root) {
  if (!existsSync(root)) return [];
  const out = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      const name = relative(root, file);
      const stat = lstatSync(file);
      if (entry.isSymbolicLink()) out.push([name, 'link', readlinkSync(file)]);
      else if (entry.isDirectory()) {
        out.push([name, 'directory', stat.mode & 0o777]);
        visit(file);
      } else out.push([name, 'file', stat.mode & 0o777, readFileSync(file, 'utf8')]);
    }
  };
  visit(root);
  return out;
}

test('installation apply accepts a plan arriving in separate pipe writes', { timeout: 10_000 }, async (t) => {
  const home = tempDir('dale-setup-stream-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const plan = planInstall(['--operation', 'install', '--user-home', home, '--skip-host-commands']);
  const input = JSON.stringify(plan);
  const child = spawn(process.execPath, [SETUP_INSTALL, 'apply']);
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const finished = once(child, 'close');
  child.stdin.write(input.slice(0, 16));
  await delay(100);
  child.stdin.end(input.slice(16));

  const [status] = await finished;
  assert.equal(status, 0, stderr);
  assert.equal(JSON.parse(stdout).planHash, plan.planHash);
});

test('installation planning validates operations and rejects the retired mode flag', (t) => {
  const scratch = tempDir('dale-setup-install-mode-');
  const home = join(scratch, 'home');
  mkdirSync(home);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const unknownOperation = run(process.execPath, [
    SETUP_INSTALL, 'plan', '--operation', 'migrate', '--user-home', home,
  ]);
  assert.equal(unknownOperation.status, 1);
  assert.match(unknownOperation.stderr, /--operation is required and must name a supported workflow/);

  const uninstall = run(process.execPath, [
    SETUP_INSTALL, 'plan', '--operation', 'uninstall', '--user-home', home, '--skip-host-commands',
  ]);
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.equal(parseJsonOutput(uninstall).targetMode, 'uninstall');

  // Modes died with the legacy installer: install always targets native.
  const modeFlag = run(process.execPath, [
    SETUP_INSTALL, 'plan', '--operation', 'install', '--mode', 'native', '--user-home', home,
  ]);
  assert.equal(modeFlag.status, 1);
  assert.match(modeFlag.stderr, /unknown argument: --mode/);
});

test('repository setup and doctor reject existing directories that are not Git worktrees', (t) => {
  const scratch = tempDir('dale-setup-non-git-');
  const home = join(scratch, 'home');
  const directory = join(scratch, 'not-a-repository');
  mkdirSync(home);
  mkdirSync(directory);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const planned = run(process.execPath, [
    SETUP_CONFIG, 'plan', '--provider', 'markdown', '--repo', directory, '--user-home', home,
  ]);
  assert.equal(planned.status, 1);
  assert.match(planned.stderr, /is not a Git worktree/);
  assert.equal(existsSync(join(directory, '.dale.json')), false);

  const doctor = run(process.execPath, [DOCTOR, '--repo', directory, '--user-home', home, '--offline', '--json']);
  assert.equal(doctor.status, 1);
  assert.match(doctor.stderr, /is not a Git worktree/);
});

test('GitHub configuration planning is read-only, infers origin, and preserves keys and modes', (t) => {
  const scratch = tempDir('dale-setup-github-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  const globalFile = join(home, '.dale', 'config.json');
  const repositoryFile = join(repo, '.dale.json');
  mkdirSync(home);
  mustRun('git', ['remote', 'add', 'origin', 'git@github.com:Example/Project.git'], { cwd: repo });
  write(repositoryFile, `${JSON.stringify({
    customRepositoryKey: { keep: true },
    tracker: { github: { custom: 'preserved' }, clickup: { listId: 'old-list' } },
  }, null, 2)}\n`, 0o640);
  write(globalFile, `${JSON.stringify({ customGlobalKey: 7, standup: { format: 'slack' } }, null, 2)}\n`, 0o600);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const before = snapshotTree(scratch);
  const plan = planConfig([
    '--provider', 'github',
    '--repo', repo,
    '--user-home', home,
    '--start-task-mode', 'worktree',
    '--codex-worktree-flow', 'handoff',
    '--reporting-timezone', 'America/Sao_Paulo',
  ]);
  assert.deepEqual(snapshotTree(scratch), before, 'planning must not change the filesystem');
  assert.equal(plan.readOnly, true);
  assert.equal(plan.provider, 'github');
  assert.equal(plan.writes.length, 2);
  assert.equal(plan.writes[0].beforeMode, '0640');
  assert.equal(plan.writes[0].afterMode, '0640');
  // The shared origin resolver canonicalizes owner/repo lowercase (B-102):
  // every producer now agrees with activity events and standup grouping.
  assert.equal(plan.writes[0].after.tracker.github.repository, 'example/project');
  assert.equal(plan.writes[0].after.tracker.github.custom, 'preserved');
  assert.equal(plan.writes[0].after.tracker.clickup.listId, 'old-list');
  assert.equal(plan.writes[0].after.customRepositoryKey.keep, true);
  assert.equal(plan.writes[1].after.customGlobalKey, 7);
  assert.equal(plan.writes[1].after.standup.format, 'slack');

  const applied = applyConfig(plan);
  assert.equal(applied.status, 0, applied.stderr);
  const repository = JSON.parse(readFileSync(repositoryFile, 'utf8'));
  const global = JSON.parse(readFileSync(globalFile, 'utf8'));
  assert.equal(repository.tracker.provider, 'github');
  assert.equal(repository.tracker.github.repository, 'example/project');
  assert.equal(global.startTaskMode, 'worktree');
  assert.equal(global.codexWorktreeFlow, 'handoff');
  assert.equal(global.standup.timeZone, 'America/Sao_Paulo');
  assert.equal(statSync(repositoryFile).mode & 0o777, 0o640);
  assert.equal(statSync(globalFile).mode & 0o777, 0o600);
});

test('GitHub configuration keeps a valid configured repository unless explicitly overridden', (t) => {
  const scratch = tempDir('dale-setup-github-existing-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  const repositoryFile = join(repo, '.dale.json');
  mkdirSync(home);
  mustRun('git', ['remote', 'add', 'origin', 'git@github.com:ForkOwner/Fork.git'], { cwd: repo });
  write(repositoryFile, `${JSON.stringify({
    tracker: { github: { repository: 'UpstreamOwner/Upstream' } },
  }, null, 2)}\n`);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const preserved = planConfig(['--provider', 'github', '--repo', repo, '--user-home', home]);
  assert.equal(preserved.writes[0].after.tracker.github.repository, 'UpstreamOwner/Upstream');

  const overridden = planConfig([
    '--provider', 'github', '--repo', repo, '--user-home', home,
    '--github-repository', 'ExplicitOwner/Explicit',
  ]);
  // The explicit flag is normalized like origin inference (B-102): fresh
  // config writes are canonical lowercase; only pre-existing configured
  // values keep their case.
  assert.equal(overridden.writes[0].after.tracker.github.repository, 'explicitowner/explicit');
});

test('Calendar setup planning enables only an opted-in machine-global connection with safe defaults', (t) => {
  const scratch = tempDir('dale-setup-calendar-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  const globalFile = join(home, '.dale', 'config.json');
  mkdirSync(home);
  write(globalFile, `${JSON.stringify({
    customGlobalKey: true,
    calendar: {
      customCalendarKey: 'preserve',
      availabilityCalendars: ['primary', 'availability@example.com'],
      agendaCalendars: ['primary', 'agenda@example.com'],
    },
  }, null, 2)}\n`, 0o600);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const skipped = planConfig(['--provider', 'markdown', '--repo', repo, '--user-home', home]);
  assert.equal(skipped.writes.length, 1, 'Calendar remains untouched without an explicit opt-in');
  assert.equal(skipped.writes[0].scope, 'repository');

  const agenda = planConfig([
    '--provider', 'markdown', '--repo', repo, '--user-home', home,
    '--calendar-mode', 'agenda', '--calendar-profile', 'work',
    '--reporting-timezone', 'America/Sao_Paulo',
    '--planning-working-hours', '{"monday":[["09:00","17:00"]],"tuesday":[["09:00","17:00"]]}',
  ]);
  const globalWrite = agenda.writes.find((write) => write.scope === 'global');
  assert.deepEqual(globalWrite.after.calendar, {
    customCalendarKey: 'preserve',
    availabilityCalendars: ['primary'],
    agendaCalendars: ['primary'],
    enabled: true,
    provider: 'google',
    profile: 'work',
    agendaDetails: true,
  });
  assert.deepEqual(globalWrite.changes.calendar, {
    enabled: true,
    provider: 'google',
    profile: 'work',
    availabilityCalendars: ['primary'],
    agendaCalendars: ['primary'],
    agendaDetails: true,
  });
  assert.deepEqual(globalWrite.after.planning, {
    timeZone: 'America/Sao_Paulo',
    workingHours: {
      monday: [['09:00', '17:00']],
      tuesday: [['09:00', '17:00']],
    },
  });
  assert.deepEqual(globalWrite.changes.planning, globalWrite.after.planning);
  assert.equal(agenda.inputs.calendarMode, 'agenda');
  assert.equal(agenda.inputs.calendarProfile, 'work');
  assert.deepEqual(agenda.inputs.planningWorkingHours, globalWrite.after.planning.workingHours);
  assert.equal(applyConfig(agenda).status, 0);
  assert.equal(JSON.parse(readFileSync(globalFile, 'utf8')).calendar.enabled, true);

  const availability = planConfig([
    '--provider', 'markdown', '--repo', repo, '--user-home', home,
    '--calendar-mode', 'availability', '--calendar-profile', 'work',
  ]);
  const availabilityWrite = availability.writes.find((write) => write.scope === 'global');
  assert.equal(availabilityWrite.after.calendar.agendaDetails, false);

  write(globalFile, `${JSON.stringify({
    calendar: {
      profile: 'work',
      availabilityCalendars: ['primary', 'work-availability@example.com'],
      agendaCalendars: ['primary', 'work-agenda@example.com'],
    },
  }, null, 2)}\n`, 0o600);
  const sameProfile = planConfig([
    '--provider', 'markdown', '--repo', repo, '--user-home', home,
    '--calendar-mode', 'agenda', '--calendar-profile', 'work',
  ]).writes.find((write) => write.scope === 'global');
  assert.deepEqual(sameProfile.after.calendar.availabilityCalendars, ['primary', 'work-availability@example.com']);
  assert.deepEqual(sameProfile.after.calendar.agendaCalendars, ['primary', 'work-agenda@example.com']);

  const switchedProfile = planConfig([
    '--provider', 'markdown', '--repo', repo, '--user-home', home,
    '--calendar-mode', 'agenda', '--calendar-profile', 'personal',
  ]).writes.find((write) => write.scope === 'global');
  assert.deepEqual(switchedProfile.after.calendar.availabilityCalendars, ['primary']);
  assert.deepEqual(switchedProfile.after.calendar.agendaCalendars, ['primary']);

  const freshHome = join(scratch, 'fresh-home');
  mkdirSync(freshHome);
  const defaults = planConfig([
    '--provider', 'markdown', '--repo', repo, '--user-home', freshHome,
    '--calendar-mode', 'availability', '--reporting-timezone', 'UTC',
    '--planning-working-hours', '{"friday":[["08:30","16:30"]]}',
  ]);
  const defaultGlobalWrite = defaults.writes.find((write) => write.scope === 'global');
  assert.deepEqual(defaultGlobalWrite.after.calendar, {
    enabled: true,
    provider: 'google',
    profile: 'default',
    availabilityCalendars: ['primary'],
    agendaCalendars: ['primary'],
    agendaDetails: false,
  });
  assert.deepEqual(defaultGlobalWrite.after.planning, {
    timeZone: 'UTC',
    workingHours: { friday: [['08:30', '16:30']] },
  });

  const planningOnlyHome = join(scratch, 'planning-only-home');
  mkdirSync(planningOnlyHome);
  const planningOnly = planConfig([
    '--provider', 'markdown', '--repo', repo, '--user-home', planningOnlyHome,
    '--reporting-timezone', 'Europe/London',
    '--planning-working-hours', '{"sunday":[["10:00","14:00"]]}',
  ]);
  const planningOnlyWrite = planningOnly.writes.find((write) => write.scope === 'global');
  assert.deepEqual(planningOnlyWrite.after.planning, {
    timeZone: 'Europe/London',
    workingHours: { sunday: [['10:00', '14:00']] },
  });
  assert.equal(Object.hasOwn(planningOnlyWrite.after, 'calendar'), false);

  const invalidMode = run(process.execPath, [
    SETUP_CONFIG, 'plan', '--provider', 'markdown', '--repo', repo, '--user-home', home,
    '--calendar-mode', 'write',
  ]);
  assert.equal(invalidMode.status, 1);
  assert.match(invalidMode.stderr, /--calendar-mode must be agenda or availability/);

  const profileWithoutMode = run(process.execPath, [
    SETUP_CONFIG, 'plan', '--provider', 'markdown', '--repo', repo, '--user-home', home,
    '--calendar-profile', 'work',
  ]);
  assert.equal(profileWithoutMode.status, 1);
  assert.match(profileWithoutMode.stderr, /--calendar-profile requires --calendar-mode/);

  const invalidHours = run(process.execPath, [
    SETUP_CONFIG, 'plan', '--provider', 'markdown', '--repo', repo, '--user-home', home,
    '--planning-working-hours', '{"monday":[["17:00","09:00"]]}',
  ]);
  assert.equal(invalidHours.status, 1);
  assert.match(invalidHours.stderr, /planning-working-hours\.monday\[0\].*start before end/);
});

test('configuration apply rejects stale, tampered, malformed, and symlinked plans', (t) => {
  const scratch = tempDir('dale-setup-safety-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  const repositoryFile = join(repo, '.dale.json');
  mkdirSync(home);
  write(repositoryFile, '{"unrelated":true}\n', 0o644);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const plan = planConfig(['--provider', 'markdown', '--repo', repo, '--user-home', home]);
  write(repositoryFile, '{"unrelated":"changed"}\n', 0o644);
  const stale = applyConfig(plan);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /changed after planning/);
  assert.equal(readFileSync(repositoryFile, 'utf8'), '{"unrelated":"changed"}\n');

  const fresh = planConfig(['--provider', 'markdown', '--repo', repo, '--user-home', home]);
  fresh.writes[0].after.injected = true;
  const tampered = applyConfig(fresh);
  assert.equal(tampered.status, 1);
  assert.match(tampered.stderr, /plan hash/);

  write(repositoryFile, '{broken', 0o640);
  const malformed = run(process.execPath, [SETUP_CONFIG, 'plan', '--provider', 'markdown', '--repo', repo, '--user-home', home]);
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /invalid JSON.*leaving it untouched/);
  assert.equal(readFileSync(repositoryFile, 'utf8'), '{broken');

  rmSync(repositoryFile);
  const outside = join(scratch, 'outside.json');
  write(outside, '{}\n');
  symlinkSync(outside, repositoryFile);
  const linked = run(process.execPath, [SETUP_CONFIG, 'plan', '--provider', 'markdown', '--repo', repo, '--user-home', home]);
  assert.equal(linked.status, 1);
  assert.match(linked.stderr, /symbolic link/);
  assert.equal(readFileSync(outside, 'utf8'), '{}\n');

  rmSync(repositoryFile);
  write(repositoryFile, '{"tracker":[]}\n');
  const wrongContainer = run(process.execPath, [SETUP_CONFIG, 'plan', '--provider', 'markdown', '--repo', repo, '--user-home', home]);
  assert.equal(wrongContainer.status, 1);
  assert.match(wrongContainer.stderr, /tracker must be a JSON object/);
  assert.equal(readFileSync(repositoryFile, 'utf8'), '{"tracker":[]}\n');
});

test('configuration apply rejects a physical target retargeted after planning', (t) => {
  const scratch = tempDir('dale-setup-config-retarget-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  const first = join(scratch, 'first');
  const second = join(scratch, 'second');
  const linkedDirectory = join(home, 'global-config');
  mkdirSync(home);
  mkdirSync(first);
  mkdirSync(second);
  write(join(first, 'config.json'), '{}\n', 0o600);
  write(join(second, 'config.json'), '{}\n', 0o600);
  symlinkSync(first, linkedDirectory, 'dir');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const plan = planConfig([
    '--provider', 'markdown', '--repo', repo, '--user-home', home,
    '--global-config', join(linkedDirectory, 'config.json'), '--start-task-mode', 'worktree',
  ]);
  rmSync(linkedDirectory);
  symlinkSync(second, linkedDirectory, 'dir');
  const result = applyConfig(plan);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /physical target changed after planning/);
  assert.equal(readFileSync(join(second, 'config.json'), 'utf8'), '{}\n');
  assert.equal(existsSync(join(repo, '.dale.json')), false);
});

test('ClickUp and Markdown fixtures produce provider-specific changes without erasing neighbors', (t) => {
  const scratch = tempDir('dale-setup-providers-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(home);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const clickupPlan = planConfig([
    '--provider', 'clickup', '--clickup-list-id', 'list-42',
    '--clickup-nudge-suppress-statuses', '[" Doing ","Peer\\t  Review","doing"]',
    '--repo', repo, '--user-home', home,
  ]);
  assert.deepEqual(clickupPlan.inputs.clickupNudgeSuppressStatuses, ['Doing', 'Peer Review']);
  assert.deepEqual(clickupPlan.writes[0].changes.tracker.clickup.nudgeSuppressStatuses, ['Doing', 'Peer Review']);
  assert.equal(applyConfig(clickupPlan).status, 0);
  let config = JSON.parse(readFileSync(join(repo, '.dale.json'), 'utf8'));
  assert.deepEqual(config.tracker.clickup, {
    listId: 'list-42', nudgeSuppressStatuses: ['Doing', 'Peer Review'],
  });

  const markdownPlan = planConfig([
    '--provider', 'markdown', '--markdown-path', 'planning/TODO.md', '--markdown-section', 'Current',
    '--repo', repo, '--user-home', home, '--start-task-mode', 'branch', '--preference-scope', 'repository',
  ]);
  assert.equal(applyConfig(markdownPlan).status, 0);
  config = JSON.parse(readFileSync(join(repo, '.dale.json'), 'utf8'));
  assert.equal(config.tracker.provider, 'markdown');
  assert.deepEqual(config.tracker.markdown, { path: 'planning/TODO.md', section: 'Current' });
  assert.equal(config.tracker.clickup.listId, 'list-42');
  assert.equal(config.startTaskMode, 'branch');
  assert.equal(existsSync(join(repo, 'planning', 'TODO.md')), false, 'planning never creates the task file');
});

test('ClickUp setup validates explicit nudge-suppression statuses and accepts suppress-none', (t) => {
  const scratch = tempDir('dale-setup-clickup-nudge-statuses-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(home);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const suppressNone = planConfig([
    '--provider', 'clickup', '--clickup-nudge-suppress-statuses', '[]',
    '--repo', repo, '--user-home', home,
  ]);
  assert.deepEqual(suppressNone.writes[0].after.tracker.clickup.nudgeSuppressStatuses, []);
  assert.equal(applyConfig(suppressNone).status, 0);

  for (const [value, expected] of [
    ['{"not":"an array"}', /must be a JSON array/],
    ['[""]', /\[0\].*non-empty string/],
    ['not-json', /must be valid JSON/],
  ]) {
    const result = run(process.execPath, [
      SETUP_CONFIG, 'plan', '--provider', 'clickup', '--clickup-nudge-suppress-statuses', value,
      '--repo', repo, '--user-home', home,
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }

  const wrongProvider = run(process.execPath, [
    SETUP_CONFIG, 'plan', '--provider', 'markdown', '--clickup-nudge-suppress-statuses', '[]',
    '--repo', repo, '--user-home', home,
  ]);
  assert.equal(wrongProvider.status, 1);
  assert.match(wrongProvider.stderr, /requires --provider clickup/);
});

test('ClickUp setup maps workflow states to workspace statuses through an approval-bound plan', (t) => {
  const scratch = tempDir('dale-setup-clickup-status-aliases-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(home);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  write(join(repo, '.dale.json'), `${JSON.stringify({
    tracker: { provider: 'clickup', clickup: { listId: 'L1', statusAliases: { in_progress: 'old name', qa: 'QA check', review: 'in review' } } },
    custom: { kept: true },
  })}\n`);

  const plan = planConfig([
    '--provider', 'clickup', '--clickup-status-aliases', '{"inProgress":["working"," in progress "],"done":"shipped"}',
    '--repo', repo, '--user-home', home,
  ]);
  assert.deepEqual(plan.inputs.clickupStatusAliases, { inProgress: ['working', 'in progress'], done: 'shipped' });
  const repositoryWrite = plan.writes.find((entry) => entry.scope === 'repository');
  assert.deepEqual(repositoryWrite.changes.tracker.clickup.statusAliases, { inProgress: ['working', 'in progress'], done: 'shipped' });
  assert.equal(applyConfig(plan).status, 0);
  const config = JSON.parse(readFileSync(join(repo, '.dale.json'), 'utf8'));
  assert.deepEqual(config.tracker.clickup.statusAliases, {
    qa: 'QA check', review: 'in review', inProgress: ['working', 'in progress'], done: 'shipped',
  }, 'the mapped states are replaced, a leftover in_progress spelling goes with them, shortcuts and unmapped states stay');
  assert.equal(config.tracker.clickup.listId, 'L1');
  assert.deepEqual(config.custom, { kept: true });

  for (const [value, expected] of [
    ['{"in_progress":"working"}', /must be spelled "inProgress"/],
    ['{"progress":"working"}', /is not a workflow state/],
    ['{"inProgress":"qa","review":"QA"}', /maps "QA" to both inProgress and review/],
    ['{"inProgress":"in review"}', /maps? "in review" to both inProgress and review in the effective mapping.*map review to its own status/],
    ['{}', /non-empty JSON object/],
    ['{"done":[]}', /must be a status name or a non-empty array/],
    ['["done"]', /non-empty JSON object/],
    ['not-json', /must be valid JSON/],
  ]) {
    const result = run(process.execPath, [
      SETUP_CONFIG, 'plan', '--provider', 'clickup', '--clickup-status-aliases', value, '--repo', repo, '--user-home', home,
    ]);
    assert.equal(result.status, 1, value);
    assert.match(result.stderr, expected, value);
  }
  const wrongProvider = run(process.execPath, [
    SETUP_CONFIG, 'plan', '--provider', 'markdown', '--clickup-status-aliases', '{"done":"x"}', '--repo', repo, '--user-home', home,
  ]);
  assert.equal(wrongProvider.status, 1);
  assert.match(wrongProvider.stderr, /requires --provider clickup/);
});

test('ClickUp status mapping plans are checked against the effective global, repository, and default mapping', (t) => {
  const scratch = tempDir('dale-setup-clickup-status-effective-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(home);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  write(join(repo, '.dale.json'), `${JSON.stringify({ tracker: { provider: 'clickup', clickup: { listId: 'L1' } } })}\n`);
  const plan = (value) => run(process.execPath, [
    SETUP_CONFIG, 'plan', '--provider', 'clickup', '--clickup-status-aliases', value, '--repo', repo, '--user-home', home,
  ]);

  // No configuration names review, so its DEFAULT name is part of the mapping.
  const defaultCollision = plan('{"inProgress":"in review"}');
  assert.equal(defaultCollision.status, 1, defaultCollision.stdout);
  assert.match(defaultCollision.stderr, /"in review" to both inProgress and review in the effective mapping/);
  // Mapping review away from its default in the same plan frees the name.
  assert.equal(plan('{"inProgress":"in review","review":"code review"}').status, 0);

  // The machine-global mapping merges under the repository's at runtime.
  write(join(home, '.dale', 'config.json'), `${JSON.stringify({ tracker: { clickup: { statusAliases: { done: 'qa' } } } })}\n`, 0o600);
  const globalCollision = plan('{"review":"qa"}');
  assert.equal(globalCollision.status, 1, globalCollision.stdout);
  assert.match(globalCollision.stderr, /"qa" to both review and done in the effective mapping.*map done to its own status/);
  assert.equal(plan('{"review":"qa","done":"shipped"}').status, 0,
    'a repository mapping of done replaces the global one, so the plan is unambiguous');

  // A state the repository maps drops every inherited spelling of it, as at
  // runtime, so a global `In Review` cannot make a valid plan look ambiguous.
  write(join(home, '.dale', 'config.json'), `${JSON.stringify({ tracker: { clickup: { statusAliases: { 'In Review': 'qa' } } } })}\n`, 0o600);
  const inherited = plan('{"review":"code review","done":"qa"}');
  assert.equal(inherited.status, 0, inherited.stderr);

  // An ambiguity the plan does not touch is doctor's to report, not a reason
  // to refuse an unrelated mapping.
  write(join(repo, '.dale.json'), `${JSON.stringify({
    tracker: { provider: 'clickup', clickup: { listId: 'L1', statusAliases: { review: 'qa' } } },
  })}\n`);
  const unrelated = plan('{"inProgress":"working"}');
  assert.equal(unrelated.status, 0, unrelated.stderr);
});

test('Markdown setup preserves the effective global path unless explicitly overridden', (t) => {
  const scratch = tempDir('dale-setup-markdown-global-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  const globalFile = join(home, '.dale', 'config.json');
  mkdirSync(home);
  write(globalFile, `${JSON.stringify({
    tracker: { markdown: { path: 'planning/GLOBAL.md', section: 'Global tasks' } },
  }, null, 2)}\n`, 0o600);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const preserved = planConfig(['--provider', 'markdown', '--repo', repo, '--user-home', home]);
  assert.equal(preserved.writes.length, 1);
  assert.equal(preserved.writes[0].scope, 'repository');
  assert.equal(preserved.writes[0].after.tracker.provider, 'markdown');
  assert.equal(Object.hasOwn(preserved.writes[0].after.tracker.markdown, 'path'), false);
  assert.equal(applyConfig(preserved).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(globalFile, 'utf8')).tracker.markdown, {
    path: 'planning/GLOBAL.md',
    section: 'Global tasks',
  });

  const overridden = planConfig([
    '--provider', 'markdown', '--repo', repo, '--user-home', home,
    '--markdown-path', 'LOCAL.md',
  ]);
  assert.equal(overridden.writes[0].after.tracker.markdown.path, 'LOCAL.md');
});

test('Markdown configuration planning rejects symlink-ancestor escapes', (t) => {
  const scratch = tempDir('dale-setup-markdown-parent-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  const outside = join(scratch, 'outside');
  mkdirSync(home);
  mkdirSync(outside);
  write(join(outside, 'TODO.md'), '- [ ] external\n');
  symlinkSync(outside, join(repo, 'planning'), 'dir');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = run(process.execPath, [
    SETUP_CONFIG, 'plan', '--provider', 'markdown', '--markdown-path', 'planning/TODO.md',
    '--repo', repo, '--user-home', home,
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--markdown-path escapes the repository through a symbolic-link ancestor/);
  assert.equal(existsSync(join(repo, '.dale.json')), false);
});

test('configuration planning rejects global and repository paths that physically alias', (t) => {
  const scratch = tempDir('dale-setup-config-alias-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(home);
  symlinkSync(repo, join(repo, 'alias'), 'dir');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = run(process.execPath, [
    SETUP_CONFIG, 'plan', '--provider', 'markdown', '--repo', repo, '--user-home', home,
    '--global-config', join(repo, 'alias', '.dale.json'),
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /global and repository configuration paths must be different/);
  assert.equal(existsSync(join(repo, '.dale.json')), false);
});

test('installation plans inventory changes, apply through install-mode, and reject a stale ledger', (t) => {
  const scratch = tempDir('dale-setup-install-');
  const home = join(scratch, 'home');
  mkdirSync(home);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const before = snapshotTree(home);
  const installPlan = planInstall([
    '--operation', 'install', '--user-home', home, '--skip-host-commands',
  ]);
  assert.deepEqual(snapshotTree(home), before);
  assert.equal(installPlan.readOnly, true);
  assert.equal(installPlan.schemaVersion, 3);
  assert.equal(installPlan.pluginRootEvidence.physicalPath, resolve(PROJECT_ROOT));
  assert.deepEqual(Object.keys(installPlan.pluginRootEvidence.identity).sort(), ['device', 'inode']);
  assert.ok(installPlan.files.some((item) => item.path === join(home, 'plugins', 'dale') && item.action === 'ensure'));
  assert.ok(installPlan.hostRegistrations.some((item) => item.host === 'cursor' && item.desired === 'present'));
  assert.deepEqual(installPlan.commands[0].args.slice(0, 2), [join(PROJECT_ROOT, 'scripts', 'install-mode.mjs'), 'native']);

  const installed = run(process.execPath, [SETUP_INSTALL, 'apply'], { input: JSON.stringify(installPlan) });
  assert.equal(installed.status, 0, installed.stderr);
  const stateFile = join(home, '.dale', 'install-state.json');
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(state.mode, 'native');
  assert.equal(
    resolve(dirname(join(home, 'plugins', 'dale')), readlinkSync(join(home, 'plugins', 'dale'))),
    resolve(PROJECT_ROOT),
  );

  const repairPlan = planInstall([
    '--operation', 'repair', '--user-home', home, '--skip-host-commands',
  ]);
  write(stateFile, `${JSON.stringify({ ...state, testNeighbor: true }, null, 2)}\n`, 0o600);
  const stale = run(process.execPath, [SETUP_INSTALL, 'apply'], { input: JSON.stringify(repairPlan) });
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /ledger changed after planning/);
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).testNeighbor, true);

  const targetPlan = planInstall([
    '--operation', 'repair', '--user-home', home, '--skip-host-commands',
  ]);
  const marketplaceFile = join(home, '.agents', 'plugins', 'marketplace.json');
  const marketplace = JSON.parse(readFileSync(marketplaceFile, 'utf8'));
  write(marketplaceFile, `${JSON.stringify({ ...marketplace, unrelatedNeighbor: true }, null, 2)}\n`, 0o600);
  const staleTarget = run(process.execPath, [SETUP_INSTALL, 'apply'], { input: JSON.stringify(targetPlan) });
  assert.equal(staleTarget.status, 1);
  assert.match(staleTarget.stderr, /marketplace\.json changed after planning/);
  assert.equal(JSON.parse(readFileSync(marketplaceFile, 'utf8')).unrelatedNeighbor, true);
});

test('installation apply rejects old plans and stale plugin-root identity evidence before mutation', (t) => {
  const scratch = tempDir('dale-setup-root-evidence-');
  const home = join(scratch, 'home');
  mkdirSync(home);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const plan = planInstall([
    '--operation', 'install', '--user-home', home, '--skip-host-commands',
  ]);
  const oldPlan = { ...plan, schemaVersion: 2 };
  const oldResult = run(process.execPath, [SETUP_INSTALL, 'apply'], { input: JSON.stringify(oldPlan) });
  assert.equal(oldResult.status, 1);
  assert.match(oldResult.stderr, /unsupported installation plan/);

  const stale = structuredClone(plan);
  stale.pluginRootEvidence.identity.inode += 1;
  delete stale.planHash;
  stale.planHash = createHash('sha256').update(JSON.stringify(stale)).digest('hex');
  const staleResult = run(process.execPath, [SETUP_INSTALL, 'apply'], { input: JSON.stringify(stale) });
  assert.equal(staleResult.status, 1);
  assert.match(staleResult.stderr, /plugin root changed after planning/);
  assert.deepEqual(snapshotTree(home), []);
});

test('installation planning rejects symlinked backup destinations', (t) => {
  const scratch = tempDir('dale-setup-backup-');
  const home = join(scratch, 'home');
  const marketplace = join(home, '.agents', 'plugins', 'marketplace.json');
  const outside = join(scratch, 'outside.json');
  mkdirSync(home);
  write(marketplace, `${JSON.stringify({ name: 'personal', plugins: [] })}\n`, 0o600);
  write(outside, 'do not overwrite\n');
  symlinkSync(outside, `${marketplace}.bak`);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = run(process.execPath, [
    SETUP_INSTALL, 'plan', '--operation', 'install',
    '--user-home', home, '--skip-host-commands',
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must be absent or a regular non-symlink backup file/);
  assert.equal(readFileSync(outside, 'utf8'), 'do not overwrite\n');
});

test('installation apply fully removes ANSI escape sequences from diagnostics', (t) => {
  const scratch = tempDir('dale-setup-install-ansi-');
  const home = join(scratch, '\u001b[31mred-home');
  const foreign = join(scratch, 'foreign');
  mkdirSync(home);
  mkdirSync(foreign);
  mkdirSync(join(home, 'plugins'), { recursive: true });
  symlinkSync(foreign, join(home, 'plugins', 'dale'), 'dir');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const plan = planInstall([
    '--operation', 'install', '--user-home', home, '--skip-host-commands',
  ]);
  const applied = run(process.execPath, [SETUP_INSTALL, 'apply'], { input: JSON.stringify(plan) });
  assert.equal(applied.status, 1);
  assert.match(applied.stderr, /not an owned DALE symlink/);
  assert.doesNotMatch(applied.stderr, /\u001b|\[31m/);
});

test('installation planning rejects managed paths with escaping symlink ancestors', (t) => {
  const scratch = tempDir('dale-setup-install-escape-');
  const home = join(scratch, 'home');
  const outside = join(scratch, 'outside');
  mkdirSync(home);
  mkdirSync(outside);
  symlinkSync(outside, join(home, '.agents'), 'dir');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = run(process.execPath, [
    SETUP_INSTALL, 'plan', '--operation', 'install',
    '--user-home', home, '--skip-host-commands',
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /escapes declared root.*symbolic-link ancestor/);
  assert.deepEqual(snapshotTree(outside), []);
});

test('installation apply rejects a managed ancestor retargeted after planning', (t) => {
  const scratch = tempDir('dale-setup-install-retarget-');
  const home = join(scratch, 'home');
  const outside = join(scratch, 'outside');
  mkdirSync(home);
  mkdirSync(outside);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const plan = planInstall([
    '--operation', 'install', '--user-home', home, '--skip-host-commands',
  ]);
  symlinkSync(outside, join(home, '.agents'), 'dir');
  const result = run(process.execPath, [SETUP_INSTALL, 'apply'], { input: JSON.stringify(plan) });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /escapes declared root.*symbolic-link ancestor|stale/);
  assert.deepEqual(snapshotTree(outside), []);
  assert.equal(existsSync(join(home, 'plugins', 'dale')), false);
  assert.equal(existsSync(join(home, '.dale', 'install-state.json')), false);
});

test('planner, installer, and doctor reject incoherent native ledger metadata', (t) => {
  const scratch = tempDir('dale-setup-ledger-schema-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  const stateFile = join(home, '.dale', 'install-state.json');
  mkdirSync(home);
  write(stateFile, `${JSON.stringify({
    version: 1,
    repoDir: PROJECT_ROOT,
    mode: 'native',
    native: null,
    legacyScopes: [],
  })}\n`, 0o600);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const planned = run(process.execPath, [
    SETUP_INSTALL, 'plan', '--operation', 'repair',
    '--user-home', home, '--skip-host-commands',
  ]);
  assert.equal(planned.status, 1);
  assert.match(planned.stderr, /native mode requires valid Codex and Claude marketplace ownership/);

  const installed = run(process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'install-mode.mjs'), 'native', '--user-home', home, '--skip-host-commands',
  ]);
  assert.equal(installed.status, 1);
  assert.match(installed.stderr, /native mode requires valid Codex and Claude marketplace ownership/);

  const doctor = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json']);
  const report = parseJsonOutput(doctor);
  assert.equal(report.checks.find((item) => item.id === 'installation.ledger').status, 'fail');
});

test('uninstall planning is inventory-based and removes only recorded/owned integration state', (t) => {
  const scratch = tempDir('dale-setup-uninstall-');
  const home = join(scratch, 'home');
  mkdirSync(home);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  mustRun(process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'install-mode.mjs'), 'native', '--user-home', home, '--skip-host-commands',
  ]);
  const neighbor = join(home, '.agents', 'plugins', 'neighbor.txt');
  write(neighbor, 'keep\n');

  const plan = planInstall(['--operation', 'uninstall', '--user-home', home, '--skip-host-commands']);
  assert.ok(plan.files.some((item) => item.path === join(home, 'plugins', 'dale') && item.action === 'remove-if-owned'));
  assert.ok(plan.files.some((item) => item.path === join(home, '.agents', 'plugins', 'marketplace.json') && item.action === 'remove-owned-entry'));
  assert.ok(plan.files.some((item) => item.path === join(home, '.agents', 'plugins', 'marketplace.json.bak') && item.action === 'replace-if-target-changes'));
  const result = run(process.execPath, [SETUP_INSTALL, 'apply'], { input: JSON.stringify(plan) });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(home, 'plugins', 'dale')), false);
  assert.equal(existsSync(join(home, '.cursor', 'plugins', 'local', 'dale')), false);
  assert.equal(readFileSync(neighbor, 'utf8'), 'keep\n');
  assert.equal(JSON.parse(readFileSync(join(home, '.dale', 'install-state.json'), 'utf8')).mode, null);
});

test('doctor surfaces a missing provider CLI without failing a healthy native install', (t) => {
  const scratch = tempDir('dale-doctor-findings-');
  const home = join(scratch, 'home');
  const bin = join(scratch, 'bin');
  const repo = initRepo(scratch);
  mkdirSync(home);
  mkdirSync(bin);
  mustRun(process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'install-mode.mjs'), 'native', '--user-home', home, '--skip-host-commands',
  ]);
  write(join(repo, '.dale.json'), `${JSON.stringify({
    tracker: { provider: 'github', github: { repository: 'example/project' } },
    startTaskMode: 'branch', standup: { timeZone: 'UTC' },
  })}\n`);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--json'], {
    env: { PATH: `${bin}:/usr/bin:/bin` },
  });
  assert.equal(result.status, 1);
  const report = parseJsonOutput(result);
  assert.equal(report.checks.find((item) => item.id === 'provider.github.auth').status, 'fail');
  // Host CLIs are absent from the stripped PATH, so registrations cannot be
  // verified: healthy filesystem install + unverifiable hosts = warn.
  assert.equal(report.checks.find((item) => item.id === 'installation.health').status, 'warn');
});

// A native install plus a scratch PATH holding only the stubbed provider CLI,
// so the only interesting finding is the provider auth check.
function doctorAuthFixture(t, prefix, tracker) {
  const scratch = tempDir(prefix);
  const home = join(scratch, 'home');
  const bin = join(scratch, 'bin');
  const repo = initRepo(scratch);
  mkdirSync(home);
  mkdirSync(bin);
  mustRun(process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'install-mode.mjs'), 'native', '--user-home', home, '--skip-host-commands',
  ]);
  write(join(repo, '.dale.json'), `${JSON.stringify({
    tracker, startTaskMode: 'branch', standup: { timeZone: 'UTC' },
  })}\n`);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const argsLog = join(scratch, 'probe-args.log');
  return {
    scratch,
    bin,
    argsLog,
    probedArgs: () => (existsSync(argsLog) ? readFileSync(argsLog, 'utf8').trim().split('\n') : []),
    // The Codex sandbox posture is pinned to "no sandbox observed": doctor now
    // retargets the `unreachable` repair at sandbox.codex-network when the
    // sandbox POSITIVELY denies the network (#90), so a suite run from inside
    // a network-denied Codex session would otherwise assert against the
    // ambient host instead of the fixture. The retarget has its own coverage
    // in test/codex-sandbox.test.mjs.
    doctor: (extra = []) => run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, ...extra], {
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        CODEX_HOME: join(scratch, 'codex-home'),
        CODEX_SANDBOX: '',
        CODEX_SANDBOX_NETWORK_DISABLED: '',
      },
    }),
  };
}

function calendarDoctorFixture(t, { enabled = true, profile = 'work' } = {}) {
  const scratch = tempDir('dale-doctor-google-calendar-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(home);
  write(join(home, '.dale', 'config.json'), `${JSON.stringify(enabled ? {
    calendar: {
      enabled: true,
      provider: 'google',
      profile,
      availabilityCalendars: ['primary'],
      agendaCalendars: ['primary'],
    },
  } : {})}\n`);
  write(join(repo, '.dale.json'), `${JSON.stringify({
    tracker: { provider: 'markdown', markdown: { path: 'TODO.md' } },
    startTaskMode: 'branch', standup: { timeZone: 'UTC' },
  })}\n`);
  write(join(repo, 'TODO.md'), '- [ ] fixture\n');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  return {
    home,
    repo,
    options: (offline) => ({ repo, userHome: home, globalConfig: null, offline, json: true }),
    connectionFile: join(home, '.dale', profile === 'default' ? 'google-calendar.json' : `google-calendar-${profile}.json`),
  };
}

function googleOAuthCheck(report) {
  return report.checks.find((item) => item.id === 'integration.google-calendar.oauth');
}

test('doctor classifies Google Calendar OAuth health with stable, secret-free human and JSON findings', async (t) => {
  const previousCodexHome = process.env.CODEX_HOME;
  const previousCodexSandbox = process.env.CODEX_SANDBOX;
  const previousCodexNetwork = process.env.CODEX_SANDBOX_NETWORK_DISABLED;
  process.env.CODEX_HOME = join(tempDir('dale-doctor-google-codex-home-'), 'home');
  delete process.env.CODEX_SANDBOX;
  delete process.env.CODEX_SANDBOX_NETWORK_DISABLED;
  t.after(() => {
    rmSync(dirname(process.env.CODEX_HOME), { recursive: true, force: true });
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    if (previousCodexSandbox === undefined) delete process.env.CODEX_SANDBOX;
    else process.env.CODEX_SANDBOX = previousCodexSandbox;
    if (previousCodexNetwork === undefined) delete process.env.CODEX_SANDBOX_NETWORK_DISABLED;
    else process.env.CODEX_SANDBOX_NETWORK_DISABLED = previousCodexNetwork;
  });
  const disabled = calendarDoctorFixture(t, { enabled: false });
  const disabledReport = await buildDoctorReport(disabled.options(true));
  const disabledCheck = googleOAuthCheck(disabledReport);
  assert.equal(disabledCheck.status, 'pass');
  assert.equal(disabledCheck.details.profile, 'default');
  assert.equal(disabledCheck.details.state, 'DISABLED');
  assert.match(disabledCheck.message, /OAuth connection is not required/);
  assert.match(renderReport(disabledReport), /\[PASS\] integration\.google-calendar\.oauth: Google Calendar profile default/);

  const fixture = calendarDoctorFixture(t);
  const disconnected = await buildDoctorReport(fixture.options(true));
  assert.equal(googleOAuthCheck(disconnected).status, 'fail');
  assert.equal(googleOAuthCheck(disconnected).details.state, 'NOT_CONNECTED');
  assert.match(googleOAuthCheck(disconnected).repair, /Desktop OAuth client JSON.*calendar -- connect/);

  const connection = {
    schemaVersion: 1,
    provider: 'google',
    mode: 'agenda',
    clientId: 'desktop-client',
    clientSecret: 'fixture-client-secret',
    tokenUri: 'https://oauth2.googleapis.com/token',
    refreshToken: 'fixture-refresh-secret',
    accessToken: 'fixture-access-token',
    expiresAt: Date.now() + 60_000,
    scopes: ['https://www.googleapis.com/auth/calendar.events.readonly'],
  };
  write(fixture.connectionFile, `${JSON.stringify(connection)}\n`, 0o644);
  const before = snapshotTree(fixture.home);
  const offline = await buildDoctorReport(fixture.options(true));
  const offlineCheck = googleOAuthCheck(offline);
  assert.equal(offlineCheck.status, 'warn');
  assert.equal(offlineCheck.details.state, 'UNVERIFIED');
  assert.match(offlineCheck.repair, /without --offline/);
  assert.deepEqual(snapshotTree(fixture.home), before, 'offline doctor must not mutate the connection or repair permissions');

  write(fixture.connectionFile, `${JSON.stringify({ ...connection, refreshToken: '   ' })}\n`, 0o644);
  const invalid = await buildDoctorReport(fixture.options(true));
  assert.equal(googleOAuthCheck(invalid).status, 'fail');
  assert.equal(googleOAuthCheck(invalid).details.state, 'INVALID_CONNECTION');

  write(fixture.connectionFile, `${JSON.stringify(connection)}\n`, 0o644);
  let inspected = null;
  const authorizationProbes = [];
  const healthy = await buildDoctorReport(fixture.options(false), {
    inspectGoogleCalendarOAuth: async (profile, options) => {
      inspected = { profile, offline: options.offline };
      await options.verifyAccess({ accessToken: 'ephemeral-access-token', mode: 'agenda', scopes: [] });
      return { state: 'HEALTHY', profile, mode: 'agenda' };
    },
    listGoogleCalendars: async (token) => {
      assert.equal(token, 'ephemeral-access-token');
      authorizationProbes.push('calendar-list');
      return [];
    },
    verifyGoogleCalendarModeAccess: async (token, mode, { calendarIds }) => {
      assert.equal(token, 'ephemeral-access-token');
      assert.equal(mode, 'agenda');
      assert.deepEqual(calendarIds, ['primary']);
      authorizationProbes.push('mode-specific');
    },
  });
  assert.deepEqual(inspected, { profile: 'work', offline: false });
  assert.deepEqual(authorizationProbes, ['calendar-list', 'mode-specific']);
  assert.equal(googleOAuthCheck(healthy).status, 'pass');
  assert.equal(googleOAuthCheck(healthy).details.state, 'HEALTHY');
  assert.deepEqual(snapshotTree(fixture.home), before, 'online doctor probe must not mutate the connection');

  const availabilityOnlyProbes = [];
  const availabilityOnly = await buildDoctorReport(fixture.options(false), {
    inspectGoogleCalendarOAuth: async (profile, options) => {
      await options.verifyAccess({ accessToken: 'ephemeral-access-token', mode: 'availability', scopes: [] });
      return { state: 'HEALTHY', profile, mode: 'availability' };
    },
    listGoogleCalendars: async () => {
      availabilityOnlyProbes.push('calendar-list');
      return [];
    },
    verifyGoogleCalendarModeAccess: async (token, mode, { calendarIds }) => {
      assert.equal(token, 'ephemeral-access-token');
      assert.equal(mode, 'availability');
      assert.deepEqual(calendarIds, ['primary']);
      availabilityOnlyProbes.push('mode-specific');
    },
  });
  const availabilityOnlyCheck = googleOAuthCheck(availabilityOnly);
  assert.deepEqual(availabilityOnlyProbes, ['calendar-list', 'mode-specific']);
  assert.equal(availabilityOnlyCheck.status, 'fail');
  assert.equal(availabilityOnlyCheck.details.state, 'AGENDA_SCOPE_MISSING');
  assert.equal(availabilityOnlyCheck.details.mode, 'availability');
  assert.match(availabilityOnlyCheck.message, /availability only, but agenda details are configured/);
  assert.match(availabilityOnlyCheck.repair, /connect again without --availability-only/);

  const revoked = await buildDoctorReport(fixture.options(false), {
    inspectGoogleCalendarOAuth: async (profile) => ({ state: 'RECONNECT_REQUIRED', profile, message: 'hostile fixture-refresh-secret text' }),
  });
  assert.equal(googleOAuthCheck(revoked).status, 'fail');
  assert.equal(googleOAuthCheck(revoked).details.state, 'RECONNECT_REQUIRED');
  assert.match(googleOAuthCheck(revoked).repair, /calendar -- connect again/);

  const insufficient = await buildDoctorReport(fixture.options(false), {
    inspectGoogleCalendarOAuth: async (profile) => ({ state: 'REAUTHORIZE_REQUIRED', profile }),
  });
  assert.equal(googleOAuthCheck(insufficient).status, 'fail');
  assert.equal(googleOAuthCheck(insufficient).details.state, 'REAUTHORIZE_REQUIRED');

  const transport = await buildDoctorReport(fixture.options(false), {
    inspectGoogleCalendarOAuth: async (profile) => ({ state: 'TRANSPORT_ERROR', profile, message: 'hostile fixture-refresh-secret text' }),
  });
  const transportCheck = googleOAuthCheck(transport);
  assert.equal(transportCheck.status, 'warn');
  assert.equal(transportCheck.details.state, 'TRANSPORT_ERROR');
  assert.equal(JSON.stringify(transport).includes('fixture-refresh-secret'), false);
  assert.equal(renderReport(transport).includes('fixture-refresh-secret'), false);
});

test('doctor reports machine-global Calendar OAuth when repository configuration is malformed', async (t) => {
  const fixture = calendarDoctorFixture(t);
  write(join(fixture.repo, '.dale.json'), '{ invalid repository configuration\n');

  const report = await buildDoctorReport(fixture.options(true));
  const repository = report.checks.find((item) => item.id === 'config.repository');
  const oauth = googleOAuthCheck(report);

  assert.equal(repository.status, 'fail');
  assert.equal(oauth.status, 'fail');
  assert.equal(oauth.details.state, 'NOT_CONNECTED');
  assert.match(renderReport(report), /\[FAIL\] integration\.google-calendar\.oauth:/);
});

const LEAKED_TOKEN = 'pk_66666666_TOKENSHAPEDSECRET';

test('doctor reports an unreachable ClickUp as unverified rather than as an invalid credential', (t) => {
  const fixture = doctorAuthFixture(t, 'dale-doctor-clickup-network-', {
    provider: 'clickup', clickup: { listId: 'list-1' },
  });
  // The reported sandbox shape (#89): `cup` is authenticated and simply cannot
  // reach ClickUp. The payload also carries a token-shaped string, which must
  // leave no trace in either output mode.
  writeExecutable(fixture.bin, 'cup', [
    `echo "$*" >> "${fixture.argsLog}"`,
    `printf '%s\\n' '{"authenticated":false,"error":"fetch failed","token":"${LEAKED_TOKEN}"}'`,
    'exit 1',
  ].join('\n'));

  const result = fixture.doctor(['--json']);
  // A sandbox no longer makes doctor exit nonzero: unreachable is a warn.
  assert.equal(result.status, 0, result.stdout);
  const auth = parseJsonOutput(result).checks.find((item) => item.id === 'provider.clickup.auth');
  assert.equal(auth.status, 'warn');
  assert.match(auth.message, /ClickUp could not be reached, so authentication could not be verified/);
  assert.match(auth.repair, /Enable network access for the sandbox, or run provider operations outside it/);
  // The whole point: no re-authentication advice on a credential that works.
  assert.doesNotMatch(`${auth.message} ${auth.repair}`, /cup init|cup auth|re-authenticat|reauthenticat/i);
  assert.equal(auth.details, undefined);
  // A well-formed envelope answered, so the plain `cup auth` fallback never ran.
  assert.deepEqual(fixture.probedArgs(), ['auth --json']);

  // No provider output — raw, truncated, or paraphrased — in either mode.
  const rendered = fixture.doctor();
  assert.equal(rendered.status, 0, rendered.stderr);
  for (const output of [result.stdout, rendered.stdout]) {
    assert.equal(output.includes(LEAKED_TOKEN), false);
    assert.equal(output.includes('fetch failed'), false);
  }
  assert.match(rendered.stdout, /\[WARN\] provider\.clickup\.auth: ClickUp could not be reached/);
});

test('doctor still fails a genuine ClickUp authentication rejection', (t) => {
  const fixture = doctorAuthFixture(t, 'dale-doctor-clickup-auth-', {
    provider: 'clickup', clickup: { listId: 'list-1' },
  });
  writeExecutable(fixture.bin, 'cup', [
    `echo "$*" >> "${fixture.argsLog}"`,
    `printf '%s\\n' '{"authenticated":false,"error":"HTTP 401 Unauthorized: ${LEAKED_TOKEN} is invalid"}'`,
    'exit 1',
  ].join('\n'));

  const result = fixture.doctor(['--json']);
  assert.equal(result.status, 1);
  const auth = parseJsonOutput(result).checks.find((item) => item.id === 'provider.clickup.auth');
  assert.equal(auth.status, 'fail');
  assert.equal(auth.message, 'ClickUp CLI authentication is missing or invalid.');
  assert.match(auth.repair, /Run cup init and cup auth yourself/);
  assert.equal(result.stdout.includes(LEAKED_TOKEN), false);

  // An unclassifiable failure — no auth marker, no network marker — keeps the
  // same credentials verdict, so the network branch is reachable only on a
  // positive match.
  writeExecutable(fixture.bin, 'cup', 'echo "cup exploded" >&2\nexit 3');
  const unclassifiable = fixture.doctor(['--json']);
  assert.equal(unclassifiable.status, 1);
  assert.equal(parseJsonOutput(unclassifiable).checks.find((item) => item.id === 'provider.clickup.auth').status, 'fail');
});

test('doctor falls back to plain cup auth when the CLI rejects --json', (t) => {
  const fixture = doctorAuthFixture(t, 'dale-doctor-clickup-fallback-', {
    provider: 'clickup', clickup: { listId: 'list-1' },
  });
  // `cup` has no declared floor, so an older CLI that never learned `--json`
  // has to keep working through the plain probe.
  writeExecutable(fixture.bin, 'cup', [
    `echo "$*" >> "${fixture.argsLog}"`,
    'case "$*" in',
    "  *--json*) echo \"error: unknown option '--json'\" >&2; exit 2 ;;",
    'esac',
    "printf '%s\\n' 'Authenticated as tester'",
  ].join('\n'));

  const result = fixture.doctor(['--json']);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(parseJsonOutput(result).checks.find((item) => item.id === 'provider.clickup.auth').status, 'pass');
  assert.deepEqual(fixture.probedArgs(), ['auth --json', 'auth']);
});

test('doctor applies the same network-versus-credentials rule to gh auth status', (t) => {
  const fixture = doctorAuthFixture(t, 'dale-doctor-github-network-', {
    provider: 'github', github: { repository: 'acme/widgets' },
  });
  const ghStub = (authBody) => [
    'case "$1" in',
    `  --version) printf '%s\\n' 'gh version 2.99.0 (2026-01-01)'; exit 0 ;;`,
    'esac',
    authBody,
  ].join('\n');

  // gh's real offline wording is Go's, not Node's.
  writeExecutable(fixture.bin, 'gh', ghStub(`echo "error connecting to api.github.com: dial tcp: lookup api.github.com: no such host (${LEAKED_TOKEN}); check your internet connection" >&2\nexit 1`));
  const unreachable = fixture.doctor(['--json']);
  assert.equal(unreachable.status, 0, unreachable.stdout);
  const warned = parseJsonOutput(unreachable).checks.find((item) => item.id === 'provider.github.auth');
  assert.equal(warned.status, 'warn');
  assert.match(warned.message, /GitHub could not be reached, so authentication could not be verified/);
  assert.match(warned.repair, /Enable network access for the sandbox, or run provider operations outside it/);
  assert.doesNotMatch(`${warned.message} ${warned.repair}`, /gh auth login|re-authenticat/i);
  assert.equal(unreachable.stdout.includes(LEAKED_TOKEN), false);

  writeExecutable(fixture.bin, 'gh', ghStub('echo "You are not logged into any GitHub hosts. To log in, run: gh auth login" >&2\nexit 1'));
  const rejected = fixture.doctor(['--json']);
  assert.equal(rejected.status, 1);
  const failed = parseJsonOutput(rejected).checks.find((item) => item.id === 'provider.github.auth');
  assert.equal(failed.status, 'fail');
  assert.equal(failed.message, 'GitHub CLI authentication is missing or invalid.');
});

test('doctor reports a missing native marketplace entry as a partial installation', (t) => {
  const scratch = tempDir('dale-doctor-partial-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(home);
  mustRun(process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'install-mode.mjs'), 'native', '--user-home', home, '--skip-host-commands',
  ]);
  write(join(repo, '.dale.json'), `${JSON.stringify({
    tracker: { provider: 'markdown', markdown: { path: 'TODO.md' } },
    startTaskMode: 'branch', standup: { timeZone: 'UTC' },
  })}\n`);
  write(join(repo, 'TODO.md'), '- [ ] Fixture\n');
  rmSync(join(home, '.agents', 'plugins', 'marketplace.json'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--json']);
  assert.equal(result.status, 1);
  const report = parseJsonOutput(result);
  assert.equal(report.checks.find((item) => item.id === 'installation.health').status, 'fail');
});

test('doctor distinguishes unavailable from confirmed-missing native host registrations', (t) => {
  const scratch = tempDir('dale-doctor-native-hosts-');
  const home = join(scratch, 'home');
  const bin = join(scratch, 'bin');
  const repo = initRepo(scratch);
  mkdirSync(home);
  mkdirSync(bin);
  mustRun(process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'install-mode.mjs'), 'native', '--user-home', home, '--skip-host-commands',
  ]);
  write(join(repo, '.dale.json'), `${JSON.stringify({
    tracker: { provider: 'markdown', markdown: { path: 'TODO.md' } },
    startTaskMode: 'branch',
    standup: { timeZone: 'UTC' },
  })}\n`);
  write(join(repo, 'TODO.md'), '- [ ] fixture\n');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const unavailable = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--json'], {
    env: { PATH: `${bin}:/usr/bin:/bin` },
  });
  assert.equal(unavailable.status, 0, unavailable.stderr);
  const unavailableHealth = parseJsonOutput(unavailable).checks.find((item) => item.id === 'installation.health');
  assert.equal(unavailableHealth.status, 'warn');
  assert.ok(unavailableHealth.details.limitations.some((message) => message.includes('Codex CLI is unavailable')));
  assert.ok(unavailableHealth.details.limitations.some((message) => message.includes('Claude CLI is unavailable')));

  writeExecutable(bin, 'codex', 'printf \'%s\\n\' \'{"installed":[]}\'');
  writeExecutable(bin, 'claude', 'printf \'%s\\n\' \'[]\'');
  const missing = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--json'], {
    env: { PATH: `${bin}:/usr/bin:/bin` },
  });
  assert.equal(missing.status, 1);
  const missingHealth = parseJsonOutput(missing).checks.find((item) => item.id === 'installation.health');
  assert.equal(missingHealth.status, 'fail');
  assert.equal(missingHealth.details.hostRegistrations.length, 3);
});

test('doctor treats a missing configured Markdown section as deferred approved provider work', (t) => {
  const scratch = tempDir('dale-doctor-markdown-section-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(home);
  write(join(repo, '.dale.json'), `${JSON.stringify({
    tracker: { provider: 'markdown', markdown: { path: 'TODO.md', section: 'Current' } },
    startTaskMode: 'branch', standup: { timeZone: 'UTC' },
  })}\n`);
  write(join(repo, 'TODO.md'), '# Backlog\n\n- [ ] Fixture\n');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const before = snapshotTree(scratch);
  const result = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json']);
  const report = parseJsonOutput(result);
  const section = report.checks.find((item) => item.id === 'provider.markdown.section');
  assert.equal(section.status, 'warn');
  assert.match(section.repair, /separately approved Markdown task creation can add it/);
  assert.deepEqual(snapshotTree(scratch), before);
});

test('doctor accepts the provider config spellings the adapters accept', (t) => {
  const scratch = tempDir('dale-doctor-aliases-');
  const home = join(scratch, 'home');
  mkdirSync(home);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const reportFor = (name, tracker) => {
    const repo = initRepo(scratch, name);
    // No GitHub origin: the mirror/fork case where only the configuration
    // can name the repository. `task-store list/get` worked here while
    // doctor reported "GitHub repository cannot be inferred" FAIL.
    run('git', ['remote', 'remove', 'origin'], { cwd: repo });
    write(join(repo, '.dale.json'), `${JSON.stringify({
      tracker, startTaskMode: 'branch', standup: { timeZone: 'UTC' },
    })}\n`);
    const result = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json']);
    return parseJsonOutput(result).checks;
  };

  const aliased = reportFor('gh-alias', { provider: 'github', github: { repo: 'Acme/App' } });
  const repository = aliased.find((item) => item.id === 'provider.github.repository');
  assert.equal(repository.status, 'pass', repository.message);
  assert.match(repository.message, /Acme\/App/);
  assert.equal(aliased.find((item) => item.id === 'config.workflow-settings').status, 'pass');

  const malformed = reportFor('gh-malformed', { provider: 'github', github: { repo: 'not a repo' } });
  assert.equal(malformed.find((item) => item.id === 'provider.github.repository').status, 'fail');
  const workflow = malformed.find((item) => item.id === 'config.workflow-settings');
  assert.equal(workflow.status, 'fail', 'the alias is validated, not just read');
  assert.ok(workflow.details.limitations.some((message) => message.includes('tracker.github.repo ')));

  const clickup = reportFor('cu-alias', { provider: 'clickup', clickup: { list: 'aliased-list' } });
  const list = clickup.find((item) => item.id === 'provider.clickup.list');
  assert.equal(list.status, 'pass', list.message);

  const blankList = reportFor('cu-blank', { provider: 'clickup', clickup: { list: '   ' } });
  assert.equal(blankList.find((item) => item.id === 'provider.clickup.list').status, 'warn');
  assert.ok(blankList.find((item) => item.id === 'config.workflow-settings').details.limitations
    .some((message) => message.includes('tracker.clickup.list ')));
});

test('doctor validates layered standup format and template settings', (t) => {
  const scratch = tempDir('dale-doctor-standup-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(home);
  write(join(home, '.dale', 'config.json'), `${JSON.stringify({
    standup: {
      format: 'email',
      template: { headings: { today: 'x'.repeat(121) } },
    },
  })}\n`);
  write(join(repo, '.dale.json'), `${JSON.stringify({
    tracker: { provider: 'markdown', markdown: { path: 'TODO.md' } },
    startTaskMode: 'branch',
    standup: {
      timeZone: 'UTC',
      template: { headings: { yesterday: 'Earlier' } },
    },
  })}\n`);
  write(join(repo, 'TODO.md'), '- [ ] fixture\n');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json']);
  assert.equal(result.status, 1);
  const report = parseJsonOutput(result);
  const format = report.checks.find((item) => item.id === 'config.standup-format');
  const template = report.checks.find((item) => item.id === 'config.standup-template');
  assert.equal(format.status, 'fail');
  assert.match(format.message, /Unsupported configured standup format: email/);
  assert.equal(template.status, 'fail');
  assert.match(template.message, /headings\.today.*at most 120 characters/);

  for (const invalidFormat of [false, 0, '']) {
    write(join(home, '.dale', 'config.json'), `${JSON.stringify({
      standup: { format: invalidFormat },
    })}\n`);
    const invalidResult = run(process.execPath, [
      DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json',
    ]);
    const invalidCheck = parseJsonOutput(invalidResult).checks
      .find((item) => item.id === 'config.standup-format');
    assert.equal(invalidCheck.status, 'fail', JSON.stringify(invalidFormat));
  }

  for (const [key, invalidValue] of [['headings', false], ['optionalSections', []]]) {
    write(join(home, '.dale', 'config.json'), `${JSON.stringify({
      standup: { template: { [key]: invalidValue } },
    })}\n`);
    const invalidResult = run(process.execPath, [
      DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json',
    ]);
    assert.equal(invalidResult.status, 1);
    const invalidReport = parseJsonOutput(invalidResult);
    const containerCheck = invalidReport.checks.find((item) => item.id === 'config.global');
    assert.equal(containerCheck.status, 'fail', key);
    assert.match(containerCheck.message, new RegExp(`standup\\.template\\.${key} must be a JSON object`));
    assert.equal(invalidReport.checks.some((item) => (
      item.id === 'config.standup-template' && item.status === 'pass'
    )), false);
  }
});

test('doctor reports workflow, task-ID, Calendar, and planning fallbacks before runtime', (t) => {
  const scratch = tempDir('dale-doctor-config-boundaries-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(home);
  write(join(home, '.dale', 'config.json'), `${JSON.stringify({
    calendar: { enabled: 'yes' },
    planning: { minimumFocusMinutes: 5 },
  })}\n`);
  write(join(repo, '.dale.json'), `${JSON.stringify({
    tracker: { provider: 'markdown', markdown: { path: 'TODO.md' } },
    startTaskMode: 'branch',
    standup: { timeZone: 'UTC' },
    nudgeMode: 'sometimes',
    taskIdPatterns: { extra: ['(a+)+'] },
    primaryCheckoutGuard: { block: '.js' },
  })}\n`);
  write(join(repo, 'TODO.md'), '- [ ] fixture\n');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json']);
  assert.equal(result.status, 1);
  const report = parseJsonOutput(result);
  const workflow = report.checks.find((item) => item.id === 'config.workflow-settings');
  assert.equal(workflow.status, 'fail');
  assert.ok(workflow.details.limitations.some((message) => message.includes('nudgeMode')));
  assert.ok(workflow.details.limitations.some((message) => message.includes('primaryCheckoutGuard.block')));
  const patterns = report.checks.find((item) => item.id === 'config.task-id-patterns');
  assert.equal(patterns.status, 'warn');
  assert.ok(patterns.details.limitations.some((message) => message.includes('nested repetition')));
  const calendar = report.checks.find((item) => item.id === 'config.calendar-planning');
  assert.equal(calendar.status, 'fail');
  assert.ok(calendar.details.limitations.some((message) => message.includes('calendar.enabled')));
  assert.ok(calendar.details.limitations.some((message) => message.includes('minimumFocusMinutes')));
});

test('doctor validates custom task-ID patterns in every layer extraction reads', (t) => {
  const scratch = tempDir('dale-doctor-task-pattern-scope-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(home);
  // A pattern in the MACHINE-WIDE config is live at runtime — loadTaskIdPatterns
  // reads the layered config — so doctor has to diagnose it. It used to read
  // <repo>/.dale.json directly, which made this setting silently inert and
  // this check deliberately repository-only.
  write(join(home, '.dale', 'config.json'), `${JSON.stringify({
    taskIdPatterns: { extra: ['(a+)+'] },
  })}\n`);
  const repositoryConfig = {
    tracker: { provider: 'markdown', markdown: { path: 'TODO.md' } },
    startTaskMode: 'branch',
    standup: { timeZone: 'UTC' },
  };
  write(join(repo, '.dale.json'), `${JSON.stringify(repositoryConfig)}\n`);
  write(join(repo, 'TODO.md'), '- [ ] fixture\n');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const globalOnly = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json']);
  const globalReport = parseJsonOutput(globalOnly);
  assert.equal(globalReport.checks.find((item) => item.id === 'config.workflow-settings').status, 'pass');
  const globalPatterns = globalReport.checks.find((item) => item.id === 'config.task-id-patterns');
  assert.equal(globalPatterns.status, 'warn');
  assert.ok(globalPatterns.details.limitations.some((message) => message.includes('nested repetition')));

  // The repository layer replaces the field outright when it declares it, so
  // a valid repository list clears the global layer's warning.
  write(join(repo, '.dale.json'), `${JSON.stringify({
    ...repositoryConfig,
    taskIdPatterns: { extra: ['\\bTEAM_\\d+\\b'] },
  })}\n`);
  const overridden = parseJsonOutput(run(process.execPath, [
    DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json',
  ]));
  assert.equal(overridden.checks.find((item) => item.id === 'config.task-id-patterns').status, 'pass');

  write(join(repo, '.dale.json'), `${JSON.stringify({
    ...repositoryConfig,
    taskIdPatterns: { extra: ['(a+)+'] },
  })}\n`);
  const repositoryPattern = run(process.execPath, [
    DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json',
  ]);
  const repositoryReport = parseJsonOutput(repositoryPattern);
  const patterns = repositoryReport.checks.find((item) => item.id === 'config.task-id-patterns');
  assert.equal(patterns.status, 'warn');
  assert.ok(patterns.details.limitations.some((message) => message.includes('nested repetition')));
});

test('doctor rejects Markdown paths that escape through a symlinked parent', (t) => {
  const scratch = tempDir('dale-doctor-markdown-parent-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  const outside = join(scratch, 'outside');
  mkdirSync(home);
  mkdirSync(outside);
  write(join(outside, 'TODO.md'), '- [ ] external\n');
  symlinkSync(outside, join(repo, 'planning'), 'dir');
  write(join(repo, '.dale.json'), `${JSON.stringify({
    tracker: { provider: 'markdown', markdown: { path: 'planning/TODO.md' } },
    startTaskMode: 'branch',
    standup: { timeZone: 'UTC' },
  })}\n`);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json']);
  assert.equal(result.status, 1);
  const report = parseJsonOutput(result);
  const pathCheck = report.checks.find((item) => item.id === 'provider.markdown.path');
  assert.equal(pathCheck.status, 'fail');
  assert.match(pathCheck.message, /escapes the repository through a symbolic-link ancestor/);
});

test('setup skill metadata covers forward prompts and generated UI metadata', () => {
  const skill = readFileSync(join(PROJECT_ROOT, 'skills', 'setup-dale', 'SKILL.md'), 'utf8');
  const ui = readFileSync(join(PROJECT_ROOT, 'skills', 'setup-dale', 'agents', 'openai.yaml'), 'utf8');
  assert.match(skill, /name: setup-dale/);
  assert.match(skill, /Install DALE/);
  assert.match(skill, /Configure this repository for GitHub Issues/);
  assert.match(skill, /Repair my installation/);
  assert.match(skill, /explicit approval immediately before every install/);
  assert.match(skill, /installation lifecycle changes, show the unchanged plan's complete file\/action inventory/);
  assert.match(skill, /configuration changes, show every target's complete before\/after JSON/);
  assert.match(skill, /cannot bootstrap itself/);
  assert.match(skill, /Install the plugin from a marketplace/);
  assert.match(skill, /Clone the repository/);
  assert.match(skill, /Install this setup skill independently/);
  assert.match(skill, /Google Calendar integration: `agenda`, `availability-only`, or `skip`/);
  assert.match(skill, /--calendar-mode <agenda\|availability>/);
  assert.match(skill, /--planning-working-hours <JSON>/);
  assert.match(skill, /ask which exact status names should suppress routine work-volume reminders/);
  assert.match(skill, /--clickup-nudge-suppress-statuses <JSON-array>/);
  assert.match(skill, /--clickup-status-aliases <JSON-object>/);
  assert.match(skill, /Map ClickUp statuses/);
  assert.match(skill, /never map a status the user did not confirm/i);
  assert.match(skill, /Require separate explicit approval immediately before starting Google Calendar OAuth/);
  assert.match(skill, /does not store OAuth credentials or guess working hours/);
  assert.match(ui, /display_name: "Setup DALE"/);
  assert.match(ui, /Use \$setup-dale/);
});

test('doctor accepts =-form option values (B-104)', (t) => {
  const scratch = tempDir('dale-doctor-eq-');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const home = join(scratch, 'home');
  mkdirSync(home);

  const spaceForm = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json']);
  const equalsForm = run(process.execPath, [DOCTOR, `--repo=${repo}`, `--user-home=${home}`, '--offline', '--json']);
  assert.equal(equalsForm.status, spaceForm.status, equalsForm.stderr);
  assert.doesNotMatch(String(equalsForm.stderr), /unknown argument/);
  const equalsChecks = parseJsonOutput(equalsForm).checks;
  const spaceChecks = parseJsonOutput(spaceForm).checks;
  assert.equal(Array.isArray(equalsChecks) && equalsChecks.length > 0, true, 'doctor must emit checks');
  assert.deepEqual(equalsChecks.map((check) => check.id), spaceChecks.map((check) => check.id));

  const emptyValue = run(process.execPath, [DOCTOR, '--repo=', '--offline', '--json']);
  assert.notEqual(emptyValue.status, 0);
  assert.match(String(emptyValue.stderr), /--repo requires a path/);
});

test('doctor checks declared tool floors with local version probes (issue #52)', (t) => {
  const scratch = tempDir('dale-doctor-floors-');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const home = join(scratch, 'home');
  const bin = join(scratch, 'bin');
  mkdirSync(home);
  mkdirSync(bin);
  // Fake git answers --version below the floor and delegates everything else
  // to the real binary so doctor's repository resolution still works.
  write(join(bin, 'git'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "git version 2.14.0"; exit 0; fi\nexec /usr/bin/git "$@"\n', 0o755);
  write(join(bin, 'gh'), '#!/bin/sh\necho "gh version 2.60.0 (2025-01-01)"\n', 0o755);
  write(join(bin, 'codex'), '#!/bin/sh\necho "codex-cli 0.100.0"\n', 0o755);

  const result = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json'], {
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
  const report = parseJsonOutput(result);
  const byId = new Map(report.checks.map((check) => [check.id, check]));
  assert.equal(byId.get('runtime.node').status, 'pass', 'suite runs on a floor-satisfying Node');
  assert.equal(byId.get('tooling.git').status, 'warn');
  assert.match(byId.get('tooling.git').message, /below the declared support floor 2\.15\.0/);
  assert.equal(byId.get('tooling.gh').status, 'warn');
  assert.match(byId.get('tooling.gh').message, /below the declared support floor 2\.94\.0/);
  assert.match(byId.get('tooling.gh').message, /sub-issues/);
  assert.equal(byId.get('tooling.codex').status, 'warn');
  assert.match(byId.get('tooling.codex').message, /below the declared support floor 0\.147\.0/);
  // Below-floor is advisory: floors declare capability boundaries, they do
  // not fail an otherwise healthy installation.
  assert.ok(report.checks.filter((check) => check.id.startsWith('tooling.')).every((check) => check.status !== 'fail'));
});

test('doctor reports a friendly failure when git is missing entirely', (t) => {
  const scratch = tempDir('dale-doctor-nogit-');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const home = join(scratch, 'home');
  const bin = join(scratch, 'bin');
  mkdirSync(home);
  mkdirSync(bin);

  const result = run(process.execPath, [DOCTOR, '--repo', scratch, '--user-home', home, '--offline', '--json'], {
    env: { PATH: bin },
  });
  assert.equal(result.status, 1, result.stderr);
  const report = parseJsonOutput(result);
  const byId = new Map(report.checks.map((check) => [check.id, check]));
  assert.equal(byId.get('tooling.git').status, 'fail');
  assert.match(byId.get('tooling.git').message, /Git is not installed/);
  assert.equal(report.repositoryRoot, null);
  assert.equal(report.ok, false);
  assert.ok(!report.checks.some((check) => check.id.startsWith('installation.')),
    'repo- and install-shaped checks are skipped without git');
});

test('doctor fails on live pre-0.4 hook wiring and warns on retired residue', (t) => {
  const scratch = tempDir('dale-doctor-residual-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(home);
  write(join(home, '.claude', 'settings.json'), JSON.stringify({
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "/old/dale/hooks/check-progress.js" --dale-hook' }] }] },
  }));
  write(join(home, '.task-work-helper', 'install-state.json'), '{}');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json']);
  assert.equal(result.status, 1);
  const report = parseJsonOutput(result);
  const byId = new Map(report.checks.map((check) => [check.id, check]));
  assert.equal(byId.get('installation.residual-hooks').status, 'fail');
  assert.match(byId.get('installation.residual-hooks').message, /run every hook twice/);
  assert.match(byId.get('installation.residual-hooks').repair, /legacy-installer-final/);
  assert.equal(byId.get('installation.residual-identities').status, 'warn');
});

test('doctor never claims "not installed" while the ownership ledger is invalid', (t) => {
  const scratch = tempDir('dale-doctor-badledger-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(home);
  write(join(home, '.dale', 'install-state.json'), `${JSON.stringify({
    version: 1, repoDir: resolve(PROJECT_ROOT), mode: 'legacy', native: null, legacyScopes: [home],
  })}\n`, 0o600);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--offline', '--json']);
  assert.equal(result.status, 1);
  const report = parseJsonOutput(result);
  const byId = new Map(report.checks.map((check) => [check.id, check]));
  assert.equal(byId.get('installation.ledger').status, 'fail');
  assert.match(byId.get('installation.ledger').message, /legacy-installer-final/);
  assert.equal(byId.get('installation.health').status, 'fail');
  assert.doesNotMatch(byId.get('installation.health').message, /not installed/);
});

test('doctor passes a healthy native installation with responsive host CLIs, read-only', (t) => {
  const scratch = tempDir('dale-doctor-healthy-');
  const home = join(scratch, 'home');
  const bin = join(scratch, 'bin');
  const repo = initRepo(scratch);
  mkdirSync(home);
  mkdirSync(bin);
  mustRun(process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'install-mode.mjs'), 'native', '--user-home', home, '--skip-host-commands',
  ]);
  write(join(repo, '.dale.json'), `${JSON.stringify({
    tracker: { provider: 'markdown', markdown: { path: 'TODO.md' } },
    startTaskMode: 'branch', standup: { timeZone: 'UTC' },
  })}\n`);
  write(join(repo, 'TODO.md'), '- [ ] Fixture\n');
  const state = JSON.parse(readFileSync(join(home, '.dale', 'install-state.json'), 'utf8'));
  writeExecutable(bin, 'codex', `printf '%s\\n' '${JSON.stringify({ installed: [{ pluginId: `dale@${'personal'}` }] })}'`);
  writeExecutable(bin, 'claude', `if [ "$3" = "marketplace" ] || [ "$2" = "marketplace" ]; then\n  printf '%s\\n' '${JSON.stringify([{ name: 'ivanviragine-dale' }])}'\nelse\n  printf '%s\\n' '${JSON.stringify([{ id: 'dale@ivanviragine-dale', scope: 'user' }])}'\nfi`);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const before = snapshotTree(home);
  const result = run(process.execPath, [DOCTOR, '--repo', repo, '--user-home', home, '--json'], {
    env: { PATH: `${bin}:/usr/bin:/bin` },
  });
  const report = parseJsonOutput(result);
  const byId = new Map(report.checks.map((check) => [check.id, check]));
  assert.equal(byId.get('installation.health').status, 'pass', JSON.stringify(byId.get('installation.health')));
  assert.deepEqual(snapshotTree(home), before, 'doctor must not modify the installation');
  assert.equal(state.mode, 'native');
});

// #82 item 7: a plan hash is UNKEYED — anyone can recompute it — and the
// deterministic rebuild re-runs the planner on the plan's own inputs, so a
// hand-crafted plan whose inputs are internally consistent satisfies both
// checks. `provider: "bogus"` therefore fell through providerChanges' markdown
// `else` branch and wrote `tracker.provider: "bogus"` into a real config,
// while the rejection text claimed such plans were refused. apply now runs the
// same predicate set `plan` runs, against the plan's recorded inputs.
test('configuration apply rejects a hand-crafted plan whose inputs the planner would never accept', (t) => {
  const scratch = tempDir('dale-setup-config-bogus-provider-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(home);
  // A global Markdown path is what lets the bogus provider reach a write: the
  // markdown branch then makes no path/section change of its own, leaving only
  // the `tracker.provider` assignment.
  write(join(home, '.dale', 'config.json'), `${JSON.stringify({ tracker: { markdown: { path: 'TODO.md' } } })}\n`, 0o600);
  write(join(repo, 'TODO.md'), '- [ ] Fixture\n');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const plan = planConfig(['--provider', 'markdown', '--repo', repo, '--user-home', home]);
  assert.equal(plan.writes.length, 1, 'fixture must produce exactly the repository write');

  // Exactly what buildConfigPlan would emit for provider "bogus", key order
  // included, so the deterministic rebuild cannot be what rejects it.
  const crafted = JSON.parse(JSON.stringify(plan));
  crafted.provider = 'bogus';
  crafted.inputs.provider = 'bogus';
  for (const write of crafted.writes) {
    write.changes = { tracker: { provider: 'bogus', bogus: {} } };
    write.after = { ...write.after, tracker: { provider: 'bogus', bogus: {} } };
  }
  const { planHash, ...unsigned } = crafted;
  crafted.planHash = createHash('sha256').update(JSON.stringify(unsigned)).digest('hex');
  assert.notEqual(crafted.planHash, planHash);

  const result = applyConfig(crafted);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--provider must be clickup, github, or markdown/);
  assert.equal(existsSync(join(repo, '.dale.json')), false, 'no configuration may be written for a rejected plan');
});

// #82 item 7: the deterministic rebuild used to run BEFORE the first lock was
// taken, so a concurrent apply touching the other configuration file could
// land between the check and the lock meant to protect it. With the rebuild
// under the locks, a held lock stops apply before it reads anything — the
// failure is the lock timeout, not a staleness report derived from an unlocked
// read. applyInstallPlan already ordered it this way.
test('configuration apply acquires its locks before it reads the world', (t) => {
  const scratch = tempDir('dale-setup-config-lock-order-');
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(home);
  write(join(repo, 'TODO.md'), '- [ ] Fixture\n');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const plan = planConfig([
    '--provider', 'markdown', '--repo', repo, '--user-home', home, '--start-task-mode', 'worktree',
  ]);
  assert.equal(plan.writes.length, 2, 'fixture must plan both a repository and a global write');

  // A live lock on every target directory: an owner token whose PID is this
  // (running) process is never reclaimed as stale.
  const owner = `${process.pid}-${Date.now()}-lockorder`;
  for (const target of plan.writes) {
    const lock = join(dirname(target.path), '.dale-setup.lock');
    mkdirSync(lock, { recursive: true, mode: 0o700 });
    write(join(lock, 'owner'), owner, 0o600);
  }
  // …and a stale plan, which the pre-lock preflight used to report first.
  write(join(repo, '.dale.json'), `${JSON.stringify({ tracker: { provider: 'clickup' } })}\n`);

  const result = applyConfig(plan, { timeout: 30_000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /timed out waiting for setup lock/);
  assert.doesNotMatch(result.stderr, /changed after planning/,
    'nothing may be read before the locks are held');
  assert.equal(readFileSync(join(repo, '.dale.json'), 'utf8'), `${JSON.stringify({ tracker: { provider: 'clickup' } })}\n`);
});

test('doctor detects dangling retired residue symlinks and honors options.userHome for Codex sandbox posture', async (t) => {
  const scratch = tempDir('dale-doctor-residue-home-');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const home = join(scratch, 'home');
  const repo = initRepo(scratch);
  mkdirSync(join(home, 'plugins'), { recursive: true });
  mkdirSync(join(home, '.codex'), { recursive: true });
  // Dangling symlink at a retired residue path must still be flagged via lstatSync.
  symlinkSync(join(scratch, 'nonexistent-target'), join(home, 'plugins', 'task-work-helper'));
  // Place a Codex config inside options.userHome (not real $HOME) with sandbox_mode = "danger-full-access".
  write(join(home, '.codex', 'config.toml'), 'sandbox_mode = "danger-full-access"\n[sandbox_workspace_write]\nnetwork_access = false\n');
  write(join(repo, '.dale.json'), `${JSON.stringify({
    tracker: { provider: 'markdown', markdown: { path: 'TODO.md' } },
    startTaskMode: 'branch',
    standup: { timeZone: 'UTC' },
  })}\n`);
  write(join(repo, 'TODO.md'), '- [ ] Fixture\n');

  const prevCodexHome = process.env.CODEX_HOME;
  const prevSandbox = process.env.CODEX_SANDBOX;
  const prevNetDisabled = process.env.CODEX_SANDBOX_NETWORK_DISABLED;
  delete process.env.CODEX_HOME;
  process.env.CODEX_SANDBOX = 'seatbelt';
  delete process.env.CODEX_SANDBOX_NETWORK_DISABLED;
  t.after(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodexHome;
    if (prevSandbox === undefined) delete process.env.CODEX_SANDBOX; else process.env.CODEX_SANDBOX = prevSandbox;
    if (prevNetDisabled === undefined) delete process.env.CODEX_SANDBOX_NETWORK_DISABLED; else process.env.CODEX_SANDBOX_NETWORK_DISABLED = prevNetDisabled;
  });

  const report = await buildDoctorReport({ repo, userHome: home, offline: true });
  const residue = report.checks.find((item) => item.id === 'installation.residual-identities');
  assert.ok(residue, 'dangling retired residue symlink must produce installation.residual-identities');
  assert.ok(residue.details.paths.some((p) => p.endsWith('task-work-helper')));

  const sandbox = report.checks.find((item) => item.id === 'sandbox.codex-network');
  assert.ok(sandbox);
  assert.ok(
    sandbox.details?.limitations?.some((line) => (
      line.includes(join(home, '.codex', 'config.toml')) && line.includes('other than workspace-write')
    )),
    `expected codexNetworkPosture to read options.userHome config.toml, got: ${JSON.stringify(sandbox)}`,
  );
});
