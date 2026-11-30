#!/usr/bin/env node
// Human-readable, task-first work cockpit. Every collector operation is
// read-only; resume commands are printed as suggestions and never executed.

import { isCliEntry } from './cli-entry.mjs';
import { parseCliOptions } from './cli-args.mjs';
import { buildTodayDocument, renderToday } from './today-core.mjs';
import { collectCalendarContext } from './calendar-context.mjs';
import { loadCalendarPlanningConfig } from './calendar-config.mjs';
import { EXIT_COMPLETE, EXIT_FAILURE, EXIT_PARTIAL } from './cli-exit-codes.mjs';
import {
  collectWorkStatus, DEFAULT_LOOKBACK_DAYS, MAX_LOOKBACK_DAYS, parseLookbackDays,
} from './work-status.mjs';
import { compact } from './text.mjs';

function usage() {
  return `Usage: today.mjs [--days 1-${MAX_LOOKBACK_DAYS}] [--no-calendar]`;
}

// The window range, default, and error wording are work-status's: this
// command reports over the same window from the same collector, and the two
// used to carry byte-near-identical --days loops with their own copy of the
// bound.
export function parseArgs(argv) {
  const { options } = parseCliOptions(argv, {
    '--days': { key: 'days', kind: 'value', missingMessage: `--days must be an integer from 1 to ${MAX_LOOKBACK_DAYS}` },
    '--no-calendar': { key: 'noCalendar' },
    '--help': { key: 'help' },
    '-h': { key: 'help' },
  });
  return {
    days: options.days === undefined ? DEFAULT_LOOKBACK_DAYS : parseLookbackDays(options.days),
    noCalendar: options.noCalendar === true,
    help: options.help === true,
  };
}

// Direct module import, not a subprocess: the calendar collector is a pure
// async function with its own bounded transports (see the collector-boundary
// rule in docs/ARCHITECTURE.md). Two guards, both about keeping the cockpit
// responsive: a calendar BUG degrades to partial evidence, never a dead
// cockpit; and one overall budget caps the whole collection — the
// per-request transport bounds alone would allow minutes of paginated
// wall-clock, and the old subprocess enforced a hard 20s parent-side cap.
const CALENDAR_BUDGET_MS = 20_000;

// Exported for tests only: the budget and degrade-to-partial branches are driven
// through the injected loader/collector.
export async function collectTodayCalendarContext({
  loadConfig = loadCalendarPlanningConfig,
  collect = collectCalendarContext,
  budgetMs = CALENDAR_BUDGET_MS,
} = {}) {
  const config = loadConfig();
  if (!config.enabled) return null;
  let timer = null;
  try {
    return await Promise.race([
      collect({ days: 1, config }),
      new Promise((unusedResolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`Calendar context exceeded its ${budgetMs}ms budget`);
          error.code = 'TRANSPORT_TIMEOUT';
          reject(error);
        }, budgetMs);
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    const message = compact(error?.message || 'Calendar context failed');
    return {
      schemaVersion: 1,
      enabled: true,
      ok: false,
      partial: true,
      startDate: null,
      timeZone: config.planning.timeZone,
      days: [],
      limitations: [{
        scope: 'google-calendar',
        code: error?.code === 'TRANSPORT_TIMEOUT' ? 'TRANSPORT_TIMEOUT' : 'COLLECTOR_FAILED',
        message,
      }],
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Exported for tests only: the injectable collectors are how argv handling and the
// partial/failure exit codes are exercised without a real collection.
export async function runToday(argv, {
  collect = collectWorkStatus,
  collectPlanning = collectTodayCalendarContext,
} = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    return { stdout: '', stderr: `today: ${error.message}\n${usage()}\n`, exitCode: EXIT_FAILURE };
  }
  if (args.help) return { stdout: `${usage()}\n`, stderr: '', exitCode: EXIT_COMPLETE };

  try {
    // Work-status and calendar evidence are independent; collect them
    // concurrently instead of paying the two transports back to back.
    const [status, planning] = await Promise.all([
      collect({ days: args.days }),
      args.noCalendar ? null : collectPlanning(),
    ]);
    const document = buildTodayDocument(status, { planning });
    return {
      stdout: renderToday(document),
      stderr: '',
      exitCode: status.ok && !document.partial ? EXIT_COMPLETE : EXIT_PARTIAL,
    };
  } catch (error) {
    return { stdout: '', stderr: `today: ${error.message}\n`, exitCode: EXIT_FAILURE };
  }
}

export async function main(argv = process.argv.slice(2)) {
  const result = await runToday(argv);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.exitCode) process.exitCode = result.exitCode;
}

if (isCliEntry(import.meta.url)) {
  await main();
  // A budget-abandoned calendar transport may still hold the event loop.
  // Drain stdio, then exit explicitly so the terminal gets its prompt back
  // when the cockpit is done, not when the slowest orphan settles.
  await Promise.all([
    new Promise((resolve) => process.stdout.write('', resolve)),
    new Promise((resolve) => process.stderr.write('', resolve)),
  ]);
  process.exit(process.exitCode ?? 0);
}
