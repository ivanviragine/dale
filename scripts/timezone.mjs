const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// Indexed by Date#getUTCDay(), so Sunday is first. Lives in this leaf rather
// than in calendar-config.mjs because capacity-core.mjs is pure interval
// arithmetic and used to pull the whole config-I/O chain in for this one
// constant.
export const DAY_NAMES = Object.freeze([
  'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday',
]);
// 24-hour "HH:MM", exported because calendar-config and setup-config validate
// the same configured working-hours and break strings. Three copies of one
// clock format is three places to get midnight-vs-24:00 wrong.
export const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const formatterCache = new Map();

function formatter(timeZone) {
  if (!formatterCache.has(timeZone)) {
    formatterCache.set(timeZone, new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    }));
  }
  return formatterCache.get(timeZone);
}

export function validTimeZone(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    formatter(value).format(0);
    return true;
  } catch {
    return false;
  }
}

export function validateTimeZone(value, label = 'timezone') {
  const timeZone = typeof value === 'string' ? value.trim() : '';
  if (!validTimeZone(timeZone)) throw new Error(`Invalid ${label}: ${timeZone || '(empty)'}`);
  return timeZone;
}

export function systemTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function zonedParts(epochMs, timeZone) {
  const parts = Object.fromEntries(formatter(validateTimeZone(timeZone)).formatToParts(new Date(epochMs))
    .filter((part) => part.type !== 'literal')
    .map((part) => [part.type, Number(part.value)]));
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour === 24 ? 0 : parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

export function validCalendarDate(date) {
  if (!DATE_RE.test(date || '')) return false;
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) === date;
}

export function addCalendarDays(date, days) {
  if (!validCalendarDate(date)) throw new Error(`Invalid date: ${date}`);
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

export function dateInTimeZone(epochMs, timeZone) {
  const parts = zonedParts(epochMs, timeZone);
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

export function zonedDateTimeToMs(date, time, timeZone) {
  if (!validCalendarDate(date) || !TIME_RE.test(time || '')) throw new Error('Invalid local date/time');
  const zone = validateTimeZone(timeZone);
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0);
  let result = wall;
  const candidates = [];
  const seen = new Set();
  for (let iteration = 0; iteration < 8 && !seen.has(result); iteration++) {
    seen.add(result);
    const actual = zonedParts(result, zone);
    const represented = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
    if (represented === wall) return result;
    candidates.push({ instant: result, represented });
    result += wall - represented;
  }
  // A spring-forward gap has no exact instant and makes offset correction oscillate.
  // Binary-search between the pre-gap instant (represented < wall) and post-gap
  // instant (represented > wall) to find the exact transition instant — the
  // earliest representable instant after the gap — keeping local-time conversion
  // monotonic across every DST zone.
  const before = candidates.filter((candidate) => candidate.represented < wall)
    .sort((a, b) => b.instant - a.instant)[0];
  const after = candidates.filter((candidate) => candidate.represented > wall)
    .sort((a, b) => a.instant - b.instant)[0];
  if (before && after && before.instant < after.instant) {
    let lo = before.instant;
    let hi = after.instant;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      const actual = zonedParts(mid, zone);
      const represented = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
      if (represented < wall) lo = mid;
      else hi = mid;
    }
    return hi;
  }
  const forward = candidates.filter((candidate) => candidate.represented > wall)
    .sort((a, b) => a.represented - b.represented || a.instant - b.instant)[0];
  if (forward) return forward.instant;
  throw new Error(`Local time ${date} ${time} could not be resolved in ${zone}`);
}

export function startOfZonedDate(date, timeZone) {
  return zonedDateTimeToMs(date, '00:00', timeZone);
}
