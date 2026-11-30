#!/usr/bin/env node

// The approval-gated `plan` / `apply` pair for ONE setting:
// `[sandbox_workspace_write] network_access` in `$CODEX_HOME/config.toml`.
//
// Modelled directly on setup-config.mjs — same hash, input-revalidation, lock,
// preflight, deterministic-rebuild, atomic-write sequence, same failure
// vocabulary — so a reviewer can diff the two. Two deliberate differences:
//
//  1. THE PLAN NEVER CARRIES FILE CONTENTS. setup-config.mjs quotes complete
//     before/after JSON, which is safe only because DALE's own config files
//     are credential-free by contract. `config.toml` has no such contract: it
//     can hold `[mcp_servers.*.env]` API keys, and a configuration plan lives
//     in an agent transcript. So the plan carries `beforeSha256`, a byte-range
//     edit, and `afterSha256`; what is SHOWN is the effective setting before
//     and after, the file identity/mode/hash, and the exact text being
//     inserted or replaced. Nothing is hidden and nothing is silent — the
//     unrelated bytes simply never leave the file.
//  2. A REFUSAL IS A FAILURE EXIT, not a plan with a note. `plan` output feeds
//     straight into `apply`; a refusal that exited 0 with an empty `writes`
//     could be piped through and reported as a successful apply. The one
//     structured failure body (scripts/cli-exit-codes.mjs) carries the code,
//     the remaining action, and the posture evidence.
//
// Only `$CODEX_HOME/config.toml` is ever a target. Never a managed/MDM file,
// never a `<name>.config.toml` profile layer, never a project file: a managed
// layer belongs to an administrator, and a profile write would silently change
// behaviour for sessions the user did not consent to.
//
// DALE cannot pre-detect a permission-profile or managed-policy override —
// resolving those means reading Codex internals this module deliberately does
// not touch. The flow is: write the documented boolean, then let the
// `conflict` posture report the override afterwards.
//
// The narrower per-domain network allowlist Codex may support is documented in
// the setup skill, not written here: in 0.148 those keys are undocumented and
// version-coupled, and writing an undocumented key on a user's behalf is worse
// than not offering it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { parseCliOptions } from './cli-args.mjs';
import { cliErrorEnvelope, EXIT_FAILURE } from './cli-exit-codes.mjs';
import { formatMode, readSetupPlanFromStdin, sha256Text } from './setup-core.mjs';
import { inspectPhysicalPath } from './path-inspect.mjs';
import { codexHome } from './session-evidence.mjs';
import {
  CODEX_CONFIG_FILE,
  CONFIG_PROBLEM_TEXT,
  NETWORK_ACCESS_KEY,
  SANDBOX_TABLE,
  describeCodexNetworkPosture,
  readCodexConfig,
} from './codex-sandbox.mjs';
import { applyTomlEdit, planBooleanEdit } from './toml-lite.mjs';
import { isRecord } from './records.js';

const require = createRequire(import.meta.url);
const { withDirectoryLock } = require('./directory-lock.js');
const { atomicWriteFile } = require('./atomic-write.js');

const PLAN_VERSION = 1;
const OPERATION = 'apply-codex-sandbox-network';
const NEW_FILE_MODE = 0o600;

function usage() {
  return [
    'usage:',
    '  setup-sandbox.mjs plan [--codex-home PATH] [--user-home PATH]',
    '  setup-sandbox.mjs apply  # plan JSON on stdin',
  ].join('\n');
}

// A refusal is a decision, not a crash: the file is left untouched and the
// message names the remaining action the user (never DALE) has to take.
class SandboxRefusal extends Error {
  constructor(code, message, posture = null) {
    super(message);
    this.name = 'SandboxRefusal';
    this.code = code;
    this.posture = posture;
  }
}

