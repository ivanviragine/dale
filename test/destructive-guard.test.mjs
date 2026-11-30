import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { PROJECT_ROOT, initRepo, parseJsonOutput, run, tempDir, write } from './helpers.mjs';

const DENY = join(PROJECT_ROOT, 'hooks', 'deny-destructive.js');

function invoke(command) {
  return run(process.execPath, [DENY, '--host=codex'], {
    input: JSON.stringify({ tool_input: { command } }),
  });
}

function invokeCursor(command) {
  return run(process.execPath, [DENY, '--host=cursor'], {
    input: JSON.stringify({ conversation_id: 'cursor-test', command }),
  });
}

test('destructive guard catches literal shell wrappers and separators', () => {
  const commands = [
    "'cup' delete abc1234 --confirm",
    'TOKEN=x env -u TOKEN cup delete abc1234 --confirm',
    "bash -lc 'echo ok; cup list-delete list1 --confirm'",
    '(cup archive abc1234)',
    "eval 'cup tag-delete abc1234 tag --confirm'",
    'sudo -u root cup space-delete space1 --confirm',
    'time cup update abc1234 --archive=true',
    'cup task abc1234 --token=secret',
    'if true; then cup delete abc1234 --confirm; fi',
    'cup </dev/null delete abc1234 --confirm',
    'cup < /dev/null list-delete list1 --confirm',
    'if cup 2>/tmp/cup-error.log archive abc1234; then echo impossible; fi',
    'cup>/tmp/cup.log delete abc1234 --confirm',
    'cup 2>&1 delete abc1234 --confirm',
    'cup >&2 list-delete list1 --confirm',
    'cup 2>& 1 delete abc1234 --confirm',
    'cup >& 2 list-delete list1 --confirm',
    'cup <& 0 folder-delete folder1 --confirm',
    'cup &>/tmp/cup.log folder-delete folder1 --confirm',
    'cup 2<&0 space-delete space1 --confirm',
    'cup >|/tmp/cup.log comment-delete comment1 --confirm',
    'exec cup delete abc1234 --confirm',
    'nohup cup list-delete list1 --confirm',
    'nice -n 5 cup folder-delete folder1 --confirm',
    'time -o /tmp/cup-time.log cup space-delete space1 --confirm',
    'sudo --user root cup comment-delete comment1 --confirm',
    'exec -a cup-run command env cup tag-delete abc1234 tag --confirm',
    'time sudo -u root env cup task abc1234 --token=secret',
    'env -- cup delete abc1234 --confirm',
    "env -S 'cup list-delete list1 --confirm'",
    "env --split-string='cup folder-delete folder1 --confirm'",
    "time env -S 'sh -c \"cup comment-delete comment1 --confirm\"'",
    'gh issue delete 42 --yes',
    'gh --repo acme/widgets issue delete 42 --yes',
    'sudo gh issue comment 42 --delete-last --yes',
    "bash -lc 'echo ok; gh issue delete 42 --yes'",
    'echo ""#; cup delete abc1234 --confirm',
    "echo ''#; gh issue delete 42 --yes",
    'cu\\\np delete abc1234 --confirm',
    "cat <<EOF\ndon't\nEOF\ncup delete abc1234 --confirm",
    "cat <<-'END'\ndon't\n\tEND\ngh issue delete 42 --yes",
    'cat <<$(echo)\nsafe\n$(echo)\ncup delete abc1234 --confirm',
    "cat <<$(echo)\ndon't\n$(echo)\ncup delete abc1234 --confirm",
    'cat <<MISSING_DELIM\ncup delete abc1234 --confirm',
    "echo '<<EOF'\ncup delete abc1234 --confirm",
    'echo "<<EOF"\ngh issue delete 42 --yes',
    "bash <<'EOF'\ncup delete abc1234 --confirm\nEOF",
    "sudo sh <<'EOF'\ngh issue delete 42 --yes\nEOF",
    "cat <<'EOF' | bash\ncup delete abc1234 --confirm\nEOF",
    "cat <<EOF\n$(cup delete abc1234 --confirm)\nEOF",
    'cat <<EOF\n`gh issue delete 42 --yes`\nEOF',
    "sh -c -- 'cup delete abc1234 --confirm'",
    "sh -c -e 'cup delete abc1234 --confirm'",
    "bash -c -o pipefail 'gh issue delete 42 --yes'",
    "bash -O extglob -c 'cup delete abc1234 --confirm'",
    "bash +O extglob -c 'gh issue delete 42 --yes'",
    "ksh -c 'cup delete abc1234 --confirm'",
    'eval -- cup delete abc1234 --confirm',
    'env -v cup delete abc1234 --confirm',
    'env -uFOO cup delete abc1234 --confirm',
    "env -S'cup delete abc1234 --confirm'",
    'env -iu FOO cup delete abc1234 --confirm',
    'env -P /usr/bin cup delete abc1234 --confirm',
    'sudo -nu root cup delete abc1234 --confirm',
    'cup update abc1234 --archive --name -h',
    'cup update abc1234 --archive --description --help',
    'coproc cup delete abc1234 --confirm',
    'noglob cup delete abc1234 --confirm',
    'timeout 10 cup delete abc1234 --confirm',
    'xargs -n 1 cup delete --confirm',
  ];
  for (const command of commands) {
    const result = invoke(command);
    assert.equal(result.status, 0, result.stderr);
    const output = parseJsonOutput(result);
    assert.deepEqual(Object.keys(output), ['hookSpecificOutput'], command);
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny', command);
  }
});

