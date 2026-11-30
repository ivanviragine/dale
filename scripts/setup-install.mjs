#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCliOptions } from './cli-args.mjs';

import { inspectJsonObject, readSetupPlanFromStdin, sha256Text } from './setup-core.mjs';
import {
  inspectContainedPath,
  inspectNpmManagedRoot,
  npmManagedNativeInstallRefusal,
} from './path-inspect.mjs';
import { findExecutable } from './exec-probe.mjs';
import { isRecord } from './records.js';
import { CLAUDE_MARKETPLACE, installStatePath, installStateProblem } from './install-state.mjs';
import {
  CODEX_DEFAULT_MARKETPLACE, PLUGIN_NAME, codexMarketplaceFile, nativeLinkPaths,
} from './install-spec.mjs';
import { compact } from './text.mjs';

const require = createRequire(import.meta.url);
const { withDirectoryLock } = require('./directory-lock.js');

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL_MODE = path.join(PLUGIN_ROOT, 'scripts', 'install-mode.mjs');
const OPERATIONS = ['install', 'repair', 'upgrade', 'uninstall'];

function usage() {
  return [
    'usage:',
    '  setup-install.mjs plan --operation <install|repair|upgrade|uninstall> [options]',
    '  setup-install.mjs apply  # plan JSON on stdin',
    '',
    'options: --user-home PATH --skip-host-commands',
  ].join('\n');
}

function parsePlanArgs(argv) {
  const { options: parsed } = parseCliOptions(argv, {
    '--operation': { key: 'operation', kind: 'value', missingMessage: '--operation requires a value' },
    '--user-home': { key: 'userHome', kind: 'value', missingMessage: '--user-home requires a value' },
    '--skip-host-commands': { key: 'skipHostCommands' },
  }, { unknownMessage: (argument) => `unknown argument: ${argument}` });
  const options = {
    operation: parsed.operation ?? null,
    userHome: parsed.userHome ?? os.homedir(),
    skipHostCommands: parsed.skipHostCommands === true,
  };
  if (!OPERATIONS.includes(options.operation)) throw new Error('--operation is required and must name a supported workflow');
  // Native plugin installation is the sole mode; the only mode-shaped
  // question left is install-vs-uninstall.
  options.mode = options.operation === 'uninstall' ? 'uninstall' : 'native';
  options.userHome = path.resolve(options.userHome);
  if (!fs.existsSync(options.userHome) || !fs.statSync(options.userHome).isDirectory()) {
    throw new Error(`${options.userHome} is not an existing user home directory`);
  }
  return options;
}

function readState(userHome) {
  const file = installStatePath(userHome);
  const snapshot = inspectJsonObject(file);
  if (!snapshot.exists) return { file, snapshot, state: null };
  const state = snapshot.value;
  const problem = installStateProblem(state);
  if (problem) throw new Error(`${file} has an unsupported install-state schema (${problem}); leaving it untouched`);
  return { file, snapshot, state };
}

function marketplaceName(userHome) {
  const file = codexMarketplaceFile(userHome);
  const snapshot = inspectJsonObject(file);
  if (!snapshot.exists) return CODEX_DEFAULT_MARKETPLACE;
  const name = snapshot.value.name;
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error(`${file} needs a non-empty marketplace name; leaving it untouched`);
  }
  if (!Array.isArray(snapshot.value.plugins)) {
    throw new Error(`${file} needs a plugins array; leaving it untouched`);
  }
  return name;
}

function entry(file, action, kind, reason) {
  return { path: path.resolve(file), action, kind, reason };
}

