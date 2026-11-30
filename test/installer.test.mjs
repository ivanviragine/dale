import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { PROJECT_ROOT, mustRun, parseJsonOutput, run, tempDir, write } from './helpers.mjs';
import { TOOL_FLOORS, parseVersion } from '../scripts/tool-floors.mjs';

const INSTALL = join(PROJECT_ROOT, 'install.sh');

test('interactive installer uses Bash and leaves provider authentication to repository setup', () => {
  const source = readFileSync(INSTALL, 'utf8');
  assert.match(source.split('\n')[0], /^#!.*\bbash$/);
  assert.doesNotMatch(source, /cup init\s+--token/);
  assert.doesNotMatch(source, /^\s*cup init\s*$/m);
  assert.match(source, /Provider prerequisites are checked when a repository selects/);
  assert.match(source, /--mode native\|uninstall/);
  assert.doesNotMatch(source, /legacy/i);
  assert.match(source, /scripts\/install-mode\.mjs/);
  assert.equal(JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8')).engines.node, '>=22');
  assert.match(readFileSync(join(PROJECT_ROOT, 'README.md'), 'utf8'), /Requires Node\.js 22 or newer and Git/);
  assert.match(readFileSync(join(PROJECT_ROOT, 'docs', 'TESTING.md'), 'utf8'), /Requires Node\.js 22 or newer and Git/);
  mustRun('bash', ['-n', INSTALL]);
});

test('bootstrap rejects Node.js below the declared floor before installation mutation', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const home = join(scratch, 'home');
  const bin = join(scratch, 'bin');
  const backendMarker = join(scratch, 'backend-called');
  mkdirSync(home);
  mkdirSync(bin);
  write(join(bin, 'node'), [
    '#!/bin/sh',
    'if [ "$1" = "-p" ]; then printf "18\\n"; exit 0; fi',
    `printf called > '${backendMarker}'`,
    'exit 97',
    '',
  ].join('\n'), 0o755);

  const result = run('bash', [INSTALL, '--mode', 'native'], {
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    input: '',
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Node\.js 22 or newer is required; found major version 18/);
  assert.equal(existsSync(backendMarker), false, 'the Node installer backend must not run');
  assert.equal(existsSync(join(home, '.dale')), false);
  assert.equal(existsSync(join(home, '.codex')), false);
});

test('explicit uninstall is noninteractive', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  write(join(bin, 'node'), '#!/bin/sh\nif [ "$1" = "-p" ]; then printf "22\\n"; fi\nexit 0\n', 0o755);

  const result = mustRun('bash', [INSTALL, '--mode', 'uninstall'], {
    env: { HOME: scratch, PATH: `${bin}:/usr/bin:/bin` },
    input: '',
  });
  assert.doesNotMatch(result.stdout, /Choose \[/, 'explicit uninstall must not prompt');
  assert.match(result.stdout, /Removing the owned native installation/);
  assert.doesNotMatch(result.stdout, /invoke setup-dale/);
  assert.match(result.stdout, /no plugin commands remain available/);
});

test('every Node-floor gate agrees with the declared TOOL_FLOORS value', () => {
  const [major] = parseVersion(TOOL_FLOORS.node.floor);
  const packageJson = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.equal(packageJson.engines.node, `>=${major}`);
  const installer = readFileSync(join(PROJECT_ROOT, 'install.sh'), 'utf8');
  assert.match(installer, new RegExp(`-lt ${major}\\b`));
  assert.match(installer, new RegExp(`Node\\.js ${major} or newer`));
  assert.match(readFileSync(join(PROJECT_ROOT, 'README.md'), 'utf8'), new RegExp(`Node\\.js ${major} or newer`));
  const ci = readFileSync(join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ci, new RegExp(`node-version: '${major}\\.0'`), 'CI must pin one leg to the literal floor');
});

// #82 item 7: under `set -e`, `read` at EOF exits 1, which killed the script
// right after printing the menu. A non-interactive run must apply the
// advertised default instead of dying with no explanation.
test('a non-interactive run applies the advertised default instead of dying at EOF', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const home = join(scratch, 'home');
  const bin = join(scratch, 'bin');
  const backendArgs = join(scratch, 'backend-args');
  mkdirSync(home);
  mkdirSync(bin);
  write(join(bin, 'node'), [
    '#!/bin/sh',
    'if [ "$1" = "-p" ]; then printf "22\\n"; exit 0; fi',
    `printf '%s\\n' "$*" > '${backendArgs}'`,
    'exit 0',
    '',
  ].join('\n'), 0o755);

  const result = run('bash', [INSTALL], {
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    input: '',
  });
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stdout, /Choose \[1\/2, default 1\]/);
  assert.match(result.stdout, /Configuring native plugins in user scope/);
  assert.match(readFileSync(backendArgs, 'utf8'), /install-mode\.mjs native --user-home/);
});