function parsePlanArgs(argv) {
  const { options } = parseCliOptions(argv, {
    '--codex-home': { key: 'codexHome', kind: 'value', missingMessage: '--codex-home requires a path' },
    '--user-home': { key: 'userHome', kind: 'value', missingMessage: '--user-home requires a path' },
  }, { unknownMessage: (argument) => `unknown argument: ${argument}` });
  const userHome = options.userHome ?? os.homedir();
  return validatePlanInputs({
    codexHome: options.codexHome ?? codexHome(process.env, userHome),
    userHome,
  });
}

// THE predicate set for a plan's inputs, run by both entry points. `apply`
// runs it on the inputs recorded in a caller-supplied plan, which is not the
// same as trusting the plan hash: the hash is unkeyed and the deterministic
// rebuild re-runs this same builder, so a hand-crafted plan whose inputs are
// internally consistent would otherwise pass both.
function validatePlanInputs(options) {
  for (const key of ['codexHome', 'userHome']) {
    if (typeof options[key] !== 'string' || !options[key]) throw new Error(`${key} must be a non-empty path`);
  }
  return {
    codexHome: path.resolve(options.codexHome),
    userHome: path.resolve(options.userHome),
  };
}

function parseMode(value, label) {
  if (typeof value !== 'string' || !/^0[0-7]{3}$/.test(value)) throw new Error(`${label} is invalid`);
  return Number.parseInt(value, 8);
}

// Fixed per-problem refusal code and text. The codes are spelled out rather
// than derived from the problem name so the CLI contract documented in
// skills/setup-dale/SKILL.md cannot drift when a problem is renamed. Every
// action names what the USER does next; DALE does none of it for them.
const CONFIG_REFUSALS = Object.freeze({
  HOME_MISSING: ['CODEX_HOME_MISSING', 'DALE will not create a Codex home on a machine that has none. Install and run Codex first, or pass --codex-home.'],
  HOME_NOT_DIRECTORY: ['CODEX_HOME_NOT_DIRECTORY', 'Resolve the Codex home path yourself; DALE will not replace it.'],
  SYMLINK: ['CODEX_CONFIG_SYMLINK', 'Edit the real file yourself, or replace the link with a regular file, then plan again.'],
  NOT_REGULAR: ['CODEX_CONFIG_NOT_REGULAR', 'Replace it with a regular file yourself, then plan again.'],
  TOO_LARGE: ['CODEX_CONFIG_TOO_LARGE', 'Set the key yourself, or reduce the file below the size DALE will read.'],
  UNREADABLE: ['CODEX_CONFIG_UNREADABLE', 'Restore read access to the file yourself, then plan again.'],
  NOT_UTF8: ['CODEX_CONFIG_NOT_UTF8', 'Codex will not load it either; repair the file encoding yourself, then plan again.'],
});

// Keyed by the writer's own problem code, spelled out for the same reason. A
// duplicated table or key has no entry: TOML rejects the whole file over
// either, so the scan reports it as a global problem and the `scan.ok` gate
// above answers it as CODEX_CONFIG_UNSCANNABLE, naming the code it saw.
const EDIT_REFUSALS = Object.freeze({
  UNSCANNABLE: ['CODEX_CONFIG_UNSCANNABLE', 'a TOML construct this writer does not model'],
  ARRAY_OF_TABLES: ['CODEX_CONFIG_ARRAY_OF_TABLES', `${SANDBOX_TABLE} as an array of tables`],
  INLINE_TABLE: ['CODEX_CONFIG_INLINE_TABLE', `${SANDBOX_TABLE} as an inline table`],
  CONFLICTING_KEY: ['CODEX_CONFIG_CONFLICTING_KEY', `${SANDBOX_TABLE} as a plain top-level key`],
  CONFLICTING_TABLE: ['CODEX_CONFIG_CONFLICTING_TABLE', `${SANDBOX_TABLE}.${NETWORK_ACCESS_KEY} as a table of its own`],
  DOTTED_KEY: ['CODEX_CONFIG_DOTTED_KEY', `${SANDBOX_TABLE}.${NETWORK_ACCESS_KEY} as a top-level dotted key`],
  TARGET_NOT_BOOLEAN: ['CODEX_CONFIG_TARGET_NOT_BOOLEAN', `a non-boolean ${NETWORK_ACCESS_KEY} value`],
});

