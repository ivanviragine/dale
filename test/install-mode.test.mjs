import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

import { PROJECT_ROOT, mustRun, run, tempDir, write, writeExecutable } from './helpers.mjs';

const INSTALL_MODE = join(PROJECT_ROOT, 'scripts', 'install-mode.mjs');
const PLUGIN_NAME = 'dale';

function runMode(mode, home, extra = [], options = {}) {
  return mustRun(process.execPath, [
    INSTALL_MODE,
    mode,
    '--user-home',
    home,
    '--skip-host-commands',
    ...extra,
  ], options);
}

function assertLink(link, target = PROJECT_ROOT) {
  assert.equal(lstatSync(link).isSymbolicLink(), true, `${link} should be a symlink`);
  assert.equal(resolve(join(link, '..'), readlinkSync(link)), resolve(target));
}

function readLedger(home) {
  return JSON.parse(readFileSync(join(home, '.dale', 'install-state.json'), 'utf8'));
}

test('native install links plugins, registers the Codex marketplace, and records ownership', (t) => {
  const scratch = tempDir('dale-native-install-');
  const home = join(scratch, 'home');
  mkdirSync(home);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  runMode('native', home);
  assertLink(join(home, 'plugins', PLUGIN_NAME));
  assertLink(join(home, '.cursor', 'plugins', 'local', PLUGIN_NAME));
  const marketplace = JSON.parse(readFileSync(join(home, '.agents', 'plugins', 'marketplace.json'), 'utf8'));
  const entry = marketplace.plugins.find((item) => item?.name === PLUGIN_NAME);
  assert.deepEqual(entry, {
    name: PLUGIN_NAME,
    source: { source: 'local', path: `./plugins/${PLUGIN_NAME}` },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    category: 'Productivity',
  });
  const ledger = readLedger(home);
  assert.equal(ledger.mode, 'native');
  assert.equal(ledger.repoDir, resolve(PROJECT_ROOT));
  assert.equal(ledger.native.claudeMarketplace, 'ivanviragine-dale');
  assert.equal(ledger.native.codexMarketplace, 'personal');

  // Idempotent re-run: identical content writes are skipped, so no backup
  // churn appears for an unchanged marketplace.
  runMode('native', home);
  assert.equal(existsSync(join(home, '.agents', 'plugins', 'marketplace.json.bak')), false);
});

test('uninstall removes only owned links, the owned marketplace entry, and ownership', (t) => {
  const scratch = tempDir('dale-native-uninstall-');
  const home = join(scratch, 'home');
  mkdirSync(home);
  write(join(home, '.agents', 'plugins', 'marketplace.json'), `${JSON.stringify({
    name: 'personal',
    interface: { displayName: 'Personal' },
    plugins: [{ name: 'unrelated', source: { source: 'local', path: './plugins/unrelated' } }],
  }, null, 2)}\n`, 0o600);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  runMode('native', home);
  runMode('uninstall', home);
  assert.equal(existsSync(join(home, 'plugins', PLUGIN_NAME)), false);
  assert.equal(existsSync(join(home, '.cursor', 'plugins', 'local', PLUGIN_NAME)), false);
  const marketplace = JSON.parse(readFileSync(join(home, '.agents', 'plugins', 'marketplace.json'), 'utf8'));
  assert.deepEqual(marketplace.plugins.map((item) => item.name), ['unrelated']);
  const ledger = readLedger(home);
  assert.equal(ledger.mode, null);
  assert.equal(ledger.native, null);
  // The uninstall write kept a backup of the pre-uninstall marketplace.
  assert.match(readFileSync(join(home, '.agents', 'plugins', 'marketplace.json.bak'), 'utf8'), /"dale"/);
});

