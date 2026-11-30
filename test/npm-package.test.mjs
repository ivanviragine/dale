import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  LEGACY_NPM_PACKAGE_NAME, NPM_PACKAGE_NAME, PLUGIN_NAME, nativeLinkPaths, packageLooksOwned,
} from '../scripts/install-spec.mjs';
import { NPM_MANAGED_NATIVE_INSTALL_REFUSAL } from '../scripts/path-inspect.mjs';
import { initRepo, tempDir } from './helpers.mjs';

const PROJECT_ROOT = join(import.meta.dirname, '..');
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function readJson(file) {
  return JSON.parse(readFileSync(join(PROJECT_ROOT, file), 'utf8'));
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd || PROJECT_ROOT,
    env: { ...process.env, ...options.env },
    input: options.input,
    encoding: 'utf8',
    timeout: options.timeout || 60_000,
  });
}

function write(file, contents) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

function packageFixture(root, name, { skill = true, validJson = true } = {}) {
  mkdirSync(root, { recursive: true });
  write(join(root, 'package.json'), validJson ? `${JSON.stringify({ name })}\n` : '{');
  if (skill) write(join(root, 'SKILL.md'), '# Fixture\n');
  return root;
}

test('native installer ownership accepts scoped and legacy packages only with the plugin structure', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  assert.equal(packageLooksOwned(packageFixture(join(scratch, 'scoped'), NPM_PACKAGE_NAME)), true);
  assert.equal(packageLooksOwned(packageFixture(join(scratch, 'legacy'), LEGACY_NPM_PACKAGE_NAME)), true);
  assert.equal(packageLooksOwned(packageFixture(join(scratch, 'unrelated'), '@someone/dale')), false);
  assert.equal(packageLooksOwned(packageFixture(join(scratch, 'missing-skill'), NPM_PACKAGE_NAME, { skill: false })), false);
  assert.equal(packageLooksOwned(packageFixture(join(scratch, 'malformed'), NPM_PACKAGE_NAME, { validJson: false })), false);
  write(join(scratch, 'plain-file'), 'not a directory');
  assert.equal(packageLooksOwned(join(scratch, 'plain-file')), false);
});

test('npm identity cannot rename the executable, plugins, marketplace selector, skills, or host links', () => {
  const pkg = readJson('package.json');
  const codex = readJson('.codex-plugin/plugin.json');
  const claude = readJson('.claude-plugin/plugin.json');
  const cursor = readJson('.cursor-plugin/plugin.json');
  const marketplace = readJson('.claude-plugin/marketplace.json');
  assert.equal(pkg.name, NPM_PACKAGE_NAME);
  assert.equal(pkg.license, 'MIT');
  assert.equal(Object.hasOwn(pkg, 'private'), false);
  assert.equal(readFileSync(join(PROJECT_ROOT, 'LICENSE'), 'utf8').startsWith('MIT License\n'), true);
  assert.deepEqual(pkg.bin, { dale: 'bin/dale.mjs' });
  assert.equal(PLUGIN_NAME, 'dale');
  for (const manifest of [codex, claude, cursor]) {
    assert.equal(manifest.name, PLUGIN_NAME);
    assert.equal(manifest.version, pkg.version);
    assert.equal(manifest.skills, './skills/');
  }
  assert.deepEqual(marketplace.plugins.map((entry) => entry.name), [PLUGIN_NAME]);
  assert.ok(nativeLinkPaths('/tmp/example-home').every((path) => path.split(sep).at(-1) === PLUGIN_NAME));
  assert.deepEqual(
    readdirSync(join(PROJECT_ROOT, 'skills'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(),
    ['dale', 'dale-next-task', 'dale-standup', 'dale-today', 'setup-dale'].sort(),
  );
  for (const lifecycle of ['preinstall', 'install', 'postinstall', 'prepublish', 'prepare']) {
    assert.equal(Object.hasOwn(pkg.scripts, lifecycle), false, `unexpected lifecycle script: ${lifecycle}`);
  }
});

function filesBelow(root, relativeRoot) {
  const absolute = join(root, relativeRoot);
  return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const child = join(relativeRoot, entry.name);
    return entry.isDirectory() ? filesBelow(root, child) : [child];
  });
}