function buildSandboxPlan(inputs) {
  const config = readCodexConfig(inputs.codexHome);
  const posture = describeCodexNetworkPosture({ env: process.env, config });
  const reported = {
    state: posture.state,
    mode: posture.mode,
    conflict: posture.conflict,
    evidence: posture.evidence,
  };

  if (config.problem) {
    const [code, action] = CONFIG_REFUSALS[config.problem];
    throw new SandboxRefusal(code, `${CONFIG_PROBLEM_TEXT[config.problem]} ${action}`, reported);
  }
  // Checked before the sandbox_mode branches: an unscannable file is why the
  // mode is unreadable too, and naming the structural problem is the more
  // useful of the two answers.
  if (!config.scan?.ok) {
    throw new SandboxRefusal(
      'CODEX_CONFIG_UNSCANNABLE',
      `${config.path} uses a TOML construct DALE will not read or edit (${config.scan?.problems?.[0]?.code || 'unknown'}), so it is left untouched. Set [${SANDBOX_TABLE}] ${NETWORK_ACCESS_KEY} = true yourself.`,
      reported,
    );
  }
  // The key only takes effect under workspace-write, and a read-only session
  // reports network access denied too. Writing it elsewhere would be a change
  // that fixes nothing, so DALE reports the sandbox mode and never changes it.
  if (posture.mode === 'other') {
    throw new SandboxRefusal(
      'CODEX_SANDBOX_MODE_INERT',
      `${config.path} selects a sandbox mode other than workspace-write, where [${SANDBOX_TABLE}] ${NETWORK_ACCESS_KEY} has no effect. Change sandbox_mode to workspace-write yourself first; DALE does not change the sandbox mode.`,
      reported,
    );
  }
  if (posture.mode === 'unknown') {
    throw new SandboxRefusal(
      'CODEX_SANDBOX_MODE_UNKNOWN',
      `${config.path} sets a sandbox_mode DALE could not read, so it cannot tell whether [${SANDBOX_TABLE}] ${NETWORK_ACCESS_KEY} would take effect. Review sandbox_mode yourself, then plan again.`,
      reported,
    );
  }
  if (posture.state === 'conflict') {
    throw new SandboxRefusal(
      'CODEX_SANDBOX_OVERRIDE',
      `${config.path} already sets [${SANDBOX_TABLE}] ${NETWORK_ACCESS_KEY} = true while this session still reports outbound network access denied, so there is nothing for DALE to write. Start a new Codex session; if it still does not take effect, an active permission profile, a --profile layer, a managed policy, or a --sandbox session flag is overriding it.`,
      reported,
    );
  }

  const base = {
    schemaVersion: PLAN_VERSION,
    operation: OPERATION,
    readOnly: true,
    configPath: config.path,
    inputs,
    posture: reported,
  };

  // The planner must not manufacture a change to look useful — and a plan that
  // changes nothing does not require a restart either, so the field an agent
  // relays stays true of the plan it is attached to.
  if (posture.networkAccess === 'true') {
    const plan = { ...base, restartRequired: false, writes: [] };
    return { ...plan, planHash: sha256Text(JSON.stringify(plan)) };
  }

  let edit;
  try {
    edit = planBooleanEdit(config.raw, SANDBOX_TABLE, NETWORK_ACCESS_KEY, true);
  } catch (error) {
    const [code, detail] = EDIT_REFUSALS[error?.code] || EDIT_REFUSALS.UNSCANNABLE;
    throw new SandboxRefusal(
      code,
      `${config.path} uses ${detail}, so DALE will not edit it. Set [${SANDBOX_TABLE}] ${NETWORK_ACCESS_KEY} = true yourself.`,
      reported,
    );
  }

  const physical = inspectPhysicalPath(config.path);
  if (!physical.ok) {
    throw new SandboxRefusal('CODEX_CONFIG_PATH_UNREADABLE', `${config.path} ${physical.problem}; leaving it untouched.`, reported);
  }

  const afterText = applyTomlEdit(config.raw, edit);
  const plan = {
    ...base,
    restartRequired: true,
    writes: [{
      path: config.path,
      beforePhysicalPath: physical.physicalPath,
      beforeIdentity: physical.identity,
      existed: config.exists,
      beforeSha256: config.sha256,
      beforeMode: config.mode === null ? null : formatMode(config.mode),
      afterMode: formatMode(config.mode ?? NEW_FILE_MODE),
      afterSha256: sha256Text(afterText),
      edit,
      changes: {
        table: SANDBOX_TABLE,
        key: NETWORK_ACCESS_KEY,
        before: posture.networkAccess === 'false' ? false : 'absent',
        after: true,
      },
    }],
  };
  return { ...plan, planHash: sha256Text(JSON.stringify(plan)) };
}