function dedupeEntries(entries) {
  const seen = new Set();
  return entries.filter((item) => {
    const key = `${item.path}\0${item.action}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function snapshotPath(file) {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) return { kind: 'symlink', target: fs.readlinkSync(file) };
    if (stat.isFile()) return { kind: 'file', sha256: sha256Text(fs.readFileSync(file)), mode: stat.mode & 0o777 };
    if (stat.isDirectory()) return { kind: 'directory', mode: stat.mode & 0o777 };
    return { kind: 'other', mode: stat.mode & 0o777 };
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'absent' };
    throw error;
  }
}

function installationFiles(options, stateInfo) {
  const { userHome, mode } = options;
  const files = [entry(stateInfo.file, 'update', 'json', 'installation ownership ledger')];
  const currentNative = nativeLinkPaths(userHome);
  const marketplace = codexMarketplaceFile(userHome);

  if (mode === 'native') {
    currentNative.forEach((file) => files.push(entry(file, 'ensure', 'symlink', 'native plugin discovery')));
    files.push(entry(marketplace, 'merge-owned-entry', 'json', 'Codex personal marketplace registration'));
  } else {
    currentNative.forEach((file) => files.push(entry(file, 'remove-if-owned', 'symlink', 'uninstall removes native discovery links')));
    files.push(entry(marketplace, 'remove-owned-entry', 'json', 'uninstall removes native Codex registration'));
  }

  const containmentFor = (file) => {
    const inspected = inspectContainedPath(userHome, file, { followFinal: false });
    if (!inspected.ok) throw new Error(`${path.resolve(file)} ${inspected.problem}; leaving it untouched`);
    return {
      boundary: inspected.boundary,
      physicalBoundary: inspected.physicalBoundary,
      physicalPath: inspected.physicalPath,
      existingAncestor: inspected.existingAncestor,
      realAncestor: inspected.realAncestor,
    };
  };
  const inventory = dedupeEntries(files).map((item) => {
    const containment = containmentFor(item.path);
    const before = snapshotPath(item.path);
    if (item.kind === 'symlink' && !['absent', 'symlink'].includes(before.kind)) {
      throw new Error(`${item.path} is not a symlink and will not be overwritten`);
    }
    if (item.kind === 'json' && !['absent', 'file'].includes(before.kind)) {
      throw new Error(`${item.path} is not a regular file and will not be overwritten`);
    }
    return { ...item, containment, before };
  });
  const backups = inventory
    .filter((item) => item.kind === 'json' && item.before.kind === 'file' && item.action !== 'remove-if-owned')
    .map((item) => {
      const backup = entry(`${item.path}.bak`, 'replace-if-target-changes', 'backup', `backup for ${item.path}`);
      const before = snapshotPath(backup.path);
      if (!['absent', 'file'].includes(before.kind)) {
        throw new Error(`${backup.path} must be absent or a regular non-symlink backup file`);
      }
      return { ...backup, containment: containmentFor(backup.path), before };
    });
  return dedupeEntries([...inventory, ...backups]);
}

function hostRegistrations(options, state, codexMarketplace) {
  const enabled = !options.skipHostCommands;
  const codexAvailable = Boolean(findExecutable('codex'));
  const claudeAvailable = Boolean(findExecutable('claude'));
  const registrations = [];
  const addCodex = (registration, desired) => registrations.push({
    host: 'codex',
    registration,
    desired,
    cliAvailable: codexAvailable,
    willRun: enabled && codexAvailable,
  });
  const addClaudePlugin = (registration, desired) => registrations.push({
    host: 'claude-code',
    registration,
    desired,
    cliAvailable: claudeAvailable,
    willRun: enabled && claudeAvailable,
  });
  const addClaudeMarketplace = (marketplace, desired) => registrations.push({
    host: 'claude-code-marketplace',
    registration: marketplace,
    desired,
    cliAvailable: claudeAvailable,
    willRun: enabled && claudeAvailable,
  });

  if (options.mode === 'native') {
    addCodex(`${PLUGIN_NAME}@${codexMarketplace}`, 'present');
    addClaudeMarketplace(CLAUDE_MARKETPLACE, 'present');
    addClaudePlugin(`${PLUGIN_NAME}@${CLAUDE_MARKETPLACE}`, 'present');
  } else if (state?.native) {
    addCodex(`${PLUGIN_NAME}@${state.native.codexMarketplace}`, 'absent');
    addClaudePlugin(`${PLUGIN_NAME}@${state.native.claudeMarketplace}`, 'absent');
    addClaudeMarketplace(state.native.claudeMarketplace, 'absent');
  }

  // The Cursor link path comes from install-spec, never re-derived here: it is
  // the same path install-mode creates, and two spellings of it is how doctor
  // starts validating a link the installer never wrote.
  const [, cursorLink] = nativeLinkPaths(options.userHome);
  registrations.push({
    host: 'cursor',
    registration: cursorLink,
    desired: options.mode === 'native' ? 'present' : 'absent',
    cliAvailable: null,
    willRun: true,
  });
  return registrations;
}

function installModeArgs(options) {
  const args = [INSTALL_MODE, options.mode, '--user-home', options.userHome];
  if (options.skipHostCommands) args.push('--skip-host-commands');
  return args;
}

function pluginRootEvidence({ refuseNpmManaged = false } = {}) {
  const inspected = inspectNpmManagedRoot(PLUGIN_ROOT);
  if (!inspected.ok) throw new Error(`${PLUGIN_ROOT} ${inspected.problem}; installation was not changed`);
  if (refuseNpmManaged && inspected.npmManaged) {
    throw new Error(npmManagedNativeInstallRefusal(inspected));
  }
  if (!inspected.identity) throw new Error(`${PLUGIN_ROOT} has no stable filesystem identity; installation was not changed`);
  return {
    physicalPath: inspected.physicalPath,
    identity: inspected.identity,
    npmManaged: inspected.npmManaged,
  };
}

function buildInstallPlan(options) {
  const rootEvidence = pluginRootEvidence({ refuseNpmManaged: options.mode === 'native' });
  const stateInfo = readState(options.userHome);
  const codexMarketplace = marketplaceName(options.userHome);
  const args = installModeArgs(options);
  const plan = {
    // 3: binds approval to the plugin root's physical path and filesystem
    // identity. Earlier plans did not prove which checkout apply would run.
    schemaVersion: 3,
    operation: 'apply-installation',
    intent: options.operation,
    targetMode: options.mode,
    userHome: options.userHome,
    pluginRoot: PLUGIN_ROOT,
    pluginRootEvidence: rootEvidence,
    readOnly: true,
    inputs: {
      operation: options.operation,
      mode: options.mode,
      userHome: options.userHome,
      skipHostCommands: options.skipHostCommands,
    },
    ownershipLedger: {
      path: stateInfo.file,
      existed: stateInfo.snapshot.exists,
      sha256: stateInfo.snapshot.sha256,
    },
    files: installationFiles(options, stateInfo),
    hostRegistrations: hostRegistrations(options, stateInfo.state, codexMarketplace),
    commands: [{ executable: process.execPath, args }],
  };
  return { ...plan, planHash: sha256Text(JSON.stringify(plan)) };
}

function validatePlan(plan) {
  if (!isRecord(plan) || plan.schemaVersion !== 3 || plan.operation !== 'apply-installation') {
    throw new Error('unsupported installation plan');
  }
  const { planHash, ...unsigned } = plan;
  if (typeof planHash !== 'string' || sha256Text(JSON.stringify(unsigned)) !== planHash) {
    throw new Error('installation plan hash does not match its payload');
  }
  if (!OPERATIONS.includes(plan.intent) || !['native', 'uninstall'].includes(plan.targetMode)) {
    throw new Error('installation plan intent or mode is invalid');
  }
  if ((plan.intent === 'uninstall') !== (plan.targetMode === 'uninstall') || !isRecord(plan.inputs)) {
    throw new Error('installation plan intent and target mode do not match');
  }
  if (path.resolve(plan.pluginRoot) !== PLUGIN_ROOT) throw new Error('installation plan targets a different plugin checkout');
  if (!isRecord(plan.pluginRootEvidence)
    || typeof plan.pluginRootEvidence.physicalPath !== 'string'
    || typeof plan.pluginRootEvidence.npmManaged !== 'boolean'
    || !isRecord(plan.pluginRootEvidence.identity)
    || !Number.isInteger(plan.pluginRootEvidence.identity.device)
    || !Number.isInteger(plan.pluginRootEvidence.identity.inode)) {
    throw new Error('installation plan has invalid plugin root evidence');
  }
  const expected = [
    INSTALL_MODE,
    plan.targetMode,
    '--user-home',
    path.resolve(plan.userHome),
  ];
  const plannedArgs = plan.commands?.[0]?.args;
  if (plan.commands?.length !== 1
    || plan.commands[0].executable !== process.execPath
    || JSON.stringify(plannedArgs) !== JSON.stringify(expected)
      && JSON.stringify(plannedArgs) !== JSON.stringify([...expected, '--skip-host-commands'])) {
    throw new Error('installation plan command does not match its declared target');
  }
  return plan;
}

function verifyPluginRoot(plan) {
  const current = pluginRootEvidence({ refuseNpmManaged: plan.targetMode === 'native' });
  if (current.physicalPath !== plan.pluginRootEvidence.physicalPath
    || current.identity.device !== plan.pluginRootEvidence.identity.device
    || current.identity.inode !== plan.pluginRootEvidence.identity.inode
    || current.npmManaged !== plan.pluginRootEvidence.npmManaged) {
    throw new Error('installation plugin root changed after planning; run plan again');
  }
}

function verifyLedger(plan) {
  const current = inspectJsonObject(plan.ownershipLedger.path);
  if (current.exists !== plan.ownershipLedger.existed || current.sha256 !== plan.ownershipLedger.sha256) {
    throw new Error('installation ownership ledger changed after planning; run plan again');
  }
}

function verifyFileInventory(plan) {
  if (!Array.isArray(plan.files)) throw new Error('installation plan file inventory is invalid');
  for (const item of plan.files) {
    if (!isRecord(item) || typeof item.path !== 'string' || !isRecord(item.before)
      || !isRecord(item.containment)) {
      throw new Error('installation plan file inventory is invalid');
    }
    if (JSON.stringify(snapshotPath(item.path)) !== JSON.stringify(item.before)) {
      throw new Error(`${item.path} changed after planning; run plan again`);
    }
  }
}

function applyInstallPlan(input) {
  const plan = validatePlan(input);
  const lockPath = path.join(path.resolve(plan.userHome), '.dale-setup-install.lock');
  const locked = withDirectoryLock(lockPath, () => {
    verifyPluginRoot(plan);
    verifyLedger(plan);
    verifyFileInventory(plan);
    const expected = buildInstallPlan(plan.inputs);
    if (JSON.stringify(expected) !== JSON.stringify(plan)) {
      throw new Error('installation plan is stale or was not produced by the deterministic planner');
    }
    const command = plan.commands[0];
    const result = spawnSync(command.executable, command.args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (result.error || result.status !== 0) {
      const rawDetail = String(result.stderr || result.stdout || result.error?.message || '');
      const detail = compact(rawDetail, 1_000);
      throw new Error(`installation command failed${Number.isInteger(result.status) ? ` with status ${result.status}` : ''}${detail ? `: ${detail}` : ''}`);
    }
  });
  if (!locked.acquired) throw new Error(`timed out waiting for setup lock ${lockPath}`);
  return { ok: true, operation: plan.intent, targetMode: plan.targetMode, planHash: plan.planHash };
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  if (command === 'plan') {
    console.log(JSON.stringify(buildInstallPlan(parsePlanArgs(argv)), null, 2));
    return;
  }
  if (command === 'apply') {
    if (argv.length) throw new Error('apply accepts the plan only through stdin');
    const result = applyInstallPlan(await readSetupPlanFromStdin('an installation'));
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  throw new Error(usage());
}

try {
  await main();
} catch (error) {
  console.error(`  ! ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
