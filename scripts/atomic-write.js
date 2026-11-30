'use strict';

// The single durable atomic write for every DALE state file. CommonJS on
// purpose (sibling of directory-lock.js) so the fail-silent hooks can require
// it and the ESM CLIs can import it — the recipe used to exist five times
// with four different durability guarantees, and the weakest copies were the
// ones holding a Google refresh token and the hook state.
//
// The guarantee, in order:
//   1. write to a fresh temp file in the SAME directory (rename is only
//      atomic within a filesystem),
//   2. `wx` so a stale/hostile temp name is never followed or truncated,
//   3. fsync the file, so the rename cannot expose an empty or half-written
//      inode after a power loss,
//   4. rename over the target,
//   5. fsync the directory, so the rename itself is durable,
//   6. unlink the temp file on any failure, so a full disk or an EACCES does
//      not leave litter next to the real file.
//
// Steps 3 and 5 are what the hook/nudge/connection copies were missing: a
// crash after an un-fsynced rename can leave the *renamed* file truncated,
// which for google-calendar.json means a silently lost refresh token.

const fs = require('fs');
const path = require('path');

const DEFAULT_MODE = 0o600;
const DIRECTORY_MODE = 0o700;

function atomicWriteFile(file, contents, mode = DEFAULT_MODE) {
  const resolved = path.resolve(file);
  const directory = path.dirname(resolved);
  fs.mkdirSync(directory, { recursive: true, mode: DIRECTORY_MODE });
  const temporary = path.join(
    directory,
    `.${path.basename(resolved)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  let handle;
  try {
    handle = fs.openSync(temporary, 'wx', mode);
    fs.writeFileSync(handle, contents, 'utf8');
    fs.fsyncSync(handle);
    fs.closeSync(handle);
    handle = null;
    // openSync's mode argument is masked by the process umask; chmod is not.
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, resolved);
    let directoryHandle;
    try {
      directoryHandle = fs.openSync(directory, 'r');
      fs.fsyncSync(directoryHandle);
    } catch {
      // Some platforms do not allow fsync on directories.
    } finally {
      if (directoryHandle !== undefined) {
        try { fs.closeSync(directoryHandle); } catch { /* best effort */ }
      }
    }
  } catch (error) {
    if (handle !== null && handle !== undefined) {
      try { fs.closeSync(handle); } catch { /* best effort */ }
    }
    try { fs.unlinkSync(temporary); } catch { /* best effort */ }
    throw error;
  }
}

// Pretty-printed with a trailing newline: these files are read by humans and
// by `git diff` often enough that the newline is worth pinning, and every
// consumer parses with JSON.parse, which ignores it.
function atomicWriteJson(file, value, mode = DEFAULT_MODE) {
  atomicWriteFile(file, `${JSON.stringify(value, null, 2)}\n`, mode);
}

module.exports = { atomicWriteFile, atomicWriteJson };
