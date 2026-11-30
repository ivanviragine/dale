#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { parseCliOptions } from './cli-args.mjs';
import { isCliEntry } from './cli-entry.mjs';
import { TOOL_FLOORS, versionAtLeast } from './tool-floors.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defaultGlobalConfigPath, inspectJsonObject, resolveRepositoryRoot } from './setup-core.mjs';
import { inspectNpmManagedRoot, inspectRepositoryFilePath } from './path-inspect.mjs';
import { findExecutable, runQuiet } from './exec-probe.mjs';
import { classifyClickupAuth, classifyGithubAuth, needsPlainAuthFallback } from './provider-auth.mjs';
import { describeCodexNetworkPosture, readCodexConfig } from './codex-sandbox.mjs';
import { codexHome } from './session-evidence.mjs';
import { githubRepositoryFromOrigin } from './github-origin.js';
import { isRecord } from './records.js';
import { PROVIDERS } from './task-refs.js';
import { validTimeZone } from './timezone.mjs';
import { installStatePath, installStateProblem } from './install-state.mjs';
import {
  LEGACY_HOOK_MARKERS, LEGACY_HOOK_SETTINGS_FILES, PLUGIN_NAME, RETIRED_RESIDUE_PATHS,
  codexMarketplaceFile, codexPluginEntryOwned, nativeLinkPaths, packageLooksOwned,
} from './install-spec.mjs';
import { normalizeTemplate, validateStandupFormat } from './standup-core.mjs';
import { parseMarkdown } from './task-store/markdown.mjs';
import { compileExtraTaskIdPatterns } from './task-ids.mjs';
import { WORKFLOW_STATES, diagnoseStatusMapping } from './clickup-status-aliases.mjs';
import { loadCalendarPlanningConfig } from './calendar-config.mjs';
import { inspectGoogleCalendarOAuth } from './google-calendar-auth.mjs';
import { listGoogleCalendars, verifyGoogleCalendarModeAccess } from './google-calendar.mjs';
import configMerge from './config-merge.js';
import configValidation from './config-validation.js';
import trackerConfig from './tracker-config.js';

const { mergeConfigLayers } = configMerge;
const { assertConfigContainers, workflowConfigProblems } = configValidation;
// Diagnostics must read the provider settings exactly as the adapters do,
// alias spellings included, or doctor fails configurations that work.
const {
  clickupListConfig, githubRepositoryDeclared, markdownSectionName, validGithubRepository,
} = trackerConfig;

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function usage() {
  return 'usage: doctor.mjs [--repo PATH] [--user-home PATH] [--global-config PATH] [--offline] [--json]';
}

function parseArgs(argv) {
  const { options } = parseCliOptions(argv, {
    '--repo': { key: 'repo', kind: 'value', missingMessage: '--repo requires a path' },
    '--user-home': { key: 'userHome', kind: 'value', missingMessage: '--user-home requires a path' },
    '--global-config': { key: 'globalConfig', kind: 'value', missingMessage: '--global-config requires a path' },
    '--offline': { key: 'offline' },
    '--json': { key: 'json' },
    '--help': { key: 'help' },
    '-h': { key: 'help' },
  }, { unknownMessage: (argument) => `unknown argument: ${argument}` });
  return {
    repo: process.cwd(),
    userHome: os.homedir(),
    globalConfig: null,
    offline: false,
    json: false,
    ...options,
  };
}

function check(id, category, status, message, repair = null, details = null) {
  return {
    id,
    category,
    status,
    message,
    ...(repair ? { repair } : {}),
    ...(details ? { details } : {}),
  };
}

function safeJson(file) {
  try {
    return { ok: true, snapshot: inspectJsonObject(file), error: null };
  } catch (error) {
    return { ok: false, snapshot: null, error: error instanceof Error ? error.message : String(error) };
  }
}

function linkTarget(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isSymbolicLink()) return { kind: 'collision', target: null };
    return { kind: 'link', target: path.resolve(path.dirname(file), fs.readlinkSync(file)) };
  } catch (error) {
    return error?.code === 'ENOENT'
      ? { kind: 'absent', target: null }
      : { kind: 'error', target: null };
  }
}

function nativeMarketplaceProblem(userHome, state) {
  const file = codexMarketplaceFile(userHome);
  const result = safeJson(file);
  if (!result.ok) return { file, message: result.error };
  if (!result.snapshot.exists) return { file, message: 'Codex marketplace file is missing' };
  const marketplace = result.snapshot.value;
  if (marketplace.name !== state.native?.codexMarketplace || !Array.isArray(marketplace.plugins)) {
    return { file, message: 'Codex marketplace ownership does not match the installation ledger' };
  }
  const entries = marketplace.plugins.filter((item) => item?.name === PLUGIN_NAME);
  if (entries.length !== 1 || !codexPluginEntryOwned(entries[0])) {
    return { file, message: 'Codex marketplace plugin entry is missing, duplicated, or unowned' };
  }
  return null;
}

