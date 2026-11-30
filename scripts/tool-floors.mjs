// Declared support floors for the runtime and external tools DALE drives,
// each pinned to the concrete capability that sets it. Doctor compares live
// versions against these; floors are support declarations surfaced as
// diagnostics, never startup gates — hooks stay fail-silent and CLIs
// fail-open regardless of what is installed.

export const TOOL_FLOORS = Object.freeze({
  node: Object.freeze({
    floor: '22.0.0',
    why: 'The release validation gate covers the Node 22 LTS floor.',
  }),
  git: Object.freeze({
    floor: '2.15.0',
    why: 'GIT_OPTIONAL_LOCKS=0 is honored from 2.15; older Git takes index locks during observational hook probes',
  }),
  gh: Object.freeze({
    // https://github.com/cli/cli/releases/tag/v2.94.0 ("Issue types,
    // sub-issues, and relationships in gh issue").
    floor: '2.94.0',
    why: 'gh issue create --parent and the parent JSON field (Issues 2.0 sub-issues) ship in 2.94.0',
  }),
  codex: Object.freeze({
    // Unlike the capability floors above, this one is a verification
    // snapshot: bump it whenever a newer release gets a full live check.
    floor: '0.147.0',
    why: 'oldest release live-verified end-to-end with the packaged hooks (2026-08-12); older releases may work but are unverified',
  }),
});

// First x.y or x.y.z anywhere in the text — tolerant of banners like
// "gh version 2.96.0 (2026-07-02)" and "git version 2.50.1 (Apple Git-155)".
// Exported for tests only outside this module: real version banners are pinned here
// so a floor comparison can never silently become lexicographic.
export function parseVersion(text) {
  const match = String(text || '').match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

// true / false when both sides parse; null when the actual version cannot be
// read (callers report "could not determine", never a false failure).
export function versionAtLeast(actual, floor) {
  const left = parseVersion(actual);
  const right = parseVersion(floor);
  if (!left || !right) return null;
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return true;
}
