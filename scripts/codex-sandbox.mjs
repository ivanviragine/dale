// What Codex's sandbox is doing about outbound network access, from evidence
// only: the process environment and `$CODEX_HOME/config.toml`.
//
// NO SUBPROCESS AND NO NETWORK CALL, ever. `codex doctor --json` answers the
// same question, but it also runs live reachability probes against a third
// party — unusable from a read-only, `--offline`-capable DALE doctor, and
// version-coupled in its free-text details besides. The environment markers
// are an in-process read that stays correct even when `$CODEX_HOME` is
// unreadable, which is exactly the situation this module has to survive.
//
// Two rules the rest of the codebase depends on:
//
//   - `CODEX_SANDBOX`'s VALUE is never interpreted. Presence alone means
//     "sandboxed". `seatbelt` is the macOS spelling; other platforms use their
//     own, and an equality check against 'seatbelt' would silently disable the
//     whole feature off-macOS.
//   - The process environment answers "what is true right now"; the config
//     file answers "what will be true in the next session". Unknown stays
//     unknown — nothing reports `enabled` from the absence of a marker alone.
//
// Everything this module returns is either a fixed string or a classification.
// Configuration file CONTENTS never leave it: `sandbox_mode` is reported as a
// classification (`workspace-write` / `other` / `absent` / `unknown`), never
// as the value read from the file.

import fs from 'node:fs';
import path from 'node:path';

import { codexHome } from './session-evidence.mjs';
import { sha256Text } from './setup-core.mjs';
import { ROOT_TABLE, scanToml, tomlEntry, tomlTargetProblem } from './toml-lite.mjs';

export const CODEX_CONFIG_FILE = 'config.toml';
export const SANDBOX_TABLE = 'sandbox_workspace_write';
export const NETWORK_ACCESS_KEY = 'network_access';
export const SANDBOX_MODE_KEY = 'sandbox_mode';

// A `config.toml` larger than this is pathological; refusing to load it keeps
// a hostile or corrupt file out of a plan the agent will hold in its context.
export const MAX_CONFIG_BYTES = 256 * 1024;

export const CONFIG_PROBLEM_TEXT = Object.freeze({
  HOME_MISSING: 'No Codex home directory exists, so the configured sandbox posture could not be read.',
  HOME_NOT_DIRECTORY: 'The Codex home path is not a directory, so the configured sandbox posture could not be read.',
  SYMLINK: 'The Codex configuration file is a symbolic link, so DALE left it unread.',
  NOT_REGULAR: 'The Codex configuration file is not a regular file, so DALE left it unread.',
  TOO_LARGE: 'The Codex configuration file is larger than DALE will read.',
  UNREADABLE: 'The Codex configuration file could not be read.',
  NOT_UTF8: 'The Codex configuration file is not valid UTF-8, so DALE left it unread.',
  UNSCANNABLE: 'The Codex configuration file uses a construct DALE will not read or edit.',
  NETWORK_ACCESS_NOT_BOOLEAN: `The Codex configuration file sets [${SANDBOX_TABLE}] ${NETWORK_ACCESS_KEY} to a value that is not true or false, which DALE will not overwrite.`,
});

export function codexSandboxEnv(env = process.env) {
  const marker = typeof env?.CODEX_SANDBOX === 'string' ? env.CODEX_SANDBOX.trim() : '';
  const inSandbox = marker !== '';
  const denied = typeof env?.CODEX_SANDBOX_NETWORK_DISABLED === 'string'
    ? env.CODEX_SANDBOX_NETWORK_DISABLED.trim()
    : '';
  return {
    inSandbox,
    // Carried through opaquely; nothing compares it and nothing prints it.
    kind: inSandbox ? marker : null,
    networkDisabled: inSandbox && denied !== '' && denied !== '0' && denied.toLowerCase() !== 'false',
  };
}