function runJsonCommand(command, args) {
  const executable = findExecutable(command);
  if (!executable) return { available: false, ok: false, data: null };
  const result = spawnSync(executable, args, {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) return { available: true, ok: false, data: null };
  try {
    return { available: true, ok: true, data: JSON.parse(result.stdout) };
  } catch {
    return { available: true, ok: false, data: null };
  }
}

function nativeHostRegistrationEvidence(state, offline) {
  const failures = [];
  const warnings = [];
  if (offline) {
    warnings.push('Native host registrations were not inspected in offline mode.');
    return { failures, warnings };
  }

  const codex = runJsonCommand('codex', ['plugin', 'list', '--json']);
  if (!codex.available) warnings.push('Codex CLI is unavailable, so its native plugin registration could not be verified.');
  else if (!codex.ok || !Array.isArray(codex.data?.installed)) {
    warnings.push('Codex native plugin registration could not be inspected.');
  } else if (!codex.data.installed.some((entry) => entry?.pluginId === `${PLUGIN_NAME}@${state.native.codexMarketplace}`)) {
    failures.push(`Codex is missing ${PLUGIN_NAME}@${state.native.codexMarketplace}.`);
  }

  const claudePlugins = runJsonCommand('claude', ['plugin', 'list', '--json']);
  const claudeMarketplaces = runJsonCommand('claude', ['plugin', 'marketplace', 'list', '--json']);
  if (!claudePlugins.available) {
    warnings.push('Claude CLI is unavailable, so its native plugin and marketplace registrations could not be verified.');
  } else {
    if (!claudePlugins.ok || !Array.isArray(claudePlugins.data)) {
      warnings.push('Claude native plugin registration could not be inspected.');
    } else if (!claudePlugins.data.some((entry) => entry?.id === `${PLUGIN_NAME}@${state.native.claudeMarketplace}`
      && entry?.scope === 'user')) {
      failures.push(`Claude Code is missing ${PLUGIN_NAME}@${state.native.claudeMarketplace} in user scope.`);
    }
    if (!claudeMarketplaces.ok || !Array.isArray(claudeMarketplaces.data)) {
      warnings.push('Claude native marketplace registration could not be inspected.');
    } else if (!claudeMarketplaces.data.some((entry) => entry?.name === state.native.claudeMarketplace)) {
      failures.push(`Claude Code is missing marketplace ${state.native.claudeMarketplace}.`);
    }
  }
  return { failures, warnings };
}

function inspectInstallState(userHome) {
  const statePath = installStatePath(userHome);
  const result = safeJson(statePath);
  if (!result.ok) return { statePath, state: null, error: result.error, exists: true };
  if (!result.snapshot.exists) return { statePath, state: null, error: null, exists: false };
  const state = result.snapshot.value;
  const problem = installStateProblem(state);
  return {
    statePath,
    state: problem ? null : state,
    error: problem ? `${statePath} has an unsupported install-state schema (${problem})` : null,
    exists: true,
  };
}

// The 0.4 installer cannot manage pre-0.4 installations, but doctor must
// never call a machine healthy while their wiring is still live: legacy
// hook commands in host settings fire on every event and would DOUBLE every
// hook once a native install is added on top.
function residualLegacyChecks(userHome) {
  const checks = [];
  const liveHookFiles = [];
  for (const parts of LEGACY_HOOK_SETTINGS_FILES) {
    const file = path.join(userHome, ...parts);
    try {
      const content = fs.readFileSync(file, 'utf8');
      if (LEGACY_HOOK_MARKERS.some((marker) => content.includes(marker))) liveHookFiles.push(file);
    } catch {
      // Missing or unreadable host settings carry no live wiring evidence.
    }
  }
  if (liveHookFiles.length) {
    checks.push(check(
      'installation.residual-hooks',
      'installation',
      'fail',
      'Live pre-0.4 legacy hook wiring was detected in host settings; a native install on top would run every hook twice.',
      'Uninstall the legacy installation with the original pre-release repository’s legacy-installer-final checkout before any native install.',
      { paths: liveHookFiles },
    ));
  }
  const residue = RETIRED_RESIDUE_PATHS
    .map((parts) => path.join(userHome, ...parts))
    .filter((file) => {
      try {
        fs.lstatSync(file);
        return true;
      } catch {
        return false;
      }
    });
  if (residue.length) {
    checks.push(check(
      'installation.residual-identities',
      'installation',
      'warn',
      'Retired task-work-helper/clickup-work-helper artifacts still exist; their host registrations may still load the old plugin.',
      'Remove them with the original pre-release repository’s legacy-installer-final checkout, or verify and clean them manually.',
      { paths: residue },
    ));
  }
  return checks;
}

// The 0.4 activity store reads schema-v1 UTC shards only. A pre-shard
// ledger file or the retired DALE_ACTIVITY_LOG override must not be
// ignored silently — the user deserves to know recorded evidence stopped
// being consulted.
function retiredActivityStoreChecks(userHome) {
  const checks = [];
  const legacyLedger = path.join(userHome, '.dale', 'activity.jsonl');
  if (fs.existsSync(legacyLedger)) {
    checks.push(check(
      'activity.pre-shard-ledger',
      'installation',
      'warn',
      `${legacyLedger} exists but pre-shard ledgers are no longer read; events recorded there do not appear in any report.`,
      'Archive the file, or convert its schema-v1 lines into UTC-dated shard files under ~/.dale/activity/ manually.',
    ));
  }
  if (process.env.DALE_ACTIVITY_LOG) {
    checks.push(check(
      'activity.retired-override',
      'installation',
      'warn',
      'DALE_ACTIVITY_LOG is set but the override was retired; writes go to the default shard directory.',
      'Unset DALE_ACTIVITY_LOG, or use DALE_ACTIVITY_DIR to redirect the shard directory.',
    ));
  }
  return checks;
}

function installationChecks(userHome, { offline = false } = {}) {
  const checks = [];
  const pluginRoot = inspectNpmManagedRoot(PLUGIN_ROOT);
  const installGuidance = pluginRoot.ok && pluginRoot.npmManaged
    ? 'This package is npm-managed and terminal-only; install agent integration from a durable source checkout or a supported marketplace installation.'
    : 'Create and review an installation plan.';
  checks.push(...residualLegacyChecks(userHome));
  checks.push(...retiredActivityStoreChecks(userHome));
  const ledger = inspectInstallState(userHome);
  if (ledger.error) {
    checks.push(check('installation.ledger', 'installation', 'fail', ledger.error, 'Resolve the recorded state first; do not install on top of it.'));
    // Health cannot be assessed against an invalid ledger — and it must NOT
    // claim "not installed", which would invite installing on top of
    // whatever the invalid ledger records.
    checks.push(check(
      'installation.health',
      'installation',
      'fail',
      'Installation health cannot be assessed while the ownership ledger is invalid.',
      'Resolve the ledger problem above, then run doctor again.',
    ));
    return checks;
  }
  if (!ledger.exists) {
    checks.push(check('installation.ledger', 'installation', 'warn', 'No installation ownership ledger was found.', installGuidance));
  }
  if (ledger.exists) {
    checks.push(check('installation.ledger', 'installation', 'pass', `Installation ledger schema is valid (${ledger.state.mode || 'uninstalled'}).`));
  }

  const state = ledger.state;
  const currentNative = nativeLinkPaths(userHome).map((file) => ({ file, ...linkTarget(file) }));
  const nativeActive = currentNative.some((entry) => entry.kind !== 'absent');

  const collisions = currentNative.filter((entry) => entry.kind === 'collision'
    || entry.kind === 'error'
    || entry.kind === 'link' && !packageLooksOwned(entry.target));
  if (collisions.length) {
    checks.push(check(
      'installation.collisions',
      'installation',
      'fail',
      'One or more managed installation paths contain an unreadable, non-symlink, or unowned entry.',
      'Inspect these paths manually; setup will not overwrite them.',
      { paths: collisions.map((entry) => entry.file) },
    ));
  }

  if (!state || state.mode === null) {
    checks.push(check(
      'installation.health',
      'installation',
      nativeActive ? 'fail' : 'warn',
      nativeActive
        ? 'Installation artifacts exist without a matching ownership mode.'
        : 'DALE is not installed for this user.',
      installGuidance,
    ));
    return checks;
  }

  const recordedRoot = inspectNpmManagedRoot(state.repoDir);
  const invalid = currentNative.filter((entry) => entry.kind !== 'link'
    || !packageLooksOwned(entry.target)
    || path.resolve(entry.target) !== path.resolve(state.repoDir));
  const marketplaceProblem = nativeMarketplaceProblem(userHome, state);
  if (marketplaceProblem) invalid.push({ file: marketplaceProblem.file });
  const hostEvidence = invalid.length
    ? { failures: [], warnings: [] }
    : nativeHostRegistrationEvidence(state, offline);

  if (!recordedRoot.ok) {
    const healthDetails = {
      paths: [...new Set([state.repoDir, ...invalid.map((entry) => entry.file)])],
      limitations: [recordedRoot.problem, ...hostEvidence.warnings],
      ...(marketplaceProblem ? { marketplace: marketplaceProblem.message } : {}),
      ...(hostEvidence.failures.length ? { hostRegistrations: hostEvidence.failures } : {}),
    };
    checks.push(check(
      'installation.root-durability',
      'installation',
      'fail',
      'The recorded native installation root could not be resolved physically, so its durability cannot be verified.',
      'Inspect the recorded root and ledger-owned host state manually; do not plan a native repair until the root is readable and known to be durable.',
      { paths: [state.repoDir], limitations: [recordedRoot.problem] },
    ));
    checks.push(check(
      'installation.health',
      'installation',
      'fail',
      'The native installation is partial or unverifiable because its recorded checkout cannot be inspected.',
      'Inspect the recorded root and ledger-owned host state manually; do not plan a native repair from an unverified root.',
      healthDetails,
    ));
    return checks;
  }

  if (recordedRoot.npmManaged) {
    // Existence alone is not enough to promise an owned uninstall: npm may
    // have replaced the recorded path with an unrelated file/tree. Conversely,
    // dangling links that still name the ledger root remain useful cleanup
    // evidence even though packageLooksOwned() necessarily fails for them.
    const packageAvailable = packageLooksOwned(state.repoDir);
    const recordedArtifactPaths = [
      ledger.statePath,
      ...currentNative
        .filter((entry) => entry.kind === 'link'
          && path.resolve(entry.target) === path.resolve(state.repoDir))
        .map((entry) => entry.file),
      ...(!marketplaceProblem ? [codexMarketplaceFile(userHome)] : []),
    ];
    const healthDetails = {
      ...(invalid.length ? { paths: invalid.map((entry) => entry.file) } : {}),
      ...(marketplaceProblem ? { marketplace: marketplaceProblem.message } : {}),
      ...(hostEvidence.failures.length ? { hostRegistrations: hostEvidence.failures } : {}),
      ...(hostEvidence.warnings.length ? { limitations: hostEvidence.warnings } : {}),
    };
    checks.push(check(
      'installation.root-durability',
      'installation',
      'fail',
      packageAvailable
        ? 'The recorded native installation resolves inside an npm-managed node_modules tree and can disappear independently of DALE.'
        : 'The recorded npm-managed native installation root is unavailable or no longer contains the recorded DALE package, while owned host state may remain.',
      packageAvailable
        ? 'Run the owned uninstall while the recorded package still exists, then install agent integration from a durable source checkout or supported marketplace installation.'
        : 'Inspect and clean only the ledger-recorded owned state, then install agent integration from a durable source checkout or supported marketplace installation.',
      { paths: [...new Set([state.repoDir, recordedRoot.physicalPath, ...recordedArtifactPaths])] },
    ));
    checks.push(check(
      'installation.health',
      'installation',
      'fail',
      packageAvailable
        ? invalid.length || hostEvidence.failures.length
          ? 'The native installation is unsafe because its recorded checkout is npm-managed, and its owned host integration is partial or inconsistent.'
          : 'Native installation health is unsafe because its recorded checkout is npm-managed.'
        : 'The native installation is dangling or partial because its npm-managed DALE package is unavailable.',
      packageAvailable
        ? 'Resolve any reported collisions, then uninstall it from the recorded package before npm removes that package.'
        : 'Do not attempt native repair from npm; inspect and clean only the ledger-recorded owned state.',
      Object.keys(healthDetails).length ? healthDetails : null,
    ));
    return checks;
  }

  if (invalid.length || hostEvidence.failures.length) {
    checks.push(check(
      'installation.health',
      'installation',
      'fail',
      invalid.length
        ? 'The native installation is partial or points outside its recorded checkout.'
        : 'One or more recorded native host registrations are missing.',
      'Plan a native repair.',
      {
        paths: invalid.map((entry) => entry.file),
        ...(marketplaceProblem ? { marketplace: marketplaceProblem.message } : {}),
        ...(hostEvidence.failures.length ? { hostRegistrations: hostEvidence.failures } : {}),
        ...(hostEvidence.warnings.length ? { limitations: hostEvidence.warnings } : {}),
      },
    ));
  } else if (hostEvidence.warnings.length) {
    checks.push(check(
      'installation.health',
      'installation',
      'warn',
      'Native filesystem installation is healthy, but host registrations could not be fully verified.',
      'Run doctor with the Codex and Claude CLIs available, or plan a native repair if registration is uncertain.',
      { limitations: hostEvidence.warnings },
    ));
  } else {
    checks.push(check('installation.health', 'installation', 'pass', 'Native plugin links and host registrations match the ownership ledger.'));
  }
  return checks;
}

// `unreachable` is a WARN, not a FAIL, matching the `--offline` authentication
// skip in configurationChecks: "could not be verified" is not "is broken".
// Because assembleReport sets ok on `summary.fail === 0`, it also stops doctor
// exiting 1 purely because it ran inside a network-denied sandbox (#89).
//
// The repair deliberately names no authentication command. Sending a sandboxed
// user to re-enter a working credential is the whole bug; at worst it invites
// pasting a token somewhere it does not belong. It also does not claim the
// credential is good — nothing checked it — only that it is not what this
// finding is about.
const UNREACHABLE_REPAIR = 'Enable network access for the sandbox, or run provider operations outside it, then re-run doctor. This finding is about reachability; the stored credential was never checked.';

// The concrete delivery of "distinguish disabled sandbox networking from
// invalid credentials" (#90): when the sandbox posture POSITIVELY says the
// network is denied, the reachability finding stops guessing and points at the
// finding that knows. GitHub has one additional evidence-scoped exception:
// `gh auth status` can report a local credential-shaped failure before it ever
// reaches GitHub, so positive current-session denial outranks that free text.
// A missing executable remains a missing executable, and ClickUp keeps its
// established JSON/auth-first classifier.
const SANDBOX_UNREACHABLE_REPAIR = 'Codex reports outbound network access as denied for this sandbox; see the sandbox.codex-network finding for the exact change and its scope, or run provider operations outside the sandbox, then re-run doctor. This finding is about reachability; the stored credential was never checked.';

function positivelyDeniedCodexNetwork(posture) {
  // `conflict` still carries the process-level denial marker: the file says
  // true, but this very session remains denied until it is restarted or its
  // active override is resolved. That is stronger evidence than gh's text.
  return posture.state === 'disabled' || posture.state === 'conflict';
}

// Fixed message and repair per posture, selected by state. No environment
// values and no configuration file contents reach any of them.
const SANDBOX_NETWORK_MESSAGES = {
  'not-observable': ['pass', 'No Codex sandbox was detected for this process.', null],
  enabled: ['pass', 'Codex sandbox network access is enabled for this session.', null],
  'mode-inert': [
    'warn',
    'Codex selects a sandbox mode other than workspace-write, where the sandbox network-access setting has no effect.',
    'Change sandbox_mode to workspace-write in the Codex configuration yourself if DALE provider operations must run inside the sandbox; DALE reports the sandbox mode and never changes it.',
  ],
  conflict: [
    'warn',
    'Codex configuration already enables sandbox network access, but this session still reports it denied.',
    'Start a new Codex session; if it still does not take effect, an active permission profile, a --profile layer, a managed policy, or a --sandbox session flag is overriding it.',
  ],
  disabled: [
    'warn',
    'Codex denies outbound network access for this sandbox, so DALE provider operations cannot reach ClickUp or GitHub.',
    'Ask setup to plan the change with scripts/setup-sandbox.mjs and approve it, then start a new Codex session — or run provider operations outside the sandbox. The setting enables outbound network access for every command in the workspace-write sandbox, not only DALE\'s.',
  ],
  // Denied, but the planner would refuse this file: it is missing, a symlink,
  // oversized, unscannable, its sandbox_mode cannot be read, or network_access
  // is already set to something other than a boolean. Pointing at
  // setup-sandbox here would send the user to a command that answers "no".
  'disabled-unconfigurable': [
    'warn',
    'Codex denies outbound network access for this sandbox, and DALE will not read or edit its configuration file.',
    'Set [sandbox_workspace_write] network_access = true in the Codex configuration yourself and start a new Codex session, or run provider operations outside the sandbox. The evidence below names what stopped DALE from writing it.',
  ],
  unknown: [
    'warn',
    'Codex sandbox network access could not be verified.',
    'Review [sandbox_workspace_write] network_access in the Codex configuration yourself; an absent marker is not evidence that network access is available.',
  ],
};

// Codex-SPECIFIC and says nothing about other hosts: `not-observable` reads as
// "no Codex sandbox detected", never as "the network is available". Claude
// Code and Cursor have their own sandboxes this module cannot see, and the
// generic provider `unreachable` finding stays the path for those.
//
// Never `fail`: assembleReport sets `ok` on `summary.fail === 0`, and per the
// `unreachable` precedent above a sandboxed run must not exit 1.
function codexSandboxCheck(posture) {
  // Ordering, and why each rung outranks the next:
  //  - a pass wins outright: with no Codex sandbox observed there is nothing
  //    to report, and with the network demonstrably enabled the configured
  //    mode is moot;
  //  - `mode: 'other'` names the one thing that would make the setting inert,
  //    which is more useful than "the network is denied";
  //  - a denial DALE cannot act on gets its own repair rather than pointing at
  //    a planner that would refuse this file. The repair a user is given and
  //    the answer setup-sandbox would give must not disagree.
  const key = posture.state === 'not-observable' || posture.state === 'enabled'
    ? posture.state
    : posture.mode === 'other'
      ? 'mode-inert'
      : posture.state === 'disabled' && (posture.configProblem || posture.mode === 'unknown')
        ? 'disabled-unconfigurable'
        : posture.state;
  const [status, message, repair] = SANDBOX_NETWORK_MESSAGES[key];
  // renderReport prints only paths/missing/marketplace/hostRegistrations/
  // limitations, so supporting evidence rides under `limitations` rather than
  // an invented key that would show in --json and vanish from human output.
  return check('sandbox.codex-network', 'sandbox', status, message, repair, { limitations: posture.evidence });
}

function codexNetworkPosture(userHome = null) {
  try {
    return describeCodexNetworkPosture({ env: process.env, config: readCodexConfig(codexHome(process.env, userHome)) });
  } catch {
    return {
      state: 'unknown',
      mode: 'unknown',
      configProblem: 'UNREADABLE',
      conflict: false,
      evidence: ['The Codex sandbox posture could not be inspected.'],
    };
  }
}

const AUTH_CHECK_STATUS = {
  missing: 'fail',
  authenticated: 'pass',
  unreachable: 'warn',
  unauthenticated: 'fail',
};

// Messages are fixed and hard-coded per state. No `cup`/`gh` output — raw,
// truncated, or paraphrased — reaches the report, its `details`, or the
// renderer; the probe text is read only to pick which of these to emit.
function providerAuthCheck(id, state, messages) {
  const [message, repair = null] = messages[state];
  return check(id, 'provider', AUTH_CHECK_STATUS[state], message, repair);
}

// `cup auth --json` first, because its envelope answers what an exit code
// cannot. The plain-`cup auth` fallback keeps an older CLI that rejects
// `--json` working — `cup` has no floor in tool-floors.mjs, so there is
// nothing else holding that line. needsPlainAuthFallback owns when it runs.
function clickupAuthProbe(repoRoot) {
  const probe = runQuiet('cup', ['auth', '--json'], { cwd: repoRoot });
  return needsPlainAuthFallback(probe) ? runQuiet('cup', ['auth'], { cwd: repoRoot }) : probe;
}

const GOOGLE_CALENDAR_OAUTH_CHECK = 'integration.google-calendar.oauth';

function calendarOAuthFinding(inspection) {
  const profile = inspection.profile;
  const details = {
    profile,
    state: inspection.state,
    ...(inspection.mode ? { mode: inspection.mode } : {}),
  };
  const message = (text) => `Google Calendar profile ${profile}: ${text}`;
  switch (inspection.state) {
    case 'DISABLED':
      return check(
        GOOGLE_CALENDAR_OAUTH_CHECK,
        'integration',
        'pass',
        message('OAuth connection is not required because Calendar is disabled.'),
        'To use Calendar planning, enable calendar.enabled in machine-global config, then run npm run calendar -- connect.',
        details,
      );
    case 'HEALTHY':
      return check(GOOGLE_CALENDAR_OAUTH_CHECK, 'integration', 'pass', message('OAuth refresh and required Calendar authorization are valid.'), null, details);
    case 'UNVERIFIED':
      return check(
        GOOGLE_CALENDAR_OAUTH_CHECK,
        'integration',
        'warn',
        message('local OAuth connection looks valid but was not verified in offline mode.'),
        'Run npm run doctor without --offline to verify the refresh grant and Calendar authorization.',
        details,
      );
    case 'ENVIRONMENT_OVERRIDE':
      return check(
        GOOGLE_CALENDAR_OAUTH_CHECK,
        'integration',
        'warn',
        message('DALE_GOOGLE_ACCESS_TOKEN is active, so the persisted refresh-token connection was not inspected or certified.'),
        'Unset DALE_GOOGLE_ACCESS_TOKEN and run npm run doctor to verify the persisted connection.',
        details,
      );
    case 'NOT_CONNECTED':
      return check(
        GOOGLE_CALENDAR_OAUTH_CHECK,
        'integration',
        'fail',
        message('no local OAuth connection exists.'),
        'Download a Desktop OAuth client JSON and run npm run calendar -- connect.',
        details,
      );
    case 'INVALID_CONNECTION':
      return check(
        GOOGLE_CALENDAR_OAUTH_CHECK,
        'integration',
        'fail',
        message('local OAuth connection data is invalid or incomplete.'),
        'Use a valid Desktop OAuth client JSON and run npm run calendar -- connect.',
        details,
      );
    case 'INVALID_CLIENT':
      return check(
        GOOGLE_CALENDAR_OAUTH_CHECK,
        'integration',
        'fail',
        message('Google rejected the Desktop OAuth client credentials.'),
        'Check the Desktop OAuth client in Google Cloud, then run npm run calendar -- connect.',
        details,
      );
    case 'RECONNECT_REQUIRED':
      return check(
        GOOGLE_CALENDAR_OAUTH_CHECK,
        'integration',
        'fail',
        message('the refresh grant was revoked or expired.'),
        'Run npm run calendar -- connect again.',
        details,
      );
    case 'REAUTHORIZE_REQUIRED':
      return check(
        GOOGLE_CALENDAR_OAUTH_CHECK,
        'integration',
        'fail',
        message('the connection lacks required Calendar authorization.'),
        'Run npm run calendar -- connect again and approve the requested read-only Calendar scopes.',
        details,
      );
    case 'AGENDA_SCOPE_MISSING':
      return check(
        GOOGLE_CALENDAR_OAUTH_CHECK,
        'integration',
        'fail',
        message('the connection exposes availability only, but agenda details are configured.'),
        'Run npm run calendar -- connect again without --availability-only to authorize agenda details.',
        details,
      );
    case 'TRANSPORT_ERROR':
      return check(
        GOOGLE_CALENDAR_OAUTH_CHECK,
        'integration',
        'warn',
        message('Google could not be reached, so OAuth could not be verified.'),
        'Check network access (including any sandbox restriction), then run npm run doctor again.',
        details,
      );
    default:
      return check(
        GOOGLE_CALENDAR_OAUTH_CHECK,
        'integration',
        'fail',
        message('OAuth verification failed unexpectedly.'),
        'Retry npm run calendar -- status --verify; if it persists, check the Google Cloud project and reconnect.',
        details,
      );
  }
}

async function calendarOAuthCheck(calendarConfig, options, posture, dependencies = {}) {
  const profile = calendarConfig.profile;
  if (!calendarConfig.enabled || calendarConfig.provider !== 'google') {
    return calendarOAuthFinding({ state: 'DISABLED', profile });
  }
  const networkDenied = positivelyDeniedCodexNetwork(posture);
  const inspect = dependencies.inspectGoogleCalendarOAuth || inspectGoogleCalendarOAuth;
  const listCalendars = dependencies.listGoogleCalendars || listGoogleCalendars;
  const verifyModeAccess = dependencies.verifyGoogleCalendarModeAccess || verifyGoogleCalendarModeAccess;
  let inspection;
  try {
    inspection = await inspect(profile, {
      userHome: options.userHome,
      // A known sandbox denial must not cause a request. Inspection still
      // validates local shape, then becomes a transport warning below.
      offline: options.offline || networkDenied,
      verifyAccess: async ({ accessToken, mode }) => {
        // Runtime planning lists calendars before collecting mode-specific
        // data, so doctor must confirm that shared authorization too.
        await listCalendars(accessToken);
        await verifyModeAccess(accessToken, mode, {
          calendarIds: mode === 'availability'
            ? calendarConfig.availabilityCalendars
            : [...new Set([...calendarConfig.availabilityCalendars, ...calendarConfig.agendaCalendars])],
        });
      },
    });
  } catch {
    inspection = { state: 'GOOGLE_ERROR', profile };
  }
  if (networkDenied && !options.offline && inspection.state === 'UNVERIFIED') {
    inspection = { ...inspection, state: 'TRANSPORT_ERROR' };
  }
  // An availability-only connection cannot supply the configured agenda
  // details. The runtime reports this as AGENDA_SCOPE_MISSING too, so doctor
  // must require reconnection instead of certifying the lesser grant.
  if (calendarConfig.agendaDetails && inspection.mode === 'availability') {
    inspection = { ...inspection, state: 'AGENDA_SCOPE_MISSING' };
  }
  return calendarOAuthFinding(inspection);
}

async function configurationChecks(options, repoRoot, globalPath, dependencies = {}) {
  const checks = [];
  const repositoryPath = path.join(repoRoot, '.dale.json');
  const repository = safeJson(repositoryPath);
  const global = safeJson(globalPath);
  for (const [scope, file, result] of [
    ['repository', repositoryPath, repository],
    ['global', globalPath, global],
  ]) {
    if (!result.ok) {
      checks.push(check(`config.${scope}`, 'configuration', 'fail', result.error, 'Fix malformed configuration manually; setup will not overwrite it.'));
    } else {
      try {
        assertConfigContainers(result.snapshot.value, file);
        if (!result.snapshot.exists) checks.push(check(`config.${scope}`, 'configuration', 'warn', `No ${scope} configuration exists at ${file}.`, 'Generate and review a configuration plan.'));
        else checks.push(check(`config.${scope}`, 'configuration', 'pass', `${scope[0].toUpperCase()}${scope.slice(1)} configuration has valid setup containers.`));
      } catch (error) {
        result.ok = false;
        checks.push(check(`config.${scope}`, 'configuration', 'fail', error.message, 'Fix malformed configuration manually; setup will not overwrite it.'));
      }
    }
  }

  // Emitted before the malformed-configuration early return, and under
  // `--offline` too: it reads only the process environment and one local file,
  // and it is most useful exactly when the network is denied.
  const posture = codexNetworkPosture(options.userHome);
  checks.push(codexSandboxCheck(posture));
  // Preserve ClickUp's established unreachable repair selection. GitHub's
  // stronger posture override below is deliberately scoped to GitHub only.
  const unreachableRepair = posture.state === 'disabled' ? SANDBOX_UNREACHABLE_REPAIR : UNREACHABLE_REPAIR;

  // Calendar configuration and OAuth credentials are machine-global, so they
  // remain independently inspectable when only the repository config is bad.
  if (!global.ok) return checks;

  const calendarConfig = loadCalendarPlanningConfig(global.snapshot.value);
  const calendarFailures = calendarConfig.limitations.filter((limitation) => (
    limitation.code !== 'WORKING_HOURS_UNCONFIGURED'
  ));
  if (calendarFailures.length) {
    checks.push(check(
      'config.calendar-planning',
      'configuration',
      'fail',
      'Calendar or planning configuration contains invalid values.',
      'Correct the machine-global Calendar and planning settings.',
      { limitations: calendarConfig.limitations.map((limitation) => limitation.message) },
    ));
  } else if (calendarConfig.limitations.length) {
    checks.push(check(
      'config.calendar-planning',
      'configuration',
      'warn',
      'Calendar is enabled without usable working hours.',
      'Configure planning.workingHours to calculate capacity.',
      { limitations: calendarConfig.limitations.map((limitation) => limitation.message) },
    ));
  } else {
    checks.push(check('config.calendar-planning', 'configuration', 'pass', 'Calendar and planning settings are valid.'));
  }
  checks.push(await calendarOAuthCheck(calendarConfig, options, posture, dependencies));

  if (!repository.ok) return checks;

  // Layered, like every other setting: loadTaskIdPatterns now reads
  // taskIdPatterns.extra through the shared layered loader, so a pattern
  // placed in the MACHINE-WIDE config is live at runtime and has to be
  // diagnosable here. (It was previously invisible to extraction, which is
  // why doctor deliberately diagnosed the repository snapshot alone.) The
  // repository layer still wins outright when it declares the field.
  const config = mergeConfigLayers(global.snapshot.value, repository.snapshot.value);
  const workflowProblems = workflowConfigProblems(config);
  checks.push(workflowProblems.length
    ? check(
      'config.workflow-settings',
      'configuration',
      'fail',
      'Workflow configuration contains invalid values.',
      'Correct the reported settings; runtime fallbacks are intentionally conservative.',
      { limitations: workflowProblems.map((problem) => problem.message) },
    )
    : check('config.workflow-settings', 'configuration', 'pass', 'Workflow, nudge, task-ID, and primary-checkout settings are valid.'));

  // The effective ClickUp status mapping, in words, plus everything about it
  // the runtime would silently tolerate. Shown whenever ClickUp is the
  // provider or any mapping is configured, because "what does DALE think
  // in progress is here?" should never require reading the resolver.
  const statusAliases = config.tracker?.clickup?.statusAliases;
  if (config.tracker?.provider === 'clickup' || (isRecord(statusAliases) && Object.keys(statusAliases).length > 0)) {
    const diagnosis = diagnoseStatusMapping(statusAliases);
    const summary = WORKFLOW_STATES.map((state) => {
      const { statuses, source } = diagnosis.mapping[state];
      return `${state} → ${statuses.map((name) => JSON.stringify(name)).join(', ')}${source === 'default' ? ' (default)' : ''}`;
    }).join('; ');
    checks.push(check(
      'config.clickup-status-mapping',
      'configuration',
      diagnosis.warnings.length ? 'warn' : 'pass',
      diagnosis.warnings.length
        ? `ClickUp status mapping needs attention. Effective mapping: ${summary}.`
        : `ClickUp status mapping: ${summary}.`,
      diagnosis.warnings.length
        ? 'Fix the reported keys in tracker.clickup.statusAliases, or run $setup-dale to map the workspace statuses through an approved plan.'
        : null,
      {
        mapping: diagnosis.mapping,
        ...(diagnosis.warnings.length ? { limitations: diagnosis.warnings } : {}),
        ...(diagnosis.shortcuts.length ? { setStatusShortcuts: diagnosis.shortcuts } : {}),
      },
    ));
  }

  const taskIdPatterns = compileExtraTaskIdPatterns(config.taskIdPatterns?.extra);
  if (taskIdPatterns.warnings.length) {
    checks.push(check(
      'config.task-id-patterns',
      'configuration',
      'warn',
      'Some custom task-ID patterns will be ignored.',
      'Remove or replace unsafe or invalid regular expressions.',
      { limitations: taskIdPatterns.warnings },
    ));
  } else {
    checks.push(check('config.task-id-patterns', 'configuration', 'pass', 'Custom task-ID patterns are valid.'));
  }

  if (!PROVIDERS.includes(config.tracker?.provider)) {
    checks.push(check('config.provider', 'provider', 'fail', 'No valid tracker.provider is configured.', 'Plan repository configuration for clickup, github, or markdown.'));
  } else {
    const provider = config.tracker.provider;
    checks.push(check('config.provider', 'provider', 'pass', `Repository provider is ${provider}.`));
    const providerConfig = isRecord(config.tracker[provider]) ? config.tracker[provider] : {};

    if (provider === 'github') {
      const repositoryName = githubRepositoryDeclared(providerConfig) || githubRepositoryFromOrigin(repoRoot);
      checks.push(validGithubRepository(repositoryName)
        ? check('provider.github.repository', 'provider', 'pass', `GitHub repository resolves to ${repositoryName}.`)
        : check('provider.github.repository', 'provider', 'fail', 'GitHub repository cannot be inferred from configuration or origin.', 'Set tracker.github.repository to owner/repo.'));
    } else if (provider === 'clickup') {
      checks.push(clickupListConfig(providerConfig)
        ? check('provider.clickup.list', 'provider', 'pass', 'A default ClickUp list is configured.')
        : check('provider.clickup.list', 'provider', 'warn', 'No ClickUp listId is configured; reads work, but task creation needs an explicit project.', 'Add tracker.clickup.listId if creation should have a default target.'));
    } else {
      const configuredPath = typeof providerConfig.path === 'string' && providerConfig.path ? providerConfig.path : 'TODO.md';
      const inspectedPath = inspectRepositoryFilePath(repoRoot, configuredPath);
      if (!inspectedPath.ok) {
        checks.push(check(
          'provider.markdown.path',
          'provider',
          'fail',
          `The Markdown task path ${inspectedPath.problem}.`,
          'Choose a path whose existing ancestors remain inside the repository.',
        ));
      } else if (!inspectedPath.exists) {
        checks.push(check('provider.markdown.path', 'provider', 'warn', `${configuredPath} does not exist yet.`, 'Create it only through an approved Markdown provider mutation.'));
      } else {
        const target = inspectedPath.path;
        checks.push(check('provider.markdown.path', 'provider', 'pass', `${configuredPath} is a regular repository file.`));
        if (providerConfig.section != null) {
          // The same normalizer the adapter's create path applies, so a
          // leading-space section can no longer report PASS here and then
          // append a duplicate heading there.
          const section = markdownSectionName(providerConfig.section);
          if (!section || /[\r\n]/.test(section)) {
            checks.push(check('provider.markdown.section', 'provider', 'fail', 'tracker.markdown.section must be a non-empty single line.', 'Choose a valid Markdown heading.'));
          } else {
            const document = parseMarkdown(fs.readFileSync(target, 'utf8'), configuredPath);
            const escaped = section.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const heading = new RegExp(`^#{1,6}\\s+${escaped}\\s*$`, 'i');
            const exists = document.headings.some(({ line }) => heading.test(document.lines[line - 1]));
            checks.push(exists
              ? check('provider.markdown.section', 'provider', 'pass', `Markdown section ${section} exists.`)
              : check('provider.markdown.section', 'provider', 'warn', `Markdown section ${section} does not exist yet.`, 'The first separately approved Markdown task creation can add it; setup will not edit task content.'));
          }
        }
      }
    }

    if (provider === 'markdown') {
      checks.push(check('provider.markdown.auth', 'provider', 'pass', 'Markdown requires no external CLI or authentication.'));
    } else if (options.offline) {
      checks.push(check(`provider.${provider}.auth`, 'provider', 'warn', 'Authentication check skipped in offline mode.', `Run doctor without --offline after authenticating ${provider}.`));
    } else if (provider === 'github') {
      // Keep the exact probe and ordinary classifier. Only a known denial in
      // THIS Codex session changes the decision, and only after preserving the
      // one fact no posture can replace: whether `gh` exists at all.
      const probe = runQuiet('gh', ['auth', 'status', '--hostname', 'github.com'], { cwd: repoRoot });
      const state = positivelyDeniedCodexNetwork(posture) && !probe.missing
        ? 'unreachable'
        : classifyGithubAuth(probe);
      const repair = positivelyDeniedCodexNetwork(posture)
        ? SANDBOX_UNREACHABLE_REPAIR
        : unreachableRepair;
      checks.push(providerAuthCheck('provider.github.auth', state, {
        missing: ['GitHub CLI is not installed.', 'Install gh, then run gh auth login.'],
        authenticated: ['GitHub CLI authentication is valid.'],
        unreachable: ['GitHub could not be reached, so authentication could not be verified.', repair],
        unauthenticated: ['GitHub CLI authentication is missing or invalid.', 'Run gh auth login; credentials must stay in the official CLI flow.'],
      }));
    } else {
      checks.push(providerAuthCheck('provider.clickup.auth', classifyClickupAuth(clickupAuthProbe(repoRoot)), {
        missing: ['ClickUp CLI is not installed.', 'Install @krodak/clickup-cli, then run cup init and cup auth yourself.'],
        authenticated: ['ClickUp CLI authentication is valid.'],
        unreachable: ['ClickUp could not be reached, so authentication could not be verified.', unreachableRepair],
        unauthenticated: ['ClickUp CLI authentication is missing or invalid.', 'Run cup init and cup auth yourself; never pass the token through an agent conversation.'],
      }));
    }
  }

  const startTaskMode = config.startTaskMode;
  checks.push(['branch', 'worktree'].includes(startTaskMode)
    ? check('config.start-task-mode', 'configuration', 'pass', `Task setup mode is ${startTaskMode}.`)
    : startTaskMode == null
      ? check('config.start-task-mode', 'configuration', 'warn', 'No branch/worktree preference is configured.', 'Choose branch or worktree in a configuration plan.')
      : check('config.start-task-mode', 'configuration', 'fail', 'startTaskMode must be branch or worktree.', 'Correct it with a reviewed configuration plan.'));
  if (config.codexWorktreeFlow != null && !['handoff', 'in-session'].includes(config.codexWorktreeFlow)) {
    checks.push(check('config.codex-worktree-flow', 'configuration', 'fail', 'codexWorktreeFlow must be handoff or in-session.', 'Correct it with a reviewed configuration plan.'));
  }
  const reportingTimeZone = config.standup?.timeZone;
  checks.push(validTimeZone(reportingTimeZone)
    ? check('config.reporting-timezone', 'configuration', 'pass', `Reporting timezone is ${reportingTimeZone}.`)
    : reportingTimeZone == null
      ? check('config.reporting-timezone', 'configuration', 'warn', 'No reporting timezone is configured; the machine timezone will be used.', 'Set an IANA timezone in a configuration plan for deterministic date buckets.')
      : check('config.reporting-timezone', 'configuration', 'fail', 'standup.timeZone is invalid.', 'Choose a valid IANA timezone.'));
  const standupFormat = config.standup?.format ?? 'plain';
  try {
    validateStandupFormat(standupFormat, 'configured standup format');
    checks.push(check('config.standup-format', 'configuration', 'pass', `Standup format ${standupFormat} is valid.`));
  } catch (error) {
    checks.push(check('config.standup-format', 'configuration', 'fail', error.message, 'Choose plain, markdown, slack, or json.'));
  }
  try {
    normalizeTemplate(config.standup?.template || {});
    checks.push(check('config.standup-template', 'configuration', 'pass', 'Standup template is valid.'));
  } catch (error) {
    checks.push(check('config.standup-template', 'configuration', 'fail', error.message, 'Correct the declarative standup template configuration.'));
  }
  return checks;
}

function packageChecks() {
  const required = [
    'package.json',
    'bin/dale.mjs',
    'bin/dispatcher.mjs',
    'SKILL.md',
    'skills/dale/SKILL.md',
    'skills/dale-next-task/SKILL.md',
    'skills/dale-next-task/agents/openai.yaml',
    'skills/dale-standup/SKILL.md',
    'skills/dale-standup/agents/openai.yaml',
    'skills/dale-today/SKILL.md',
    'skills/dale-today/agents/openai.yaml',
    'skills/setup-dale/SKILL.md',
    'scripts/install-mode.mjs',
    'scripts/setup-core.mjs',
    'scripts/install-state.mjs',
    'scripts/install-spec.mjs',
    'scripts/setup-config.mjs',
    'scripts/setup-install.mjs',
    'scripts/setup-sandbox.mjs',
    'scripts/doctor.mjs',
    'scripts/today.mjs',
    'scripts/standup.mjs',
    'scripts/day-plan.mjs',
    'scripts/week-plan.mjs',
    'scripts/work-status.mjs',
    'scripts/calendar.mjs',
    'scripts/activity.mjs',
    'scripts/github-reviews.mjs',
    'scripts/ui.mjs',
    'scripts/ui-server.mjs',
    'scripts/ui-routes.mjs',
    'scripts/ui-collectors.mjs',
    'scripts/ui-current-work.mjs',
    'scripts/ui-dashboard.mjs',
    'scripts/ui-github.mjs',
    'ui/index.html',
    'ui/style.css',
    'ui/app.js',
    'scripts/config-validation.js',
    'scripts/timezone.mjs',
    'skills/setup-dale/agents/openai.yaml',
    '.codex-plugin/plugin.json',
    '.claude-plugin/plugin.json',
    '.claude-plugin/marketplace.json',
    '.cursor-plugin/plugin.json',
    'hooks/hooks.json',
    'hooks/claude.json',
    'hooks/cursor.json',
  ];
  const missing = required.filter((relative) => !fs.existsSync(path.join(PLUGIN_ROOT, relative)));
  return missing.length
    ? [check('package.files', 'package', 'fail', 'The plugin checkout is incomplete.', 'Repair or upgrade from a complete checkout.', { missing })]
    : [check('package.files', 'package', 'pass', 'CLI, plugin runtime, manifests, hooks, and bundled skills are present.')];
}

// Local version probes: `<tool> --version` executes nothing remote, so the
// floors are checked even in --offline mode. Below-floor is a warning, not a
// failure — floors declare where full capability starts (for example gh's
// sub-issue support), while missing Git is a hard failure because nothing in
// DALE works without it.
function toolingChecks() {
  const checks = [];
  const probe = (command) => {
    const executable = findExecutable(command);
    if (!executable) return { missing: true, output: null };
    const result = spawnSync(executable, ['--version'], {
      encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.error || result.status !== 0) return { missing: false, output: null };
    // Some tools banner to stderr; version detection reads both streams,
    // and the SAME text is what gets compared — deciding parseability on
    // one string and comparing another is how false below-floor warnings
    // are made.
    return { missing: false, output: `${result.stdout || ''}\n${result.stderr || ''}` };
  };
  const floorCheck = (id, command, { missingStatus, missingMessage, missingRepair }) => {
    const { floor, why } = TOOL_FLOORS[command];
    const probed = probe(command);
    if (probed.missing) return check(id, 'tooling', missingStatus, missingMessage, missingRepair);
    const atLeast = probed.output === null ? null : versionAtLeast(probed.output, floor);
    if (atLeast === null) {
      return check(id, 'tooling', 'warn', `${command} is installed but its version could not be determined (floor ${floor}).`, `Run ${command} --version manually and compare against the floor.`);
    }
    const display = String(probed.output).trim().split('\n')[0] || command;
    return atLeast
      ? check(id, 'tooling', 'pass', `${display} meets the declared floor ${floor}.`)
      : check(id, 'tooling', 'warn', `${display} is below the declared support floor ${floor}: ${why}.`, `Upgrade ${command} to ${floor} or newer.`);
  };
  checks.push(floorCheck('tooling.git', 'git', {
    missingStatus: 'fail',
    missingMessage: 'Git is not installed.',
    missingRepair: 'Install Git; nothing in DALE works without it.',
  }));
  checks.push(floorCheck('tooling.gh', 'gh', {
    missingStatus: 'warn',
    missingMessage: 'GitHub CLI is not installed; GitHub provider and PR evidence are unavailable.',
    missingRepair: 'Install gh if the GitHub provider or PR verification is wanted.',
  }));
  checks.push(floorCheck('tooling.codex', 'codex', {
    missingStatus: 'warn',
    missingMessage: 'Codex CLI is not installed; its floor applies only if Codex hooks are used.',
    missingRepair: 'Install Codex only if you use it; otherwise ignore this warning.',
  }));
  return checks;
}

function assembleReport(checks, { repoRoot, globalPath }) {
  const summary = { pass: 0, warn: 0, fail: 0 };
  for (const item of checks) summary[item.status]++;
  return {
    schemaVersion: 1,
    command: 'doctor',
    readOnly: true,
    ok: summary.fail === 0,
    repositoryRoot: repoRoot,
    pluginRoot: PLUGIN_ROOT,
    globalConfigPath: globalPath,
    summary,
    checks,
  };
}

export async function buildDoctorReport(options, dependencies = {}) {
  const userHome = path.resolve(options.userHome);
  const globalPath = options.globalConfig
    ? path.resolve(options.globalConfig)
    : defaultGlobalConfigPath(userHome);
  const nodeMeetsFloor = versionAtLeast(process.versions.node, TOOL_FLOORS.node.floor) === true;
  const runtimeCheck = check(
    'runtime.node',
    'runtime',
    nodeMeetsFloor ? 'pass' : 'fail',
    nodeMeetsFloor
      ? `Node.js ${process.versions.node} meets the declared floor ${TOOL_FLOORS.node.floor}.`
      : `Node.js ${process.versions.node} is below the required floor ${TOOL_FLOORS.node.floor}: ${TOOL_FLOORS.node.why}.`,
    nodeMeetsFloor ? null : 'Install a supported Node.js LTS release before setup.',
  );
  // Tooling runs before repository resolution on purpose: resolving the
  // repo root spawns git, and with git absent that throws a misleading
  // "not a Git worktree" before the friendly tooling.git failure could
  // ever be shown. With no git there is nothing repo- or install-shaped
  // left to inspect; report what can be known and stop.
  const tooling = toolingChecks();
  if (tooling.some((item) => item.id === 'tooling.git' && item.status === 'fail')) {
    return assembleReport([runtimeCheck, ...tooling, ...packageChecks()], { repoRoot: null, globalPath });
  }
  const repoRoot = resolveRepositoryRoot(options.repo);
  const checks = [
    runtimeCheck,
    ...tooling,
    ...packageChecks(),
    ...installationChecks(userHome, options),
    ...await configurationChecks(options, repoRoot, globalPath, dependencies),
  ];
  return assembleReport(checks, { repoRoot, globalPath });
}

export function renderReport(report) {
  const symbol = { pass: 'PASS', warn: 'WARN', fail: 'FAIL' };
  const lines = [
    `DALE doctor — ${report.ok ? 'healthy' : 'attention required'}`,
    `Repository: ${report.repositoryRoot}`,
    `Summary: ${report.summary.pass} pass, ${report.summary.warn} warn, ${report.summary.fail} fail`,
    '',
  ];
  for (const item of report.checks) {
    lines.push(`[${symbol[item.status]}] ${item.id}: ${item.message}`);
    if (item.repair) lines.push(`       Repair: ${item.repair}`);
    if (item.details?.paths) item.details.paths.forEach((file) => lines.push(`       - ${file}`));
    if (item.details?.missing) item.details.missing.forEach((file) => lines.push(`       - missing ${file}`));
    if (item.details?.marketplace) lines.push(`       - ${item.details.marketplace}`);
    if (item.details?.hostRegistrations) item.details.hostRegistrations.forEach((message) => lines.push(`       - ${message}`));
    if (item.details?.limitations) item.details.limitations.forEach((message) => lines.push(`       - ${message}`));
  }
  lines.push('', 'No files, settings, credentials, tasks, or host registrations were changed.');
  return lines.join('\n');
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(usage());
    return null;
  }
  const report = await buildDoctorReport(options);
  console.log(options.json ? JSON.stringify(report, null, 2) : renderReport(report));
  if (!report.ok) process.exitCode = 1;
  return report;
}

if (isCliEntry(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(`  ! ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
