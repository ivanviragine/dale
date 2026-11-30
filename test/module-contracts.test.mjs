import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PROJECT_ROOT } from './helpers.mjs';

import {
  remoteTimeoutMs, subprocessErrorMessage, subprocessTimedOut, timeoutMetadata, transportErrorMetadata,
} from '../scripts/remote-timeout.mjs';
import { ghReportedNoPullRequest } from '../scripts/github-cli.mjs';
import {
  classifyClickupAuth, classifyGithubAuth, isAuthRejectionText, isNetworkFailureText, needsPlainAuthFallback,
} from '../scripts/provider-auth.mjs';
import { codexSandboxEnv, describeCodexNetworkPosture, readCodexConfig } from '../scripts/codex-sandbox.mjs';
import { codexHome } from '../scripts/session-evidence.mjs';
import { applyTomlEdit, planBooleanEdit, scanToml, tomlEntry } from '../scripts/toml-lite.mjs';
import { TOOL_FLOORS, parseVersion, versionAtLeast } from '../scripts/tool-floors.mjs';
import { compact, oneLine } from '../scripts/text.mjs';
import * as setupCore from '../scripts/setup-core.mjs';
import * as taskStoreCommon from '../scripts/task-store/common.mjs';
import { normalize as normalizeClickupTask, resolveClickupStatusTarget } from '../scripts/task-store/clickup.mjs';

const require = createRequire(import.meta.url);
const fs = require('node:fs');
const { mergeConfigLayers } = require('../scripts/config-merge.js');
const { atomicWriteFile, atomicWriteJson } = require('../scripts/atomic-write.js');
const { isRecord } = require('../scripts/records.js');
const {
  normalizeClickupNudgeSuppressStatuses, normalizePrimaryCheckoutGuard, normalizeNudgeConfig, workflowConfigProblems,
} = require('../scripts/config-validation.js');
const {
  primaryStatusAlias, statusAliasValues, statusMatchesAlias,
} = require('../scripts/clickup-status-aliases.js');
const { parsePorcelainZ } = require('../scripts/porcelain.js');
const { resolveHost, preToolAllow } = require('../hooks/host-output.js');

function scratchDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dale-contracts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('configuration merge keeps independently overridden tracker and standup-template fields', () => {
  const merged = mergeConfigLayers({
    tracker: { github: { repository: 'acme/global' }, clickup: { listId: 'global-list', nudgeSuppressStatuses: ['doing'], statusAliases: { inProgress: 'doing', review: 'reviewing', done: 'closed' } } },
    standup: { template: { headings: { today: 'Global today' }, optionalSections: { calendar: false } } },
  }, {
    tracker: { github: { repository: 'acme/project' }, clickup: { nudgeSuppressStatuses: ['peer review'], statusAliases: { review: 'peer review' } } },
    standup: { template: { headings: { blockers: 'Project blockers' }, optionalSections: { calendar: true } } },
  });
  assert.deepEqual(merged.tracker.github, { repository: 'acme/project' });
  assert.deepEqual(merged.tracker.clickup, {
    listId: 'global-list', nudgeSuppressStatuses: ['peer review'], statusAliases: { inProgress: 'doing', review: 'peer review', done: 'closed' },
  });
  assert.deepEqual(merged.standup.template.headings, { today: 'Global today', blockers: 'Project blockers' });
  assert.deepEqual(merged.standup.template.optionalSections, { calendar: true });

  // Repository overrides must win even when global and repo use different alias spellings.
  const { clickupListConfig, githubRepositoryDeclared } = require('../scripts/tracker-config.js');
  const repoAliasWins = mergeConfigLayers({
    tracker: { github: { repository: 'acme/global' }, clickup: { listId: 'global-list' } },
  }, {
    tracker: { github: { repo: 'acme/local' }, clickup: { list: 'local-list' } },
  });
  assert.equal(githubRepositoryDeclared(repoAliasWins.tracker.github), 'acme/local');
  assert.equal(clickupListConfig(repoAliasWins.tracker.clickup), 'local-list');
  assert.equal(Object.hasOwn(repoAliasWins.tracker.github, 'repository'), false);
  assert.equal(Object.hasOwn(repoAliasWins.tracker.clickup, 'listId'), false);

  const canonicalAliasWins = mergeConfigLayers({
    tracker: { github: { repo: 'acme/global' }, clickup: { list: 'global-list' } },
  }, {
    tracker: { github: { repository: 'acme/local' }, clickup: { listId: 'local-list' } },
  });
  assert.equal(githubRepositoryDeclared(canonicalAliasWins.tracker.github), 'acme/local');
  assert.equal(clickupListConfig(canonicalAliasWins.tracker.clickup), 'local-list');
  assert.equal(Object.hasOwn(canonicalAliasWins.tracker.github, 'repo'), false);
  assert.equal(Object.hasOwn(canonicalAliasWins.tracker.clickup, 'list'), false);
});

test('ClickUp status aliases accept multiple done workspace statuses', () => {
  const config = { statusAliases: { done: ['complete', 'ready for qa'] } };
  assert.equal(normalizeClickupTask({ id: '1', name: 'QA', status: 'ready for qa' }, config).state, 'done');
  assert.equal(normalizeClickupTask({ id: '2', name: 'Complete', status: 'complete' }, config).state, 'done');
  assert.equal(normalizeClickupTask({ id: '3', name: 'Active', status: 'in progress' }, config).state, 'open');
  assert.equal(resolveClickupStatusTarget(config.statusAliases, 'done'), 'complete');
  assert.ok(statusMatchesAlias('Ready For QA', config.statusAliases.done));
  assert.deepEqual(statusAliasValues([], 'in progress'), ['in progress']);
  assert.deepEqual(statusAliasValues([42, ''], 'in progress'), ['in progress']);
  assert.equal(primaryStatusAlias([], 'in progress'), 'in progress');
  assert.equal(primaryStatusAlias([42], 'in progress'), 'in progress');
  assert.ok(statusMatchesAlias('in progress', [], 'in progress'));
  assert.ok(statusMatchesAlias('in progress', [42], 'in progress'));
  assert.deepEqual(
    normalizeClickupNudgeSuppressStatuses({ tracker: { clickup: { statusAliases: { inProgress: [] } } } }),
    ['in progress', 'in review', 'blocked'],
  );
  const oversizeList = Array.from({ length: 40 }, (_, i) => `status-${i}`);
  assert.equal(statusAliasValues(oversizeList).length, 32);
  assert.ok(workflowConfigProblems({
    tracker: { clickup: { statusAliases: { done: ['complete', ''] } } },
  }).some((problem) => problem.path === 'tracker.clickup.statusAliases'));
});

test('task-envelope due dates preserve calendar dates and normalize instants', () => {
  assert.equal(taskStoreCommon.normalizeDate('2026-09-13'), '2026-09-13');
  assert.equal(taskStoreCommon.normalizeDate('2026-09-13T02:30:00-03:00'), '2026-09-13T05:30:00.000Z');
  assert.equal(taskStoreCommon.normalizeDate(String(Date.parse('2026-09-13T05:30:00Z'))), '2026-09-13T05:30:00.000Z');
  assert.equal(taskStoreCommon.normalizeDate('not-a-date'), null);
  assert.equal(normalizeClickupTask({ id: 'date-only', name: 'Date only', due_date: '2026-09-13' }).dueDate, '2026-09-13');
});

