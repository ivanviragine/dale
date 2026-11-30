#!/usr/bin/env node

import { isCliEntry } from './cli-entry.mjs';
import { buildCapacityDays, summarizeCapacity } from './capacity-core.mjs';
import { addCalendarDays, dateInTimeZone } from './timezone.mjs';
import { loadCalendarPlanningConfig } from './calendar-config.mjs';
import { collectGoogleCalendar } from './google-calendar.mjs';
import { parsePlanArgs, runPlanCommand } from './plan-command.mjs';

// plan-command.mjs was extracted to replace exactly the hand-rolled argv loop
// this file kept: same --start/--days flags, same validation wording, and now
// the same 0/1/2 exit contract as its direct siblings day-plan and week-plan,
// which pinned EXIT_FAILURE for a usage error while this one returned 1.
const PLAN_OPTIONS = Object.freeze({ dateFlag: '--start', defaultDays: 1, maxDays: 365, supportsDays: true });

export function parseArgs(argv) {
  return parsePlanArgs(argv, PLAN_OPTIONS);
}

export async function collectCalendarContext({
  startDate = null,
  days = 1,
  now = Date.now(),
  config = loadCalendarPlanningConfig(),
  collectGoogle = collectGoogleCalendar,
} = {}) {
  const resolvedStart = startDate || dateInTimeZone(now, config.planning.timeZone);
  if (!config.enabled) {
    const limitations = [...config.limitations];
    return {
      schemaVersion: 1,
      enabled: false,
      ok: limitations.length === 0,
      partial: limitations.length > 0,
      generatedAt: new Date(now).toISOString(),
      timeZone: config.planning.timeZone,
      startDate: resolvedStart,
      dayCount: days,
      mode: null,
      agendaComplete: null,
      agendaDetails: config.agendaDetails,
      calendars: [],
      days: [],
      totals: null,
      limitations,
    };
  }

  const limitations = [...config.limitations];
  let source = {
    ok: false, partial: true, capacityComplete: false, agendaComplete: false,
    mode: null, calendars: [], events: [], limitations: [],
  };
  if (config.provider === 'google') {
    source = await collectGoogle({ config, startDate: resolvedStart, days });
  }
  limitations.push(...source.limitations);
  if (config.planning.configured && source.capacityComplete !== true) {
    limitations.push({
      scope: 'calendar-capacity', code: 'CAPACITY_UNAVAILABLE',
      message: 'Capacity was withheld because one or more availability calendars could not be read completely.',
    });
  }
  const capacityDays = buildCapacityDays({
    startDate: resolvedStart,
    days,
    events: source.events,
    planning: source.capacityComplete === true
      ? config.planning
      : { ...config.planning, configured: false },
  });
  if (config.planning.configured && source.capacityComplete !== true) {
    capacityDays.forEach((day) => { day.capacityStatus = 'unavailable'; });
  }
  const partial = source.partial || limitations.length > 0;
  return {
    schemaVersion: 1,
    enabled: true,
    ok: source.ok && !partial,
    partial,
    generatedAt: new Date(now).toISOString(),
    timeZone: config.planning.timeZone,
    startDate: resolvedStart,
    dayCount: days,
    mode: source.mode,
    agendaComplete: source.agendaComplete === true,
    agendaDetails: config.agendaDetails && source.mode === 'agenda',
    calendars: source.calendars,
    days: capacityDays,
    totals: summarizeCapacity(capacityDays),
    limitations,
  };
}

export function planningWeekBounds(now, timeZone) {
  const todayDate = dateInTimeZone(now, timeZone);
  const [year, month, day] = todayDate.split('-').map(Number);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const startDate = addCalendarDays(todayDate, -((weekday + 6) % 7));
  return { todayDate, startDate, days: 7 };
}

// Internal cockpit mode. The explicit --start/--days CLI contract continues
// to call collectCalendarContext directly and is intentionally unchanged.
export async function collectPlanningWeekContext({
  now = Date.now(),
  config = loadCalendarPlanningConfig(),
  collectGoogle = collectGoogleCalendar,
} = {}) {
  const bounds = planningWeekBounds(now, config.planning.timeZone);
  const context = await collectCalendarContext({
    ...bounds,
    now,
    config,
    collectGoogle,
  });
  return { ...context, collectionMode: 'planning-week', todayDate: bounds.todayDate };
}

function usage() {
  return 'Usage: calendar-context.mjs [--start YYYY-MM-DD] [--days 1-365] [--json]';
}

export async function runCalendarContext(argv, { collect = collectCalendarContext } = {}) {
  return runPlanCommand(argv, {
    collect,
    ...PLAN_OPTIONS,
    title: 'Calendar context',
    usage: usage(),
    // This command's whole output IS the evidence document, so --json is the
    // only rendering it has; the flag is accepted for symmetry with its
    // siblings and changes nothing.
    render: (document) => `${JSON.stringify(document, null, 2)}\n`,
  });
}

export async function main(argv = process.argv.slice(2)) {
  const result = await runCalendarContext(argv);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.exitCode) process.exitCode = result.exitCode;
}

if (isCliEntry(import.meta.url)) await main();
