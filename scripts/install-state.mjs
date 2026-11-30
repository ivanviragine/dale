import path from 'node:path';
import { isRecord } from './records.js';

const INSTALL_STATE_VERSION = 1;

// The ownership ledger's location, in one place: the installers write it,
// doctor validates against it, and a path literal repeated three times is a
// silent way for one of them to start reading a different file.
export function installStatePath(userHome) {
  return path.join(userHome, '.dale', 'install-state.json');
}
export const CLAUDE_MARKETPLACE = 'ivanviragine-dale';

// Legacy (skill-symlink + settings-hook) installations were removed as a
// mode in 0.4: native plugin installation is the sole mode. Ledgers written
// by 0.3 native installs still carry empty legacy bookkeeping fields; those
// remain valid. A ledger recording an ACTUAL legacy installation is rejected
// with a pointer to the legacy-installer-final tag — the last commit whose
// installer can still take a legacy installation apart safely.
const LEGACY_UNSUPPORTED = 'legacy installations are no longer supported; uninstall with the legacy-installer-final tagged checkout first, from the original pre-release repository';

function validNativeOwnership(value) {
  return isRecord(value)
    && typeof value.codexMarketplace === 'string'
    && Boolean(value.codexMarketplace.trim())
    && value.claudeMarketplace === CLAUDE_MARKETPLACE;
}

function legacyRemnantEmpty(value, { kind, describe }) {
  if (value === undefined) return null;
  if (kind === 'array') {
    if (!Array.isArray(value)) return describe;
    return value.length === 0 ? null : LEGACY_UNSUPPORTED;
  }
  if (!isRecord(value)) return describe;
  return Object.keys(value).length === 0 ? null : LEGACY_UNSUPPORTED;
}

export function installStateProblem(state) {
  if (!isRecord(state)) return 'the ledger must be a JSON object';
  if (state.version !== INSTALL_STATE_VERSION) return `unsupported ledger version ${JSON.stringify(state.version)}`;
  if (state.mode === 'legacy') return LEGACY_UNSUPPORTED;
  if (![null, 'native'].includes(state.mode)) return `unsupported installation mode ${JSON.stringify(state.mode)}`;
  if (typeof state.repoDir !== 'string' || !path.isAbsolute(state.repoDir)) return 'repoDir must be an absolute path';
  for (const [field, spec] of [
    ['legacyScopes', { kind: 'array', describe: 'legacyScopes must be an empty remnant array' }],
    ['legacyGitignorePatterns', { kind: 'record', describe: 'legacyGitignorePatterns must be an empty remnant object' }],
    ['legacyGitignoreRestoreHashes', { kind: 'record', describe: 'legacyGitignoreRestoreHashes must be an empty remnant object' }],
    ['legacyGitignoreCreatedFiles', { kind: 'record', describe: 'legacyGitignoreCreatedFiles must be an empty remnant object' }],
  ]) {
    const problem = legacyRemnantEmpty(state[field], spec);
    if (problem) return problem;
  }
  if (state.mode === 'native') {
    if (!validNativeOwnership(state.native)) return 'native mode requires valid Codex and Claude marketplace ownership';
  } else if (state.native !== null) {
    return 'non-native modes must not retain native marketplace ownership';
  }
  return null;
}

export function defaultInstallState(repoDir) {
  return {
    version: INSTALL_STATE_VERSION,
    repoDir: path.resolve(repoDir),
    mode: null,
    native: null,
  };
}