test('config, host resolution, and timeout helpers retain their explicit safe fallbacks', () => {
  assert.deepEqual(normalizePrimaryCheckoutGuard({ primaryCheckoutGuard: { block: ['JS', '.js', ''] } }).block, ['.js']);
  assert.equal(normalizeNudgeConfig({}, { dirtyFileThreshold: { remind: 5 }, minutesThreshold: 30, startedMinutesThreshold: 10 }).mode, 'remind');
  assert.deepEqual(normalizeClickupNudgeSuppressStatuses({
    tracker: { clickup: { statusAliases: { inProgress: 'Doing', review: 'Peer Review', blocked: 'On Hold' } } },
  }), ['doing', 'peer review', 'on hold']);
  assert.deepEqual(normalizeClickupNudgeSuppressStatuses({
    tracker: { clickup: { nudgeSuppressStatuses: [' Quality\t Gate ', 'quality  gate'] } },
  }), ['quality gate']);
  assert.deepEqual(normalizeClickupNudgeSuppressStatuses({
    tracker: { clickup: { nudgeSuppressStatuses: [] } },
  }), []);
  assert.deepEqual(normalizeClickupNudgeSuppressStatuses({
    tracker: { clickup: { nudgeSuppressStatuses: 'not-an-array', statusAliases: { inProgress: 'Doing' } } },
  }), ['doing', 'in review', 'blocked']);
  assert.ok(workflowConfigProblems({
    tracker: { clickup: { nudgeSuppressStatuses: 'doing' } },
  }).some((problem) => problem.path === 'tracker.clickup.nudgeSuppressStatuses'));
  // Host resolution is argv-only (B-R67): stdin shape never selects a host,
  // and a missing or unrecognized --host falls back to the claude schema.
  const originalArgv = process.argv;
  try {
    process.argv = [...originalArgv.slice(0, 2), '--host=cursor'];
    assert.equal(resolveHost(), 'cursor');
    assert.deepEqual(preToolAllow(), { permission: 'allow' });
    process.argv = [...originalArgv.slice(0, 2), '--host=codex'];
    assert.equal(resolveHost(), 'codex');
    assert.equal(preToolAllow(), null);
    process.argv = originalArgv.slice(0, 2);
    assert.equal(resolveHost(), 'claude');
    process.argv = [...originalArgv.slice(0, 2), '--host=surprise'];
    assert.equal(resolveHost(), 'claude');
  } finally {
    process.argv = originalArgv;
  }
  assert.equal(remoteTimeoutMs({ DALE_REMOTE_TIMEOUT_MS: '1234' }), 1234);
  assert.equal(remoteTimeoutMs({ DALE_REMOTE_TIMEOUT_MS: '9' }), 60_000);
  assert.equal(remoteTimeoutMs({ DALE_REMOTE_TIMEOUT_MS: '120000' }), 120_000);
  assert.equal(subprocessTimedOut({ error: { code: 'ETIMEDOUT' } }), true);
  assert.deepEqual(timeoutMetadata('gh', 120, { signal: 'SIGTERM' }), {
    code: 'TRANSPORT_TIMEOUT', transport: 'gh', timeoutMs: 120, exitCode: null, signal: 'SIGTERM', message: 'gh timed out after 120ms',
  });
});

test('one subprocess transport envelope serves spawnSync results and thrown exec errors alike', () => {
  // A spawnSync result: nonzero exit, no Node-level error. standup's copy
  // reported COMMAND_FAILED here and INTERNAL_ERROR when `status` was null;
  // both are gone — an exit status belongs in exitCode, not in code.
  assert.deepEqual(transportErrorMetadata({ status: 2, signal: null, stderr: 'auth expired\n', stdout: '' }, 'gh', 60_000), {
    code: 'TRANSPORT_ERROR', transport: 'gh', exitCode: 2, signal: null, message: 'auth expired',
  });
  assert.deepEqual(transportErrorMetadata({ status: null, signal: 'SIGTERM', stderr: '', stdout: '' }, 'gh', 60_000), {
    code: 'TRANSPORT_ERROR', transport: 'gh', exitCode: null, signal: 'SIGTERM', message: 'gh failed',
  });
  // A spawn-level failure keeps its own string code; the numeric exec code
  // that normalizeExecError moves to .status never becomes one.
  assert.deepEqual(transportErrorMetadata({ error: { code: 'ENOENT', message: 'spawnSync gh ENOENT' } }, 'gh', 60_000), {
    code: 'ENOENT', transport: 'gh', exitCode: null, signal: null, message: 'spawnSync gh ENOENT',
  });
  // A thrown execFileSync error carries the same fields at the top level.
  assert.deepEqual(transportErrorMetadata(
    Object.assign(new Error('boom'), { status: 1, stdout: '{"error":"nope"}', stderr: '' }),
    'git',
    2_000,
    'Git worktree lookup failed',
  ), {
    code: 'TRANSPORT_ERROR', transport: 'git', exitCode: 1, signal: null, message: '{"error":"nope"}',
  });
  // A timeout is reported as a timeout, never as a generic transport error.
  assert.deepEqual(transportErrorMetadata({ error: { code: 'ETIMEDOUT' }, signal: 'SIGTERM' }, 'gh', 120), {
    code: 'TRANSPORT_TIMEOUT', transport: 'gh', timeoutMs: 120, exitCode: null, signal: 'SIGTERM',
    message: 'gh timed out after 120ms',
  });
  // `transport` is unconditional: work-status used to omit it when null.
  assert.equal('transport' in transportErrorMetadata({ status: 1 }, 'task-store', 65_000), true);
  // The 1,000-character bound applies to every site; task-store/common's copy
  // was the only unbounded one.
  const flood = transportErrorMetadata({ status: 1, stderr: 'x'.repeat(5_000) }, 'cup', 60_000);
  assert.equal(flood.message.length, 1_000);
  // stderr, then stdout, then the Node-level message.
  assert.equal(subprocessErrorMessage({ stderr: '  ', stdout: 'from stdout' }, 'fallback'), 'from stdout');
  assert.equal(subprocessErrorMessage({ error: { message: 'spawn failed' } }, 'fallback'), 'spawn failed');
  assert.equal(subprocessErrorMessage({}, 'fallback'), 'fallback');
});

test('a sibling CLI gets its own full budget plus headroom, and its envelope is read first', async () => {
  const { CHILD_CLI_HEADROOM_MS, childCliTimeoutMs, readCliReply } = await import('../scripts/child-cli.mjs');

  // The drift that was a bug: activity-reconcile allowed a task-store child
  // exactly REMOTE_TIMEOUT_MS, so the parent killed a child that legitimately
  // spent its whole remote budget. Startup and serialization happen outside
  // that budget, so a parent has to add headroom.
  assert.equal(childCliTimeoutMs({ DALE_REMOTE_TIMEOUT_MS: '30000' }), 30_000 + CHILD_CLI_HEADROOM_MS);
  assert.ok(childCliTimeoutMs({}) > remoteTimeoutMs({}));

  // A DALE CLI reports a structured failure on stdout AND exits nonzero, so
  // the envelope must be read before a nonzero exit is called a transport
  // failure — otherwise a clear "task not found" reads as "the command died".
  const failed = readCliReply({
    stdout: JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'no such task' } }),
    status: 1,
  }, 'task-store', 65_000);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.error, { code: 'NOT_FOUND', message: 'no such task', exitCode: 1 });

  const succeeded = readCliReply({ stdout: '{"ok":true,"data":[]}', status: 0 }, 'task-store', 65_000);
  assert.deepEqual(succeeded, { ok: true, envelope: { ok: true, data: [] }, error: null });

  // A nonzero exit with no parsable envelope is a transport failure; a clean
  // exit with unparsable output is the child breaking its own contract.
  const died = readCliReply({ stdout: '', stderr: 'boom', status: 3 }, 'task-store', 65_000);
  assert.equal(died.error.code, 'TRANSPORT_ERROR');
  assert.equal(died.error.exitCode, 3);
  assert.equal(readCliReply({ stdout: 'not json', status: 0 }, 'task-store', 65_000).error.code, 'INVALID_JSON');
});

// A failed probe is `probeFailure`; only the fields the classifier reads vary.
function probeFailure(fields = {}) {
  return { ok: false, missing: false, status: 1, signal: null, stdout: '', stderr: '', timedOut: false, ...fields };
}

