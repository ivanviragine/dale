import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { appendActivityLog, PROJECT_ROOT, initRepo, mustRun, parseJsonOutput, run, tempDir, write, writeExecutable } from './helpers.mjs';
import { activitySummaryWindow, parseArgs as parseActivitySummaryArgs, summarizeActivity } from '../scripts/activity-summary.mjs';
import { buildStandupDocument, normalizeTemplate, renderStandup } from '../scripts/standup-core.mjs';
import { COLLECTION_CONCURRENCY, collectRecords, runJsonScript } from '../scripts/standup.mjs';

const STANDUP = join(PROJECT_ROOT, 'scripts', 'standup.mjs');
const FIXTURES = join(PROJECT_ROOT, 'test', 'fixtures', 'standup');

function evidenceFixture() {
  return JSON.parse(readFileSync(join(FIXTURES, 'evidence.json'), 'utf8'));
}

test('standup groups a task by canonical identity across producer casing (B-102)', () => {
  const summary = {
    today: '2026-08-20', yesterday: '2026-08-19', reportingTimeZone: 'UTC',
    windowMode: 'calendar', startOfYesterday: 0, startOfToday: 0, activityDirectory: '/tmp/activity',
  };
  const records = [{
    repo: '/workspace/app', branch: 'feat/gh-7',
    taskRef: { provider: 'github', key: 'Acme/App#7' },
    activityByDate: [{ date: '2026-08-20', fileCount: 1, firstTs: 1, lastTs: 2 }],
  }, {
    repo: '/workspace/app-worktree', branch: 'feat/gh-7-b',
    taskRef: { provider: 'github', key: 'acme/app#7' },
    task: { title: 'Real fetched title', ref: { provider: 'github', key: 'acme/app#7' } },
    activityByDate: [{ date: '2026-08-20', fileCount: 2, firstTs: 3, lastTs: 4 }],
  }];
  const document = buildStandupDocument({ summary, records });
  const today = document.sections.find((section) => section.id === 'today');
  assert.equal(today.items.length, 1, 'one task, one group — casing must not split it');
  assert.equal(today.items[0].contexts.length, 2);
  // The fetched title must replace the placeholder even though the group was
  // created from a record whose raw casing differs from this one.
  assert.equal(today.items[0].title, 'Real fetched title');
});

function bareSummary(overrides = {}) {
  return {
    today: '2026-08-20', yesterday: '2026-08-19', reportingTimeZone: 'UTC',
    windowMode: 'calendar', startOfYesterday: 0, startOfToday: 0, activityDirectory: '/tmp/activity',
    ...overrides,
  };
}

test('standup keeps Markdown tasks whose paths differ only in case as distinct groups', () => {
  // The same shared identity rule `today` and work-status use: markdown keys
  // embed a repo-relative path and stay byte-exact, so these are two tasks.
  const records = [{
    repo: '/workspace/app', branch: 'feat/todo-abcd1234',
    taskRef: { provider: 'markdown', key: 'Docs/TODO.md#abcd1234' },
    task: { title: 'Uppercase path task', ref: { provider: 'markdown', key: 'Docs/TODO.md#abcd1234' } },
    activityByDate: [{ date: '2026-08-20', fileCount: 1, firstTs: 1, lastTs: 2 }],
  }, {
    repo: '/workspace/app', branch: 'feat/todo-abcd1234-b',
    taskRef: { provider: 'markdown', key: 'docs/todo.md#abcd1234' },
    task: { title: 'Lowercase path task', ref: { provider: 'markdown', key: 'docs/todo.md#abcd1234' } },
    activityByDate: [{ date: '2026-08-20', fileCount: 2, firstTs: 3, lastTs: 4 }],
  }];
  const today = buildStandupDocument({ summary: bareSummary(), records })
    .sections.find((section) => section.id === 'today');
  assert.deepEqual(today.items.map((item) => item.title), ['Lowercase path task', 'Uppercase path task']);
});

test('standup scopes relative Markdown identity to each checkout, including a linked worktree', () => {
  const ref = { provider: 'markdown', key: 'TODO.md#line-1' };
  const primary = '/workspace/product';
  const linked = '/workspace/product-release-fix';
  const document = buildStandupDocument({
    summary: bareSummary(),
    records: [{
      repo: primary, branch: 'main', taskRef: ref,
      task: { ref, title: 'Primary checkout task', status: 'blocked', labels: [] },
      taskTransport: { ok: true },
      activityByDate: [{ date: '2026-08-20', fileCount: 1, firstTs: 1, lastTs: 2 }],
    }, {
      repo: linked, branch: 'fix/todo-line-one', taskRef: ref,
      task: { ref, title: 'Linked worktree task', status: 'open', labels: ['blocked'] },
      taskTransport: { ok: true },
      activityByDate: [{ date: '2026-08-20', fileCount: 2, firstTs: 3, lastTs: 4 }],
    }],
    plans: [{ text: 'Finish the line-one work', taskRef: ref }],
  });
  const today = document.sections.find((section) => section.id === 'today');
  const observed = today.items.filter((item) => item.source === 'observed');
  assert.deepEqual(observed.map((item) => [item.title, item.contexts[0].repoPath]), [
    ['Linked worktree task', linked],
    ['Primary checkout task', primary],
  ]);
  assert.deepEqual(document.sections.find((section) => section.id === 'blockers').items.map((item) => [item.title, item.evidence.type]), [
    ['Linked worktree task', 'label'],
    ['Primary checkout task', 'status'],
  ]);
  const [plan] = today.items.filter((item) => item.source === 'explicit');
  assert.equal(plan.title, 'markdown:TODO.md#line-1', 'an unscoped plan cannot borrow one checkout title');
  assert.deepEqual(document.transports.tasks.map((item) => item.repo), [primary, linked]);
});

