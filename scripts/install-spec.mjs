// The single installation ownership specification. The installers WRITE what
// this module declares; doctor VALIDATES against the same declarations. The
// pre-0.4 codebase maintained these facts in up to four separately edited
// copies (setup-install, install-mode, install-hooks, doctor), where any
// divergence made doctor misreport install health — one module ends that.

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './atomic-write.js';
import { isRecord } from './records.js';

// The plugin's name on every host, and therefore the name of every link,
// marketplace entry, and plugin selector below. It lives here rather than in
// the setup layer because everything that consumes it is an install fact.
export const PLUGIN_NAME = 'dale';
export const NPM_PACKAGE_NAME = '@ivanviragine/dale';
export const LEGACY_NPM_PACKAGE_NAME = 'dale';
export const OWNED_NPM_PACKAGE_NAMES = Object.freeze([NPM_PACKAGE_NAME, LEGACY_NPM_PACKAGE_NAME]);

// Native discovery locations, relative to the user home: Codex reads its
// personal local marketplace's ./plugins/<name> symlink; Cursor reads its
// documented ~/.cursor/plugins/local development-plugin symlink. Claude Code
// has no filesystem link — it registers this checkout as a local
// marketplace through its own CLI.
export function nativeLinkPaths(userHome) {
  return [
    path.join(userHome, 'plugins', PLUGIN_NAME),
    path.join(userHome, '.cursor', 'plugins', 'local', PLUGIN_NAME),
  ];
}

export function codexMarketplaceFile(userHome) {
  return path.join(userHome, '.agents', 'plugins', 'marketplace.json');
}

// Codex's personal local marketplace — the one DALE registers into when the
// user has no marketplace file yet. The name was a literal in three places
// (both installers and the plan builder), which is exactly the drift this
// module exists to prevent: a rename in one copy silently registers under one
// name and installs from another.
export const CODEX_DEFAULT_MARKETPLACE = 'personal';

export function defaultCodexMarketplace() {
  return { name: CODEX_DEFAULT_MARKETPLACE, interface: { displayName: 'Personal' }, plugins: [] };
}

const CODEX_PLUGIN_SOURCE = Object.freeze({ source: 'local', path: `./plugins/${PLUGIN_NAME}` });

export function expectedCodexPluginEntry() {
  return {
    name: PLUGIN_NAME,
    source: { ...CODEX_PLUGIN_SOURCE },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    category: 'Productivity',
  };
}

// Ownership identification deliberately checks only name + source: the
// policy/category fields the installer writes are defaults a user may edit
// without forfeiting ownership. Doctor validates the same identifying
// subset, so tolerance here is intent, not drift.
export function codexPluginEntryOwned(entry) {
  return isRecord(entry)
    && entry.name === PLUGIN_NAME
    && entry.source?.source === CODEX_PLUGIN_SOURCE.source
    && entry.source?.path === CODEX_PLUGIN_SOURCE.path;
}

// A link target is "ours" when the directory it points at identifies itself
// as the current npm artifact or the legacy unscoped checkout. Host plugin
// identity remains PLUGIN_NAME; ownership never rests on path names alone.
export function packageLooksOwned(target) {
  try {
    if (!fs.statSync(target).isDirectory()) return false;
    const pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
    return isRecord(pkg)
      && OWNED_NPM_PACKAGE_NAMES.includes(pkg.name)
      && fs.statSync(path.join(target, 'SKILL.md')).isFile();
  } catch {
    return false;
  }
}

// Residual-detection markers for installations the 0.4 installer can no
// longer manage. Doctor greps host settings for live hook wiring (the old
// legacy installer embedded these tokens in every command it wrote) and
// checks the retired identities' canonical paths — detection stays even
// though the cleanup transformations are gone, so a machine is never called
// healthy while pre-0.4 wiring is still firing hooks.
export const LEGACY_HOOK_SETTINGS_FILES = Object.freeze([
  ['.claude', 'settings.json'],
  ['.codex', 'hooks.json'],
  ['.cursor', 'hooks.json'],
]);
export const LEGACY_HOOK_MARKERS = Object.freeze([
  'dale-hook',
  '/dale/hooks/',
  'task-work-helper-hook',
  '/task-work-helper/hooks/',
  'clickup-work-helper-hook',
  '/clickup-work-helper/hooks/',
]);
export const RETIRED_RESIDUE_PATHS = Object.freeze([
  ['.task-work-helper', 'install-state.json'],
  ['.clickup-work-helper', 'install-state.json'],
  ['plugins', 'task-work-helper'],
  ['plugins', 'clickup-work-helper'],
  ['.cursor', 'plugins', 'local', 'task-work-helper'],
  ['.cursor', 'plugins', 'local', 'clickup-work-helper'],
]);

export function assertBackupDestination(file) {
  if (!fs.existsSync(file)) return;
  const backup = `${file}.bak`;
  try {
    const backupStat = fs.lstatSync(backup);
    if (!backupStat.isFile() || backupStat.isSymbolicLink()) {
      throw new Error(`${backup} must be absent or a regular non-symlink file; leaving it untouched`);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

// The one installer JSON writer (B-R62): identical-content writes are
// skipped, the existing mode is preserved (0o600 for new files), a .bak of
// the previous content is kept, and the durable write itself (fsync of file
// and directory, atomic rename) is the shared atomic-write leaf.
export function writeInstallerJson(file, data) {
  // The final path component must itself be a regular file or absent: a
  // symlink here would be silently replaced by a real file on rename.
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`${file} must be absent or a regular non-symlink file; leaving it untouched`);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === serialized) return false;
  let mode = 0o600;
  try { mode = fs.statSync(file).mode & 0o777; } catch { /* new file */ }
  if (fs.existsSync(file)) {
    assertBackupDestination(file);
    fs.copyFileSync(file, `${file}.bak`);
    fs.chmodSync(`${file}.bak`, mode);
  }
  atomicWriteJson(file, data, mode);
  return true;
}