// The file is read as BYTES and decoded strictly. `readFileSync(…, 'utf8')`
// substitutes U+FFFD for an undecodable byte, and every consequence of that is
// silent: the planner hashes and edits the DECODED string, so apply would write
// the byte back as `EF BF BD` — breaking the surgical writer's one promise,
// that unrelated content survives byte-for-byte, over a byte in a comment the
// reader never even looked at. There was never an edit worth making either way,
// because Codex 0.150.1 refuses such a file outright ("invalid utf-8 sequence
// of 1 bytes from index 5"), which is the same false success a stray token
// after a value used to produce.
//
// `ignoreBOM: true` keeps a leading U+FEFF in the text instead of dropping it,
// which is exactly what the string read already did. A decoder that swallowed
// it would reintroduce the same silent rewrite one character further in.
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Refuses a symlink or a non-regular file the way inspectJsonObject does, and
// bounds the read, so a pathological file can never be loaded into a plan. A
// MISSING file inside an existing `$CODEX_HOME` is a valid readable snapshot
// (`exists: false`, empty text): planning a first write is a normal case.
export function readCodexConfig(home = codexHome()) {
  let directory;
  try {
    directory = path.resolve(home);
  } catch {
    return { path: null, home: null, homeExists: false, exists: false, readable: false, raw: null, sha256: null, mode: null, scan: null, problem: 'HOME_MISSING' };
  }
  const file = path.join(directory, CODEX_CONFIG_FILE);
  const base = {
    path: file,
    home: directory,
    homeExists: false,
    exists: false,
    readable: false,
    raw: null,
    sha256: null,
    mode: null,
    scan: null,
    problem: null,
  };

  let homeStat;
  try {
    homeStat = fs.statSync(directory);
  } catch {
    return { ...base, problem: 'HOME_MISSING' };
  }
  if (!homeStat.isDirectory()) return { ...base, problem: 'HOME_NOT_DIRECTORY' };
  const withHome = { ...base, homeExists: true };

  let descriptor;
  let stat;
  let bytes;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) return { ...withHome, exists: true, problem: 'NOT_REGULAR' };
    if (stat.size > MAX_CONFIG_BYTES) return { ...withHome, exists: true, problem: 'TOO_LARGE' };
    const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let count = 0;
    while (count < buffer.length) {
      const bytesRead = fs.readSync(descriptor, buffer, count, buffer.length - count, count);
      if (bytesRead <= 0) break;
      count += bytesRead;
    }
    if (count > MAX_CONFIG_BYTES) return { ...withHome, exists: true, problem: 'TOO_LARGE' };
    bytes = buffer.subarray(0, count);
  } catch (error) {
    if (error?.code === 'ENOENT') return { ...withHome, readable: true, raw: '', scan: scanToml('') };
    if (error?.code === 'ELOOP' || error?.code === 'EMLINK') return { ...withHome, exists: true, problem: 'SYMLINK' };
    if (error?.code === 'EISDIR' || error?.code === 'ENXIO' || error?.code === 'EOPNOTSUPP') {
      return { ...withHome, exists: true, problem: 'NOT_REGULAR' };
    }
    return { ...withHome, exists: true, problem: 'UNREADABLE' };
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
  let raw;
  try {
    raw = UTF8.decode(bytes);
  } catch {
    return { ...withHome, exists: true, problem: 'NOT_UTF8' };
  }
  return {
    ...withHome,
    exists: true,
    readable: true,
    raw,
    sha256: sha256Text(raw),
    mode: stat.mode & 0o777,
    scan: scanToml(raw),
  };
}

// The two configured facts, as classifications. `unknown` is returned for
// anything the scanner will not model confidently, never a guess.
function readConfiguredPosture(config) {
  const unknown = { networkAccess: 'unknown', mode: 'unknown', problem: config?.problem || 'UNREADABLE' };
  if (config?.problem || !config?.scan) return unknown;
  const scan = config.scan;
  if (!scan.ok) return { networkAccess: 'unknown', mode: 'unknown', problem: 'UNSCANNABLE' };

  const networkProblem = tomlTargetProblem(scan, SANDBOX_TABLE, NETWORK_ACCESS_KEY);
  const networkEntry = networkProblem ? null : tomlEntry(scan, SANDBOX_TABLE, NETWORK_ACCESS_KEY);
  // A key that is PRESENT but not a boolean is as unconfigurable as a
  // structural problem, and it is reported as one for two reasons: the planner
  // refuses this exact file with TARGET_NOT_BOOLEAN, so a posture that carried
  // no problem sent doctor to a command that answers "no"; and the evidence
  // line for a problem-free `unknown` reads "does not set network_access",
  // which is false — the file sets it, just not to something DALE will
  // overwrite on the user's behalf.
  const notBoolean = Boolean(networkEntry) && networkEntry.kind !== 'boolean';
  const networkAccess = networkProblem || notBoolean
    ? 'unknown'
    : networkEntry
      ? String(networkEntry.value)
      : 'absent';

  const modeProblem = tomlTargetProblem(scan, ROOT_TABLE, SANDBOX_MODE_KEY);
  const modeEntry = modeProblem ? null : tomlEntry(scan, ROOT_TABLE, SANDBOX_MODE_KEY);
  const mode = modeProblem
    ? 'unknown'
    : !modeEntry
      ? 'absent'
      : modeEntry.kind !== 'string'
        ? 'unknown'
        : modeEntry.value === 'workspace-write'
          ? 'workspace-write'
          : 'other';

  const problem = networkProblem
    ? 'UNSCANNABLE'
    : notBoolean
      ? 'NETWORK_ACCESS_NOT_BOOLEAN'
      : null;
  return { networkAccess, mode, problem };
}

