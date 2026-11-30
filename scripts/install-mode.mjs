#!/usr/bin/env node

// Applies DALE's installation ownership model. Native plugin installation is
// the sole mode: Codex uses its personal local marketplace, Claude Code uses
// this repository as a local marketplace, and Cursor uses its documented
// ~/.cursor/plugins/local development-plugin symlink. Uninstall removes only
// paths and registrations this project owns.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCliOptions } from './cli-args.mjs';

import {
  CLAUDE_MARKETPLACE,
  defaultInstallState,
  installStatePath,
  installStateProblem,
} from './install-state.mjs';
import {
  inspectContainedPath,
  inspectNpmManagedRoot,
  npmManagedNativeInstallRefusal,
} from './path-inspect.mjs';
import { findExecutable } from './exec-probe.mjs';
import {
  CODEX_DEFAULT_MARKETPLACE,
  PLUGIN_NAME,
  assertBackupDestination,
  codexMarketplaceFile,
  codexPluginEntryOwned,
  defaultCodexMarketplace,
  expectedCodexPluginEntry,
  nativeLinkPaths,
  writeInstallerJson,
} from './install-spec.mjs';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The mode stays positional and first; everything after it goes through the
// shared tokenizer, which also removes this file's copy of `valueAfter` (the
// installer trio had three).
function parseArgs(argv) {
  const [mode, ...rest] = argv;
  const { options } = parseCliOptions(rest, {
    '--user-home': { key: 'userHome', kind: 'value', missingMessage: '--user-home requires a path' },
    '--skip-host-commands': { key: 'skipHostCommands' },
  }, { unknownMessage: (argument) => `unknown argument: ${argument}` });
  const out = {
    mode,
    userHome: options.userHome === undefined ? os.homedir() : path.resolve(options.userHome),
    skipHostCommands: options.skipHostCommands === true,
  };
  if (!['native', 'uninstall'].includes(out.mode)) {
    throw new Error('usage: install-mode.mjs <native|uninstall> [--user-home PATH] [--skip-host-commands]');
  }
  return out;
}

