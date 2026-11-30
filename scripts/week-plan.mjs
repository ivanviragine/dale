#!/usr/bin/env node

import { isCliEntry } from './cli-entry.mjs';
import { collectCalendarContext } from './calendar-context.mjs';
import { parsePlanArgs, runPlanCommand } from './plan-command.mjs';
import { renderPlanningDocument } from './planning-core.mjs';

function usage() {
  return 'Usage: week-plan.mjs [--start YYYY-MM-DD] [--days 1-31] [--json]';
}

// One definition consumed by both parseArgs and runWeekPlan so the exported
// parser wrapper can never drift from runtime behavior.
const PLAN_OPTIONS = Object.freeze({ dateFlag: '--start', defaultDays: 7, maxDays: 31, supportsDays: true });

export function parseArgs(argv) {
  return parsePlanArgs(argv, PLAN_OPTIONS);
}

// Exported for tests only: the injectable `collect` exercises rendering and exit
// codes without a Google Calendar transport.
export async function runWeekPlan(argv, { collect = collectCalendarContext } = {}) {
  return runPlanCommand(argv, {
    collect,
    ...PLAN_OPTIONS,
    title: 'Week plan',
    usage: usage(),
    render: renderPlanningDocument,
  });
}

export async function main(argv = process.argv.slice(2)) {
  const result = await runWeekPlan(argv);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.exitCode) process.exitCode = result.exitCode;
}

if (isCliEntry(import.meta.url)) await main();