function configEvidence(config, configured) {
  if (configured.problem) return CONFIG_PROBLEM_TEXT[configured.problem] || CONFIG_PROBLEM_TEXT.UNREADABLE;
  if (!config.exists) return `${config.path} does not exist.`;
  if (configured.networkAccess === 'true') return `${config.path} sets [${SANDBOX_TABLE}] ${NETWORK_ACCESS_KEY} = true.`;
  if (configured.networkAccess === 'false') return `${config.path} sets [${SANDBOX_TABLE}] ${NETWORK_ACCESS_KEY} = false.`;
  return `${config.path} does not set [${SANDBOX_TABLE}] ${NETWORK_ACCESS_KEY}.`;
}

function modeEvidence(config, configured) {
  // A file that does not exist has already said everything it can.
  if (!config.exists || configured.problem) return null;
  if (configured.mode === 'workspace-write') return `${config.path} selects the workspace-write sandbox mode.`;
  if (configured.mode === 'other') {
    return `${config.path} selects a sandbox mode other than workspace-write, where [${SANDBOX_TABLE}] ${NETWORK_ACCESS_KEY} has no effect.`;
  }
  if (configured.mode === 'absent') return `${config.path} does not select a sandbox mode.`;
  return null;
}

// `{ state, mode, evidence, conflict }`.
//
// state:
//   not-observable — no Codex sandbox marker in this process. Says NOTHING
//                    about network availability: Claude Code and Cursor have
//                    their own sandboxes this module cannot see.
//   enabled        — sandboxed, no denial marker, AND the file says true. Two
//                    independent signals agreeing.
//   disabled       — sandboxed and Codex reports network access denied.
//   conflict       — sandboxed and denied WHILE the file already says true.
//                    The design centre: either this session predates the
//                    change, or a --profile layer, a -P permission profile, a
//                    managed/MDM policy, or a -s/--sandbox session flag is
//                    overriding it. DALE cannot tell which without reading
//                    Codex internals, so it names the candidates.
//   unknown        — sandboxed with no denial marker but nothing corroborating
//                    it, or the file could not be read or modelled.
//
// mode is NOT decoration: `[sandbox_workspace_write] network_access` takes
// effect only under `workspace-write`, and a `read-only` session also reports
// CODEX_SANDBOX_NETWORK_DISABLED=1. Writing the key there changes nothing.
export function describeCodexNetworkPosture({ env = process.env, config = readCodexConfig() } = {}) {
  const sandbox = codexSandboxEnv(env);
  const configured = readConfiguredPosture(config);

  const state = !sandbox.inSandbox
    ? 'not-observable'
    : sandbox.networkDisabled
      ? configured.networkAccess === 'true' ? 'conflict' : 'disabled'
      : configured.networkAccess === 'true' ? 'enabled' : 'unknown';

  const evidence = [
    sandbox.inSandbox
      ? 'This process is running inside a Codex sandbox.'
      : 'No Codex sandbox marker is present in this process environment.',
    ...(sandbox.inSandbox
      ? [sandbox.networkDisabled
        ? 'Codex reports outbound network access as denied for this session.'
        : 'Codex set no network-denied marker for this session.']
      : []),
    configEvidence(config, configured),
    modeEvidence(config, configured),
  ].filter(Boolean);

  return {
    state,
    mode: configured.mode,
    networkAccess: configured.networkAccess,
    configPath: config.path,
    configProblem: configured.problem,
    conflict: state === 'conflict',
    evidence,
  };
}
