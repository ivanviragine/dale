'use strict';

// Shared parser for `git status --porcelain=v1 -z --untracked-files=all`.
// CommonJS on purpose, like activity-events.js and directory-lock.js: the
// fail-silent hooks require() it and the ESM CLIs import it.
//
// -z mode disables Git's C-style path quoting, so filenames containing
// spaces, quotes, newlines, or the literal " -> " arrive byte-exact. The one
// structural subtlety lives here so no caller re-implements it: a rename or
// copy record is followed by a second NUL-terminated record carrying the
// ORIGINAL path. The first record's path is the destination — the changed
// file consumers care about — and the original is consumed without being
// reported as its own entry.

function parsePorcelainZ(output) {
  const entries = [];
  const staged = [];
  const unstaged = [];
  const untracked = [];
  const records = String(output || '').split('\0');
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (!record || record.length < 3) continue;
    const x = record[0];
    const y = record[1];
    const file = record.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') index++;
    entries.push({ x, y, file });
    if (x === '?' && y === '?') untracked.push(file);
    else {
      if (x !== ' ' && x !== '?') staged.push(file);
      if (y !== ' ' && y !== '?') unstaged.push(file);
    }
  }
  return { entries, staged, unstaged, untracked };
}

module.exports = { parsePorcelainZ };