test('provider auth classification separates an unreachable host from a rejected credential', () => {
  // The reported bug (#89): a network-denied sandbox answers `fetch failed`
  // with a payload, and doctor called it "missing or invalid" credentials.
  assert.equal(classifyClickupAuth(probeFailure({
    stdout: '{"authenticated":false,"error":"fetch failed"}',
  })), 'unreachable');
  // DNS, in the three shapes Node and the CLIs produce.
  for (const stderr of [
    'getaddrinfo ENOTFOUND api.clickup.com',
    'request to https://api.clickup.com failed, reason: getaddrinfo EAI_AGAIN api.clickup.com',
    'Error: getaddrinfo failed',
  ]) {
    assert.equal(classifyClickupAuth(probeFailure({ stderr })), 'unreachable', stderr);
  }
  // A timeout is classifiable two ways: the CLI said so, or runQuiet killed
  // the probe and only the derived flag knows (result.error used to be
  // dropped, which is why this was invisible).
  assert.equal(classifyClickupAuth(probeFailure({ stderr: 'ClickUp request timed out' })), 'unreachable');
  assert.equal(classifyClickupAuth(probeFailure({ status: null, signal: 'SIGTERM', timedOut: true })), 'unreachable');

  // A well-formed payload is trusted over the exit status in both directions.
  assert.equal(classifyClickupAuth(probeFailure({ stdout: '{"authenticated":true}' })), 'authenticated');
  assert.equal(classifyClickupAuth({ ...probeFailure(), ok: true, status: 0, stdout: '{"authenticated":false,"error":"401"}' }), 'unauthenticated');
  // A payload larger than the 1,000-character classification bound still
  // parses: the bound applies to the classified text, never to JSON.parse.
  assert.equal(classifyClickupAuth(probeFailure({
    stdout: JSON.stringify({ authenticated: false, error: 'fetch failed', noise: 'x'.repeat(4_000) }),
  })), 'unreachable');

  // A genuine rejection keeps today's credentials verdict.
  for (const stderr of ['HTTP 401: Token invalid', 'unauthorized', 'invalid token', 'OAuth token was revoked']) {
    assert.equal(classifyClickupAuth(probeFailure({ stderr })), 'unauthenticated', stderr);
  }
  // Auth markers are tested BEFORE network markers: text matching both
  // resolves to the louder, pre-existing branch, never to a silent warn.
  assert.equal(classifyClickupAuth(probeFailure({ stderr: 'HTTP 401 unauthorized (fetch failed)' })), 'unauthenticated');
  assert.equal(classifyGithubAuth(probeFailure({ stderr: 'not logged in; connection timed out' })), 'unauthenticated');
  // There is no `unknown` state: an unclassifiable failure stays on the
  // credentials branch, so this can only move a failure off it on a positive
  // network match.
  assert.equal(classifyClickupAuth(probeFailure({ stderr: 'cup exploded' })), 'unauthenticated');
  assert.equal(classifyClickupAuth(probeFailure()), 'unauthenticated');

  // A missing executable is neither, and no probe text can make it either.
  assert.equal(classifyClickupAuth({ ok: false, missing: true, status: null, signal: null, stdout: '', stderr: '', timedOut: false }), 'missing');
  assert.equal(classifyGithubAuth({ ok: false, missing: true, status: null, signal: null, stdout: '', stderr: '', timedOut: false }), 'missing');

  // gh has no --json; it classifies from stderr alone.
  assert.equal(classifyGithubAuth({ ...probeFailure(), ok: true, status: 0 }), 'authenticated');
  assert.equal(classifyGithubAuth(probeFailure({ stderr: 'dial tcp: connect: ECONNREFUSED' })), 'unreachable');
  assert.equal(classifyGithubAuth(probeFailure({ stderr: 'You are not logged into any GitHub hosts.' })), 'unauthenticated');
  // gh reports authentication on stderr even when it succeeds; a passing
  // probe is never re-classified from its text.
  assert.equal(classifyGithubAuth({ ...probeFailure(), ok: true, status: 0, stderr: 'Token: gho_****\n- Active account: true' }), 'authenticated');
});

test('the plain cup auth fallback runs only for a probe that ran and answered without an envelope', () => {
  // An older `cup` rejecting the flag is the only reason the fallback exists.
  assert.equal(needsPlainAuthFallback(probeFailure({ status: 2, stderr: "unknown option '--json'" })), true);
  assert.equal(needsPlainAuthFallback(probeFailure({ stdout: 'Authenticated as tester', status: 0, ok: true })), true);
  // A well-formed envelope already answered; re-running would only cost time.
  assert.equal(needsPlainAuthFallback(probeFailure({ stdout: '{"authenticated":false,"error":"fetch failed"}' })), false);
  assert.equal(needsPlainAuthFallback(probeFailure({ stdout: '{"authenticated":true}' })), false);
  // Never after a timeout or a missing executable: a blind re-run would spend
  // runQuiet's whole budget twice on exactly the sandboxed case (#89).
  assert.equal(needsPlainAuthFallback(probeFailure({ status: null, signal: 'SIGTERM', timedOut: true })), false);
  assert.equal(needsPlainAuthFallback({ ok: false, missing: true, status: null, signal: null, stdout: '', stderr: '', timedOut: false }), false);
});

test('provider auth markers stay specific enough not to convert a real failure into a warning', () => {
  // The one regression this must not introduce: a loose marker firing on
  // ordinary help or status text downgrades a genuine `fail` to a `warn`.
  for (const text of [
    'Usage: cup auth [--timeout <ms>]',
    'proxy: none configured',
    'certificate: pinned',
    'Idle timeout disabled',
    'TLS certificate verification is enabled through the system proxy',
    // gh's "not found" wording sits one word away from the DNS marker.
    'Could not resolve to a PullRequest with the number of 42',
    'Connection pooling: enabled',
    // An HTTP status proves the host answered, so axios' wording for a
    // response it received is not a reachability failure — classifying it as
    // one would tell the user to open up sandbox networking over a 404.
    'Request failed with status code 404',
    'Request failed with status code 500',
    'ClickUp request failed with HTTP status 429',
    'Request failed with response status code 502',
  ]) {
    assert.equal(isNetworkFailureText(text), false, text);
  }
  for (const text of [
    'fetch failed', 'socket hang up', 'network is unreachable', 'ETIMEDOUT',
    'self signed certificate in certificate chain',
    // The bare phrase keeps its transport meaning; only the status form is excluded.
    'request failed: Client network socket disconnected before secure TLS connection was established',
    // …and the exclusion is scoped to that phrase, so a proxy tunnel failure
    // that quotes a status still reads as unreachable.
    'tunneling socket could not be established, statusCode=407',
  ]) {
    assert.equal(isNetworkFailureText(text), true, text);
  }
  // `gh` is a Go program and shares none of Node's wording, so the GitHub half
  // of this classifier depends on Go's dial vocabulary being covered too.
  for (const text of [
    'dial tcp: lookup api.github.com: no such host',
    'dial tcp 140.82.121.5:443: connect: connection refused',
    'dial tcp 140.82.121.5:443: i/o timeout',
    'read tcp 10.0.0.2:52000->140.82.121.5:443: read: connection reset by peer',
    'connect: no route to host',
    'x509: certificate signed by unknown authority',
    'error connecting to api.github.com — check your internet connection or https://githubstatus.com',
    "fatal: unable to access 'https://github.com/': Could not resolve host: github.com",
  ]) {
    assert.equal(isNetworkFailureText(text), true, text);
  }
  // Error codes match as whole tokens, not as substrings.
  assert.equal(isNetworkFailureText('ENOTFOUNDX'), false);
  assert.equal(isNetworkFailureText('XETIMEDOUT'), false);

  assert.equal(isAuthRejectionText('Run cup init to configure a token'), true);
  assert.equal(isAuthRejectionText('invalid_grant'), true);
  assert.equal(isAuthRejectionText('authenticated'), false);
  assert.equal(isAuthRejectionText('fetch failed'), false);
  assert.equal(isAuthRejectionText(null), false);
  assert.equal(isNetworkFailureText(undefined), false);
});