test('standup enriches an explicit Markdown plan when one checkout supplies its fact', () => {
  const ref = { provider: 'markdown', key: 'TODO.md#line-1' };
  const document = buildStandupDocument({
    summary: bareSummary(),
    records: [{
      repo: '/workspace/product', branch: 'main', taskRef: ref,
      task: { ref, title: 'Resolved Markdown task', status: 'open', labels: [] },
      activityByDate: [{ date: '2026-08-20', fileCount: 1, firstTs: 1, lastTs: 2 }],
    }],
    plans: [{ text: 'Finish the task', taskRef: ref }],
  });
  const [plan] = document.sections.find((section) => section.id === 'today').items
    .filter((item) => item.source === 'explicit');
  assert.equal(plan.title, 'Resolved Markdown task');
});

test('standup task-transport failures retain each Markdown checkout scope', () => {
  const ref = { provider: 'markdown', key: 'TODO.md#line-1' };
  const records = [{ repo: '/workspace/product', branch: 'main' }, {
    repo: '/workspace/product-hotfix', branch: 'fix/todo-line-one',
  }].map((record) => ({
    ...record, taskRef: ref, activityByDate: [],
    taskTransport: { ok: false, error: { code: 'TRANSPORT_TIMEOUT', message: 'reader timed out' } },
  }));
  const document = buildStandupDocument({ summary: bareSummary(), records });
  assert.deepEqual(document.transports.tasks.map(({ repo, branch }) => ({ repo, branch })), records.map(({ repo, branch }) => ({ repo, branch })));
  assert.deepEqual(document.sections.find((section) => section.id === 'limitations').items.map((item) => item.scope), [
    'product / main / markdown:TODO.md#line-1',
    'product-hotfix / fix/todo-line-one / markdown:TODO.md#line-1',
  ]);
});

test('standup keeps GitHub and ClickUp identities global across checkout paths', () => {
  const checkouts = ['/workspace/product', '/workspace/product-fix'];
  const tasks = [{
    ref: { provider: 'github', key: 'Acme/Product#7' }, title: 'Shared GitHub task',
  }, {
    ref: { provider: 'clickup', key: 'DEV-8' }, title: 'Shared ClickUp task',
  }];
  const records = tasks.flatMap(({ ref, title }, taskIndex) => checkouts.map((repo, checkoutIndex) => ({
    repo, branch: `feat/${taskIndex}-${checkoutIndex}`, taskRef: ref,
    task: { ref, title, status: 'blocked', labels: [] },
    activityByDate: [{
      date: '2026-08-20', fileCount: 1, firstTs: taskIndex * 10 + checkoutIndex, lastTs: taskIndex * 10 + checkoutIndex + 1,
    }],
  })));
  const document = buildStandupDocument({
    summary: bareSummary(), records,
    plans: tasks.map(({ ref, title }) => ({ text: `Plan ${title}`, taskRef: ref })),
  });
  const today = document.sections.find((section) => section.id === 'today');
  assert.deepEqual(today.items.filter((item) => item.source === 'observed').map((item) => [item.title, item.contexts.length]), [
    ['Shared ClickUp task', 2],
    ['Shared GitHub task', 2],
  ]);
  assert.deepEqual(today.items.filter((item) => item.source === 'explicit').map((item) => item.title), [
    'Shared GitHub task', 'Shared ClickUp task',
  ]);
  assert.deepEqual(document.sections.find((section) => section.id === 'blockers').items.map((item) => item.title), [
    'Shared ClickUp task', 'Shared GitHub task',
  ]);
});

test('standup honors the configured blocked-status alias exactly as today does', () => {
  const task = {
    title: 'Aliased blocker', status: 'Waiting on review', labels: [],
    ref: { provider: 'clickup', key: 'DEV-11' },
  };
  const record = {
    repo: '/workspace/app', branch: 'feat/cu-dev-11',
    taskRef: task.ref, task,
    activityByDate: [{ date: '2026-08-20', fileCount: 1, firstTs: 1, lastTs: 2 }],
  };
  const blockersOf = (blockedAlias) => buildStandupDocument({
    summary: bareSummary(), records: [{ ...record, blockedAlias }],
  }).sections.find((section) => section.id === 'blockers');
  assert.equal(blockersOf(null), undefined, 'an unrecognized status is not blocker evidence');
  assert.deepEqual(blockersOf('waiting on review').items[0].evidence, {
    type: 'status', value: 'Waiting on review',
  });
  // The alias configures a workflow status, not a label vocabulary.
  const labelled = { ...task, status: 'open', labels: ['waiting on review'] };
  assert.equal(buildStandupDocument({
    summary: bareSummary(),
    records: [{ ...record, task: labelled, blockedAlias: 'waiting on review' }],
  }).sections.find((section) => section.id === 'blockers'), undefined);
});