test('destructive guard does not block inert mentions or help', () => {
  for (const command of [
    "printf '%s' 'cup delete abc1234'",
    'cup delete --help',
    'gh issue delete --help',
    'gh issue close 42',
    'gh issue comment 42 --body safe',
    'echo safe # cup delete abc1234 --confirm',
    "cat <<EOF\ncup delete abc1234 --confirm\nEOF",
    'echo safe',
  ]) {
    const result = invoke(command);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '', command);
  }
});

test('Codex and Claude Code retain their silent safe-command no-op', () => {
  for (const host of ['codex', 'claude']) {
    const result = run(process.execPath, [DENY, `--host=${host}`], {
      input: JSON.stringify({ session_id: `${host}-safe`, ...(host === 'codex' ? { model: 'gpt-test' } : {}), tool_input: { command: 'echo safe' } }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '', host);
  }
});

test('Cursor receives an explicit allow response for safe shell commands', () => {
  for (const command of ['echo safe', 'gh pr view 42']) {
    const result = invokeCursor(command);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(parseJsonOutput(result), { permission: 'allow' }, command);
  }
});

test('Cursor receives an explicit allow response when its shell payload has no command', () => {
  const result = run(process.execPath, [DENY, '--host=cursor'], {
    input: JSON.stringify({ conversation_id: 'cursor-test' }),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(parseJsonOutput(result), { permission: 'allow' });
});

test('the destructive guard bypasses paused DALE sessions on every host', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const pausedPath = join(scratch, 'paused.json');
  const sessions = { codex: 'paused-codex', claude: 'paused-claude', cursor: 'paused-cursor' };
  write(pausedPath, JSON.stringify(Object.fromEntries(Object.values(sessions).map((id) => [id, Date.now()]))));
  const cases = [
    ['codex', { session_id: sessions.codex, model: 'gpt-test', cwd: repo, tool_input: { command: 'cup delete abc1234 --confirm' } }],
    ['claude', { session_id: sessions.claude, cwd: repo, tool_input: { command: 'cup delete abc1234 --confirm' } }],
    ['cursor', { conversation_id: sessions.cursor, cwd: repo, command: 'cup delete abc1234 --confirm' }],
  ];
  for (const [host, input] of cases) {
    const result = run(process.execPath, [DENY, `--host=${host}`], {
      cwd: repo,
      input: JSON.stringify(input),
      env: { DALE_PAUSED_SESSIONS: pausedPath },
    });
    assert.equal(result.status, 0, result.stderr);
    if (host === 'cursor') assert.deepEqual(parseJsonOutput(result), { permission: 'allow' });
    else assert.equal(result.stdout, '');
  }
});

test('the destructive guard bypasses repositories with DALE disabled on every host', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  write(join(repo, '.dale.json'), JSON.stringify({ enabled: false }));
  const folder = join(repo, 'nested');
  write(join(folder, '.keep'), '');
  const cases = [
    ['codex', { session_id: 'disabled-codex', model: 'gpt-test', cwd: folder, tool_input: { command: 'gh issue delete 42 --yes' } }],
    ['claude', { session_id: 'disabled-claude', cwd: folder, tool_input: { command: 'gh issue delete 42 --yes' } }],
    ['cursor', { conversation_id: 'disabled-cursor', cwd: folder, command: 'gh issue delete 42 --yes' }],
  ];
  for (const [host, input] of cases) {
    const result = run(process.execPath, [DENY, `--host=${host}`], { cwd: folder, input: JSON.stringify(input) });
    assert.equal(result.status, 0, result.stderr);
    if (host === 'cursor') assert.deepEqual(parseJsonOutput(result), { permission: 'allow' });
    else assert.equal(result.stdout, '');
  }
});

test('Cursor receives an explicit allow response on malformed JSON input', () => {
  const result = run(process.execPath, [DENY, '--host=cursor'], {
    input: '{not valid json',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(parseJsonOutput(result), { permission: 'allow' });
});
