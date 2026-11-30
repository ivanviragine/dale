// Shared "was this module invoked as the CLI entry point?" test.
//
// Node realpath-resolves an entry module's URL while process.argv[1] keeps the
// spelling the user typed. Under a symlinked plugin root — which the native
// install itself creates, see nativeLinkPaths() in ./install-spec.mjs — the
// naive `import.meta.url === pathToFileURL(process.argv[1]).href` comparison
// fails, main() never runs, and the CLI exits 0 having printed nothing. Per
// ./cli-exit-codes.mjs, exit 0 means "complete evidence", so callers read that
// silence as an authoritative empty result.
//
// Compare realpaths, keeping the plain resolved path as a fast path and as a
// fallback for an argv[1] that does not exist on disk.
//
// WHEN TO USE IT (the convention, enforced by module-contracts.test.mjs):
// a CLI that EXPORTS anything guards its main() with this, so a test or a
// sibling can import those exports without running the command. A CLI that
// exports nothing does NOT guard — there is nothing to import, so the guard
// buys no isolation and only adds the failure mode this helper exists to
// mitigate: a mismatch means the process exits 0 having printed nothing.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function isCliEntry(importMetaUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  const resolved = path.resolve(entry);
  if (pathToFileURL(resolved).href === importMetaUrl) return true;
  try {
    return pathToFileURL(fs.realpathSync(resolved)).href === importMetaUrl;
  } catch {
    return false;
  }
}
