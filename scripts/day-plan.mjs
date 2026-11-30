#!/usr/bin/env node

import { isCliEntry } from './cli-entry.mjs';
import { collectCalendarContext } from './calendar-context.mjs';
import { parsePlanArgs, runPlanCommand } from './plan-command.mjs';
import { renderPlanningDocument } from './planning-core.mjs';

function usage() {
  return 'Usage: day-plan.mjs [--date YYYY-MM-DD] [--json]';
}

// One definition consumed by both parseArgs and runDayPlan so the exported
// parser wrapper can never drift from runtime behavior.
const PLAN_OPTIONS = Object.freeze({ dateFlag: '--date', defaultDays: 1, maxDays: 1 });

export function parseArgs(argv) {
  return parsePlanArgs(argv, PLAN_OPTIONS);
}

// Exported for tests only: the injectable `collect` exercises rendering and exit
// codes without a Google Calendar transport.
export async function runDayPlan(argv, { collect = collectCalendarContext } = {}) {
  return runPlanCommand(argv, {
    collect,
    ...PLAN_OPTIONS,
    title: 'Day plan',
    usage: usage(),
    render: renderPlanningDocument,
  });
}

export async function main(argv = process.argv.slice(2)) {
  const result = await runDayPlan(argv);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.exitCode) process.exitCode = result.exitCode;
}

if (isCliEntry(import.meta.url)) await main();