test('standup bounds provider-controlled text before any renderer sees it', () => {
  const long = (label) => `${label}-${'x'.repeat(4_000)}`;
  const document = buildStandupDocument({
    summary: bareSummary(),
    records: [{
      repo: `/workspace/${long('repo')}`,
      branch: long('branch'),
      taskRef: { provider: 'clickup', key: long('key') },
      task: {
        title: long('task-title'), status: 'blocked', labels: [],
        ref: { provider: 'clickup', key: long('key') },
      },
      activityByDate: [{ date: '2026-08-20', fileCount: 1, firstTs: 1, lastTs: 2 }],
      prHint: { number: 7, title: long('pr-title'), url: `https://example.test/${long('u')}`, state: 'OPEN', ciStatus: 'failing' },
      contextOk: false,
      contextError: { code: 'CONTEXT_ERROR', message: long('context-failure') },
    }],
    calendar: {
      enabled: true, ok: true, partial: false, agendaComplete: true,
      startDate: '2026-08-20', timeZone: 'UTC', mode: 'agenda', limitations: [],
      days: [{
        date: '2026-08-20',
        agenda: [{
          title: long('event-title'), kind: 'meeting', allDay: false,
          startMs: Date.parse('2026-08-20T13:00:00Z'), endMs: Date.parse('2026-08-20T14:00:00Z'),
        }],
      }],
    },
    githubReviews: {
      enabled: true, ok: true, partial: false, viewer: 'me',
      reviews: [{
        id: 'r1', occurredAtMs: Date.parse('2026-08-20T10:00:00Z'), repository: 'acme/app',
        number: 3, title: long('review-title'), url: `https://example.test/r/${long('u')}`, state: 'APPROVED',
      }],
    },
  });
  // Bounded at normalization, so the JSON format carries bounded values too.
  const blocker = document.sections.find((section) => section.id === 'blockers').items[0];
  assert.equal(blocker.title.length, 240);
  const todayItems = document.sections.find((section) => section.id === 'today').items;
  assert.equal(todayItems.find((item) => item.kind === 'task').contexts[0].branch.length, 240);
  assert.equal(todayItems.find((item) => item.kind === 'review').title.length, 240);
  assert.equal(document.sections.find((section) => section.id === 'calendar').items[0].title.length, 300);
  assert.equal(document.sections.find((section) => section.id === 'pullRequests').items[0].title.length, 240);
  const limitation = document.sections.find((section) => section.id === 'limitations').items[0];
  assert.equal(limitation.message.length, 500);

  // No rendered line in any format may carry the unbounded original.
  for (const format of ['plain', 'markdown', 'slack']) {
    const rendered = renderStandup(document, format);
    assert.doesNotMatch(rendered, /x{600}/, `${format} bounds provider text`);
    for (const line of rendered.split('\n')) {
      assert.ok(line.length <= 2_000, `${format} line stays bounded: ${line.length}`);
    }
  }
});

test('a child killed by its budget is reported as a timeout, not a generic transport failure', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const sleeper = join(scratch, 'sleeper.mjs');
  write(sleeper, 'setTimeout(() => {}, 30_000);\n');
  const printer = join(scratch, 'printer.mjs');
  write(printer, 'process.stdout.write(JSON.stringify({ ok: true, data: { hello: true } }));\n');

  // The async runner aborts instead of raising ETIMEDOUT, so a budget
  // overrun would otherwise read as an ABORT_ERR transport failure and the
  // caller could no longer tell "the budget ran out" from "the tool
  // refused".
  const timedOut = await runJsonScript(sleeper, [], scratch, 100);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error.code, 'TRANSPORT_TIMEOUT');
  assert.equal(timedOut.error.transport, 'sleeper.mjs');
  assert.equal(timedOut.error.timeoutMs, 100);

  const replied = await runJsonScript(printer, [], scratch, 30_000);
  assert.deepEqual(replied, { ok: true, data: { ok: true, data: { hello: true } } });
});

test('one repository that cannot be collected does not end the whole standup', async () => {
  const groups = [0, 1].map((index) => ({
    repo: `/workspace/repo-${index}`,
    branch: 'feat/work',
    activityByDate: [{ date: '2026-08-20', fileCount: 1, firstTs: 1, lastTs: 2 }],
  }));
  // Serial collection let one repository's failure end the command; with a
  // pool it would also abandon the sibling children still in flight.
  const records = await collectRecords({ repos: groups }, {
    readContext: async (activity) => {
      if (activity.repo.endsWith('-0')) throw new Error('unreadable configuration layer');
      return { ok: true, data: {} };
    },
  });
  assert.equal(records.length, 2);
  assert.equal(records[0].contextError.code, 'COLLECTION_FAILED');
  assert.match(records[0].contextError.message, /unreadable configuration layer/);
  assert.equal(records[0].activityByDate.length, 1, 'local activity survives the failure');
  assert.equal(records[1].contextOk, true);

  const document = buildStandupDocument({ summary: bareSummary(), records });
  assert.equal(document.partial, true);
  assert.ok(document.sections.find((section) => section.id === 'limitations').items
    .some((item) => item.code === 'COLLECTION_FAILED'));
  assert.equal(document.sections.find((section) => section.id === 'today').items.length, 2);
});

test('a hung child cannot outlast the standup collection budget, and the loss is explicit', async () => {
  const groups = Array.from({ length: 8 }, (unused, index) => ({
    repo: `/workspace/repo-${index}`,
    branch: `feat/work-${index}`,
    resolvedTaskRef: { provider: 'clickup', key: `dev-${index}` },
    activityByDate: [{ date: '2026-08-20', fileCount: 1, firstTs: 1, lastTs: 2 }],
  }));
  // Every child hangs until its own bound elapses — the case that used to
  // block standup for minutes, because each group paid the full child budget
  // in series with no overall deadline.
  // Keep this fixture timer referenced. The promise alone does not keep the
  // Node event loop alive, so unref() made the test runner cancel this test
  // and every test after it whenever concurrently running files happened to
  // release their last handle first.
  const hang = (timeoutMs) => new Promise((resolve) => {
    setTimeout(() => resolve({ ok: false, error: { code: 'TRANSPORT_TIMEOUT', message: 'hung' } }), timeoutMs);
  });
  const started = Date.now();
  const records = await collectRecords({ repos: groups }, {
    budgetMs: 300,
    readContext: (unusedActivity, timeoutMs) => hang(timeoutMs),
    readTask: (unusedRef, unusedCwd, timeoutMs) => hang(timeoutMs),
  });
  const elapsed = Date.now() - started;

  assert.equal(records.length, groups.length, 'no group is silently dropped');
  assert.ok(records.every(Boolean));
  // One worker-generation of 300ms per hung child, three at a time: the whole
  // phase is bounded by the budget plus the generation in flight when it
  // elapsed — never by groups × child budget.
  assert.ok(elapsed < 300 * groups.length / COLLECTION_CONCURRENCY, `collection stayed bounded (${elapsed}ms)`);
  const exhausted = records.filter((record) => record.contextError?.code === 'COLLECTION_BUDGET_EXHAUSTED');
  assert.ok(exhausted.length > 0, 'groups cut off by the deadline say so');
  assert.ok(records.every((record) => record.contextOk === false));
  assert.ok(records.every((record) => record.activityByDate.length === 1), 'local activity survives a remote failure');

  // Everything the budget cut off is visible as a limitation and makes the
  // document partial: an unread repository never reads as "no activity".
  const document = buildStandupDocument({ summary: bareSummary(), records });
  assert.equal(document.partial, true);
  const limitations = document.sections.find((section) => section.id === 'limitations').items;
  assert.ok(limitations.some((item) => item.code === 'COLLECTION_BUDGET_EXHAUSTED'));
  for (const group of groups) {
    const repository = group.repo.split('/').at(-1);
    assert.ok(
      limitations.some((item) => item.scope.startsWith(repository)),
      `${repository} is named in the limitations rather than silently omitted`,
    );
  }
});

