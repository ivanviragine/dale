import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  PUBLIC_COMMANDS, PUBLIC_COMMAND_NAMES, dispatch, usage,
} from '../bin/dispatcher.mjs';
import { initRepo, tempDir } from './helpers.mjs';

const PROJECT_ROOT = join(import.meta.dirname, '..');
const CLI = join(PROJECT_ROOT, 'bin', 'dale.mjs');

function runNode(script, args = [], options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd || PROJECT_ROOT,
    env: { ...process.env, ...options.env },
    input: options.input,
    encoding: 'utf8',
    timeout: options.timeout || 20_000,
  });
}

function runCli(args = [], options = {}) {
  return runNode(CLI, args, options);
}

test('the frozen registry is the exact public terminal surface', () => {
  assert.equal(Object.isFrozen(PUBLIC_COMMANDS), true);
  assert.equal(Object.isFrozen(PUBLIC_COMMAND_NAMES), true);
  assert.deepEqual(PUBLIC_COMMANDS, {
    doctor: 'scripts/doctor.mjs',
    today: 'scripts/today.mjs',
    standup: 'scripts/standup.mjs',
    'day-plan': 'scripts/day-plan.mjs',
    'week-plan': 'scripts/week-plan.mjs',
    'work-status': 'scripts/work-status.mjs',
    calendar: 'scripts/calendar.mjs',
    activity: 'scripts/activity.mjs',
    ui: 'scripts/ui.mjs',
  });
  assert.deepEqual(PUBLIC_COMMAND_NAMES, Object.keys(PUBLIC_COMMANDS));
});

test('no arguments, help, and --help share one successful top-level usage', () => {
  const expected = `${usage()}\n`;
  for (const args of [[], ['help'], ['--help'], ['-h']]) {
    const result = runCli(args);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
    assert.equal(result.stdout, expected);
    assert.equal(result.stderr, '');
  }
});