function readJsonObject(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file} has invalid JSON; leaving it untouched: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} must contain a JSON object; leaving it untouched`);
  }
  return parsed;
}

function assertManagedPath(root, file) {
  const inspected = inspectContainedPath(root, file, { followFinal: false });
  if (!inspected.ok) throw new Error(`${path.resolve(file)} ${inspected.problem}; leaving it untouched`);
}

function linkTarget(link) {
  try {
    if (!fs.lstatSync(link).isSymbolicLink()) return null;
    const raw = fs.readlinkSync(link);
    return path.resolve(path.dirname(link), raw);
  } catch {
    return undefined;
  }
}

function assertLinkAvailable(link, ownedTargets) {
  const target = linkTarget(link);
  if (target === undefined) return;
  if (target !== null && ownedTargets.has(target)) return;
  throw new Error(`${link} already exists and is not an owned DALE symlink; leaving it untouched`);
}

function ensureLink(link, target, ownedTargets) {
  const existing = linkTarget(link);
  if (existing === target) return false;
  assertLinkAvailable(link, ownedTargets);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  if (existing !== undefined) fs.unlinkSync(link);
  fs.symlinkSync(target, link, 'dir');
  console.log(`  linked ${link} -> ${target}`);
  return true;
}

function removeOwnedLink(link, ownedTargets) {
  const existing = linkTarget(link);
  if (existing !== null && existing !== undefined && ownedTargets.has(existing)) {
    fs.unlinkSync(link);
    console.log(`  removed owned link ${link}`);
    return true;
  }
  return false;
}

function run(command, args, { capture = false, optional = false } = {}) {
  const bin = findExecutable(command);
  if (!bin) {
    if (optional) {
      console.log(`  ${command} not found; skipped its native plugin registration`);
      return { ok: false, missing: true, stdout: '' };
    }
    throw new Error(`${command} is required but was not found on PATH`);
  }
  const result = spawnSync(bin, args, {
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    timeout: 60_000,
    killSignal: 'SIGTERM',
  });
  if (result.error || result.status !== 0) {
    const detail = capture ? String(result.stderr || result.stdout || result.error?.message || '').trim() : '';
    return { ok: false, missing: false, stdout: String(result.stdout || ''), detail, status: result.status };
  }
  return { ok: true, missing: false, stdout: String(result.stdout || '') };
}

function jsonCommand(command, args) {
  const result = run(command, args, { capture: true, optional: true });
  if (!result.ok) return { ...result, data: null };
  try {
    return { ...result, data: JSON.parse(result.stdout) };
  } catch (error) {
    return { ...result, ok: false, data: null, detail: `invalid JSON: ${error.message}` };
  }
}

function codexMarketplace(userHome, state, { remove = false, checkOnly = false } = {}) {
  const file = codexMarketplaceFile(userHome);
  if (remove && !fs.existsSync(file)) {
    return { file, name: state.native?.codexMarketplace || CODEX_DEFAULT_MARKETPLACE, removed: false };
  }
  assertBackupDestination(file);
  const marketplace = readJsonObject(file, defaultCodexMarketplace());
  if (typeof marketplace.name !== 'string' || !marketplace.name.trim()) {
    throw new Error(`${file} needs a non-empty marketplace name; leaving it untouched`);
  }
  if (!Array.isArray(marketplace.plugins)) {
    throw new Error(`${file} needs a plugins array; leaving it untouched`);
  }
  if (marketplace.interface == null) marketplace.interface = { displayName: 'Personal' };
  const indexes = marketplace.plugins
    .map((entry, index) => entry?.name === PLUGIN_NAME ? index : -1)
    .filter((index) => index !== -1);
  if (indexes.length > 1) {
    throw new Error(`${file} has duplicate ${PLUGIN_NAME} entries; leaving it untouched`);
  }
  const index = indexes[0] ?? -1;
  if (remove) {
    let removed = false;
    if (index !== -1 && codexPluginEntryOwned(marketplace.plugins[index])) {
      marketplace.plugins.splice(index, 1);
      removed = true;
      if (!checkOnly) {
        writeInstallerJson(file, marketplace);
        console.log(`  removed ${PLUGIN_NAME} from Codex marketplace ${marketplace.name}`);
      }
    }
    return { file, name: marketplace.name, removed };
  }
  if (index !== -1) {
    if (!codexPluginEntryOwned(marketplace.plugins[index])) {
      throw new Error(`${file} already has a non-owned ${PLUGIN_NAME} entry; leaving it untouched`);
    }
    marketplace.plugins[index] = { ...marketplace.plugins[index], ...expectedCodexPluginEntry() };
  } else {
    marketplace.plugins.push(expectedCodexPluginEntry());
  }
  if (!checkOnly) {
    writeInstallerJson(file, marketplace);
    console.log(`  Codex marketplace ready: ${file}`);
  }
  return { file, name: marketplace.name };
}

function installNativeHosts(marketplaceName, skipHostCommands, state) {
  const failures = [];
  if (skipHostCommands) {
    console.log('  host CLI registration skipped by request');
    return failures;
  }

  if (findExecutable('codex')) {
    const result = run('codex', ['plugin', 'add', `${PLUGIN_NAME}@${marketplaceName}`, '--json']);
    if (!result.ok) failures.push('Codex plugin registration failed');
  } else {
    console.log('  codex not found; skipped Codex plugin registration');
  }

  if (findExecutable('claude')) {
    const marketplaces = jsonCommand('claude', ['plugin', 'marketplace', 'list', '--json']);
    if (!marketplaces.ok || !Array.isArray(marketplaces.data)) {
      failures.push(`Claude marketplace discovery failed${marketplaces.detail ? `: ${marketplaces.detail}` : ''}`);
    } else {
      const known = marketplaces.data.some((entry) => entry?.name === CLAUDE_MARKETPLACE);
      let marketplaceResult;
      if (known) {
        if (!state.native || state.native.claudeMarketplace !== CLAUDE_MARKETPLACE) {
          failures.push(`Claude marketplace name ${CLAUDE_MARKETPLACE} already exists but is not recorded as owned`);
          marketplaceResult = { ok: false };
        } else {
          marketplaceResult = run('claude', ['plugin', 'marketplace', 'update', CLAUDE_MARKETPLACE]);
        }
      } else {
        marketplaceResult = run('claude', ['plugin', 'marketplace', 'add', REPO_DIR, '--scope', 'user']);
      }

      if (!marketplaceResult.ok) {
        if (!failures.some((message) => message.startsWith('Claude marketplace name'))) failures.push('Claude marketplace registration failed');
      } else {
        const plugins = jsonCommand('claude', ['plugin', 'list', '--json']);
        if (!plugins.ok || !Array.isArray(plugins.data)) {
          failures.push(`Claude plugin discovery failed${plugins.detail ? `: ${plugins.detail}` : ''}`);
        } else {
          const selector = `${PLUGIN_NAME}@${CLAUDE_MARKETPLACE}`;
          const installed = plugins.data.some((entry) => entry?.id === selector && entry?.scope === 'user');
          const result = installed
            ? run('claude', ['plugin', 'update', selector, '--scope', 'user'])
            : run('claude', ['plugin', 'install', selector, '--scope', 'user']);
          if (!result.ok) failures.push(`Claude plugin ${installed ? 'update' : 'installation'} failed`);
        }
      }
    }
  } else {
    console.log('  claude not found; skipped Claude Code plugin registration');
  }

  return failures;
}

function preflightNativeHosts(skipHostCommands, state) {
  if (skipHostCommands || !findExecutable('claude')) return;
  const marketplaces = jsonCommand('claude', ['plugin', 'marketplace', 'list', '--json']);
  if (!marketplaces.ok || !Array.isArray(marketplaces.data)) {
    throw new Error(`Claude marketplace discovery failed${marketplaces.detail ? `: ${marketplaces.detail}` : ''}`);
  }
  const known = marketplaces.data.some((entry) => entry?.name === CLAUDE_MARKETPLACE);
  if (known && state.native?.claudeMarketplace !== CLAUDE_MARKETPLACE) {
    throw new Error(`Claude marketplace name ${CLAUDE_MARKETPLACE} already exists but is not recorded as owned`);
  }
}

function removeNativeHosts(state, skipHostCommands) {
  const failures = [];
  if (skipHostCommands) return failures;

  const codexMarketplaceName = state.native?.codexMarketplace;
  if (codexMarketplaceName && findExecutable('codex')) {
    const installed = jsonCommand('codex', ['plugin', 'list', '--json']);
    const entries = Array.isArray(installed.data?.installed) ? installed.data.installed : [];
    if (!installed.ok || !Array.isArray(installed.data?.installed)) {
      failures.push(`Codex plugin discovery failed${installed.detail ? `: ${installed.detail}` : ''}`);
    } else if (entries.some((entry) => entry?.pluginId === `${PLUGIN_NAME}@${codexMarketplaceName}`)) {
      const result = run('codex', ['plugin', 'remove', `${PLUGIN_NAME}@${codexMarketplaceName}`, '--json']);
      if (!result.ok) failures.push('Codex plugin removal failed');
    }
  }

  if (state.native?.claudeMarketplace && findExecutable('claude')) {
    const selector = `${PLUGIN_NAME}@${state.native.claudeMarketplace}`;
    const plugins = jsonCommand('claude', ['plugin', 'list', '--json']);
    const marketplaces = jsonCommand('claude', ['plugin', 'marketplace', 'list', '--json']);
    let pluginCleanupOk = true;
    if (!plugins.ok || !Array.isArray(plugins.data)) {
      failures.push(`Claude plugin discovery failed${plugins.detail ? `: ${plugins.detail}` : ''}`);
      pluginCleanupOk = false;
    } else if (plugins.data.some((entry) => entry?.id === selector && entry?.scope === 'user')) {
      const result = run('claude', ['plugin', 'uninstall', selector, '--scope', 'user', '--keep-data']);
      if (!result.ok) {
        failures.push('Claude plugin removal failed');
        pluginCleanupOk = false;
      }
    }
    if (!marketplaces.ok || !Array.isArray(marketplaces.data)) {
      failures.push(`Claude marketplace discovery failed${marketplaces.detail ? `: ${marketplaces.detail}` : ''}`);
    } else if (pluginCleanupOk && marketplaces.data.some((entry) => entry?.name === state.native.claudeMarketplace)) {
      const result = run('claude', ['plugin', 'marketplace', 'remove', state.native.claudeMarketplace, '--scope', 'user']);
      if (!result.ok) failures.push('Claude marketplace removal failed');
    }
  }
  return failures;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  // Keep uninstall available from a still-present npm package: it is the only
  // safe way to remove artifacts recorded before this durability invariant.
  // Native creation refuses before reading or preflighting any mutable host
  // state, and this leaf performs its own check even when a planner was used.
  if (args.mode === 'native') {
    const root = inspectNpmManagedRoot(REPO_DIR);
    if (!root.ok) throw new Error(`${REPO_DIR} ${root.problem}; native installation was not changed`);
    if (root.npmManaged) throw new Error(npmManagedNativeInstallRefusal(root));
  }
  const stateFile = installStatePath(args.userHome);
  assertManagedPath(args.userHome, stateFile);
  const storedState = readJsonObject(stateFile, null);
  const state = storedState === null ? defaultInstallState(REPO_DIR) : storedState;
  const stateProblem = installStateProblem(state);
  if (stateProblem) throw new Error(`${stateFile} has an unsupported install-state schema (${stateProblem}); leaving it untouched`);
  assertBackupDestination(stateFile);

  const [codexLink, cursorLink] = nativeLinkPaths(args.userHome);
  const managedPaths = [stateFile, codexMarketplaceFile(args.userHome), codexLink, cursorLink];
  for (const file of managedPaths) assertManagedPath(args.userHome, file);

  // Ownership rests on the ledger's recorded checkout and this checkout; a
  // link pointing anywhere else is never touched — a target's own
  // self-description (package name) is deliberately NOT adoption evidence
  // for the canonical link names. An unrecorded link aborts instead.
  const ownedTargets = new Set([REPO_DIR, state.repoDir].filter(Boolean).map((dir) => path.resolve(dir)));

  if (args.mode === 'native') {
    assertLinkAvailable(codexLink, ownedTargets);
    assertLinkAvailable(cursorLink, ownedTargets);
    codexMarketplace(args.userHome, state, { checkOnly: true });
    preflightNativeHosts(args.skipHostCommands, state);
    ensureLink(codexLink, REPO_DIR, ownedTargets);
    ensureLink(cursorLink, REPO_DIR, ownedTargets);
    const codex = codexMarketplace(args.userHome, state);
    // Keep the original installation time on re-install/repair: the ledger
    // write then becomes a no-op for an unchanged install (no .bak churn).
    const nextState = {
      ...defaultInstallState(REPO_DIR),
      mode: 'native',
      native: {
        codexMarketplace: codex.name,
        claudeMarketplace: CLAUDE_MARKETPLACE,
        installedAt: state.mode === 'native' && typeof state.native?.installedAt === 'string'
          ? state.native.installedAt
          : new Date().toISOString(),
      },
    };
    writeInstallerJson(stateFile, nextState);
    const failures = installNativeHosts(codex.name, args.skipHostCommands, nextState);
    console.log('Native mode configured. Restart Codex/Claude sessions and reload Cursor.');
    if (failures.length) throw new Error(failures.join('; '));
    return;
  }

  const codexPreflight = codexMarketplace(args.userHome, state, { remove: true, checkOnly: true });
  const failures = removeNativeHosts(state, args.skipHostCommands);
  if (failures.length) throw new Error(failures.join('; '));
  const codex = codexMarketplace(args.userHome, state, { remove: true });
  const removedLinks = [
    removeOwnedLink(codexLink, ownedTargets),
    removeOwnedLink(cursorLink, ownedTargets),
  ].some(Boolean);
  // Uninstalling on a machine that never had DALE must not CREATE the ledger
  // it exists to clear. With no stored ledger and nothing removed, the write
  // below would leave ~/.dale/install-state.json behind and then report
  // success — an uninstall that ADDS a file. (With no ledger there is also no
  // recorded native ownership, so removeNativeHosts above is a no-op too.)
  const removedAnything = codex.removed || removedLinks;
  if (storedState !== null || removedAnything) {
    writeInstallerJson(stateFile, { ...defaultInstallState(REPO_DIR), mode: null, native: null });
  }
  if (storedState === null && !removedAnything) {
    console.log('No owned native installation was found; nothing was changed.');
    return;
  }
  console.log(`Owned native installation removed (Codex marketplace ${codexPreflight.name}).`);
}

try {
  main();
} catch (error) {
  console.error(`  ! ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