test('standup rejects a summary without a valid reporting timezone at the boundary', () => {
  const evidence = evidenceFixture();
  delete evidence.summary.reportingTimeZone;
  assert.throws(() => buildStandupDocument(evidence), /standup reporting timezone/);
  evidence.summary.reportingTimeZone = 'Not/AZone';
  assert.throws(() => buildStandupDocument(evidence), /standup reporting timezone/);
});

test('golden standup renderers stay deterministic and escape destination markup', () => {
  const evidence = evidenceFixture();
  const document = buildStandupDocument(evidence);
  for (const [format, file] of [['plain', 'plain.txt'], ['markdown', 'markdown.md'], ['slack', 'slack.txt']]) {
    assert.equal(renderStandup(document, format), readFileSync(join(FIXTURES, file), 'utf8'), `${format} golden output`);
    assert.equal(renderStandup(document, format), renderStandup(buildStandupDocument(evidenceFixture()), format));
  }
});

test('activity calendar windows retain late-night work across midnight DST gaps', () => {
  const now = Date.parse('2024-09-07T16:00:00Z');
  const lateNight = Date.parse('2024-09-08T03:30:00Z');
  const window = activitySummaryWindow({ timeZone: 'America/Santiago', now });
  assert.equal(new Date(window.beforeTs).toISOString(), '2024-09-08T04:00:00.000Z');
  const summary = summarizeActivity([{
    ts: lateNight,
    repo: '/tmp/repository',
    branch: 'feat/night-work',
    kind: 'file-edit',
    tool: 'test',
    evidence: { path: 'late.txt' },
  }], { timeZone: 'America/Santiago', now });
  assert.equal(summary.repos.length, 1);
  assert.deepEqual(summary.repos[0].activityByDate.map((entry) => entry.date), ['2024-09-07']);
  // The summary reports its own exclusive end, so consumers that need it
  // (standup's GitHub review query) read it instead of recomputing the
  // zoned-midnight arithmetic and risking a different answer.
  assert.equal(summary.beforeTs, window.beforeTs);
  assert.equal(summary.startOfYesterday, window.startOfYesterday);
});

test('activity-summary argument parsing rejects invalid and unknown options', () => {
  assert.deepEqual(parseActivitySummaryArgs(['--since=4', '--timezone=UTC']), {
    sinceHours: 4,
    timeZone: 'UTC',
  });
  assert.throws(() => parseActivitySummaryArgs(['--since', '0']), /positive number/);
  assert.throws(() => parseActivitySummaryArgs(['--unknown']), /Unknown option/);
});

test('JSON groups activity by task while retaining exact date and fallback context', () => {
  const document = buildStandupDocument(evidenceFixture());
  const decoded = JSON.parse(renderStandup(document, 'json'));
  assert.equal(decoded.reportingTimeZone, 'America/Sao_Paulo');
  assert.equal(decoded.partial, true);
  const yesterday = decoded.sections.find((section) => section.id === 'yesterday');
  const today = decoded.sections.find((section) => section.id === 'today');
  assert.equal(yesterday.date, '2026-08-05');
  assert.equal(today.date, '2026-08-06');
  assert.deepEqual(yesterday.items[0].contexts.map((context) => context.fileCount), [2]);
  assert.deepEqual(today.items[0].contexts.map((context) => context.fileCount), [1, 3]);
  assert.equal(yesterday.items[1].kind, 'untracked');
  assert.equal(today.items.filter((item) => item.source === 'explicit').length, 2);
  assert.equal(today.items.filter((item) => item.source === 'observed').every((item) => !Object.hasOwn(item, 'text')), true);
  assert.equal(decoded.sections.find((section) => section.id === 'blockers').items.length, 1);
  assert.equal(decoded.sections.find((section) => section.id === 'pullRequests').items[0].ciStatus, 'failing');
  assert.match(decoded.sections.find((section) => section.id === 'limitations').items.map((item) => item.message).join('\n'), /partial/);
});

