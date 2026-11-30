import { CALENDAR_PROFILE_RE } from './google-calendar-auth.mjs';
import { loadGlobalConfig } from './project-config.js';
import { isRecord } from './records.js';
import { DAY_NAMES, systemTimeZone, TIME_RE, validTimeZone } from './timezone.mjs';
import { compact } from './text.mjs';

function boundedInteger(value, fallback, min, max, path, limitations) {
  if (value === undefined) return fallback;
  if (Number.isInteger(value) && value >= min && value <= max) return value;
  limitations.push({
    scope: 'planning-config', code: 'INVALID_CONFIG',
    message: `${path} must be an integer from ${min} to ${max}; using ${fallback}.`,
  });
  return fallback;
}

function boundedRatio(value, fallback, path, limitations) {
  if (value === undefined) return fallback;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 0.8) return value;
  limitations.push({
    scope: 'planning-config', code: 'INVALID_CONFIG',
    message: `${path} must be a number from 0 through 0.8; using ${fallback}.`,
  });
  return fallback;
}

function booleanSetting(value, defaultValue, path, limitations, {
  invalidValue = defaultValue,
  scope = 'planning-config',
} = {}) {
  if (value === undefined) return defaultValue;
  if (typeof value === 'boolean') return value;
  limitations.push({
    scope, code: 'INVALID_CONFIG',
    message: `${path} must be a boolean; using ${invalidValue}.`,
  });
  return invalidValue;
}

function normalizeCalendarIds(value, fallback, path, limitations) {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value)) {
    limitations.push({ scope: 'calendar-config', code: 'INVALID_CONFIG', message: `${path} must be an array; using ${fallback.join(', ')}.` });
    return [...fallback];
  }
  const ids = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry.trim() || entry.length > 320 || /[\r\n\0]/.test(entry)) {
      limitations.push({ scope: 'calendar-config', code: 'INVALID_CONFIG', message: `${path} contains an invalid calendar identifier; that entry was ignored.` });
      continue;
    }
    if (!ids.includes(entry.trim())) ids.push(entry.trim());
  }
  if (!ids.length) {
    limitations.push({ scope: 'calendar-config', code: 'INVALID_CONFIG', message: `${path} cannot be empty; using ${fallback.join(', ')}.` });
    return [...fallback];
  }
  if (ids.length > 50) {
    limitations.push({ scope: 'calendar-config', code: 'INVALID_CONFIG', message: `${path} supports at most 50 calendars; extra entries were ignored.` });
    return ids.slice(0, 50);
  }
  return ids;
}

function normalizeWindow(raw, path, limitations) {
  if (!Array.isArray(raw) || raw.length !== 2 || !TIME_RE.test(raw[0]) || !TIME_RE.test(raw[1]) || raw[0] >= raw[1]) {
    limitations.push({ scope: 'planning-config', code: 'INVALID_CONFIG', message: `${path} must be ["HH:MM", "HH:MM"] with start before end; that interval was ignored.` });
    return null;
  }
  return [raw[0], raw[1]];
}

function normalizeWorkingHours(value, limitations) {
  if (value === undefined) return Object.fromEntries(DAY_NAMES.map((day) => [day, []]));
  if (!isRecord(value)) {
    limitations.push({ scope: 'planning-config', code: 'INVALID_CONFIG', message: 'planning.workingHours must be an object; capacity is unavailable.' });
    return Object.fromEntries(DAY_NAMES.map((day) => [day, []]));
  }
  for (const key of Object.keys(value)) {
    if (!DAY_NAMES.includes(key)) {
      limitations.push({
        scope: 'planning-config', code: 'INVALID_CONFIG',
        message: `planning.workingHours contains unknown weekday key ${JSON.stringify(key.slice(0, 80))}; that entry was ignored.`,
      });
    }
  }
  const normalized = {};
  for (const day of DAY_NAMES) {
    const windows = value[day];
    if (windows === undefined) {
      normalized[day] = [];
      continue;
    }
    if (!Array.isArray(windows)) {
      limitations.push({ scope: 'planning-config', code: 'INVALID_CONFIG', message: `planning.workingHours.${day} must be an array; that day was ignored.` });
      normalized[day] = [];
      continue;
    }
    normalized[day] = windows
      .map((window, index) => normalizeWindow(window, `planning.workingHours.${day}[${index}]`, limitations))
      .filter(Boolean)
      .sort((a, b) => a[0].localeCompare(b[0]));
  }
  return normalized;
}

function normalizeBreaks(value, limitations) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    limitations.push({ scope: 'planning-config', code: 'INVALID_CONFIG', message: 'planning.breaks must be an array; breaks were ignored.' });
    return [];
  }
  return value.flatMap((raw, index) => {
    if (!isRecord(raw)) {
      limitations.push({ scope: 'planning-config', code: 'INVALID_CONFIG', message: `planning.breaks[${index}] must be an object; it was ignored.` });
      return [];
    }
    const window = normalizeWindow([raw.start, raw.end], `planning.breaks[${index}]`, limitations);
    const days = [];
    if (Array.isArray(raw.days)) {
      raw.days.forEach((day, dayIndex) => {
        if (!DAY_NAMES.includes(day)) {
          limitations.push({
            scope: 'planning-config', code: 'INVALID_CONFIG',
            message: `planning.breaks[${index}].days[${dayIndex}] must be a valid lowercase weekday name; that entry was ignored.`,
          });
        } else if (!days.includes(day)) {
          days.push(day);
        }
      });
    }
    if (!window || !days.length) {
      if (!days.length) limitations.push({ scope: 'planning-config', code: 'INVALID_CONFIG', message: `planning.breaks[${index}].days must contain valid weekday names; it was ignored.` });
      return [];
    }
    const name = typeof raw.name === 'string' && raw.name.trim() && raw.name.length <= 120
      ? compact(raw.name)
      : 'Break';
    return [{ name, days, start: window[0], end: window[1] }];
  });
}