function validateApplyPlan(input) {
  if (!isRecord(input) || input.schemaVersion !== PLAN_VERSION || input.operation !== OPERATION) {
    throw new Error('unsupported Codex sandbox plan');
  }
  const { planHash, ...unsigned } = input;
  if (typeof planHash !== 'string' || sha256Text(JSON.stringify(unsigned)) !== planHash) {
    throw new Error('Codex sandbox plan hash does not match its payload');
  }
  if (!isRecord(input.inputs)) throw new Error('Codex sandbox plan inputs are invalid');
  const inputs = validatePlanInputs({ codexHome: null, userHome: null, ...input.inputs });
  if (!Array.isArray(input.writes) || input.writes.length > 1) throw new Error('Codex sandbox plan writes are invalid');

  const allowed = path.join(inputs.codexHome, CODEX_CONFIG_FILE);
  for (const write of input.writes) {
    if (!isRecord(write) || path.resolve(write.path) !== allowed) {
      throw new Error('Codex sandbox plan contains an invalid write target');
    }
    if (typeof write.beforePhysicalPath !== 'string'
      || write.beforeIdentity !== null
        && (!isRecord(write.beforeIdentity)
          || !Number.isInteger(write.beforeIdentity.device)
          || !Number.isInteger(write.beforeIdentity.inode))) {
      throw new Error('Codex sandbox plan contains invalid physical target evidence');
    }
    if (!isRecord(write.edit)
      || !Number.isInteger(write.edit.offset) || write.edit.offset < 0
      || !Number.isInteger(write.edit.length) || write.edit.length < 0
      || typeof write.edit.replacement !== 'string') {
      throw new Error('Codex sandbox plan contains an invalid edit');
    }
    if (typeof write.afterSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(write.afterSha256)) {
      throw new Error('Codex sandbox plan contains an invalid result hash');
    }
    parseMode(write.afterMode, 'afterMode');
  }
  return { plan: input, inputs };
}

function preflightWrite(write) {
  const physical = inspectPhysicalPath(write.path);
  if (!physical.ok
    || physical.physicalPath !== write.beforePhysicalPath
    || JSON.stringify(physical.identity) !== JSON.stringify(write.beforeIdentity)) {
    throw new Error(`${write.path} physical target changed after planning; run plan again`);
  }
  const current = readCodexConfig(path.dirname(write.path));
  if (current.problem) throw new Error(`${write.path} is no longer readable as a plain file; run plan again`);
  if (current.exists !== write.existed) throw new Error(`${write.path} changed after planning; run plan again`);
  if (current.sha256 !== write.beforeSha256) throw new Error(`${write.path} changed after planning; run plan again`);
  const currentMode = current.mode === null ? null : formatMode(current.mode);
  if (currentMode !== write.beforeMode) throw new Error(`${write.path} mode changed after planning; run plan again`);
  return current;
}