test('standup renders complete and partial Calendar agendas without trusting event titles', () => {
  const evidence = evidenceFixture();
  evidence.calendar = {
    enabled: true,
    ok: true,
    partial: false,
    agendaComplete: true,
    startDate: evidence.summary.today,
    timeZone: 'America/Sao_Paulo',
    mode: 'agenda',
    limitations: [],
    days: [{
      date: evidence.summary.today,
      agenda: [{
        title: 'Planning *sync* <team>\nnow', kind: 'meeting', allDay: false,
        startMs: Date.parse('2026-08-06T13:00:00Z'), endMs: Date.parse('2026-08-06T14:00:00Z'),
      }, {
        title: 'Launch day', kind: 'focus-time', allDay: true,
        startMs: Date.parse('2026-08-06T03:00:00Z'), endMs: Date.parse('2026-08-07T03:00:00Z'),
        responseStatus: 'tentative',
      }],
    }],
  };
  const document = buildStandupDocument(evidence);
  const calendar = document.sections.find((section) => section.id === 'calendar');
  assert.equal(document.sections.indexOf(calendar), 2);
  assert.equal(calendar.complete, true);
  assert.deepEqual(calendar.items.map((item) => item.title), ['Launch day', 'Planning *sync* <team> now']);
  assert.equal(document.transports.calendar.ok, true);
  assert.match(renderStandup(document, 'plain'), /Calendar events[\s\S]*all day Launch day — focus-time — tentative[\s\S]*10:00–11:00 Planning \*sync\* <team> now/);
  assert.match(renderStandup(document, 'markdown'), /Planning \\\*sync\\\* <team\\> now/);
  assert.match(renderStandup(document, 'slack'), /Planning ＊sync＊ &lt;team&gt; now/);

  evidence.calendar = {
    ...evidence.calendar,
    ok: false,
    partial: true,
    agendaComplete: false,
    days: [],
    limitations: [{ scope: 'calendar:primary', code: 'EVENT_LIST_FAILED', message: 'request failed' }],
  };
  const partial = buildStandupDocument(evidence);
  assert.equal(partial.partial, true);
  assert.equal(partial.transports.calendar.ok, false);
  assert.match(renderStandup(partial, 'plain'), /Calendar evidence is incomplete\.[\s\S]*calendar:primary \[EVENT_LIST_FAILED\] — request failed/);
});

test('standup ignores non-agenda Calendar limitations when the agenda is complete', () => {
  const evidence = evidenceFixture();
  evidence.records = evidence.records.map((record) => ({
    ...record,
    contextOk: true,
    taskTransport: null,
    prHintError: null,
  }));
  evidence.calendar = {
    enabled: true,
    ok: false,
    partial: true,
    agendaComplete: true,
    startDate: evidence.summary.today,
    timeZone: 'America/Sao_Paulo',
    mode: 'agenda',
    limitations: [{
      scope: 'planning-config', code: 'WORKING_HOURS_UNCONFIGURED',
      message: 'Configure planning.workingHours in the global config to calculate capacity.',
    }, {
      scope: 'calendar-capacity', code: 'CAPACITY_UNAVAILABLE',
      message: 'Capacity was withheld because one or more availability calendars could not be read completely.',
    }, {
      scope: 'planning-config', code: 'INVALID_CONFIG',
      message: 'planning.minimumFocusMinutes must be an integer from 15 to 480; using 60.',
    }, {
      scope: 'google-calendar', code: 'CALENDAR_LIST_FAILED',
      message: 'Calendar List metadata could not be loaded.',
    }],
    days: [{ date: evidence.summary.today, agenda: [] }],
  };

  const document = buildStandupDocument(evidence);
  assert.equal(document.partial, false);
  assert.deepEqual(document.sections.find((section) => section.id === 'calendar').items, []);
  assert.equal(document.sections.some((section) => section.id === 'limitations'), true);
  assert.doesNotMatch(renderStandup(document, 'plain'), /WORKING_HOURS_UNCONFIGURED|CAPACITY_UNAVAILABLE|minimumFocusMinutes|CALENDAR_LIST_FAILED/);
  assert.deepEqual(document.transports.calendar, {
    enabled: true,
    ok: true,
    partial: false,
    mode: 'agenda',
    timeZone: 'America/Sao_Paulo',
  });
});

test('reporting timezone controls exact calendar buckets at UTC boundaries', () => {
  const repo = '/workspace/time-zone-repo';
  const branch = 'feat/spans-local-midnight';
  const entries = [
    { ts: Date.parse('2026-08-05T02:30:00Z'), repo, branch, kind: 'file-edit', evidence: { path: '/workspace/excluded' }, tool: 'codex' },
    { ts: Date.parse('2026-08-05T03:30:00Z'), repo, branch, kind: 'file-edit', evidence: { path: '/workspace/yesterday-a' }, tool: 'codex' },
    { ts: Date.parse('2026-08-06T02:30:00Z'), repo, branch, kind: 'file-edit', evidence: { path: '/workspace/yesterday-b' }, tool: 'codex' },
    { ts: Date.parse('2026-08-06T03:30:00Z'), repo, branch, kind: 'file-edit', evidence: { path: '/workspace/today' }, tool: 'codex' }
  ];
  const summary = summarizeActivity(entries, {
    timeZone: 'America/Sao_Paulo',
    now: Date.parse('2026-08-06T12:00:00Z'),
  });
  assert.equal(summary.yesterday, '2026-08-05');
  assert.equal(summary.today, '2026-08-06');
  assert.equal(summary.startOfYesterday, Date.parse('2026-08-05T03:00:00Z'));
  assert.equal(summary.startOfToday, Date.parse('2026-08-06T03:00:00Z'));
  assert.deepEqual(summary.repos[0].activityByDate.map(({ date, fileCount }) => ({ date, fileCount })), [
    { date: '2026-08-05', fileCount: 2 },
    { date: '2026-08-06', fileCount: 1 },
  ]);
});