export function loadCalendarPlanningConfig(globalConfig = loadGlobalConfig()) {
  const limitations = [];
  const calendarRaw = isRecord(globalConfig.calendar) ? globalConfig.calendar : {};
  const planningRaw = isRecord(globalConfig.planning) ? globalConfig.planning : {};
  if (globalConfig.calendar !== undefined && !isRecord(globalConfig.calendar)) {
    limitations.push({
      scope: 'calendar-config', code: 'INVALID_CONFIG',
      message: 'calendar must be an object; using disabled defaults.',
    });
  }
  if (globalConfig.planning !== undefined && !isRecord(globalConfig.planning)) {
    limitations.push({
      scope: 'planning-config', code: 'INVALID_CONFIG',
      message: 'planning must be an object; using empty planning defaults.',
    });
  }
  const enabled = booleanSetting(calendarRaw.enabled, false, 'calendar.enabled', limitations, {
    scope: 'calendar-config',
  });
  const provider = calendarRaw.provider === undefined ? 'google' : calendarRaw.provider;
  if (enabled && provider !== 'google') {
    limitations.push({ scope: 'calendar-config', code: 'UNSUPPORTED_PROVIDER', message: `Unsupported calendar provider: ${String(provider).slice(0, 80)}.` });
  }
  const profile = typeof calendarRaw.profile === 'string' && CALENDAR_PROFILE_RE.test(calendarRaw.profile)
    ? calendarRaw.profile
    : 'default';
  if (calendarRaw.profile !== undefined && profile === 'default' && calendarRaw.profile !== 'default') {
    limitations.push({ scope: 'calendar-config', code: 'INVALID_CONFIG', message: 'calendar.profile must contain only letters, digits, underscores, or hyphens; using default.' });
  }
  const timeZoneCandidate = planningRaw.timeZone ?? globalConfig.standup?.timeZone ?? systemTimeZone();
  const timeZone = validTimeZone(timeZoneCandidate) ? timeZoneCandidate : systemTimeZone();
  if (!validTimeZone(timeZoneCandidate)) {
    limitations.push({ scope: 'planning-config', code: 'INVALID_TIME_ZONE', message: `Invalid planning timezone; using ${timeZone}.` });
  }
  const workingHours = normalizeWorkingHours(planningRaw.workingHours, limitations);
  const configured = DAY_NAMES.some((day) => workingHours[day].length > 0);
  if (enabled && !configured) {
    limitations.push({
      scope: 'planning-config', code: 'WORKING_HOURS_UNCONFIGURED',
      message: 'Configure planning.workingHours in the global config to calculate capacity.',
    });
  }
  const bufferRaw = isRecord(planningRaw.meetingBuffer) ? planningRaw.meetingBuffer : {};
  if (planningRaw.meetingBuffer !== undefined && !isRecord(planningRaw.meetingBuffer)) {
    limitations.push({
      scope: 'planning-config', code: 'INVALID_CONFIG',
      message: 'planning.meetingBuffer must be an object; using zero-minute buffers.',
    });
  }
  return {
    enabled,
    provider,
    profile,
    agendaDetails: booleanSetting(calendarRaw.agendaDetails, true, 'calendar.agendaDetails', limitations, {
      invalidValue: false,
      scope: 'calendar-config',
    }),
    availabilityCalendars: normalizeCalendarIds(calendarRaw.availabilityCalendars, ['primary'], 'calendar.availabilityCalendars', limitations),
    agendaCalendars: normalizeCalendarIds(calendarRaw.agendaCalendars, ['primary'], 'calendar.agendaCalendars', limitations),
    planning: {
      configured,
      timeZone,
      workingHours,
      breaks: normalizeBreaks(planningRaw.breaks, limitations),
      meetingBuffer: {
        beforeMinutes: boundedInteger(bufferRaw.beforeMinutes, 0, 0, 120, 'planning.meetingBuffer.beforeMinutes', limitations),
        afterMinutes: boundedInteger(bufferRaw.afterMinutes, 0, 0, 120, 'planning.meetingBuffer.afterMinutes', limitations),
      },
      minimumFocusMinutes: boundedInteger(planningRaw.minimumFocusMinutes, 60, 15, 480, 'planning.minimumFocusMinutes', limitations),
      planningReserveRatio: boundedRatio(planningRaw.planningReserveRatio, 0.2, 'planning.planningReserveRatio', limitations),
      tentativeEventsBlockTime: booleanSetting(planningRaw.tentativeEventsBlockTime, true, 'planning.tentativeEventsBlockTime', limitations),
      allDayDefaultEventsBlockTime: booleanSetting(planningRaw.allDayDefaultEventsBlockTime, false, 'planning.allDayDefaultEventsBlockTime', limitations),
    },
    limitations,
  };
}