// The lock lives in DALE's OWN directory, keyed by the resolved target path —
// never inside `$CODEX_HOME`. withDirectoryLock creates a real
// `<lockPath>/owner` directory tree, and DALE should not leave artifacts in
// another tool's home where they could confuse Codex or a future Codex
// cleanup. The concurrency this guards is DALE-against-DALE; an external edit
// is already caught by the sha/mode/identity preflight.
function lockPathFor(inputs, target) {
  return path.join(inputs.userHome, '.dale', 'locks', `codex-sandbox-${sha256Text(target).slice(0, 32)}.lock`);
}

function applySandboxPlan(input) {
  const { plan, inputs } = validateApplyPlan(input);
  // A NO-OP PLAN IS REVALIDATED LIKE ANY OTHER. It is not "nothing to do": it
  // asserts that the key is already true, and that evidence goes stale exactly
  // the way a write plan's does. Returning early on it would report
  // `noChanges: true` — a success an agent relays as "already enabled" — for a
  // file whose `network_access` was set back to false, or removed, between
  // plan and apply. With no write to name the target, the lock is keyed by the
  // one path a plan for these inputs can ever touch.
  const write = plan.writes[0] ?? null;
  const lock = lockPathFor(inputs, path.join(inputs.codexHome, CODEX_CONFIG_FILE));
  const result = withDirectoryLock(lock, () => {
    // Everything that READS the world happens here, holding the lock.
    const current = write ? preflightWrite(write) : null;
    const expected = buildSandboxPlan(inputs);
    if (JSON.stringify(expected) !== JSON.stringify(plan)) {
      throw new Error('Codex sandbox plan is stale or was not produced by the deterministic planner; run plan again');
    }
    if (!write) return null;
    const afterText = applyTomlEdit(current.raw, write.edit);
    if (sha256Text(afterText) !== write.afterSha256) {
      throw new Error('applying the recorded edit did not reproduce the plan result hash; run plan again');
    }
    atomicWriteFile(write.path, afterText, parseMode(write.afterMode, 'afterMode'));
    return { path: write.path, mode: write.afterMode };
  });
  if (!result.acquired) throw new Error(`timed out waiting for setup lock ${lock}`);
  const applied = result.value;
  return {
    ok: true,
    operation: OPERATION,
    planHash: plan.planHash,
    applied: applied ? [applied] : [],
    noChanges: applied === null,
    // A Codex session's sandbox policy is fixed when the session starts, so
    // nothing reloads this in place. The current session will keep reporting
    // network access denied, and that is `restart required` — not a failure.
    restartRequired: applied !== null,
  };
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  if (command === 'plan') {
    console.log(JSON.stringify(buildSandboxPlan(parsePlanArgs(argv)), null, 2));
    return;
  }
  if (command === 'apply') {
    if (argv.length) throw new Error('apply accepts the plan only through stdin');
    console.log(JSON.stringify(applySandboxPlan(await readSetupPlanFromStdin('a Codex sandbox')), null, 2));
    return;
  }
  // A usage banner is human-facing text, so it stays on stderr.
  console.error(usage());
  process.exitCode = EXIT_FAILURE;
}

// No isCliEntry guard, by the convention in docs/ARCHITECTURE.md: this module
// exports nothing, so there is nothing to import without side effects.
try {
  await main();
} catch (error) {
  console.log(JSON.stringify(cliErrorEnvelope(error, {
    code: 'SETUP_SANDBOX_ERROR',
    ...(error instanceof SandboxRefusal && error.posture ? { posture: error.posture } : {}),
  }), null, 2));
  process.exitCode = EXIT_FAILURE;
}