test('native install refuses a non-owned existing plugin link', (t) => {
  const scratch = tempDir('dale-native-collision-');
  const home = join(scratch, 'home');
  const foreign = join(scratch, 'foreign');
  mkdirSync(home);
  mkdirSync(foreign);
  mkdirSync(join(home, 'plugins'), { recursive: true });
  symlinkSync(foreign, join(home, 'plugins', PLUGIN_NAME), 'dir');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = run(process.execPath, [
    INSTALL_MODE, 'native', '--user-home', home, '--skip-host-commands',
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not an owned DALE symlink/);
  assert.equal(resolve(join(home, 'plugins'), readlinkSync(join(home, 'plugins', PLUGIN_NAME))), foreign);
  assert.equal(existsSync(join(home, '.dale', 'install-state.json')), false);
});

test('a recorded legacy installation is rejected with the tagged-checkout pointer', (t) => {
  const scratch = tempDir('dale-legacy-ledger-');
  const home = join(scratch, 'home');
  mkdirSync(home);
  write(join(home, '.dale', 'install-state.json'), `${JSON.stringify({
    version: 1,
    repoDir: resolve(PROJECT_ROOT),
    mode: 'legacy',
    native: null,
    legacyScopes: [home],
  }, null, 2)}\n`, 0o600);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = run(process.execPath, [
    INSTALL_MODE, 'native', '--user-home', home, '--skip-host-commands',
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /legacy installations are no longer supported; uninstall with the legacy-installer-final tagged checkout first/);
});

test('empty legacy remnant fields from 0.3 native ledgers stay valid', (t) => {
  const scratch = tempDir('dale-remnant-ledger-');
  const home = join(scratch, 'home');
  mkdirSync(home);
  write(join(home, '.dale', 'install-state.json'), `${JSON.stringify({
    version: 1,
    repoDir: resolve(PROJECT_ROOT),
    mode: 'native',
    native: { codexMarketplace: 'personal', claudeMarketplace: 'ivanviragine-dale' },
    legacyScopes: [],
    legacyGitignorePatterns: {},
    legacyGitignoreRestoreHashes: {},
    legacyGitignoreCreatedFiles: {},
  }, null, 2)}\n`, 0o600);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  runMode('native', home);
  const ledger = readLedger(home);
  assert.equal(ledger.mode, 'native');
  assert.equal(Object.hasOwn(ledger, 'legacyScopes'), false, 'rewritten ledgers drop the dead remnant fields');
});

test('native installer refuses a symlinked JSON backup destination', (t) => {
  const scratch = tempDir('dale-installer-backup-');
  const home = join(scratch, 'home');
  const marketplace = join(home, '.agents', 'plugins', 'marketplace.json');
  const outside = join(scratch, 'outside.json');
  mkdirSync(home);
  write(marketplace, `${JSON.stringify({ name: 'personal', plugins: [] })}\n`, 0o600);
  write(outside, 'do not overwrite\n');
  symlinkSync(outside, `${marketplace}.bak`);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = run(process.execPath, [
    INSTALL_MODE, 'native', '--user-home', home, '--skip-host-commands',
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must be absent or a regular non-symlink file/);
  assert.equal(readFileSync(outside, 'utf8'), 'do not overwrite\n');
  assert.equal(existsSync(join(home, 'plugins', PLUGIN_NAME)), false);
  assert.equal(existsSync(join(home, '.cursor', 'plugins', 'local', PLUGIN_NAME)), false);
  assert.equal(existsSync(join(home, '.dale', 'install-state.json')), false);
});

test('native installer rejects managed paths with escaping symlink ancestors', (t) => {
  const scratch = tempDir('dale-installer-escape-');
  const home = join(scratch, 'home');
  const outside = join(scratch, 'outside');
  mkdirSync(home);
  mkdirSync(outside);
  symlinkSync(outside, join(home, '.agents'), 'dir');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = run(process.execPath, [
    INSTALL_MODE, 'native', '--user-home', home, '--skip-host-commands',
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /escapes declared root.*symbolic-link ancestor/);
  assert.deepEqual(existsSync(join(outside, 'plugins', 'marketplace.json')), false);
  assert.equal(existsSync(join(home, 'plugins', PLUGIN_NAME)), false);
  assert.equal(existsSync(join(home, '.dale', 'install-state.json')), false);
});

test('native mode invokes supported Codex and Claude plugin commands', (t) => {
  const home = tempDir('dale-home-');
  const bin = join(home, 'bin');
  const log = join(home, 'commands.log');
  mkdirSync(bin, { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));

  writeExecutable(bin, 'codex', `printf '%s\\n' "$*" >> "$PLUGIN_COMMAND_LOG"`);
  writeExecutable(bin, 'claude', `
if [ "$*" = "plugin marketplace list --json" ] || [ "$*" = "plugin list --json" ]; then
  printf '[]\\n'
else
  printf '%s\\n' "$*" >> "$PLUGIN_COMMAND_LOG"
fi`);

  mustRun(process.execPath, [INSTALL_MODE, 'native', '--user-home', home], {
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      PLUGIN_COMMAND_LOG: log,
    },
  });
  const commands = readFileSync(log, 'utf8');
  assert.match(commands, /plugin add dale@personal --json/);
  assert.ok(commands.includes(`plugin marketplace add ${resolve(PROJECT_ROOT)} --scope user`));
  assert.match(commands, /plugin install dale@ivanviragine-dale --scope user/);
});

test('the installer writer preserves mode, backs up, skips identical, and refuses symlinked targets', async (t) => {
  const { writeInstallerJson } = await import('../scripts/install-spec.mjs');
  const scratch = tempDir('dale-writer-');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const file = join(scratch, 'owned.json');

  assert.equal(writeInstallerJson(file, { a: 1 }), true);
  assert.equal(existsSync(`${file}.bak`), false, 'a new file has nothing to back up');
  assert.equal(lstatSync(file).mode & 0o777, 0o600);

  assert.equal(writeInstallerJson(file, { a: 1 }), false, 'identical content is skipped');
  assert.equal(existsSync(`${file}.bak`), false);

  const { chmodSync } = await import('node:fs');
  chmodSync(file, 0o640);
  assert.equal(writeInstallerJson(file, { a: 2 }), true);
  assert.equal(lstatSync(file).mode & 0o777, 0o640, 'existing mode is preserved');
  assert.match(readFileSync(`${file}.bak`, 'utf8'), /"a": 1/, 'the backup holds the previous content');

  const outside = join(scratch, 'outside.json');
  write(outside, 'keep\n');
  const linked = join(scratch, 'linked.json');
  symlinkSync(outside, linked);
  assert.throws(() => writeInstallerJson(linked, { a: 3 }), /must be absent or a regular non-symlink file/);
  assert.equal(readFileSync(outside, 'utf8'), 'keep\n');
});

test('a native ledger carrying non-empty legacy remnants is rejected, not tolerated', async () => {
  const { installStateProblem } = await import('../scripts/install-state.mjs');
  const base = {
    version: 1,
    repoDir: resolve(PROJECT_ROOT),
    mode: 'native',
    native: { codexMarketplace: 'personal', claudeMarketplace: 'ivanviragine-dale' },
  };
  assert.equal(installStateProblem(base), null);
  assert.match(String(installStateProblem({ ...base, legacyScopes: ['/somewhere'] })), /legacy installations are no longer supported/);
  assert.match(String(installStateProblem({ ...base, legacyScopes: {} })), /legacyScopes must be an empty remnant array/);
  assert.match(String(installStateProblem({ ...base, legacyGitignorePatterns: [] })), /legacyGitignorePatterns must be an empty remnant object/);
});

// #82 item 7: uninstall wrote the ownership ledger unconditionally, so
// uninstalling on a machine that never had DALE CREATED
// ~/.dale/install-state.json and then reported success — an uninstall that
// adds a file.
test('uninstall on a machine that never had DALE removes nothing and creates nothing', (t) => {
  const scratch = tempDir('dale-uninstall-clean-machine-');
  const home = join(scratch, 'home');
  mkdirSync(home);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const result = runMode('uninstall', home);
  assert.match(result.stdout, /No owned native installation was found; nothing was changed\./);
  assert.equal(existsSync(join(home, '.dale')), false, 'uninstall must not create the ledger directory');
  assert.equal(existsSync(join(home, '.agents')), false);
  assert.equal(existsSync(join(home, 'plugins')), false);
  assert.equal(existsSync(join(home, '.cursor')), false);
});

// The ledger is still cleared when one actually exists, even if this run had
// nothing left to remove — that is the repair path, not a no-op.
test('uninstall still clears an existing ledger when the owned paths are already gone', (t) => {
  const scratch = tempDir('dale-uninstall-existing-ledger-');
  const home = join(scratch, 'home');
  mkdirSync(home);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  runMode('native', home);
  rmSync(join(home, 'plugins', PLUGIN_NAME));
  rmSync(join(home, '.cursor', 'plugins', 'local', PLUGIN_NAME));
  rmSync(join(home, '.agents'), { recursive: true, force: true });

  runMode('uninstall', home);
  const ledger = readLedger(home);
  assert.equal(ledger.mode, null);
  assert.equal(ledger.native, null);
});
