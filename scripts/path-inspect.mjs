// Physical-path inspection: what a path REALLY is once symbolic links are
// resolved, and whether it stays inside a boundary its caller declared.
//
// Split out of setup-core.mjs, which had grown five unrelated jobs. These
// three are one job: every installer and config write in this repository is
// gated on "is this path what it claims to be, and is it under the root I
// said it would be under?" — a lexical `path.relative` answer alone is not
// that, because a symlinked ancestor makes a contained-looking path resolve
// somewhere else entirely.
//
// The shape is uniform: `{ ok: false, path, problem }` on refusal, so a
// caller can quote `problem` straight into a "leaving it untouched" message.

import fs from 'node:fs';
import path from 'node:path';

export const NPM_MANAGED_NATIVE_INSTALL_REFUSAL = 'This DALE package is inside an npm-managed node_modules tree. npm installs are terminal-only and cannot be used for native agent integration; use a durable source checkout or a supported marketplace installation.';

export function npmManagedNativeInstallRefusal(inspected) {
  return `${inspected.path} resolves to ${inspected.physicalPath}: ${NPM_MANAGED_NATIVE_INSTALL_REFUSAL}`;
}

// Walks up to the closest EXISTING ancestor before resolving, so a target
// that does not exist yet (the common case for an installer) still gets a
// truthful physical path instead of an ENOENT.
export function inspectPhysicalPath(candidate, { followFinal = true } = {}) {
  const target = path.resolve(candidate);
  let existingAncestor = followFinal ? target : path.dirname(target);
  while (true) {
    try {
      fs.lstatSync(existingAncestor);
      break;
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        return { ok: false, path: target, problem: 'has an unreadable existing ancestor' };
      }
      const parent = path.dirname(existingAncestor);
      if (parent === existingAncestor) break;
      existingAncestor = parent;
    }
  }
  try {
    const realAncestor = fs.realpathSync(existingAncestor);
    const suffix = path.relative(existingAncestor, target);
    const physicalPath = path.resolve(realAncestor, suffix);
    let identity = null;
    try {
      const stat = fs.statSync(target);
      identity = { device: stat.dev, inode: stat.ino };
    } catch {
      // The target does not exist yet.
    }
    return { ok: true, path: target, physicalPath, existingAncestor, realAncestor, identity };
  } catch {
    return { ok: false, path: target, problem: 'has an unreadable existing ancestor' };
  }
}

// Native host registrations must never outlive the root they target. npm can
// replace project-local, global, and one-shot cache trees independently of
// DALE, so an exact node_modules component in the PHYSICAL path makes that
// root ephemeral. Inspecting first prevents lexical aliases and any number of
// symlink hops from hiding the component; exact components keep similarly
// named durable directories such as my-node_modules-cache valid.
export function inspectNpmManagedRoot(candidate) {
  const inspected = inspectPhysicalPath(candidate);
  if (!inspected.ok) return inspected;
  const components = inspected.physicalPath
    .slice(path.parse(inspected.physicalPath).root.length)
    .split(path.sep)
    .filter(Boolean);
  return { ...inspected, npmManaged: components.includes('node_modules') };
}

function isOutsideRelative(rel) {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

// Containment checked twice: lexically first (cheap, catches `../`), then
// physically (catches the symlinked ancestor a lexical check cannot see).
export function inspectContainedPath(root, candidate, { followFinal = true } = {}) {
  const boundary = path.resolve(root);
  const target = path.resolve(candidate);
  const lexicalRelative = path.relative(boundary, target);
  if (isOutsideRelative(lexicalRelative)) {
    return { ok: false, path: target, problem: `escapes declared root ${boundary}` };
  }
  const inspectedBoundary = inspectPhysicalPath(boundary);
  if (!inspectedBoundary.ok) return inspectedBoundary;
  const inspectedTarget = inspectPhysicalPath(target, { followFinal });
  if (!inspectedTarget.ok) return inspectedTarget;
  const physicalRelative = path.relative(inspectedBoundary.physicalPath, inspectedTarget.physicalPath);
  if (isOutsideRelative(physicalRelative)) {
    return { ok: false, path: target, problem: `escapes declared root ${boundary} through a symbolic-link ancestor` };
  }
  return {
    ...inspectedTarget,
    boundary,
    physicalBoundary: inspectedBoundary.physicalPath,
    lexicalRelative,
  };
}

// The repository-relative case: a configured task-file path must be
// relative, must land inside the repository, and — when it already exists —
// must be a regular file, never a symbolic link pointing out of the tree.
export function inspectRepositoryFilePath(root, configuredPath) {
  const repositoryRoot = path.resolve(root);
  if (path.isAbsolute(configuredPath)) {
    return { ok: false, problem: 'must be relative to the repository' };
  }
  const target = path.resolve(repositoryRoot, configuredPath);
  const relative = path.relative(repositoryRoot, target);
  if (!relative || isOutsideRelative(relative)) {
    return { ok: false, problem: 'must resolve to a file inside the repository' };
  }
  const containment = inspectContainedPath(repositoryRoot, target);
  if (!containment.ok) {
    const problem = containment.problem.includes('through a symbolic-link ancestor')
      ? 'escapes the repository through a symbolic-link ancestor'
      : containment.problem;
    return { ok: false, problem };
  }

  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) return { ok: false, problem: 'must not be a symbolic link' };
    if (!stat.isFile()) return { ok: false, problem: 'must be a regular file when it already exists' };
    return { ok: true, path: target, relative, exists: true };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, path: target, relative, exists: false };
    return { ok: false, problem: 'is not readable' };
  }
}