test('the gh no-pull-request rule is negative evidence only on a real exit-1 miss', () => {
  assert.equal(ghReportedNoPullRequest({ status: 1, stderr: 'no pull requests found for branch "x"' }), true);
  assert.equal(ghReportedNoPullRequest({ status: 1, stdout: 'Could not resolve to a PullRequest' }), true);
  assert.equal(ghReportedNoPullRequest({ status: 1, stderr: 'authentication expired' }), false);
  // Same wording, different exit status: a failure that happens to quote the
  // phrase is still a failure, never "checked; there is none".
  assert.equal(ghReportedNoPullRequest({ status: 2, stderr: 'no pull requests found' }), false);
  assert.equal(ghReportedNoPullRequest({ stderr: 'no pull requests found' }), false);
});

test('the shared atomic write fsyncs before and after the rename and leaves no temp file', (t) => {
  const dir = scratchDir(t);
  const target = join(dir, 'state.json');
  writeFileSync(target, '{"previous":true}\n', { mode: 0o600 });

  const originalFsync = fs.fsyncSync;
  const originalRename = fs.renameSync;
  const sequence = [];
  fs.fsyncSync = (fd) => { sequence.push('fsync'); return originalFsync(fd); };
  fs.renameSync = (from, to) => { sequence.push('rename'); return originalRename(from, to); };
  try {
    atomicWriteJson(target, { fresh: true });
  } finally {
    fs.fsyncSync = originalFsync;
    fs.renameSync = originalRename;
  }

  // The file fsync BEFORE the rename is the durability fix: without it a
  // power loss right after the rename can expose an empty inode at the real
  // path (for google-calendar.json, a silently lost refresh token).
  assert.equal(sequence[0], 'fsync', 'the temp file must be fsynced before it is renamed into place');
  assert.equal(sequence[1], 'rename');
  // The directory fsync makes the rename itself durable. Some filesystems
  // refuse to open a directory for reading, so this stays a soft assertion.
  assert.ok(sequence.length === 2 || sequence[2] === 'fsync');

  assert.equal(readFileSync(target, 'utf8'), '{\n  "fresh": true\n}\n', 'JSON is pretty-printed with a trailing newline');
  assert.equal(statSync(target).mode & 0o777, 0o600, '0600 by default, never the ambient umask');
  assert.deepEqual(readdirSync(dir), ['state.json'], 'a successful write leaves no temp file behind');
});

