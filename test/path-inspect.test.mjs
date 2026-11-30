import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

import {
  inspectContainedPath, inspectNpmManagedRoot, inspectRepositoryFilePath, npmManagedNativeInstallRefusal,
} from '../scripts/path-inspect.mjs';
import { findExecutable } from '../scripts/exec-probe.mjs';
import { tempDir } from './helpers.mjs';

test('npm-managed roots require an exact physical node_modules component', (t) => {
  const scratch = tempDir('dale-root-durability-');
  const durable = join(scratch, 'my-node_modules-cache', 'dale');
  const npmManaged = join(scratch, 'cache', 'node_modules', '@ivanviragine', 'dale');
  mkdirSync(durable, { recursive: true });
  mkdirSync(npmManaged, { recursive: true });
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const durableResult = inspectNpmManagedRoot(durable);
  assert.equal(durableResult.ok, true);
  assert.equal(durableResult.npmManaged, false);
  assert.deepEqual(Object.keys(durableResult.identity).sort(), ['device', 'inode']);

  const managedResult = inspectNpmManagedRoot(npmManaged);
  assert.equal(managedResult.ok, true);
  assert.equal(managedResult.npmManaged, true);
  assert.equal(managedResult.physicalPath, realpathSync(npmManaged));
});

test('npm-managed classification follows multiple symlink hops and preserves refusal evidence', (t) => {
  const scratch = tempDir('dale-root-alias-');
  const npmManaged = join(scratch, 'physical', 'node_modules', 'dale');
  const first = join(scratch, 'first');
  const visible = join(scratch, 'visible-durable-root');
  mkdirSync(npmManaged, { recursive: true });
  symlinkSync(npmManaged, first, 'dir');
  symlinkSync(first, visible, 'dir');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const aliased = inspectNpmManagedRoot(visible);
  assert.equal(aliased.ok, true);
  assert.equal(aliased.npmManaged, true);
  assert.equal(aliased.physicalPath, realpathSync(npmManaged));
  assert.notEqual(aliased.identity, null);
  const refusal = npmManagedNativeInstallRefusal(aliased);
  assert.match(refusal, new RegExp(resolve(visible).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(refusal, new RegExp(realpathSync(npmManaged).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const dangling = join(scratch, 'dangling');
  symlinkSync(join(scratch, 'missing-target'), dangling, 'dir');
  assert.deepEqual(inspectNpmManagedRoot(dangling), {
    ok: false,
    path: resolve(dangling),
    problem: 'has an unreadable existing ancestor',
  });
});

test('contained path inspection allows ..-prefixed filenames inside root and findExecutable skips directories', (t) => {
  const scratch = tempDir('dale-path-dotdot-');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'repo');
  mkdirSync(root, { recursive: true });
  const dotdotFile = join(root, '..notes.md');
  writeFileSync(dotdotFile, '# Notes\n');

  assert.equal(inspectContainedPath(root, dotdotFile).ok, true);
  assert.equal(inspectRepositoryFilePath(root, '..notes.md').ok, true);
  assert.equal(inspectContainedPath(root, join(root, '..', 'outside.md')).ok, false);
  assert.equal(inspectRepositoryFilePath(root, '../outside.md').ok, false);

  // A directory on PATH with the same name as a command must be skipped in favor of a real executable file.
  const firstBin = join(scratch, 'bin-dir-trap');
  const secondBin = join(scratch, 'bin-real');
  mkdirSync(join(firstBin, 'fake-tool'), { recursive: true });
  mkdirSync(secondBin, { recursive: true });
  const realTool = join(secondBin, 'fake-tool');
  writeFileSync(realTool, '#!/bin/sh\nexit 0\n');
  chmodSync(realTool, 0o755);
  assert.equal(findExecutable('fake-tool', `${firstBin}${delimiter}${secondBin}`), realTool);
  assert.equal(findExecutable('fake-tool', firstBin), null);
});
