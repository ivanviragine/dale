// Pure interval arithmetic: every import here is a leaf, so building a
// capacity model never loads configuration I/O.
import {
  DAY_NAMES, addCalendarDays, validCalendarDate, zonedDateTimeToMs,
} from './timezone.mjs';

function weekdayForDate(date) {
  const [year, month, day] = date.split('-').map(Number);
  return DAY_NAMES[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
}

function interval(start, end, extra = {}) {
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? { start, end, ...extra } : null;
}

function mergeIntervals(intervals) {
  const sorted = intervals.filter(Boolean).map(({ start, end }) => ({ start, end }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const current of sorted) {
    const previous = merged.at(-1);
    if (!previous || current.start > previous.end) merged.push({ ...current });
    else previous.end = Math.max(previous.end, current.end);
  }
  return merged;
}

function intersectIntervals(intervals, bounds) {
  const out = [];
  for (const source of intervals) {
    for (const bound of bounds) {
      const clipped = interval(Math.max(source.start, bound.start), Math.min(source.end, bound.end));
      if (clipped) out.push(clipped);
    }
  }
  return mergeIntervals(out);
}

function subtractIntervals(source, blocked) {
  const blocks = mergeIntervals(blocked);
  const out = [];
  for (const item of mergeIntervals(source)) {
    let cursor = item.start;
    for (const block of blocks) {
      if (block.end <= cursor) continue;
      if (block.start >= item.end) break;
      if (block.start > cursor) out.push({ start: cursor, end: Math.min(block.start, item.end) });
      cursor = Math.max(cursor, block.end);
      if (cursor >= item.end) break;
    }
    if (cursor < item.end) out.push({ start: cursor, end: item.end });
  }
  return out;
}

function intervalMinutes(intervals) {
  return Math.round(mergeIntervals(intervals).reduce((sum, item) => sum + item.end - item.start, 0) / 60_000);
}

function scheduleIntervals(date, windows, timeZone) {
  return windows.map(([start, end]) => interval(
    zonedDateTimeToMs(date, start, timeZone),
    zonedDateTimeToMs(date, end, timeZone),
  )).filter(Boolean);
}

function eventInterval(event) {
  return interval(Number(event.startMs), Number(event.endMs));
}

export function buildCapacityDays({ startDate, days, events = [], planning }) {
  if (!validCalendarDate(startDate) || !Number.isInteger(days) || days < 1 || days > 365) {
    throw new Error('Capacity range must have a valid startDate and 1-365 days');
  }
  const results = [];
  for (let offset = 0; offset < days; offset++) {
    const date = addCalendarDays(startDate, offset);
    const weekday = weekdayForDate(date);
    const dayStart = zonedDateTimeToMs(date, '00:00', planning.timeZone);
    const nextDate = addCalendarDays(date, 1);
    const dayEnd = zonedDateTimeToMs(nextDate, '00:00', planning.timeZone);
    const agenda = events.filter((event) => {
      const start = Number(event.startMs);
      const end = Number(event.endMs);
      return (end > dayStart || (start === end && start === dayStart)) && start < dayEnd;
    })
      .sort((a, b) => Number(a.startMs) - Number(b.startMs) || String(a.title || '').localeCompare(String(b.title || '')));
    // Time-blocking events (the same `busy` rule capacity uses, all-day included), clipped to this
    // planning day and merged, so a timeline shows exactly the busy time that removed focus.
    const dayBusyIntervals = mergeIntervals(intersectIntervals(
      agenda.filter((event) => event.busy).map(eventInterval).filter(Boolean),
      [{ start: dayStart, end: dayEnd }],
    ));

    if (!planning.configured) {
      results.push({ date, weekday, startMs: dayStart, endMs: dayEnd, agenda, busyIntervals: dayBusyIntervals, capacity: null, capacityStatus: 'unconfigured' });
      continue;
    }

    const work = mergeIntervals(scheduleIntervals(date, planning.workingHours[weekday] || [], planning.timeZone));
    const breaks = planning.breaks.filter((entry) => entry.days.includes(weekday))
      .flatMap((entry) => scheduleIntervals(date, [[entry.start, entry.end]], planning.timeZone));
    const busyEvents = events.filter((event) => event.busy).map(eventInterval).filter(Boolean);
    const meetingEvents = events.filter((event) => event.busy && event.kind === 'meeting').map(eventInterval).filter(Boolean);
    const bufferEvents = events.filter((event) => event.busy && !event.allDay && ['meeting', 'busy'].includes(event.kind)).map(eventInterval).filter(Boolean);
    const beforeMs = planning.meetingBuffer.beforeMinutes * 60_000;
    const afterMs = planning.meetingBuffer.afterMinutes * 60_000;
    const buffers = bufferEvents.map((item) => interval(item.start - beforeMs, item.end + afterMs)).filter(Boolean);
    const clippedBreaks = intersectIntervals(breaks, work);
    const clippedBusy = intersectIntervals(busyEvents, work);
    const clippedMeetings = intersectIntervals(meetingEvents, work);
    const clippedBuffers = intersectIntervals(buffers, work);
    const blocked = mergeIntervals([...clippedBreaks, ...clippedBusy, ...clippedBuffers]);
    const freeIntervals = subtractIntervals(work, blocked);
    const focusIntervals = freeIntervals.filter((item) => item.end - item.start >= planning.minimumFocusMinutes * 60_000);
    const focusMinutes = intervalMinutes(focusIntervals);
    const planningMinutes = Math.max(0, Math.min(focusMinutes, Math.floor(focusMinutes * (1 - planning.planningReserveRatio) + 1e-9)));

    results.push({
      date,
      weekday,
      startMs: dayStart,
      endMs: dayEnd,
      agenda,
      busyIntervals: dayBusyIntervals,
      capacityStatus: 'available',
      capacity: {
        workingMinutes: intervalMinutes(work),
        meetingMinutes: intervalMinutes(clippedMeetings),
        busyMinutes: intervalMinutes(clippedBusy),
        breakMinutes: intervalMinutes(clippedBreaks),
        bufferMinutes: intervalMinutes(subtractIntervals(clippedBuffers, [...clippedBusy, ...clippedBreaks])),
        freeMinutes: intervalMinutes(freeIntervals),
        focusMinutes,
        planningMinutes,
        longestFocusMinutes: focusIntervals.reduce((max, item) => Math.max(max, Math.round((item.end - item.start) / 60_000)), 0),
        workingIntervals: work,
        breakIntervals: clippedBreaks,
        freeIntervals,
        focusIntervals,
      },
    });
  }
  return results;
}

export function summarizeCapacity(days) {
  const capacities = days.map((day) => day.capacity).filter(Boolean);
  if (!capacities.length) return null;
  const fields = ['workingMinutes', 'meetingMinutes', 'busyMinutes', 'breakMinutes', 'bufferMinutes', 'freeMinutes', 'focusMinutes', 'planningMinutes'];
  const totals = Object.fromEntries(fields.map((field) => [field, capacities.reduce((sum, capacity) => sum + capacity[field], 0)]));
  totals.longestFocusMinutes = capacities.reduce((max, capacity) => Math.max(max, capacity.longestFocusMinutes), 0);
  return totals;
}

export function formatMinutes(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return '0m';
  const rounded = Math.round(minutes);
  const hours = Math.floor(rounded / 60);
  const remainder = rounded % 60;
  if (!hours) return `${remainder}m`;
  if (!remainder) return `${hours}h`;
  return `${hours}h ${remainder}m`;
}