test('a failed atomic write keeps the previous contents and cleans up its temp file', (t) => {
  const dir = scratchDir(t);
  const target = join(dir, 'connection.json');
  atomicWriteFile(target, 'original\n');

  const originalRename = fs.renameSync;
  fs.renameSync = () => { throw new Error('simulated rename failure'); };
  try {
    assert.throws(() => atomicWriteFile(target, 'replacement\n'), /simulated rename failure/);
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(readFileSync(target, 'utf8'), 'original\n', 'the real file is never truncated');
  assert.deepEqual(readdirSync(dir), ['connection.json'], 'the temp file is unlinked on failure');
});

test('provider list and record predicate have exactly one implementation', () => {
  const { PROVIDERS } = require('../scripts/task-refs.js');
  assert.deepEqual(PROVIDERS, ['clickup', 'github', 'markdown']);
  // Re-export identity, not a copy: a new provider added to task-refs.js must
  // reach the task-store adapters with no second edit.
  assert.equal(taskStoreCommon.PROVIDERS, PROVIDERS);
  assert.equal(taskStoreCommon.isRecord, isRecord);
  // #82 item 5: setup-core no longer re-exports the shared leaves as a
  // convenience. Every consumer imports them from the leaf that owns them, so
  // there is one import path per helper and nothing outside the setup layer
  // has a reason to import setup-core at all.
  for (const name of ['PROVIDERS', 'isRecord', 'atomicWriteJson', 'validTimeZone', 'githubRepositoryFromOrigin', 'PLUGIN_NAME']) {
    assert.equal(name in setupCore, false, `setup-core must not re-export ${name}`);
  }
  assert.equal(typeof atomicWriteJson, 'function');

  assert.equal(isRecord({}), true);
  assert.equal(isRecord([]), false);
  assert.equal(isRecord(null), false);
  assert.equal(isRecord('x'), false);
  assert.equal(isRecord(0), false);
});

test('shared text sanitizer removes complete ANSI control sequences for every renderer', () => {
  assert.equal(oneLine('Ship \u001b[31mred\u001b[0m\nnow'), 'Ship red now');
  assert.equal(compact('abc\u001b[31mdef', 5, { ellipsis: true }), 'abcd…');
});

test('shared porcelain -z parser consumes rename originals and keeps special paths byte-exact', () => {
  const output = 'R  new name.js\0old name.js\0M  plain.js\0 M unstaged.js\0MM both.js\0?? spaced -> file.js\0?? line\nbreak.js\0';
  const { entries, staged, unstaged, untracked } = parsePorcelainZ(output);
  assert.equal(entries.length, 6, 'the rename original is metadata, not its own entry');
  assert.deepEqual(staged, ['new name.js', 'plain.js', 'both.js']);
  assert.deepEqual(unstaged, ['unstaged.js', 'both.js']);
  assert.deepEqual(untracked, ['spaced -> file.js', 'line\nbreak.js']);
  assert.deepEqual(parsePorcelainZ('').entries, []);
  assert.deepEqual(parsePorcelainZ(null).entries, []);
});

test('shared task-ref canonicalization pairs strict and tolerant contracts', () => {
  const {
    MAX_TASK_REF_KEY_LENGTH, tryCanonicalTaskRef, canonicalTaskRef, taskRefsMatch, branchMatchesTaskRef,
  } = require('../scripts/task-refs.js');
  assert.deepEqual(tryCanonicalTaskRef({ provider: 'GitHub', key: 'Acme/App#7' }), { provider: 'github', key: 'acme/app#7' });
  assert.deepEqual(tryCanonicalTaskRef({ provider: 'github', key: '42' }), { provider: 'github', key: '#42' });
  assert.deepEqual(tryCanonicalTaskRef({ provider: 'clickup', key: 'ABC123' }), { provider: 'clickup', key: 'abc123' });
  assert.deepEqual(tryCanonicalTaskRef({ provider: 'markdown', key: 'TODO.md#AbCd1234' }), { provider: 'markdown', key: 'TODO.md#AbCd1234' });
  assert.equal(tryCanonicalTaskRef({ provider: 'github', key: 'not-a-ref' }), null);
  assert.equal(tryCanonicalTaskRef(null), null);
  assert.throws(() => canonicalTaskRef({ provider: 'github', key: 'not-a-ref' }), /supported provider and a valid key/);

  // Asymmetric ledger-lookup rule: a qualified lookup never accepts a
  // shorthand logged ref; a shorthand lookup is intentionally broad.
  assert.equal(taskRefsMatch({ provider: 'github', key: '#42' }, { provider: 'github', key: 'acme/app#42' }), false);
  assert.equal(taskRefsMatch({ provider: 'github', key: 'acme/app#42' }, { provider: 'github', key: '#42' }), true);
  assert.equal(taskRefsMatch({ provider: 'github', key: 'Acme/App#42' }, { provider: 'github', key: 'acme/app#42' }), true);
  assert.equal(branchMatchesTaskRef('feat/gh-42-fix', { provider: 'github', key: '#42' }), true);
  assert.equal(branchMatchesTaskRef('feat/mygh-42', { provider: 'github', key: '#42' }), false);
  // The pre-v0.3 bare-ClickUp-ID fallback is gone: only provider-prefixed
  // tokens link branches to tasks.
  assert.equal(branchMatchesTaskRef('feat/abc123-legacy', { provider: 'clickup', key: 'abc123' }), false);
  assert.equal(branchMatchesTaskRef('feat/cu-abc123-now', { provider: 'clickup', key: 'abc123' }), true);
  assert.equal(branchMatchesTaskRef('feat/todo-abc123', { provider: 'clickup', key: 'abc123' }), false);

  // Inputs canonicalize before token derivation: raw state refs still match.
  const { branchTokenForTaskRef, githubTaskParts } = require('../scripts/task-refs.js');
  assert.equal(branchTokenForTaskRef({ provider: 'github', key: '42' }), 'gh-42');
  assert.equal(branchMatchesTaskRef('feat/cu-abc123-now', { provider: 'CLICKUP', key: 'ABC123' }), true);

  // Shared caps: state corruption is not a task identity on any path.
  assert.equal(tryCanonicalTaskRef({ provider: 'clickup', key: `a${'x'.repeat(MAX_TASK_REF_KEY_LENGTH)}` }), null);
  assert.equal(tryCanonicalTaskRef({ provider: 'clickup', key: 'abc\u0000123' }), null);

  // githubTaskParts and the byte-exactness/never-match pins.
  assert.deepEqual(githubTaskParts({ provider: 'github', key: 'Acme/App#7' }), { repository: 'acme/app', number: '7' });
  assert.deepEqual(githubTaskParts({ provider: 'github', key: '#7' }), { repository: null, number: '7' });
  assert.equal(githubTaskParts({ provider: 'clickup', key: 'abc' }), null);
  assert.equal(taskRefsMatch({ provider: 'markdown', key: 'TODO.md#abc12345' }, { provider: 'markdown', key: 'todo.md#abc12345' }), false, 'markdown keys embed a path and stay byte-exact');
  assert.equal(taskRefsMatch({ provider: 'clickup', key: 'ABC123' }, { provider: 'clickup', key: 'abc123' }), true);
  // Leading zeros canonicalize as typed and therefore never cross-match;
  // GitHub itself never produces them, so this pins the (intended) behavior.
  assert.deepEqual(tryCanonicalTaskRef({ provider: 'github', key: '#07' }), { provider: 'github', key: '#07' });
  assert.equal(taskRefsMatch({ provider: 'github', key: '#07' }, { provider: 'github', key: '#7' }), false);
});

test('the Conservative branch-token contract separates ClickUp minting from cache-less recovery', () => {
  const {
    BRANCH_TOKEN_GRAMMAR, branchTaskRefs, branchTokenCandidates, branchTokenForTaskRef,
    branchMatchesTaskRef, taskRefFromBranchToken, MAX_TASK_REF_KEY_LENGTH,
  } = require('../scripts/task-refs.js');
  assert.deepEqual(BRANCH_TOKEN_GRAMMAR.map((entry) => entry.provider), ['clickup', 'github', 'markdown']);

  const behavior = [
    {
      name: 'recoverable ClickUp short ID',
      ref: { provider: 'clickup', key: 'abc123' },
      token: 'cu-abc123',
      recovered: { provider: 'clickup', key: 'abc123' },
    },
    {
      name: 'recoverable ClickUp custom ID',
      ref: { provider: 'clickup', key: 'DEV-1' },
      token: 'cu-dev-1',
      recovered: { provider: 'clickup', key: 'dev-1' },
    },
    {
      name: 'recoverable ClickUp custom ID with an underscored prefix',
      ref: { provider: 'clickup', key: 'TEAM_01-42' },
      token: 'cu-team_01-42',
      recovered: { provider: 'clickup', key: 'team_01-42' },
    },
    {
      name: 'ambiguous ClickUp custom ID with a native short-ID prefix',
      ref: { provider: 'clickup', key: 'abc123-42' },
      token: 'cu-abc123-42',
      recovered: null,
    },
    {
      name: 'opaque short ClickUp key',
      ref: { provider: 'clickup', key: 'abc' },
      token: 'cu-abc',
      recovered: null,
    },
    {
      name: 'opaque underscored ClickUp key',
      ref: { provider: 'clickup', key: 'dev_1' },
      token: 'cu-dev_1',
      recovered: null,
    },
    {
      name: 'opaque multi-dash ClickUp key',
      ref: { provider: 'clickup', key: 'dev_1-multi-dash' },
      token: 'cu-dev_1-multi-dash',
      recovered: null,
    },
    {
      name: 'maximum-length opaque ClickUp key',
      ref: { provider: 'clickup', key: `a${'x'.repeat(MAX_TASK_REF_KEY_LENGTH - 1)}` },
      token: `cu-a${'x'.repeat(MAX_TASK_REF_KEY_LENGTH - 1)}`,
      recovered: null,
    },
    {
      name: 'qualified GitHub issue',
      ref: { provider: 'github', key: 'acme/app#42' },
      token: 'gh-42',
      recovered: { provider: 'github', key: '#42' },
    },
    {
      name: 'shorthand GitHub issue',
      ref: { provider: 'github', key: '7' },
      token: 'gh-7',
      recovered: { provider: 'github', key: '#7' },
    },
    {
      name: 'Markdown stable ID',
      ref: { provider: 'markdown', key: 'TODO.md#0123456789abcdef' },
      token: 'todo-0123456789abcdef',
      recovered: { provider: 'markdown', key: '0123456789abcdef' },
    },
  ];
  for (const { name, ref, token, recovered } of behavior) {
    const branch = `feat/${token}-normal-slug`;
    assert.equal(branchTokenForTaskRef(ref), token, `${name} mints canonically`);
    assert.ok(branchTokenCandidates(branch).has(token), `${name} is activity-indexed`);
    assert.equal(branchMatchesTaskRef(branch, ref), true, `${name} matches literally at token boundaries`);
    assert.deepEqual(taskRefFromBranchToken(token), recovered, `${name} has the specified token recovery`);
    assert.deepEqual(
      branchTaskRefs(branch).map(({ token: foundToken, taskRef }) => ({ token: foundToken, taskRef })),
      recovered ? [{ token, taskRef: recovered }] : [],
      `${name} has the specified cache-less branch recovery`,
    );
  }

  // An opaque dashed key never becomes a longer invented key that includes
  // the human slug; cache-less recovery fails rather than swallowing it.
  assert.equal(taskRefFromBranchToken('cu-dev_1-multi-dash-normal-slug'), null);
  assert.deepEqual(branchTaskRefs('feat/cu-dev_1-multi-dash-normal-slug'), []);

  // A native short-ID prefix followed by a numeric slug is indistinguishable
  // from a custom ID. Do not invent the longer custom task without the
  // authoritative branch cache. Underscores are ClickUp-key characters, not
  // branch-token separators, so they never truncate an opaque key into a
  // false short-ID recovery or literal match.
  assert.equal(taskRefFromBranchToken('cu-abc123-42'), null);
  assert.deepEqual(branchTaskRefs('feat/cu-abc123-42-work'), []);
  assert.deepEqual(branchTaskRefs('feat/cu-abc123_opaque-work'), []);
  assert.equal(branchMatchesTaskRef('feat/cu-abc123_opaque-work', { provider: 'clickup', key: 'abc123' }), false);

  // ClickUp's native short IDs mix letters and digits. An all-letter or
  // all-digit branch segment is only a human slug, never a task link.
  assert.equal(taskRefFromBranchToken('cu-feature'), null);
  assert.equal(taskRefFromBranchToken('cu-1234567'), null);
  assert.deepEqual(branchTaskRefs('feat/cu-feature-work'), []);
  assert.deepEqual(branchTaskRefs('feat/cu-1234567-work'), []);

  // Boundary rule: a token is its own branch segment, never a fragment.
  assert.deepEqual(branchTaskRefs('feat/mygh-42'), []);
  assert.deepEqual(branchTaskRefs('feat/gh-42x'), []);
  assert.equal(branchTokenCandidates('feat/mygh-42').size, 0);
  assert.equal(branchMatchesTaskRef('feat/mycu-abc123-fix', { provider: 'clickup', key: 'abc123' }), false);
  assert.equal(branchMatchesTaskRef('feat/gh-42x', { provider: 'github', key: '#42' }), false);
  // GitHub and Markdown token bodies end at the first non-body character, so
  // unlike opaque ClickUp keys their branches retain non-alphanumeric slug
  // separators such as underscores.
  for (const { ref, token, recovered } of [
    { ref: { provider: 'github', key: '#42' }, token: 'gh-42', recovered: { provider: 'github', key: '#42' } },
    { ref: { provider: 'markdown', key: 'TODO.md#0123456789abcdef' }, token: 'todo-0123456789abcdef', recovered: { provider: 'markdown', key: '0123456789abcdef' } },
  ]) {
    const branch = `feat/${token}_follow-up`;
    assert.deepEqual(branchTaskRefs(branch).map((item) => item.taskRef), [recovered]);
    assert.ok(branchTokenCandidates(branch).has(token));
    assert.equal(branchMatchesTaskRef(branch, ref), true);
  }
  // Two tasks in one branch name each yield a token; the earliest one wins
  // for the single-answer recovery path check-progress uses.
  assert.deepEqual(
    branchTaskRefs('feat/gh-7-fixes-cu-abc123-too').map((item) => item.token),
    ['gh-7', 'cu-abc123'],
  );
  assert.deepEqual(branchTaskRefs('feat/gh-7-fixes-cu-abc123-too').map((item) => item.taskRef), [
    { provider: 'github', key: '#7' },
    { provider: 'clickup', key: 'abc123' },
  ]);
  assert.equal(taskRefFromBranchToken('cu-'), null);
  assert.equal(taskRefFromBranchToken('gh-x'), null);
  assert.equal(taskRefFromBranchToken('todo-xyz'), null);
});

test('shared origin resolver lowercases owner/repo for every URL shape', () => {
  const { parseGithubOriginUrl } = require('../scripts/github-origin.js');
  assert.equal(parseGithubOriginUrl('git@github.com:Acme/App.git'), 'acme/app');
  assert.equal(parseGithubOriginUrl('https://github.com/Acme/App'), 'acme/app');
  assert.equal(parseGithubOriginUrl('https://github.com/Acme/App.git\n'), 'acme/app');
  assert.equal(parseGithubOriginUrl('https://gitlab.com/acme/app'), null);
  assert.equal(parseGithubOriginUrl('https://notgithub.com/acme/app'), null, 'host must be anchored');
  assert.equal(parseGithubOriginUrl('ssh://git@github.com/Acme/App.git'), 'acme/app');
  assert.equal(parseGithubOriginUrl('ssh://git@github.com:22/Acme/App.git'), 'acme/app');
  assert.equal(parseGithubOriginUrl('ssh://git@ssh.github.com:443/Acme/App.GIT'), 'acme/app');
  assert.equal(parseGithubOriginUrl('git@github.com:123/App.git'), '123/app');
  assert.equal(parseGithubOriginUrl('https://evil.com/github.com/acme/app'), null, 'foreign host path must not match');
  assert.equal(parseGithubOriginUrl(''), null);
});

test('canonical and report-scoped task-ref identities retain their provider contracts', () => {
  const { reportTaskRefIdentityKey, taskRefIdentityKey } = require('../scripts/task-refs.js');
  const key = (provider, taskKey) => taskRefIdentityKey({ provider, key: taskKey });
  const reportKey = (provider, taskKey, scope) => reportTaskRefIdentityKey({ provider, key: taskKey }, scope);

  // Case-insensitive providers collapse; markdown keys embed a
  // repo-relative path and stay byte-exact. Three reports hand-rolled this
  // and two of them lowercased everything, silently merging two Markdown
  // tasks and dropping the second one's facts.
  assert.equal(key('markdown', 'Docs/TODO.md#abcd1234') === key('markdown', 'docs/todo.md#abcd1234'), false);
  assert.equal(key('clickup', 'DEV-8'), key('clickup', 'dev-8'));
  assert.equal(key('github', 'Acme/App#7'), key('github', 'acme/app#7'));
  assert.equal(key('GitHub', '7'), key('github', '#7'), 'the identity canonicalizes its input first');
  assert.equal(key('github', 'acme/app#7') === key('github', '#7'), false, 'shorthand is not the qualified ref');

  // Relative Markdown refs gain only the report collector's checkout scope.
  // Both scope and key preserve path casing, and an absent scope fails closed.
  assert.equal(reportKey('markdown', 'TODO.md#line-1', '/repos/first') === reportKey('markdown', 'TODO.md#line-1', '/repos/second'), false);
  assert.equal(reportKey('markdown', 'TODO.md#line-1', '/repos/first'), reportKey('markdown', 'TODO.md#line-1', '/repos/first'));
  assert.equal(reportKey('markdown', 'Docs/TODO.md#line-1', '/repos/first') === reportKey('markdown', 'docs/TODO.md#line-1', '/repos/first'), false);
  assert.equal(reportKey('markdown', 'TODO.md#line-1', '/repos/First') === reportKey('markdown', 'TODO.md#line-1', '/repos/first'), false);
  assert.equal(reportKey('markdown', 'TODO.md#line-1'), null);
  assert.equal(reportKey('github', 'Acme/App#7', '/repos/first'), reportKey('github', 'acme/app#7', '/repos/second'));
  assert.equal(reportKey('clickup', 'DEV-8', '/repos/first'), reportKey('clickup', 'dev-8', '/repos/second'));

  // A ref that cannot canonicalize still groups with itself rather than
  // merging into every other unrecognized ref.
  assert.equal(key('github', 'not-a-ref'), key('github', 'not-a-ref'));
  assert.equal(key('github', 'not-a-ref') === key('github', 'also-not'), false);
  assert.equal(taskRefIdentityKey(null), null);
  assert.equal(taskRefIdentityKey([]), null);
});

test('one closing-issue task-ref rule serves work-status and activity reconcile', () => {
  const { githubIssueTaskRef } = require('../scripts/task-refs.js');
  assert.deepEqual(githubIssueTaskRef({
    number: 42,
    repository: { owner: { login: 'Acme' }, name: 'App' },
  }), { provider: 'github', key: 'acme/app#42' });
  for (const issue of [
    { number: 0, repository: { owner: { login: 'acme' }, name: 'app' } },
    { number: -1, repository: { owner: { login: 'acme' }, name: 'app' } },
    { number: 1.5, repository: { owner: { login: 'acme' }, name: 'app' } },
    { number: 1, repository: { owner: {}, name: 'app' } },
    { number: 1, repository: { owner: { login: 'acme' } } },
    { number: 1, repository: { owner: { login: 'acme/extra' }, name: 'app' } },
    { number: 1, repository: { owner: { login: 'acme org' }, name: 'app' } },
    { number: 1, repository: { owner: { login: 'acme' }, name: 'app/extra' } },
  ]) assert.equal(githubIssueTaskRef(issue), null);

  const workStatusSource = readFileSync(join(PROJECT_ROOT, 'scripts', 'work-status.mjs'), 'utf8');
  const reconcileSource = readFileSync(join(PROJECT_ROOT, 'scripts', 'activity-reconcile.mjs'), 'utf8');
  assert.match(workStatusSource, /import \{[^\n]*githubIssueTaskRef[^\n]*\} from '\.\/task-refs\.js'/);
  assert.match(reconcileSource, /import \{[^\n]*githubIssueTaskRef[^\n]*\} from '\.\/task-refs\.js'/);
  assert.doesNotMatch(workStatusSource, /function (?:closingIssueTaskRef|githubIssueTaskRef)\(/);
  assert.doesNotMatch(reconcileSource, /function (?:closingIssueTaskRef|githubIssueTaskRef)\(/);
});

test('one blocked-evidence rule serves today and standup, alias included', async () => {
  const { blockedEvidence } = await import('../scripts/task-blocked.mjs');
  assert.deepEqual(blockedEvidence({ status: 'Blocked' }), { type: 'status', value: 'Blocked' });
  assert.deepEqual(blockedEvidence({ status: 'blocker' }), { type: 'status', value: 'blocker' });
  assert.deepEqual(blockedEvidence({ labels: ['Blocked'] }), { type: 'label', value: 'Blocked' });
  assert.equal(blockedEvidence({ status: 'waiting on review' }), null);
  assert.deepEqual(blockedEvidence({ status: 'Waiting On Review' }, 'waiting on review'), {
    type: 'status', value: 'Waiting On Review',
  });
  // The alias configures a ClickUp workflow status, not a label vocabulary.
  assert.equal(blockedEvidence({ status: 'open', labels: ['waiting on review'] }, 'waiting on review'), null);
  // An empty alias must not turn an empty status into evidence.
  assert.equal(blockedEvidence({ status: '' }, ''), null);
  // A multi-status alias matches each entry, not their comma-joined text.
  const multi = ['blocked', 'Waiting on Vendor'];
  assert.deepEqual(blockedEvidence({ status: 'waiting on vendor' }, multi), { type: 'status', value: 'waiting on vendor' });
  assert.equal(blockedEvidence({ status: 'blocked,waiting on vendor' }, multi), null);
  // Completed tasks with historical blocked labels or statuses are no longer active blockers.
  assert.equal(blockedEvidence({ state: 'done', status: 'closed', labels: ['blocked'] }), null);
  assert.equal(blockedEvidence({ state: 'done', status: 'blocked' }), null);
  assert.equal(blockedEvidence(null), null);
});

test('one tracker-config reader serves the adapters, doctor, and validation', () => {
  const {
    CLICKUP_LIST_KEYS, GITHUB_REPOSITORY_KEYS, clickupListConfig, githubRepositoryConfig,
    githubRepositoryDeclared, markdownSectionName,
  } = require('../scripts/tracker-config.js');
  // Both accepted spellings, in one place: doctor used to fail a
  // `tracker.github.repo` the adapter happily served, and warn about a
  // `tracker.clickup.list` that creation used.
  assert.deepEqual(GITHUB_REPOSITORY_KEYS, ['repository', 'repo']);
  assert.deepEqual(CLICKUP_LIST_KEYS, ['listId', 'list']);
  assert.equal(githubRepositoryDeclared({ repo: ' Acme/App ' }), 'Acme/App');
  assert.equal(githubRepositoryDeclared({ repository: 'a/b', repo: 'c/d' }), 'a/b', 'the long spelling wins');
  assert.equal(githubRepositoryConfig({ repo: 'Acme/App' }), 'acme/app');
  assert.equal(githubRepositoryConfig({ repo: 'not a repo' }), null);
  assert.equal(githubRepositoryDeclared({}), null);
  assert.equal(clickupListConfig({ list: ' 901 ' }), '901');
  assert.equal(clickupListConfig({ listId: '900', list: '901' }), '900');
  assert.equal(clickupListConfig({ list: '   ' }), null);
  assert.equal(clickupListConfig(null), null);

  // The config-declared repository resolver reads the same spellings.
  const { githubRepositoryFromConfig } = require('../scripts/github-origin.js');
  assert.equal(githubRepositoryFromConfig({ tracker: { github: { repo: 'Acme/App' } } }), 'acme/app');

  // One Markdown section normalizer for validation, diagnostics, and create.
  assert.equal(markdownSectionName(' Next '), 'Next');
  assert.equal(markdownSectionName('  '), null);
  assert.equal(markdownSectionName(null), null);
  assert.equal(markdownSectionName(undefined), null);
  // Strings only: a hand-edited non-string section is "no section", never a
  // coerced heading nobody configured.
  assert.equal(markdownSectionName(0), null);
  assert.equal(markdownSectionName({ heading: 'Next' }), null);
});

test('one bounded worker pool serves work-status and standup collection', async () => {
  const execAsync = await import('../scripts/exec-async.mjs');
  const workStatus = await import('../scripts/work-status.mjs');
  // Re-export identity, not a copy: both collectors bound themselves the
  // same way, and a fix to the pool must reach both without a second edit.
  assert.equal(workStatus.mapWithConcurrency, execAsync.mapWithConcurrency);

  let inFlight = 0;
  let peak = 0;
  const results = await execAsync.mapWithConcurrency([5, 1, 4, 2, 3], 2, async (delay, index) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => { setTimeout(resolve, delay); });
    inFlight--;
    return `${index}:${delay}`;
  });
  assert.deepEqual(results, ['0:5', '1:1', '2:4', '3:2', '4:3'], 'results keep item order');
  assert.equal(peak, 2);
  assert.deepEqual(await execAsync.mapWithConcurrency([], 3, () => { throw new Error('never called'); }), []);
});

test('bounded subprocess input tolerates a child that closes stdin early', async () => {
  const { runBoundedSubprocess } = await import('../scripts/exec-async.mjs');
  const result = await runBoundedSubprocess(process.execPath, ['-e', 'process.exit(0)'], {
    timeoutMs: 1_000,
    input: 'x'.repeat(2 * 1024 * 1024),
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.error, null);
});

test('async subprocess timeouts propagate through childResultFromAsync as TRANSPORT_TIMEOUT and tolerate omitted timeoutMs', async () => {
  const { runBoundedSubprocess } = await import('../scripts/exec-async.mjs');
  const { childResultFromAsync, readCliReply } = await import('../scripts/child-cli.mjs');

  const timedOut = await runBoundedSubprocess(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
    timeoutMs: 40,
  });
  assert.equal(timedOut.timedOut, true);
  const adapted = childResultFromAsync(timedOut);
  assert.equal(adapted.timedOut, true);
  assert.equal(subprocessTimedOut(adapted), true);
  const reply = readCliReply(adapted, 'task-store', 40);
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, 'TRANSPORT_TIMEOUT');

  const defaulted = await runBoundedSubprocess(process.execPath, ['-e', 'process.stdout.write("ok")']);
  assert.equal(defaulted.timedOut, false);
  assert.equal(defaulted.error, null);
  assert.equal(defaulted.stdout, 'ok');
});