test('--version is exactly the package version', () => {
  const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8'));
  for (const option of ['--version', '-V']) {
    const result = runCli([option]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${pkg.version}\n`);
    assert.equal(result.stderr, '');
  }
});

test('top-level syntax errors and internal commands fail with status 2', () => {
  const rejected = [
    ['--help', 'extra'], ['--version', 'extra'], ['help', 'today', 'extra'],
    ['unknown'], ['task-store'], ['calendar-context'], ['setup-config'],
    ['setup-install'], ['setup-sandbox'], ['install'], ['repair'], ['upgrade'],
    ['uninstall'], ['scripts/today.mjs'], ['../scripts/today.mjs'],
  ];
  for (const args of rejected) {
    const result = runCli(args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^dale: /);
    assert.match(result.stderr, /Usage:\n  dale <command>/);
  }
});

test('help command and direct --help use each canonical implementation', () => {
  for (const [command, relative] of Object.entries(PUBLIC_COMMANDS)) {
    const direct = runNode(join(PROJECT_ROOT, relative), ['--help']);
    const directThroughDale = runCli([command, '--help']);
    const helpThroughDale = runCli(['help', command]);
    assert.equal(direct.status, 0, `${command}: ${direct.stderr}`);
    assert.deepEqual(
      { status: directThroughDale.status, stdout: directThroughDale.stdout, stderr: directThroughDale.stderr },
      { status: direct.status, stdout: direct.stdout, stderr: direct.stderr },
      `${command}: direct --help parity`,
    );
    assert.deepEqual(
      { status: helpThroughDale.status, stdout: helpThroughDale.stdout, stderr: helpThroughDale.stderr },
      { status: direct.status, stdout: direct.stdout, stderr: direct.stderr },
      `${command}: help <command> parity`,
    );
  }
});

test('registry mappings select their exact package-owned scripts and preserve argv', async () => {
  for (const [command, relative] of Object.entries(PUBLIC_COMMANDS)) {
    const calls = [];
    const result = await dispatch([command, 'value with spaces', '', '--option-like'], {
      run(scriptPath, argv) {
        calls.push({ scriptPath, argv });
        return { exitCode: 17, signal: null };
      },
    });
    assert.deepEqual(result, { exitCode: 17, signal: null });
    assert.deepEqual(calls, [{
      scriptPath: join(PROJECT_ROOT, relative),
      argv: ['value with spaces', '', '--option-like'],
    }]);
  }
});

test('an invalid registered target is an explicit dispatcher failure', async () => {
  let stderr = '';
  const result = await dispatch(['broken'], {
    registry: Object.freeze({ broken: 'scripts/not-present.mjs' }),
    stdout: { write() {} },
    stderr: { write(value) { stderr += value; } },
  });
  assert.deepEqual(result, { exitCode: 2, signal: null });
  assert.match(stderr, /registered script for 'broken' is missing/);
});

test('a registered symlink cannot escape the package tree', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  mkdirSync(join(scratch, 'bin'));
  mkdirSync(join(scratch, 'scripts'));
  const outside = join(scratch, 'outside.mjs');
  writeFileSync(outside, 'process.exitCode = 99;\n');
  symlinkSync(outside, join(scratch, 'scripts', 'linked.mjs'));
  const entryUrl = pathToFileURL(join(scratch, 'bin', 'dispatcher.mjs')).href;
  let stderr = '';
  const result = await dispatch(['linked'], {
    entryUrl,
    registry: Object.freeze({ linked: 'scripts/linked.mjs' }),
    stdout: { write() {} },
    stderr: { write(value) { stderr += value; } },
  });
  assert.deepEqual(result, { exitCode: 2, signal: null });
  assert.match(stderr, /registered script for 'linked' is not a regular file/);
});

test('the executable finds its package root when invoked through a symlink', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const linked = join(scratch, 'dale');
  symlinkSync(CLI, linked);
  const result = spawnSync(linked, ['--version'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.equal(result.stdout, `${pkg.version}\n`);
});

function transportFixture(t) {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  mkdirSync(join(scratch, 'bin'), { recursive: true });
  mkdirSync(join(scratch, 'scripts'), { recursive: true });
  const dispatcherUrl = pathToFileURL(join(PROJECT_ROOT, 'bin', 'dispatcher.mjs')).href;
  const runner = join(scratch, 'bin', 'dale.mjs');
  writeFileSync(runner, `#!/usr/bin/env node
import { dispatch, mirrorChildSignal } from ${JSON.stringify(dispatcherUrl)};
const result = await dispatch(process.argv.slice(2), {
  entryUrl: import.meta.url,
  registry: Object.freeze({ transport: 'scripts/transport.mjs' }),
});
if (result.signal) mirrorChildSignal(result.signal);
else process.exitCode = result.exitCode;
`);
  chmodSync(runner, 0o755);
  writeFileSync(join(scratch, 'scripts', 'transport.mjs'), `
import { readFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const input = readFileSync(0, 'utf8');
await Promise.all([
  new Promise((resolve) => process.stdout.write(JSON.stringify({ argv, input, cwd: process.cwd(), marker: process.env.DALE_TRANSPORT_MARKER }) + '\\n', resolve)),
  new Promise((resolve) => process.stderr.write('transport-stderr\\n', resolve)),
]);
const exitArg = argv.find((value) => value.startsWith('--fixture-exit='));
const signalArg = argv.find((value) => value.startsWith('--fixture-signal='));
if (signalArg) process.kill(process.pid, signalArg.slice('--fixture-signal='.length));
else if (exitArg) process.exitCode = Number(exitArg.slice('--fixture-exit='.length));
`);
  return { scratch, runner };
}

test('dispatcher transport preserves argv, stdin, streams, environment, and caller CWD', (t) => {
  const { runner } = transportFixture(t);
  const cwd = tempDir();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const argv = ['space value', '"double"', "'single'", '$HOME; touch nope', '', '--option-like'];
  const result = runNode(runner, ['transport', ...argv], {
    cwd: realpathSync(cwd),
    env: { DALE_TRANSPORT_MARKER: 'kept' },
    input: 'stdin payload\n',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, 'transport-stderr\n');
  assert.deepEqual(JSON.parse(result.stdout), {
    argv,
    input: 'stdin payload\n',
    cwd: realpathSync(cwd),
    marker: 'kept',
  });
  assert.equal(existsSync(join(cwd, 'nope')), false);
});

test('dispatcher transport preserves normal nonzero exits and terminating signals', (t) => {
  const { runner } = transportFixture(t);
  const nonzero = runNode(runner, ['transport', '--fixture-exit=7'], { input: '' });
  assert.equal(nonzero.status, 7, nonzero.stderr);
  assert.equal(nonzero.signal, null);

  if (process.platform === 'win32') return;
  const signaled = runNode(runner, ['transport', '--fixture-signal=SIGTERM'], { input: '' });
  assert.equal(signaled.status, null, signaled.stderr);
  assert.equal(signaled.signal, 'SIGTERM');
});

test('delegated invalid and operational failures preserve canonical status and streams', (t) => {
  const invalidDirect = runNode(join(PROJECT_ROOT, PUBLIC_COMMANDS.today), ['--not-an-option']);
  const invalidDale = runCli(['today', '--not-an-option']);
  assert.equal(invalidDirect.status, 2);
  assert.deepEqual(
    { status: invalidDale.status, stdout: invalidDale.stdout, stderr: invalidDale.stderr },
    { status: invalidDirect.status, stdout: invalidDirect.stdout, stderr: invalidDirect.stderr },
  );

  const home = tempDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const options = { env: { HOME: home } };
  const operationalDirect = runNode(join(PROJECT_ROOT, PUBLIC_COMMANDS.calendar), ['status', '--verify', '--json'], options);
  const operationalDale = runCli(['calendar', 'status', '--verify', '--json'], options);
  assert.equal(operationalDirect.status, 1, operationalDirect.stderr);
  assert.deepEqual(
    { status: operationalDale.status, stdout: operationalDale.stdout, stderr: operationalDale.stderr },
    { status: operationalDirect.status, stdout: operationalDirect.stdout, stderr: operationalDirect.stderr },
  );
});

test('stdin-consuming activity observes the caller repository identically through dale', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const home = join(scratch, 'home');
  mkdirSync(home);
  const input = JSON.stringify({ ts: 1_700_000_000_000, note: 'transport parity' });
  const options = {
    cwd: repo,
    env: { HOME: home, DALE_ACTIVITY_DIR: join(scratch, 'activity') },
    input,
  };
  const direct = runNode(join(PROJECT_ROOT, PUBLIC_COMMANDS.activity), ['log', 'work-note', '--dry-run'], options);
  const throughDale = runCli(['activity', 'log', 'work-note', '--dry-run'], options);
  assert.equal(direct.status, 0, direct.stderr);
  assert.deepEqual(
    { status: throughDale.status, stdout: throughDale.stdout, stderr: throughDale.stderr },
    { status: direct.status, stdout: direct.stdout, stderr: direct.stderr },
  );
  assert.equal(JSON.parse(throughDale.stdout).event.repo, realpathSync(repo));
});