function expectedPackageFiles() {
  const directories = [
    'bin', 'scripts', 'hooks', 'skills', 'docs', 'references', 'ui',
    '.codex-plugin', '.claude-plugin', '.cursor-plugin',
  ];
  const roots = ['.dale.example.json', 'README.md', 'SKILL.md', 'install.sh', 'package.json', 'LICENSE'];
  return [...directories.flatMap((directory) => filesBelow(PROJECT_ROOT, directory)), ...roots]
    .filter((file) => file !== 'scripts/.npmignore' && file !== 'scripts/check-syntax.mjs')
    .filter((file) => existsSync(join(PROJECT_ROOT, file)))
    .sort();
}

function relativeImports(source) {
  const imports = [];
  const patterns = [
    /\b(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g,
    /\brequire\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) imports.push(match[1].split(/[?#]/, 1)[0]);
  }
  return imports;
}

function snapshotTree(root) {
  if (!existsSync(root)) return [];
  return filesBelow(dirname(root), root.split(sep).at(-1)).map((file) => {
    const absolute = join(dirname(root), file);
    const stat = lstatSync(absolute);
    return {
      file: relative(root, absolute),
      mode: stat.mode & 0o777,
      type: stat.isSymbolicLink() ? 'link' : 'file',
      contents: stat.isSymbolicLink() ? readlinkSync(absolute) : readFileSync(absolute).toString('base64'),
    };
  }).sort((a, b) => a.file.localeCompare(b.file));
}

function ephemeralNativeFixture(home, packageRoot) {
  const [codexLink, cursorLink] = nativeLinkPaths(home);
  mkdirSync(home, { recursive: true });
  mkdirSync(dirname(codexLink), { recursive: true });
  mkdirSync(dirname(cursorLink), { recursive: true });
  symlinkSync(packageRoot, codexLink, 'dir');
  symlinkSync(packageRoot, cursorLink, 'dir');
  write(join(home, '.agents', 'plugins', 'marketplace.json'), `${JSON.stringify({
    name: 'personal',
    interface: { displayName: 'Personal' },
    plugins: [{
      name: 'dale',
      source: { source: 'local', path: './plugins/dale' },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    }],
  }, null, 2)}\n`);
  write(join(home, '.dale', 'install-state.json'), `${JSON.stringify({
    version: 1,
    repoDir: resolve(packageRoot),
    mode: 'native',
    native: {
      codexMarketplace: 'personal',
      claudeMarketplace: 'ivanviragine-dale',
      installedAt: '2026-01-01T00:00:00.000Z',
    },
  }, null, 2)}\n`);
}

test('the packed and installed npm artifact is complete, executable, hermetic, and side-effect free', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const packDestination = join(scratch, 'pack');
  const packCache = join(scratch, 'pack-cache');
  mkdirSync(packDestination);
  mkdirSync(packCache);
  const packed = run(NPM, [
    'pack', '--json', '--pack-destination', packDestination, '--cache', packCache,
  ], { timeout: 120_000 });
  assert.equal(packed.status, 0, packed.stderr);
  const [artifact] = JSON.parse(packed.stdout);
  assert.equal(artifact.name, NPM_PACKAGE_NAME);
  assert.deepEqual(artifact.files.map((entry) => entry.path).sort(), expectedPackageFiles());
  const bin = artifact.files.find((entry) => entry.path === 'bin/dale.mjs');
  assert.ok(bin, 'bin/dale.mjs must be packed');
  assert.notEqual(bin.mode & 0o111, 0, 'bin/dale.mjs must be executable');

  const packedPaths = new Set(artifact.files.map((entry) => entry.path));
  const excludedPrefixes = ['test/', '.github/', '.wade/', '.agents/', '.claude/', '.codex/', '.cursor/'];
  assert.ok([...packedPaths].every((file) => excludedPrefixes.every((prefix) => !file.startsWith(prefix))));
  for (const excluded of ['AGENTS.md', 'CLAUDE.md', 'PLAN.md', '.gitignore', 'scripts/check-syntax.mjs']) {
    assert.equal(packedPaths.has(excluded), false, `${excluded} is checkout-only`);
  }

  for (const file of packedPaths) {
    if (!/\.(?:js|mjs)$/.test(file)) continue;
    const source = readFileSync(join(PROJECT_ROOT, file), 'utf8');
    for (const imported of relativeImports(source)) {
      const target = relative(PROJECT_ROOT, resolve(PROJECT_ROOT, dirname(file), imported));
      const candidates = [target, `${target}.js`, `${target}.mjs`, `${target}.json`, join(target, 'index.js')];
      assert.equal(candidates.some((candidate) => packedPaths.has(candidate)), true, `${file} imports omitted runtime ${target}`);
    }
  }
  for (const descriptor of ['hooks/hooks.json', 'hooks/claude.json', 'hooks/cursor.json']) {
    const serialized = readFileSync(join(PROJECT_ROOT, descriptor), 'utf8');
    for (const match of serialized.matchAll(/\/hooks\/([a-z-]+\.js)/g)) {
      assert.equal(packedPaths.has(`hooks/${match[1]}`), true, `${descriptor} references omitted hook ${match[1]}`);
    }
  }

  const tarball = join(packDestination, artifact.filename);
  const prefix = join(scratch, 'prefix');
  const installCache = join(scratch, 'install-cache');
  const home = join(scratch, 'home');
  const xdgConfig = join(scratch, 'xdg-config');
  const xdgCache = join(scratch, 'xdg-cache');
  const npmUserConfig = join(scratch, 'npmrc');
  mkdirSync(home);
  write(join(home, '.agents', 'plugins', 'marketplace.json'), '{"sentinel":"agents"}\n');
  write(join(home, '.claude', 'settings.json'), '{"sentinel":"claude"}\n');
  write(join(home, '.codex', 'config.toml'), 'sentinel = "codex"\n');
  write(join(home, '.cursor', 'plugins', 'local', 'sentinel.txt'), 'cursor\n');
  write(join(home, '.dale', 'config.json'), '{"sentinel":"dale"}\n');
  // gh --version initializes this installation identifier on first use; seed
  // it so the doctor smoke test can distinguish DALE mutations from gh's own.
  write(join(home, '.local', 'state', 'gh', 'device-id'), '00000000-0000-4000-8000-000000000000');
  const homeBefore = snapshotTree(home);
  const isolatedEnv = {
    HOME: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
    npm_config_userconfig: npmUserConfig,
  };
  const installed = run(NPM, [
    'install', '--prefix', prefix, tarball, '--offline', '--no-audit', '--no-fund', '--cache', installCache,
  ], { env: isolatedEnv, timeout: 120_000 });
  assert.equal(installed.status, 0, installed.stderr);

  const pkg = readJson('package.json');
  const localPackageRoot = join(prefix, 'node_modules', ...pkg.name.split('/'));
  const globalPrefix = join(scratch, 'global-prefix');
  const globalInstalled = run(NPM, [
    'install', '--global', '--prefix', globalPrefix, tarball, '--offline', '--no-audit', '--no-fund',
    '--cache', join(scratch, 'global-cache'),
  ], { env: isolatedEnv, timeout: 120_000 });
  assert.equal(globalInstalled.status, 0, globalInstalled.stderr);
  const globalPackageRoot = process.platform === 'win32'
    ? join(globalPrefix, 'node_modules', ...pkg.name.split('/'))
    : join(globalPrefix, 'lib', 'node_modules', ...pkg.name.split('/'));
  const npxPrefix = join(scratch, '_npx', 'fixture-id');
  const npxInstalled = run(NPM, [
    'install', '--prefix', npxPrefix, tarball, '--offline', '--no-audit', '--no-fund',
    '--cache', join(scratch, 'npx-cache'),
  ], { env: isolatedEnv, timeout: 120_000 });
  assert.equal(npxInstalled.status, 0, npxInstalled.stderr);
  const npxPackageRoot = join(npxPrefix, 'node_modules', ...pkg.name.split('/'));
  const firstAlias = join(scratch, 'first-package-alias');
  const durableLookingAlias = join(scratch, 'durable-looking-package');
  symlinkSync(localPackageRoot, firstAlias, 'dir');
  symlinkSync(firstAlias, durableLookingAlias, 'dir');

  const similarParent = join(scratch, 'my-node_modules-cache');
  mkdirSync(similarParent);
  const extracted = run('tar', ['-xzf', tarball, '-C', similarParent]);
  assert.equal(extracted.status, 0, extracted.stderr);
  const durablePackageRoot = join(similarParent, 'package');
  const durableHome = join(scratch, 'durable-home');
  mkdirSync(durableHome);
  const durablePlan = run(process.execPath, [
    join(durablePackageRoot, 'scripts', 'setup-install.mjs'), 'plan', '--operation', 'install',
    '--user-home', durableHome, '--skip-host-commands',
  ]);
  assert.equal(durablePlan.status, 0, durablePlan.stderr);
  const durableApply = run(process.execPath, [
    join(durablePackageRoot, 'scripts', 'setup-install.mjs'), 'apply',
  ], { input: durablePlan.stdout });
  assert.equal(durableApply.status, 0, durableApply.stderr);
  assert.equal(JSON.parse(readFileSync(join(durableHome, '.dale', 'install-state.json'), 'utf8')).mode, 'native');
  const durableUninstall = run(process.execPath, [
    join(durablePackageRoot, 'scripts', 'install-mode.mjs'), 'uninstall',
    '--user-home', durableHome, '--skip-host-commands',
  ]);
  assert.equal(durableUninstall.status, 0, durableUninstall.stderr);
  assert.ok(nativeLinkPaths(durableHome).every((file) => !existsSync(file)));

  for (const [layout, packageRoot] of [
    ['project-local', localPackageRoot],
    ['global', globalPackageRoot],
    ['npx-like', npxPackageRoot],
    ['two-hop alias', durableLookingAlias],
  ]) {
    const beforeRefusal = snapshotTree(home);
    const planner = run(process.execPath, [
      join(packageRoot, 'scripts', 'setup-install.mjs'), 'plan', '--operation', 'install',
      '--user-home', home, '--skip-host-commands',
    ], { env: isolatedEnv });
    assert.equal(planner.status, 1, `${layout}: ${planner.stderr}`);
    assert.match(planner.stderr, new RegExp(NPM_MANAGED_NATIVE_INSTALL_REFUSAL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    const leaf = run(process.execPath, [
      join(packageRoot, 'scripts', 'install-mode.mjs'), 'native',
      '--user-home', home, '--skip-host-commands',
    ], { env: isolatedEnv });
    assert.equal(leaf.status, 1, `${layout}: ${leaf.stderr}`);
    assert.match(leaf.stderr, /npm installs are terminal-only/);

    const bootstrap = run('bash', [join(packageRoot, 'install.sh'), '--mode', 'native'], { env: isolatedEnv });
    assert.equal(bootstrap.status, 1, `${layout}: ${bootstrap.stdout}\n${bootstrap.stderr}`);
    assert.match(`${bootstrap.stdout}\n${bootstrap.stderr}`, /npm installs are terminal-only/);
    assert.deepEqual(snapshotTree(home), beforeRefusal, `${layout} refusal must not mutate host state`);
  }

  const shim = process.platform === 'win32'
    ? join(prefix, 'node_modules', '.bin', 'dale.cmd')
    : join(prefix, 'node_modules', '.bin', 'dale');
  const help = run(shim, ['--help'], { env: isolatedEnv });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /\n  activity\n/);
  const version = run(shim, ['--version'], { env: isolatedEnv });
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout, `${pkg.version}\n`);
  const delegated = run(shim, ['today', '--help'], { env: isolatedEnv });
  assert.equal(delegated.status, 0, delegated.stderr);
  assert.match(delegated.stdout, /^Usage: today\.mjs/);
  const unknown = run(shim, ['task-store'], { env: isolatedEnv });
  assert.equal(unknown.status, 2);

  const repositoryContainer = join(scratch, 'repository');
  mkdirSync(repositoryContainer);
  const repository = initRepo(repositoryContainer);
  const activity = run(shim, ['activity', 'log', 'work-note', '--dry-run', '--tool', 'npm-smoke'], {
    cwd: repository,
    env: { ...isolatedEnv, DALE_ACTIVITY_DIR: join(scratch, 'activity') },
    input: JSON.stringify({ ts: 1_700_000_000_000, note: 'installed transport' }),
  });
  assert.equal(activity.status, 0, activity.stderr);
  assert.equal(JSON.parse(activity.stdout).event.repo, realpathSync(repository));

  const doctor = run(shim, ['doctor', '--offline', '--json'], {
    cwd: repository,
    env: isolatedEnv,
    timeout: 30_000,
  });
  assert.ok([0, 1].includes(doctor.status), doctor.stderr);
  const diagnosis = JSON.parse(doctor.stdout);
  assert.equal(diagnosis.repositoryRoot, realpathSync(repository));
  assert.equal(diagnosis.pluginRoot, realpathSync(join(prefix, 'node_modules', '@ivanviragine', 'dale')));
  assert.match(
    diagnosis.checks.find((check) => check.id === 'installation.ledger').repair,
    /npm-managed and terminal-only/,
  );
  assert.match(
    diagnosis.checks.find((check) => check.id === 'installation.health').repair,
    /durable source checkout or a supported marketplace installation/,
  );
  assert.deepEqual(
    diagnosis.checks.find((check) => check.id === 'package.files'),
    {
      id: 'package.files',
      category: 'package',
      status: 'pass',
      message: 'CLI, plugin runtime, manifests, hooks, and bundled skills are present.',
    },
  );
  assert.deepEqual(snapshotTree(home), homeBefore, 'install/read-only dispatch must not mutate host or DALE state');

  const plannedCleanupHome = join(scratch, 'planned-cleanup-home');
  ephemeralNativeFixture(plannedCleanupHome, localPackageRoot);
  const beforeEphemeralDoctor = snapshotTree(plannedCleanupHome);
  const ephemeralDoctor = run(process.execPath, [
    join(localPackageRoot, 'scripts', 'doctor.mjs'), '--repo', repository,
    '--user-home', plannedCleanupHome, '--offline', '--json',
  ], { env: isolatedEnv });
  assert.equal(ephemeralDoctor.status, 1, ephemeralDoctor.stderr);
  const ephemeralReport = JSON.parse(ephemeralDoctor.stdout);
  const durability = ephemeralReport.checks.find((check) => check.id === 'installation.root-durability');
  assert.equal(durability.status, 'fail');
  assert.match(durability.repair, /Run the owned uninstall while the recorded package still exists/);
  assert.equal(ephemeralReport.checks.find((check) => check.id === 'installation.health').status, 'fail');
  assert.deepEqual(snapshotTree(plannedCleanupHome), beforeEphemeralDoctor, 'ephemeral doctor must be read-only');

  const uninstallPlan = run(process.execPath, [
    join(localPackageRoot, 'scripts', 'setup-install.mjs'), 'plan', '--operation', 'uninstall',
    '--user-home', plannedCleanupHome, '--skip-host-commands',
  ], { env: isolatedEnv });
  assert.equal(uninstallPlan.status, 0, uninstallPlan.stderr);
  const plannedUninstall = run(process.execPath, [
    join(localPackageRoot, 'scripts', 'setup-install.mjs'), 'apply',
  ], { env: isolatedEnv, input: uninstallPlan.stdout });
  assert.equal(plannedUninstall.status, 0, plannedUninstall.stderr);
  assert.ok(nativeLinkPaths(plannedCleanupHome).every((file) => !existsSync(file)));
  assert.equal(JSON.parse(readFileSync(join(plannedCleanupHome, '.dale', 'install-state.json'), 'utf8')).mode, null);

  const directCleanupHome = join(scratch, 'direct-cleanup-home');
  ephemeralNativeFixture(directCleanupHome, localPackageRoot);
  const directUninstall = run(process.execPath, [
    join(localPackageRoot, 'scripts', 'install-mode.mjs'), 'uninstall',
    '--user-home', directCleanupHome, '--skip-host-commands',
  ], { env: isolatedEnv });
  assert.equal(directUninstall.status, 0, directUninstall.stderr);
  assert.ok(nativeLinkPaths(directCleanupHome).every((file) => !existsSync(file)));

  const removedPrefix = join(scratch, '_npx', 'removed-id');
  const removedInstalled = run(NPM, [
    'install', '--prefix', removedPrefix, tarball, '--offline', '--no-audit', '--no-fund',
    '--cache', join(scratch, 'removed-cache'),
  ], { env: isolatedEnv, timeout: 120_000 });
  assert.equal(removedInstalled.status, 0, removedInstalled.stderr);
  const removedPackageRoot = join(removedPrefix, 'node_modules', ...pkg.name.split('/'));
  const removedHome = join(scratch, 'removed-package-home');
  ephemeralNativeFixture(removedHome, removedPackageRoot);
  rmSync(removedPackageRoot, { recursive: true, force: true });
  const danglingDoctor = run(process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'doctor.mjs'), '--repo', repository,
    '--user-home', removedHome, '--offline', '--json',
  ], { env: isolatedEnv });
  assert.equal(danglingDoctor.status, 1, danglingDoctor.stderr);
  const danglingReport = JSON.parse(danglingDoctor.stdout);
  const danglingDurability = danglingReport.checks.find((check) => check.id === 'installation.root-durability');
  assert.equal(danglingDurability.status, 'fail');
  assert.match(danglingDurability.message, /root is unavailable/);
  assert.match(danglingDurability.repair, /Inspect and clean only the ledger-recorded owned state/);
  const danglingHealth = danglingReport.checks.find((check) => check.id === 'installation.health');
  assert.match(danglingHealth.message, /dangling or partial/);
  assert.deepEqual(danglingHealth.details.paths.sort(), nativeLinkPaths(removedHome).sort());
  assert.ok(nativeLinkPaths(removedHome).every((file) => lstatSync(file).isSymbolicLink()));

  // An unrelated replacement at the recorded path is not an available DALE
  // package, and a collision at a managed host path is not owned cleanup state.
  mkdirSync(removedPackageRoot, { recursive: true });
  write(join(removedPackageRoot, 'package.json'), '{"name":"unrelated"}\n');
  const [collisionPath] = nativeLinkPaths(removedHome);
  rmSync(collisionPath);
  mkdirSync(collisionPath);
  const replacedDoctor = run(process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'doctor.mjs'), '--repo', repository,
    '--user-home', removedHome, '--offline', '--json',
  ], { env: isolatedEnv });
  assert.equal(replacedDoctor.status, 1, replacedDoctor.stderr);
  const replacedReport = JSON.parse(replacedDoctor.stdout);
  const replacedDurability = replacedReport.checks.find((check) => check.id === 'installation.root-durability');
  assert.match(replacedDurability.message, /no longer contains the recorded DALE package/);
  assert.doesNotMatch(replacedDurability.repair, /Run the owned uninstall/);
  assert.ok(!replacedDurability.details.paths.includes(collisionPath));
  const replacedHealth = replacedReport.checks.find((check) => check.id === 'installation.health');
  assert.ok(replacedHealth.details.paths.includes(collisionPath));

  const unclassifiableHome = join(scratch, 'unclassifiable-root-home');
  ephemeralNativeFixture(unclassifiableHome, localPackageRoot);
  const danglingRecordedRoot = join(scratch, 'dangling-recorded-root');
  symlinkSync(join(scratch, 'missing-recorded-root-target'), danglingRecordedRoot, 'dir');
  const unclassifiableLedgerFile = join(unclassifiableHome, '.dale', 'install-state.json');
  const unclassifiableLedger = JSON.parse(readFileSync(unclassifiableLedgerFile, 'utf8'));
  unclassifiableLedger.repoDir = danglingRecordedRoot;
  write(unclassifiableLedgerFile, `${JSON.stringify(unclassifiableLedger, null, 2)}\n`);
  const unclassifiableDoctor = run(process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'doctor.mjs'), '--repo', repository,
    '--user-home', unclassifiableHome, '--offline', '--json',
  ], { env: isolatedEnv });
  assert.equal(unclassifiableDoctor.status, 1, unclassifiableDoctor.stderr);
  const unclassifiableReport = JSON.parse(unclassifiableDoctor.stdout);
  const unclassifiableDurability = unclassifiableReport.checks.find((check) => check.id === 'installation.root-durability');
  assert.equal(unclassifiableDurability.status, 'fail');
  assert.match(unclassifiableDurability.message, /could not be resolved physically/);
  const unclassifiableHealth = unclassifiableReport.checks.find((check) => check.id === 'installation.health');
  assert.doesNotMatch(unclassifiableHealth.repair, /Plan a native repair/);
});