test('one agenda renderer bounds provider titles for day-plan and standup alike', async () => {
  const { AGENDA_TITLE_MAX, agendaEventParts } = await import('../scripts/planning-core.mjs');
  assert.equal(AGENDA_TITLE_MAX, 300);
  const timed = agendaEventParts({
    title: 'x'.repeat(1_000), kind: 'focus-time', responseStatus: 'tentative',
    startMs: Date.parse('2026-08-20T13:00:00Z'), endMs: Date.parse('2026-08-20T14:30:00Z'),
  }, 'UTC');
  assert.equal(timed.title.length, AGENDA_TITLE_MAX);
  assert.equal(timed.time, '13:00–14:30');
  assert.equal(timed.kind, 'focus-time');
  assert.equal(timed.tentative, true);

  const allDay = agendaEventParts({ allDay: true, kind: 'meeting' }, 'UTC');
  assert.deepEqual(allDay, { time: 'all day', title: 'Busy', kind: null, tentative: false });

  const spanning = agendaEventParts({
    title: 'Overnight', kind: 'busy',
    startMs: Date.parse('2026-08-20T23:00:00Z'), endMs: Date.parse('2026-08-21T01:00:00Z'),
  }, 'UTC');
  assert.equal(spanning.time, '2026-08-20 23:00–2026-08-21 01:00');
});

