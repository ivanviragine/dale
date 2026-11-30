// Shared between test/codex-sandbox.test.mjs (the read-only half of #90) and
// test/setup-sandbox.test.mjs (the write half). It lives in its own module
// rather than being imported across test files, which would re-run one
// suite's tests inside the other's process.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PROJECT_ROOT } from './helpers.mjs';

export const TABLE = 'sandbox_workspace_write';
export const KEY = 'network_access';

// A `config.toml` shaped like the messy real thing: quoted-dotted headers,
// `[features]`, free-form comments, a multi-line array holding a bracket
// inside a string, an `[mcp_servers.*.env]` secret, a `"""` block that spells
// out the very table this feature edits, and a `'''` block holding a decoy
// header. Nothing in here may be reordered, reformatted, or leaked.
export const REAL_WORLD = readFileSync(join(PROJECT_ROOT, 'test', 'fixtures', 'codex-config.toml'), 'utf8');
export const SECRET = 'pk_secret_do_not_leak_11111';

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}
