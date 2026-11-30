import { formatMinutes } from './capacity-core.mjs';
import { dateInTimeZone } from './timezone.mjs';
import { compact } from './text.mjs';

// Provider-controlled agenda titles are bounded here, and standup-core reads
// the same constant so the two report surfaces cannot drift on it.
export const AGENDA_TITLE_MAX = 300;

function localTime(epochMs, timeZone) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(epochMs));
}

// THE agenda-event display rule, in one place. standup-core carried a
// near-identical copy that differed in exactly the way a duplicate does:
// this one bounds the provider-controlled title to 300 characters and that
// one did not. The pieces are returned rather than a finished line because
// the two renderers differ where they legitimately should — standup escapes
// each piece for markdown/Slack and uses its template's bullet.
export function agendaEventParts(event, timeZone) {
  let time = 'all day';
  if (!event.allDay) {
    const startDate = dateInTimeZone(event.startMs, timeZone);
    const endDate = dateInTimeZone(event.endMs, timeZone);
    time = event.startMs === event.endMs
      ? localTime(event.startMs, timeZone)
      : startDate === endDate
        ? `${localTime(event.startMs, timeZone)}–${localTime(event.endMs, timeZone)}`
        : `${startDate} ${localTime(event.startMs, timeZone)}–${endDate} ${localTime(event.endMs, timeZone)}`;
  }
  return {
    time,
    title: compact(event.title || 'Busy', AGENDA_TITLE_MAX),
    kind: event.kind && !['meeting', 'busy'].includes(event.kind) ? compact(event.kind) : null,
    tentative: event.responseStatus === 'tentative',
  };
}

function agendaLine(event, timeZone) {
  const { time, title, kind, tentative } = agendaEventParts(event, timeZone);
  return `- ${time} ${title}${kind ? ` — ${kind}` : ''}${tentative ? ' — tentative' : ''}`;
}

function capacityLine(capacity, status = 'unconfigured') {
  if (!capacity) {
    return status === 'unavailable'
      ? 'Capacity: unavailable because availability evidence is incomplete.'
      : 'Capacity: working hours are not configured.';
  }
  return [
    `working ${formatMinutes(capacity.workingMinutes)}`,
    `calendar busy ${formatMinutes(capacity.busyMinutes)}`,
    `breaks ${formatMinutes(capacity.breakMinutes)}`,
    `buffers ${formatMinutes(capacity.bufferMinutes)}`,
    `free ${formatMinutes(capacity.freeMinutes)}`,
    `focus ${formatMinutes(capacity.focusMinutes)}`,
    `plannable ${formatMinutes(capacity.planningMinutes)}`,
    `longest focus ${formatMinutes(capacity.longestFocusMinutes)}`,
  ].join(' — ');
}

export function renderPlanningDocument(document, { title = 'Day plan' } = {}) {
  if (!document || typeof document !== 'object' || !Array.isArray(document.days) || !Array.isArray(document.limitations)) {
    throw new Error('Planning document has an invalid shape');
  }
  if (!document.enabled) {
    const lines = [title, '', 'Google Calendar planning is disabled.'];
    if (document.limitations.length) {
      lines.push('', 'Limitations');
      for (const item of document.limitations) {
        lines.push(`- ${compact(item.scope)} [${compact(item.code)}] — ${compact(item.message)}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
  const lines = [`${title} (${document.startDate} ${document.timeZone})`];
  if (document.partial) lines.push('Results are partial; see Limitations.');
  for (const day of document.days) {
    lines.push('', `${day.date} — ${day.weekday}`);
    lines.push('Agenda');
    if (!day.agenda.length) lines.push('- No scheduled events.');
    else day.agenda.forEach((event) => lines.push(agendaLine(event, document.timeZone)));
    lines.push('', 'Capacity', capacityLine(day.capacity, day.capacityStatus));
  }
  if (document.days.length > 1 && document.totals) {
    lines.push('', 'Range capacity', capacityLine(document.totals));
  }
  if (document.limitations.length) {
    lines.push('', 'Limitations');
    for (const item of document.limitations) {
      lines.push(`- ${compact(item.scope)} [${compact(item.code)}] — ${compact(item.message)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function renderPlanningSections(document) {
  if (!document?.enabled || !Array.isArray(document.days) || !document.days.length) return [];
  const day = document.days[0];
  const lines = ['Agenda'];
  if (!day.agenda.length) lines.push('- No scheduled events.');
  else day.agenda.forEach((event) => lines.push(agendaLine(event, document.timeZone)));
  lines.push('', 'Capacity', capacityLine(day.capacity, day.capacityStatus));
  return lines;
}