test('handoff tool and session identifiers are validated by one rule on write and read', async () => {
  const { IDENTIFIER_RE, boundedIdentifier } = await import('../scripts/handoff-store.mjs');
  // park-work length-checked its --tool/--session overrides and never
  // charset-checked them, so an accepted `--tool="Claude Code"` was written
  // and then dropped by every read.
  assert.equal(IDENTIFIER_RE.test('Claude Code'), false);
  assert.equal(IDENTIFIER_RE.test('claude-code'), true);
  assert.equal(IDENTIFIER_RE.test('x'.repeat(201)), false);
  assert.equal(boundedIdentifier('Claude Code'), null);
  assert.equal(boundedIdentifier('claude-code'), 'claude-code');
});

test('shared CLI tokenizer covers flag, value, positional, and schema-error branches', async () => {
  const { parseCliOptions } = await import('../scripts/cli-args.mjs');
  const schema = {
    '--task': { key: 'task', kind: 'value' },
    '--json': { key: 'json' },
    '-h': { key: 'help', kind: 'flag' },
  };
  assert.deepEqual(parseCliOptions(['--task=abc', '--json', '-h'], schema), {
    options: { task: 'abc', json: true, help: true }, positional: [],
  });
  assert.deepEqual(parseCliOptions(['--task', 'a', '--task=b'], schema).options, { task: 'b' }, 'repeated options are last-wins');
  assert.deepEqual(parseCliOptions(['get', '--task', 'x', 'extra'], schema, { allowPositionals: true }), {
    options: { task: 'x' }, positional: ['get', 'extra'],
  });
  assert.throws(() => parseCliOptions(['--json=1'], schema), /--json does not take a value/);
  assert.throws(() => parseCliOptions(['--task'], schema), /--task requires a value/);
  assert.throws(() => parseCliOptions(['--task='], schema), /--task requires a value/);
  assert.throws(() => parseCliOptions(['--task', '--json'], schema), /--task requires a value/);
  assert.throws(() => parseCliOptions(['loose'], schema), /Unknown option: loose/);
  assert.throws(() => parseCliOptions(['-x'], schema, { allowPositionals: true }), /Unknown option: -x/, 'single-dash arguments are options, never positionals');
  assert.throws(() => parseCliOptions(['--bad'], { '--bad': { key: 'bad', kind: 'val' } }), /Invalid option schema for --bad/);
});