test('empty days remain explicit and observed files never become fabricated plans', () => {
  const evidence = evidenceFixture();
  evidence.records = evidence.records.map((record) => ({
    ...record,
    activityByDate: record.activityByDate.filter((day) => day.date === evidence.summary.today),
    prHint: null,
    prHintError: null,
    taskTransport: record.taskTransport?.ok ? record.taskTransport : null,
  }));
  evidence.plans = [];
  const document = buildStandupDocument(evidence);
  const yesterday = document.sections.find((section) => section.id === 'yesterday');
  const today = document.sections.find((section) => section.id === 'today');
  assert.deepEqual(yesterday.items, []);
  assert.equal(today.items.every((item) => item.source === 'observed'), true);
  assert.match(renderStandup(document, 'plain'), /Yesterday\n- No observed activity\.\n/);
  assert.doesNotMatch(renderStandup(document, 'plain'), /\[planned/);
});

test('empty untracked integration records do not enter activity sorting', () => {
  const evidence = evidenceFixture();
  evidence.records = ['empty-b', 'empty-a'].map((repo) => ({
    repo,
    branch: 'main',
    activityByDate: [],
    taskRef: null,
    task: null,
    contextOk: true,
  }));
  evidence.plans = [];
  const document = buildStandupDocument(evidence);
  assert.deepEqual(document.sections.find((section) => section.id === 'yesterday').items, []);
  assert.deepEqual(document.sections.find((section) => section.id === 'today').items, []);
  assert.equal(document.transports.contexts.length, 2);
});

test('missing task titles render one canonical reference without duplication', () => {
  const evidence = evidenceFixture();
  evidence.records = [{
    ...evidence.records[0],
    task: { ...evidence.records[0].task, title: '' },
    prHint: null,
  }];
  evidence.plans = [{
    text: 'Continue the task',
    taskRef: evidence.records[0].taskRef,
  }];
  const rendered = renderStandup(buildStandupDocument(evidence), 'plain');
  assert.match(rendered, /\[observed\] github:acme\/platform#11/);
  assert.match(rendered, /\[planned, explicitly supplied\] Continue the task — github:acme\/platform#11/);
  assert.match(rendered, /Blockers\n- github:acme\/platform#11 — label: blocked/);
  assert.doesNotMatch(rendered, /github:acme\/platform#11 \(github:acme\/platform#11\)/);
});

test('standup renders and aggregates GitHub reviews in their exact reporting dates', () => {
  const evidence = evidenceFixture();
  evidence.records = [];
  evidence.plans = [];
  evidence.githubReviews = {
    enabled: true,
    ok: true,
    partial: false,
    viewer: 'reviewer',
    limitations: [],
    reviews: [{
      id: 'review-1', occurredAtMs: Date.parse('2026-08-05T13:00:00Z'),
      repository: 'acme/platform', number: 27, title: 'Ship *release* <now>',
      url: 'https://example.test/acme/platform/pull/27', state: 'COMMENTED',
    }, {
      id: 'review-2', occurredAtMs: Date.parse('2026-08-05T15:00:00Z'),
      repository: 'acme/platform', number: 27, title: 'Ship *release* <now>',
      url: 'https://example.test/acme/platform/pull/27', state: 'APPROVED',
    }, {
      id: 'review-3', occurredAtMs: Date.parse('2026-08-06T13:00:00Z'),
      repository: 'acme/api', number: 9, title: 'Change behavior',
      url: 'https://example.test/acme/api/pull/9', state: 'CHANGES_REQUESTED',
    }],
  };

  const document = buildStandupDocument(evidence);
  const yesterday = document.sections.find((section) => section.id === 'yesterday');
  const today = document.sections.find((section) => section.id === 'today');
  assert.equal(document.partial, false);
  assert.equal(yesterday.items.length, 1);
  assert.deepEqual(yesterday.items[0].states, ['COMMENTED', 'APPROVED']);
  assert.equal(yesterday.items[0].reviewCount, 2);
  assert.equal(today.items[0].states[0], 'CHANGES_REQUESTED');
  assert.deepEqual(document.transports.githubReviews, {
    enabled: true, ok: true, partial: false, viewer: 'reviewer',
  });
  assert.match(renderStandup(document, 'plain'), /\[reviewed\] acme\/platform #27: Ship \*release\* <now> — 2 reviews \(commented, approved\)/);
  assert.match(renderStandup(document, 'markdown'), /Ship \\\*release\\\* <now\\>/);
  assert.match(renderStandup(document, 'slack'), /Ship ＊release＊ &lt;now&gt;/);
});

test('partial GitHub review evidence remains visible without discarding valid reviews', () => {
  const evidence = evidenceFixture();
  evidence.records = [];
  evidence.plans = [];
  evidence.githubReviews = {
    enabled: true,
    ok: false,
    partial: true,
    viewer: 'reviewer',
    reviews: [{
      id: 'review-1', occurredAtMs: Date.parse('2026-08-05T13:00:00Z'),
      repository: 'acme/platform', number: 27, title: 'Valid review',
      url: 'https://example.test/acme/platform/pull/27', state: 'APPROVED',
    }],
    limitations: [{
      scope: 'github-reviews', code: 'TRANSPORT_TIMEOUT',
      message: 'GitHub review evidence is incomplete: gh timed out after 10000ms',
    }],
  };
  const document = buildStandupDocument(evidence);
  assert.equal(document.partial, true);
  assert.equal(document.sections.find((section) => section.id === 'yesterday').items[0].kind, 'review');
  assert.match(renderStandup(document, 'plain'), /github-reviews \[TRANSPORT_TIMEOUT\]/);
});

test('declarative templates cannot add executable behavior or instruction fields', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const marker = join(scratch, 'should-not-exist');
  assert.throws(() => normalizeTemplate({ command: `touch ${marker}` }), /unknown key/);
  assert.throws(() => normalizeTemplate({ sectionOrder: ['today', 'yesterday'] }), /must contain each/);
  // Pre-Calendar five-section templates are no longer accepted: the
  // six-section shape is the only configuration form.
  assert.throws(
    () => normalizeTemplate({ sectionOrder: ['today', 'yesterday', 'limitations', 'pullRequests', 'blockers'] }),
    /must contain each/,
  );
  assert.equal(normalizeTemplate({ headings: { today: `${' '.repeat(121)}Now` } }).headings.today, 'Now');
  assert.throws(() => normalizeTemplate({ headings: { today: 'x'.repeat(121) } }), /at most 120/);

  const evidence = evidenceFixture();
  const literalHeading = `Today \$(touch ${marker})`;
  const document = buildStandupDocument({
    ...evidence,
    template: {
      sectionOrder: ['today', 'calendar', 'yesterday', 'limitations', 'pullRequests', 'blockers'],
      headings: { today: literalHeading },
      optionalSections: { blockers: false, pullRequests: false, limitations: false },
    },
  });
  assert.deepEqual(document.sections.map((section) => section.id), ['today', 'yesterday']);
  assert.match(renderStandup(document, 'plain'), /Today \$\(touch/);
  assert.equal(existsSync(marker), false);
});

test('standup CLI accepts every format and explicit plans over stdin', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const activityLog = join(scratch, 'activity');
  const globalConfig = join(scratch, 'config.json');
  appendActivityLog(activityLog, '');
  write(globalConfig, JSON.stringify({ standup: { timeZone: 'UTC' } }));
  const env = {
    DALE_ACTIVITY_DIR: activityLog,
    DALE_GLOBAL_CONFIG: globalConfig,
    PATH: '/usr/bin:/bin',
  };

  for (const format of ['plain', 'markdown', 'slack']) {
    const result = mustRun(process.execPath, [STANDUP, '--format', format, '--no-reviews'], { cwd: repo, env });
    assert.match(result.stdout, /Yesterday/);
    assert.match(result.stdout, /Today/);
  }
  const json = parseJsonOutput(mustRun(process.execPath, [
    STANDUP, '--format', 'json', '--no-reviews',
  ], { cwd: repo, env }));
  assert.equal(json.schemaVersion, 1);
  assert.equal(json.reportingTimeZone, 'UTC');
  assert.equal(json.partial, false);

  const withPlan = mustRun(process.execPath, [
    STANDUP, '--format', 'plain', '--plans', '-', '--no-reviews',
  ], {
    cwd: repo,
    env,
    input: JSON.stringify([{ text: 'Review the release notes' }]),
  });
  assert.match(withPlan.stdout, /\[planned, explicitly supplied\] Review the release notes/);

  write(globalConfig, JSON.stringify({ standup: { timeZone: 'UTC' }, calendar: { enabled: true } }));
  const withoutCalendar = mustRun(process.execPath, [
    STANDUP, '--format', 'plain', '--no-calendar', '--no-reviews',
  ], { cwd: repo, env });
  assert.doesNotMatch(withoutCalendar.stdout, /Calendar events/);

  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  writeExecutable(bin, 'gh', 'echo "GitHub should not be called" >&2; exit 73');
  const withoutReviews = mustRun(process.execPath, [
    STANDUP, '--format', 'json', '--no-reviews', '--no-calendar',
  ], {
    cwd: repo,
    env: { ...env, PATH: `${bin}:/usr/bin:/bin` },
  });
  assert.deepEqual(parseJsonOutput(withoutReviews).transports.githubReviews, {
    enabled: false, ok: true, partial: false, viewer: null,
  });

  write(globalConfig, JSON.stringify({ standup: { timeZone: 'UTC', format: false } }));
  const invalidConfiguredFormat = run(process.execPath, [STANDUP], { cwd: repo, env });
  assert.equal(invalidConfiguredFormat.status, 2);
  assert.match(invalidConfiguredFormat.stderr, /Unsupported configured standup format: false/);
});

test('live standup collection resolves cached tasks, spanning dates, PR evidence, and layered templates', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch, 'odd [repository]');
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  const id = '0123456789abcdef0123456789abcdef';
  const taskKey = `TODO.md#${id}`;
  const branch = `feat/todo-${id}-standup`;
  mustRun('git', ['switch', '-qc', branch], { cwd: repo });
  write(join(repo, 'TODO.md'), `# Tasks\n\n- [ ] Ship [safe] output <!-- dale:id=${id} -->\n`);
  mustRun('git', ['add', 'TODO.md'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'add task'], { cwd: repo });

  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  write(join(gitDir, 'dale', 'state.json'), JSON.stringify({
    taskRefByBranch: { [branch]: { provider: 'markdown', key: taskKey } },
  }));
  write(join(repo, '.dale.json'), JSON.stringify({
    tracker: { provider: 'markdown', markdown: { path: 'TODO.md' } },
    standup: { timeZone: 'UTC', template: { headings: { today: 'Now' } } },
  }));
  const globalConfig = join(scratch, 'config.json');
  write(globalConfig, JSON.stringify({
    standup: { template: { headings: { yesterday: 'Earlier' }, optionalSections: { blockers: false } } },
  }));

  const today = new Date();
  today.setUTCHours(12, 0, 0, 0);
  const yesterday = new Date(today);
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  const yesterdayReview = new Date(yesterday);
  yesterdayReview.setUTCHours(15, 30, 0, 0);
  const todayReview = new Date(today);
  todayReview.setUTCHours(10, 0, 0, 0);
  const prPayload = JSON.stringify({
    number: 44,
    title: 'Review output',
    url: 'https://example.test/pr/44',
    state: 'OPEN',
    isDraft: false,
    statusCheckRollup: [{
      __typename: 'CheckRun', name: 'test', workflowName: 'CI', status: 'IN_PROGRESS', conclusion: '',
      startedAt: new Date().toISOString(), detailsUrl: 'https://example.test/actions/runs/44/job/1',
    }],
  });
  const reviewPayload = JSON.stringify({
    data: {
      viewer: {
        login: 'reviewer',
        contributionsCollection: {
          pullRequestReviewContributions: {
            totalCount: 2,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{
              isRestricted: false,
              occurredAt: yesterdayReview.toISOString(),
              repository: { nameWithOwner: 'Acme/Platform' },
              pullRequest: { number: 81, title: 'Escape *review* <title>', url: 'https://example.test/acme/platform/pull/81' },
              pullRequestReview: { id: 'review-yesterday', state: 'APPROVED', submittedAt: yesterdayReview.toISOString() },
            }, {
              isRestricted: false,
              occurredAt: todayReview.toISOString(),
              repository: { nameWithOwner: 'Acme/Platform' },
              pullRequest: { number: 82, title: 'Request changes', url: 'https://example.test/acme/platform/pull/82' },
              pullRequestReview: { id: 'review-today', state: 'CHANGES_REQUESTED', submittedAt: todayReview.toISOString() },
            }],
          },
        },
      },
    },
  });
  writeExecutable(bin, 'gh', `if [ "$1" = "api" ] && [ "$2" = "graphql" ]; then
  printf '%s\n' '${reviewPayload}'
else
  printf '%s\n' '${prPayload}'
fi`);

  const activityLog = join(scratch, 'activity');
  appendActivityLog(activityLog, `${[
    { ts: yesterday.getTime(), repo, branch, kind: 'file-edit', evidence: { path: join(repo, 'yesterday.txt') }, tool: 'codex' },
    { ts: today.getTime(), repo, branch, kind: 'file-edit', evidence: { path: join(repo, 'today.txt') }, tool: 'codex' },
  ].map(JSON.stringify).join('\n')}\n`);
  const result = mustRun(process.execPath, [STANDUP, '--format', 'json'], {
    cwd: repo,
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      DALE_ACTIVITY_DIR: activityLog,
      DALE_GLOBAL_CONFIG: globalConfig,
    },
  });
  const output = parseJsonOutput(result);
  assert.equal(output.partial, false);
  assert.deepEqual(output.sections.slice(0, 2).map(({ id, heading }) => ({ id, heading })), [
    { id: 'yesterday', heading: 'Earlier' },
    { id: 'today', heading: 'Now' },
  ]);
  assert.deepEqual(output.sections[0].items[0].taskRef, { provider: 'markdown', key: taskKey });
  assert.equal(output.sections[0].items[0].title, 'Ship [safe] output');
  assert.equal(output.sections[0].items[0].contexts[0].fileCount, 1);
  assert.deepEqual(output.sections[0].items[1], {
    kind: 'review', source: 'github', repository: 'acme/platform', number: 81,
    title: 'Escape *review* <title>', url: 'https://example.test/acme/platform/pull/81',
    reviewCount: 1, states: ['APPROVED'],
    firstTs: yesterdayReview.getTime(), lastTs: yesterdayReview.getTime(),
  });
  assert.equal(output.sections[1].items[0].contexts[0].fileCount, 1);
  assert.equal(output.sections[1].items[1].states[0], 'CHANGES_REQUESTED');
  assert.deepEqual(output.transports.githubReviews, {
    enabled: true, ok: true, partial: false, viewer: 'reviewer',
  });
  assert.equal(output.sections.some((section) => section.id === 'blockers'), false);
  assert.equal(output.sections.find((section) => section.id === 'pullRequests').items[0].ciStatus, 'pending');
});

test('standup preserves per-branch failed task lookups, validates prHint numbers, sanitizes plan keys, escapes tilde, and preserves Slack calendar timezone', () => {
  const summary = {
    today: '2026-08-20', yesterday: '2026-08-19', reportingTimeZone: 'UTC',
    windowMode: 'calendar', startOfYesterday: 0, startOfToday: 0, activityDirectory: '/tmp/activity',
  };
  const records = [{
    repo: '/workspace/app', branch: 'feat/alpha', taskRef: null,
    activityByDate: [{ date: '2026-08-20', fileCount: 1, firstTs: 1, lastTs: 2 }],
    prHint: { number: '99\n~~bad~~', title: 'Malformed', url: 'https://example.test/pr/99', state: 'OPEN', ciStatus: 'failing' },
    taskTransport: { ok: false, taskRef: { provider: 'clickup', key: 'dev-1' }, error: { code: 'NOT_FOUND', message: 'missing dev-1' } },
  }, {
    repo: '/workspace/app', branch: 'feat/beta', taskRef: null,
    activityByDate: [{ date: '2026-08-20', fileCount: 1, firstTs: 3, lastTs: 4 }],
    prHint: { number: 12, title: 'Fix ~~strike~~ bug', url: 'https://example.test/pr/12', state: 'OPEN', ciStatus: 'failing' },
    taskTransport: { ok: false, taskRef: { provider: 'clickup', key: 'dev-2' }, error: { code: 'NOT_FOUND', message: 'missing dev-2' } },
  }];
  const document = buildStandupDocument({
    summary,
    records,
    plans: [{ text: 'Review ~~strike~~ plan', taskRef: { provider: 'clickup', key: 'DEV-3\nINJECTED' } }],
    calendar: {
      enabled: true,
      mode: 'agenda',
      timeZone: 'America/New_York',
      agendaComplete: true,
      days: [{ date: '2026-08-20', agenda: [] }],
      limitations: [],
    },
  });

  const limitations = document.sections.find((section) => section.id === 'limitations').items;
  assert.equal(limitations.length, 2, 'both failed branch lookups in the same repo must survive');
  assert.ok(limitations.some((item) => item.scope.includes('feat/alpha')));
  assert.ok(limitations.some((item) => item.scope.includes('feat/beta')));

  const prs = document.sections.find((section) => section.id === 'pullRequests').items;
  assert.deepEqual(prs.map((item) => item.number), [12], 'non-integer prHint.number must be rejected');

  const today = document.sections.find((section) => section.id === 'today').items;
  const plan = today.find((item) => item.source === 'explicit');
  assert.equal(plan.taskRef.key, 'DEV-3 INJECTED');

  const md = renderStandup(document, 'markdown');
  assert.match(md, /\\~\\~strike\\~\\~/, 'markdown renderer must escape tildes');

  const slackOut = renderStandup(document, 'slack');
  assert.match(slackOut, /Calendar events \(America\/New_York\)/, 'Slack calendar heading must keep IANA timezone unescaped');
});
