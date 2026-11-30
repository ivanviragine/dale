import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { PROJECT_ROOT, run } from './helpers.mjs';
import { parseArgs as parseDayArgs, runDayPlan } from '../scripts/day-plan.mjs';
import { parseArgs as parseWeekArgs, runWeekPlan } from '../scripts/week-plan.mjs';
import { parseArgs as parseCalendarContextArgs, runCalendarContext } from '../scripts/calendar-context.mjs';

const completeDocument = { ok: true, enabled: false, days: [], limitations: [] };

test('day-plan validates its date flag and delegates one calendar day', async () => {
  assert.deepEqual(parseDayArgs(['--date=2026-08-19', '--json']), {
    startDate: '2026-08-19', days: 1, json: true, help: false,
  });
  assert.throws(() => parseDayArgs(['--days', '2']), /Unknown option/);
  let collected = null;
  const result = await runDayPlan(['--date', '2026-08-19'], {
    collect: async (options) => {
      collected = options;
      return completeDocument;
    },
  });
  assert.deepEqual(collected, { startDate: '2026-08-19', days: 1 });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /^Day plan/m);
});

test('week-plan distinguishes partial evidence from command failures', async () => {
  assert.deepEqual(parseWeekArgs(['--start=2026-08-19', '--days=3']), {
    startDate: '2026-08-19', days: 3, json: false, help: false,
  });
  const partial = await runWeekPlan([], {
    collect: async () => ({ ...completeDocument, ok: false, partial: true }),
  });
  assert.equal(partial.exitCode, 1);
  assert.match(partial.stdout, /^Week plan/m);
  const invalid = await runWeekPlan(['--days=32']);
  assert.equal(invalid.exitCode, 2);
  assert.match(invalid.stderr, /--days must be an integer from 1 to 31/);

  const failed = await runDayPlan([], {
    collect: async () => { throw new Error('Calendar collector failed'); },
  });
  assert.equal(failed.exitCode, 2);
  assert.match(failed.stderr, /Calendar collector failed/);
});

test('planning CLI wrappers return 2 for invalid invocations', () => {
  // calendar-context is a direct sibling of these two and kept its own
  // pre-parseCliOptions argv loop, which returned 1 (= partial) for a usage
  // error and for an internal throw alike.
  for (const script of ['day-plan.mjs', 'week-plan.mjs', 'calendar-context.mjs']) {
    const result = run(process.execPath, [join(PROJECT_ROOT, 'scripts', script), '--unknown'], { cwd: PROJECT_ROOT });
    assert.equal(result.status, 2, `${script}: ${result.stderr}`);
    assert.match(result.stderr, /Unknown option/);
  }
});

test('calendar-context shares the plan-command parser and exit contract', async () => {
  assert.deepEqual(parseCalendarContextArgs(['--start=2026-08-19', '--days=3']), {
    startDate: '2026-08-19', days: 3, json: false, help: false,
  });
  assert.throws(() => parseCalendarContextArgs(['--days=366']), /--days must be an integer from 1 to 365/);
  assert.throws(() => parseCalendarContextArgs(['--start=nope']), /--start must be YYYY-MM-DD/);

  const complete = await runCalendarContext([], { collect: async () => completeDocument });
  assert.equal(complete.exitCode, 0);
  assert.deepEqual(JSON.parse(complete.stdout), completeDocument);

  const partial = await runCalendarContext([], { collect: async () => ({ ...completeDocument, ok: false }) });
  assert.equal(partial.exitCode, 1);

  const failed = await runCalendarContext([], {
    collect: async () => { throw new Error('Calendar collector failed'); },
  });
  assert.equal(failed.exitCode, 2);
  assert.match(failed.stderr, /calendar-context: Calendar collector failed/);
});