test('tool floors parse real version banners and compare numerically', () => {
  // Static import above, deliberately: require(esm) only works from Node
  // 22.12, and this suite must run on the declared 22.0.0 floor.
  assert.deepEqual(parseVersion('gh version 2.96.0 (2026-07-02)'), [2, 96, 0]);
  assert.deepEqual(parseVersion('git version 2.50.1 (Apple Git-155)'), [2, 50, 1]);
  assert.deepEqual(parseVersion('0.147'), [0, 147, 0]);
  assert.equal(parseVersion('no digits here'), null);

  assert.equal(versionAtLeast('gh version 2.94.0', TOOL_FLOORS.gh.floor), true);
  assert.equal(versionAtLeast('2.9.9', '2.94.0'), false, 'numeric, not lexicographic');
  assert.equal(versionAtLeast('2.100.0', '2.94.0'), true);
  assert.equal(versionAtLeast('22.0.0', TOOL_FLOORS.node.floor), true);
  assert.equal(versionAtLeast('21.7.4', TOOL_FLOORS.node.floor), false);
  assert.equal(versionAtLeast('unknown', '1.0.0'), null, 'unparseable is null, never a false failure');
  for (const [name, { floor, why }] of Object.entries(TOOL_FLOORS)) {
    assert.ok(parseVersion(floor), `${name} floor must parse`);
    assert.ok(why.length > 10, `${name} floor must state its reason`);
  }
});

// #82 item 11: two CLI entry conventions coexisted — some `scripts/` commands
// guarded main() with isCliEntry, some called it unconditionally, with no rule
// saying which. The rule is now: exports => guard (so the exports are
// importable without side effects); no exports => unconditional (a guard would
// buy no isolation and add the silent-exit-0 failure mode isCliEntry exists to
// mitigate). See docs/ARCHITECTURE.md.
test('every scripts/ CLI follows one entry-point convention', () => {
  const scriptsDir = join(PROJECT_ROOT, 'scripts');
  const files = readdirSync(scriptsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(mjs|js)$/.test(entry.name))
    .map((entry) => join(scriptsDir, entry.name))
    .filter((file) => readFileSync(file, 'utf8').startsWith('#!'));
  assert.ok(files.length >= 15, `expected to find the shebang CLIs, found ${files.length}`);

  const guarded = [];
  const unguarded = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const exportsSomething = /^export /m.test(source);
    const usesGuard = source.includes('isCliEntry(import.meta.url)');
    assert.equal(usesGuard, exportsSomething,
      `${file}: ${exportsSomething ? 'exports something, so it must guard main() with isCliEntry'
        : 'exports nothing, so it must not take the isCliEntry guard'}`);
    (usesGuard ? guarded : unguarded).push(file);
    if (!usesGuard) {
      assert.doesNotMatch(source, /cli-entry\.mjs/, `${file}: an unguarded CLI has no reason to import cli-entry`);
    }
  }
  // Both halves are populated: a rule that only one side ever satisfies is not
  // being tested by this assertion at all.
  assert.ok(guarded.length > 0 && unguarded.length > 0,
    `both conventions must be represented (guarded ${guarded.length}, unguarded ${unguarded.length})`);
});

// Source assertions below are about CODE, not prose: the modules' own headers
// explain the very rules being pinned, and matching those comments would make
// each assertion pass on the explanation instead of the implementation. None
// of these files contains a `//` inside a string literal.
function codeOnly(file) {
  return readFileSync(join(PROJECT_ROOT, file), 'utf8').replace(/\/\/.*$/gm, '');
}

// #90: three readers now care about where Codex keeps its home — the session
// evidence reader, the sandbox posture reader, and the sandbox planner. There
// is one resolver (`codexHome`), and a host that moves its store must move for
// all of them at once. Re-deriving `CODEX_HOME` locally is exactly how the two
// Codex path readers drifted apart before session-evidence exported it.
test('one Codex home resolver serves session evidence, the posture reader, and the planner', (t) => {
  const scratch = scratchDir(t);
  assert.equal(readCodexConfig(codexHome({ CODEX_HOME: scratch })).path, join(scratch, 'config.toml'));
  for (const file of ['scripts/codex-sandbox.mjs', 'scripts/setup-sandbox.mjs', 'scripts/doctor.mjs']) {
    // `\b…\b` so a refusal code like CODEX_HOME_MISSING — which names the
    // variable but does not read it — is not mistaken for a second resolver.
    assert.doesNotMatch(codeOnly(file), /\bCODEX_HOME\b/,
      `${file} must import codexHome, not re-derive CODEX_HOME`);
  }
});

// PINNED DECISION — `CODEX_SANDBOX`'s VALUE is never interpreted. Presence
// alone means "sandboxed". `seatbelt` is only the macOS spelling; an equality
// check against it would silently disable the whole feature on every other
// platform, and the failure mode is invisible: doctor would simply report "no
// Codex sandbox detected" forever.
test('the Codex sandbox marker is a presence flag whose value nothing compares', () => {
  const kinds = ['seatbelt', 'linux-landlock', 'a-value-that-does-not-exist-yet'];
  for (const kind of kinds) {
    assert.equal(codexSandboxEnv({ CODEX_SANDBOX: kind }).inSandbox, true, kind);
    assert.equal(codexSandboxEnv({ CODEX_SANDBOX: kind }).kind, kind, 'the value is carried through opaquely');
  }
  const postures = new Set(kinds.map((kind) => describeCodexNetworkPosture({
    env: { CODEX_SANDBOX: kind, CODEX_SANDBOX_NETWORK_DISABLED: '1' },
    config: { path: '/x/config.toml', exists: false, raw: '', scan: scanToml(''), problem: null, mode: null },
  }).state));
  assert.deepEqual([...postures], ['disabled'], 'the sandbox kind must not change the posture');
  for (const file of ['scripts/codex-sandbox.mjs', 'scripts/setup-sandbox.mjs', 'scripts/doctor.mjs']) {
    assert.doesNotMatch(codeOnly(file), /seatbelt/,
      `${file} must not compare against a platform-specific sandbox kind`);
  }
});

// The surgical writer is the ONLY thing that produces a new `config.toml`
// body, and `atomicWriteFile` the only thing that lands it. A second edit path
// — a hand-rolled string splice, a plain writeFileSync — would be a copy of
// the guarantee (comments and unrelated tables preserved byte-for-byte, mode
// preserved, durable rename) with none of the tests pointed at it.
test('one surgical TOML writer and one atomic write serve every Codex configuration edit', () => {
  const before = '# keep me\nmodel = "x"\n\n[sandbox_workspace_write]\nnetwork_access = false  # and me\n';
  const after = applyTomlEdit(before, planBooleanEdit(before, 'sandbox_workspace_write', 'network_access', true));
  assert.equal(after, '# keep me\nmodel = "x"\n\n[sandbox_workspace_write]\nnetwork_access = true  # and me\n');
  assert.equal(tomlEntry(scanToml(after), 'sandbox_workspace_write', 'network_access').value, true);

  const source = codeOnly('scripts/setup-sandbox.mjs');
  assert.match(source, /applyTomlEdit\(/);
  assert.match(source, /atomicWriteFile\(/);
  for (const forbidden of [/writeFileSync/, /appendFileSync/, /\.replace\(/]) {
    assert.doesNotMatch(source, forbidden, 'the planner must not grow a second edit path');
  }
});
