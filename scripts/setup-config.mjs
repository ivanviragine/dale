#!/usr/bin/env node

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { parseCliOptions } from './cli-args.mjs';
import {
  defaultGlobalConfigPath,
  formatMode,
  inspectJsonObject,
  resolveRepositoryRoot,
  sha256Text,
  readSetupPlanFromStdin,
} from './setup-core.mjs';
import { inspectPhysicalPath, inspectRepositoryFilePath } from './path-inspect.mjs';
import { atomicWriteJson } from './atomic-write.js';
import { githubRepositoryFromOrigin } from './github-origin.js';
import { isRecord } from './records.js';
import { PROVIDERS } from './task-refs.js';
import { CALENDAR_PROFILE_RE } from './google-calendar-auth.mjs';
import { DAY_NAMES, TIME_RE, validTimeZone } from './timezone.mjs';
import { oneLine } from './text.mjs';
import {
  STATUS_ALIAS_LIST_MAX, STATUS_ALIAS_TEXT_MAX, WORKFLOW_STATES, resolveWorkflowStatuses, statusAliasValues, validStatusAliasConfigValue, workflowStateForKey,
} from './clickup-status-aliases.mjs';

const require = createRequire(import.meta.url);
const { withDirectoryLock } = require('./directory-lock.js');
const { assertConfigContainers } = require('./config-validation.js');
const { mergeStatusAliases } = require('./config-merge.js');
const { validGithubRepository } = require('./tracker-config.js');

const PLAN_VERSION = 1;

function usage() {
  return [
    'usage:',
    '  setup-config.mjs plan --provider <clickup|github|markdown> [options]',
    '  setup-config.mjs apply  # plan JSON on stdin',
    '',
    'plan options:',
    '  --repo PATH --user-home PATH --global-config PATH',
    '  --github-repository OWNER/REPO',
    '  --clickup-list-id ID',
    '  --clickup-nudge-suppress-statuses JSON',
    '  --clickup-status-aliases JSON  (e.g. {"inProgress":"working","review":["code review","qa"]})',
    '  --markdown-path PATH --markdown-section HEADING',
    '  --start-task-mode <branch|worktree> [--preference-scope <global|repository>]',
    '  --codex-worktree-flow <handoff|in-session>',
    '  --reporting-timezone IANA_ZONE',
    '  --calendar-mode <agenda|availability> [--calendar-profile NAME]',
    '  --planning-working-hours JSON',
  ].join('\n');
}

function parsePlanArgs(argv) {
  const options = {
    provider: null,
    repo: process.cwd(),
    userHome: os.homedir(),
    globalConfig: null,
    githubRepository: null,
    clickupListId: null,
    clickupNudgeSuppressStatuses: null,
    clickupStatusAliases: null,
    markdownPath: null,
    markdownSection: null,
    startTaskMode: null,
    preferenceScope: 'global',
    codexWorktreeFlow: null,
    reportingTimeZone: null,
    calendarMode: null,
    calendarProfile: null,
    planningWorkingHours: null,
  };
  // Every option here takes a value; the shared tokenizer supplies the
  // documented --flag=value form too and replaces this file's copy of the
  // installer trio's `valueAfter`.
  const schema = Object.fromEntries([
    ['--provider', 'provider'],
    ['--repo', 'repo'],
    ['--user-home', 'userHome'],
    ['--global-config', 'globalConfig'],
    ['--github-repository', 'githubRepository'],
    ['--clickup-list-id', 'clickupListId'],
    ['--clickup-nudge-suppress-statuses', 'clickupNudgeSuppressStatuses'],
    ['--clickup-status-aliases', 'clickupStatusAliases'],
    ['--markdown-path', 'markdownPath'],
    ['--markdown-section', 'markdownSection'],
    ['--start-task-mode', 'startTaskMode'],
    ['--preference-scope', 'preferenceScope'],
    ['--codex-worktree-flow', 'codexWorktreeFlow'],
    ['--reporting-timezone', 'reportingTimeZone'],
    ['--calendar-mode', 'calendarMode'],
    ['--calendar-profile', 'calendarProfile'],
    ['--planning-working-hours', 'planningWorkingHours'],
  ].map(([flag, key]) => [flag, { key, kind: 'value', missingMessage: `${flag} requires a value` }]));
  Object.assign(options, parseCliOptions(argv, schema, {
    unknownMessage: (argument) => `unknown argument: ${argument}`,
  }).options);
  return validatePlanInputs(options);
}

// THE predicate set for a plan's inputs, run by both entry points.
//
// `plan` runs it on argv. `apply` runs it on the inputs recorded in a
// caller-supplied plan, which is not the same thing as trusting the plan hash:
// the hash is unkeyed (anyone can recompute it) and the deterministic rebuild
// re-runs this same builder, so a hand-crafted plan whose inputs are internally
// consistent passes both. Without this, `provider: "bogus"` fell through
// providerChanges' markdown `else` branch and — with a global Markdown path
// configured — wrote `tracker.provider: "bogus"` while the error text claimed
// such plans were rejected.
//
// Returns a normalized copy rather than mutating: the caller's object is a
// plan's `inputs` on the apply path.
function validatePlanInputs(options) {
  if (!PROVIDERS.includes(options.provider)) throw new Error('--provider must be clickup, github, or markdown');
  if (!['global', 'repository'].includes(options.preferenceScope)) {
    throw new Error('--preference-scope must be global or repository');
  }
  // Every free-text input reaches a `.trim()`/`.toLowerCase()` or a path
  // resolver downstream. From argv these are always null or a non-empty
  // string; from a plan they are whatever the JSON said.
  for (const key of ['githubRepository', 'clickupListId', 'markdownPath', 'markdownSection']) {
    const value = options[key];
    if (value !== null && (typeof value !== 'string' || !value)) {
      throw new Error(`${key} must be a non-empty string or null`);
    }
  }
  for (const key of ['repo', 'userHome']) {
    if (typeof options[key] !== 'string' || !options[key]) throw new Error(`${key} must be a non-empty path`);
  }
  if (options.globalConfig !== null && (typeof options.globalConfig !== 'string' || !options.globalConfig)) {
    throw new Error('globalConfig must be a non-empty path or null');
  }
  if (options.startTaskMode !== null && !['branch', 'worktree'].includes(options.startTaskMode)) {
    throw new Error('--start-task-mode must be branch or worktree');
  }
  if (options.codexWorktreeFlow !== null && !['handoff', 'in-session'].includes(options.codexWorktreeFlow)) {
    throw new Error('--codex-worktree-flow must be handoff or in-session');
  }
  if (options.reportingTimeZone !== null && !validTimeZone(options.reportingTimeZone)) {
    throw new Error(`invalid reporting timezone: ${options.reportingTimeZone}`);
  }
  if (options.calendarMode !== null && !['agenda', 'availability'].includes(options.calendarMode)) {
    throw new Error('--calendar-mode must be agenda or availability');
  }
  if (options.calendarProfile !== null
    && (typeof options.calendarProfile !== 'string' || !CALENDAR_PROFILE_RE.test(options.calendarProfile))) {
    throw new Error('--calendar-profile must contain only letters, digits, underscores, or hyphens');
  }
  if (options.calendarProfile !== null && options.calendarMode === null) {
    throw new Error('--calendar-profile requires --calendar-mode');
  }
  if (options.clickupNudgeSuppressStatuses !== null && options.provider !== 'clickup') {
    throw new Error('--clickup-nudge-suppress-statuses requires --provider clickup');
  }
  if (options.clickupStatusAliases !== null && options.provider !== 'clickup') {
    throw new Error('--clickup-status-aliases requires --provider clickup');
  }
  return {
    ...options,
    clickupStatusAliases: options.clickupStatusAliases === null
      ? null
      : parseClickupStatusAliases(options.clickupStatusAliases),
    clickupNudgeSuppressStatuses: options.clickupNudgeSuppressStatuses === null
      ? null
      : parseClickupNudgeSuppressStatuses(options.clickupNudgeSuppressStatuses),
    planningWorkingHours: options.planningWorkingHours === null
      ? null
      : parsePlanningWorkingHours(options.planningWorkingHours),
  };
}

// The workspace's status name(s) for each workflow state the user mapped.
// Keys must be the canonical state names: a variant spelling such as
// `in_progress` is accepted at runtime, but a plan that WRITES configuration
// writes the one spelling every reader and doctor treats as primary. A status
// name mapped under two states is refused, because which state it means would
// depend on which check reads it first.
function parseClickupStatusAliases(value) {
  let raw;
  try {
    if (typeof value === 'string' && value.length > 20_000) throw new Error('value exceeds 20000 characters');
    raw = typeof value === 'string' ? JSON.parse(value) : value;
  } catch (error) {
    throw new Error(`--clickup-status-aliases must be valid JSON: ${error.message}`);
  }
  if (!isRecord(raw) || Object.keys(raw).length === 0) {
    throw new Error(`--clickup-status-aliases must be a non-empty JSON object keyed by workflow state (${WORKFLOW_STATES.join(', ')})`);
  }
  const mapping = {};
  const owner = new Map();
  for (const [key, entry] of Object.entries(raw)) {
    if (!WORKFLOW_STATES.includes(key)) {
      const state = workflowStateForKey(key);
      throw new Error(state
        ? `--clickup-status-aliases key ${JSON.stringify(key)} must be spelled ${JSON.stringify(state)}`
        : `--clickup-status-aliases key ${JSON.stringify(key)} is not a workflow state; use ${WORKFLOW_STATES.join(', ')}`);
    }
    if (!validStatusAliasConfigValue(entry)) {
      throw new Error(`--clickup-status-aliases.${key} must be a status name or a non-empty array of at most ${STATUS_ALIAS_LIST_MAX} names of at most ${STATUS_ALIAS_TEXT_MAX} characters`);
    }
    const names = statusAliasValues(entry);
    for (const name of names) {
      const normalized = name.toLowerCase();
      if (owner.has(normalized) && owner.get(normalized) !== key) {
        throw new Error(`--clickup-status-aliases maps ${JSON.stringify(name)} to both ${owner.get(normalized)} and ${key}; a status can mean only one workflow state`);
      }
      owner.set(normalized, key);
    }
    mapping[key] = Array.isArray(entry) ? names : names[0];
  }
  return mapping;
}

function parseClickupNudgeSuppressStatuses(value) {
  let raw;
  try {
    if (typeof value === 'string' && value.length > 20_000) {
      throw new Error('value exceeds 20000 characters');
    }
    raw = typeof value === 'string' ? JSON.parse(value) : value;
  } catch (error) {
    throw new Error(`--clickup-nudge-suppress-statuses must be valid JSON: ${error.message}`);
  }
  if (!Array.isArray(raw)) {
    throw new Error('--clickup-nudge-suppress-statuses must be a JSON array of status names');
  }
  if (raw.length > 50) throw new Error('--clickup-nudge-suppress-statuses supports at most 50 statuses');
  const statuses = [];
  const seen = new Set();
  for (const [index, valueAtIndex] of raw.entries()) {
    if (typeof valueAtIndex !== 'string' || !oneLine(valueAtIndex) || valueAtIndex.length > 240) {
      throw new Error(`--clickup-nudge-suppress-statuses[${index}] must be a non-empty string of at most 240 characters`);
    }
    const status = oneLine(valueAtIndex);
    const key = status.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    statuses.push(status);
  }
  return statuses;
}

function parsePlanningWorkingHours(value) {
  let raw;
  try {
    if (typeof value === 'string' && value.length > 20_000) {
      throw new Error('value exceeds 20000 characters');
    }
    raw = typeof value === 'string' ? JSON.parse(value) : value;
  } catch (error) {
    throw new Error(`--planning-working-hours must be valid JSON: ${error.message}`);
  }
  if (!isRecord(raw)) throw new Error('--planning-working-hours must be a JSON object keyed by weekday');
  const hours = {};
  for (const [day, intervals] of Object.entries(raw)) {
    if (!DAY_NAMES.includes(day)) throw new Error(`--planning-working-hours has an unknown weekday: ${day}`);
    if (!Array.isArray(intervals)) throw new Error(`--planning-working-hours.${day} must be an array of ["HH:MM", "HH:MM"] intervals`);
    if (intervals.length > 16) throw new Error(`--planning-working-hours.${day} supports at most 16 intervals`);
    hours[day] = intervals.map((interval, index) => {
      if (!Array.isArray(interval) || interval.length !== 2
        || !TIME_RE.test(interval[0] || '') || !TIME_RE.test(interval[1] || '') || interval[0] >= interval[1]) {
        throw new Error(`--planning-working-hours.${day}[${index}] must be ["HH:MM", "HH:MM"] with start before end`);
      }
      return [interval[0], interval[1]];
    });
  }
  if (!Object.values(hours).some((intervals) => intervals.length)) {
    throw new Error('--planning-working-hours must contain at least one working interval');
  }
  return hours;
}

function editableObject(parent, key, label) {
  if (!Object.hasOwn(parent, key)) return {};
  if (!isRecord(parent[key])) throw new Error(`${label} must be a JSON object; leaving configuration untouched`);
  return parent[key];
}

function changedJson(before, after) {
  return JSON.stringify(before) !== JSON.stringify(after);
}

function writePlan(snapshot, physical, after, scope, changes, defaultMode) {
  if (!changedJson(snapshot.value, after)) return null;
  return {
    scope,
    path: snapshot.path,
    beforePhysicalPath: physical.physicalPath,
    beforeIdentity: physical.identity,
    existed: snapshot.exists,
    beforeSha256: snapshot.sha256,
    beforeMode: snapshot.mode === null ? null : formatMode(snapshot.mode),
    afterMode: formatMode(snapshot.mode ?? defaultMode),
    before: snapshot.value,
    after,
    changes,
  };
}

function providerChanges(options, root, repositoryConfig, globalConfig) {
  const tracker = editableObject(repositoryConfig, 'tracker', 'tracker');
  const providerBefore = editableObject(tracker, options.provider, `tracker.${options.provider}`);
  const providerAfter = { ...providerBefore };
  const changes = { tracker: { provider: options.provider, [options.provider]: {} } };

  if (options.provider === 'github') {
    const configuredRepository = validGithubRepository(providerBefore.repository)
      ? providerBefore.repository
      : null;
    // The explicit flag is normalized like origin inference; an existing
    // configured value keeps its case by design (readers canonicalize).
    const repository = (options.githubRepository ? options.githubRepository.toLowerCase() : null)
      || configuredRepository || githubRepositoryFromOrigin(root);
    if (!validGithubRepository(repository)) {
      throw new Error('GitHub setup requires --github-repository OWNER/REPO or an inferable github.com origin');
    }
    providerAfter.repository = repository;
    changes.tracker.github.repository = repository;
  } else if (options.provider === 'clickup') {
    if (options.clickupListId !== null) {
      const listId = options.clickupListId.trim();
      if (!listId || listId.length > 200) throw new Error('--clickup-list-id must be a non-empty ID');
      providerAfter.listId = listId;
      changes.tracker.clickup.listId = listId;
    }
    if (options.clickupNudgeSuppressStatuses !== null) {
      const statuses = parseClickupNudgeSuppressStatuses(options.clickupNudgeSuppressStatuses);
      providerAfter.nudgeSuppressStatuses = statuses;
      changes.tracker.clickup.nudgeSuppressStatuses = statuses;
    }
    if (options.clickupStatusAliases !== null) {
      const mapping = parseClickupStatusAliases(options.clickupStatusAliases);
      const before = isRecord(providerBefore.statusAliases) ? providerBefore.statusAliases : {};
      // Replace exactly the states the user mapped. A leftover variant key for
      // one of them (`in_progress` beside a new `inProgress`) would otherwise
      // keep contributing names through the resolver; set-status shortcut
      // keys and states the user did not map are kept as they are.
      const statusAliases = Object.fromEntries(Object.entries(before)
        .filter(([key]) => !Object.hasOwn(mapping, workflowStateForKey(key) ?? '')));
      Object.assign(statusAliases, mapping);
      // The mapping the runtime will actually read must stay unambiguous: the
      // machine-global statusAliases merged under the repository's (through
      // the same mergeStatusAliases the runtime uses, so a state the
      // repository maps drops every inherited spelling of it), with defaults
      // for every state neither names.
      // A newly mapped name can otherwise collide with a state the user left
      // as it was — a global `done: "qa"` beside a new `review: "qa"`, or a
      // new `inProgress: "in review"` beside the DEFAULT review name — and the
      // runtime would then read one status as two workflow states. Only a
      // collision involving a state this plan maps is refused: an ambiguity
      // the plan does not touch is already there, and doctor reports it.
      const globalClickup = isRecord(globalConfig?.tracker?.clickup) ? globalConfig.tracker.clickup : {};
      const effective = resolveWorkflowStatuses(mergeStatusAliases(globalClickup.statusAliases, statusAliases));
      const owners = new Map();
      for (const [state, names] of Object.entries(effective)) {
        for (const name of names) {
          const normalized = name.toLowerCase();
          if (!owners.has(normalized)) owners.set(normalized, { name, states: [] });
          const entry = owners.get(normalized);
          if (!entry.states.includes(state)) entry.states.push(state);
        }
      }
      for (const { name, states } of owners.values()) {
        if (states.length < 2 || !states.some((state) => Object.hasOwn(mapping, state))) continue;
        const others = states.filter((state) => !Object.hasOwn(mapping, state));
        throw new Error(`--clickup-status-aliases would map ${JSON.stringify(name)} to both ${states.join(' and ')} in the effective mapping (global and repository configuration, with defaults for unmapped states); ${others.length ? `map ${others.join(' and ')} to ${others.length > 1 ? 'their' : 'its'} own status as well, or ` : ''}choose a different status`);
      }
      providerAfter.statusAliases = statusAliases;
      changes.tracker.clickup.statusAliases = mapping;
    }
  } else {
    const globalTracker = editableObject(globalConfig, 'tracker', 'global tracker');
    const globalProvider = editableObject(globalTracker, 'markdown', 'global tracker.markdown');
    const repositoryHasPath = Object.hasOwn(providerBefore, 'path');
    const globalHasPath = Object.hasOwn(globalProvider, 'path');
    const markdownPath = options.markdownPath !== null
      ? options.markdownPath
      : repositoryHasPath
        ? providerBefore.path
        : globalHasPath
          ? globalProvider.path
          : 'TODO.md';
    if (typeof markdownPath !== 'string' || !markdownPath.trim()) {
      throw new Error('--markdown-path must resolve to a non-empty repository-relative path');
    }
    const inspectedPath = inspectRepositoryFilePath(root, markdownPath);
    if (!inspectedPath.ok) throw new Error(`--markdown-path ${inspectedPath.problem}`);
    if (options.markdownPath !== null || !repositoryHasPath && !globalHasPath) {
      providerAfter.path = markdownPath;
      changes.tracker.markdown.path = markdownPath;
    }
    if (options.markdownSection !== null) {
      const section = options.markdownSection.trim();
      if (!section || /[\r\n]/.test(section)) throw new Error('--markdown-section must be a non-empty single line');
      providerAfter.section = section;
      changes.tracker.markdown.section = section;
    }
  }

  return {
    after: {
      ...repositoryConfig,
      tracker: {
        ...tracker,
        provider: options.provider,
        [options.provider]: providerAfter,
      },
    },
    changes,
  };
}

function preferenceChanges(options, repositoryConfig, globalConfig) {
  const repositoryChanges = {};
  const globalChanges = {};
  let repositoryAfter = repositoryConfig;
  let globalAfter = globalConfig;
  const assignPreference = (key, value) => {
    if (value === null) return;
    if (options.preferenceScope === 'repository') {
      repositoryAfter = { ...repositoryAfter, [key]: value };
      repositoryChanges[key] = value;
    } else {
      globalAfter = { ...globalAfter, [key]: value };
      globalChanges[key] = value;
    }
  };
  assignPreference('startTaskMode', options.startTaskMode);
  assignPreference('codexWorktreeFlow', options.codexWorktreeFlow);

  if (options.reportingTimeZone !== null) {
    const standup = editableObject(globalAfter, 'standup', 'standup');
    globalAfter = { ...globalAfter, standup: { ...standup, timeZone: options.reportingTimeZone } };
    globalChanges.standup = { timeZone: options.reportingTimeZone };
  }
  return { repositoryAfter, globalAfter, repositoryChanges, globalChanges };
}

function calendarChanges(options, globalConfig) {
  if (options.calendarMode === null) return { globalAfter: globalConfig, globalChanges: {} };
  const calendar = editableObject(globalConfig, 'calendar', 'calendar');
  if (calendar.profile !== undefined
    && (typeof calendar.profile !== 'string' || !CALENDAR_PROFILE_RE.test(calendar.profile))) {
    throw new Error('calendar.profile must contain only letters, digits, underscores, or hyphens; leaving configuration untouched');
  }
  const previousProfile = calendar.profile || 'default';
  const profile = options.calendarProfile || previousProfile;
  const profileChanged = profile !== previousProfile;
  // Calendar IDs outside `primary` belong to a specific Google account. Do
  // not carry them into a different configured profile, where later Calendar
  // verification would query stale IDs and make otherwise valid collection
  // partial. Retain a user's selections only when this is the same profile.
  const availabilityCalendars = profileChanged || calendar.availabilityCalendars === undefined
    ? ['primary']
    : calendar.availabilityCalendars;
  const agendaCalendars = profileChanged || calendar.agendaCalendars === undefined
    ? ['primary']
    : calendar.agendaCalendars;
  const calendarAfter = {
    ...calendar,
    enabled: true,
    provider: 'google',
    profile,
    availabilityCalendars,
    agendaCalendars,
    agendaDetails: options.calendarMode === 'agenda',
  };
  return {
    globalAfter: { ...globalConfig, calendar: calendarAfter },
    globalChanges: {
      calendar: {
        enabled: true,
        provider: 'google',
        profile,
        availabilityCalendars,
        agendaCalendars,
        agendaDetails: options.calendarMode === 'agenda',
      },
    },
  };
}

function planningChanges(options, globalConfig) {
  const setTimeZone = options.reportingTimeZone !== null
    && (options.calendarMode !== null || options.planningWorkingHours !== null);
  if (options.planningWorkingHours === null && !setTimeZone) {
    return { globalAfter: globalConfig, globalChanges: {} };
  }
  const planning = editableObject(globalConfig, 'planning', 'planning');
  const planningAfter = {
    ...planning,
    ...(setTimeZone ? { timeZone: options.reportingTimeZone } : {}),
    ...(options.planningWorkingHours === null ? {} : { workingHours: options.planningWorkingHours }),
  };
  return {
    globalAfter: { ...globalConfig, planning: planningAfter },
    globalChanges: {
      planning: {
        ...(setTimeZone ? { timeZone: options.reportingTimeZone } : {}),
        ...(options.planningWorkingHours === null ? {} : { workingHours: options.planningWorkingHours }),
      },
    },
  };
}

function buildConfigPlan(options) {
  const root = resolveRepositoryRoot(options.repo);
  const repositoryPath = path.join(root, '.dale.json');
  const globalPath = options.globalConfig
    ? path.resolve(options.globalConfig)
    : defaultGlobalConfigPath(options.userHome);
  const repositoryPhysical = inspectPhysicalPath(repositoryPath);
  const globalPhysical = inspectPhysicalPath(globalPath);
  if (!repositoryPhysical.ok || !globalPhysical.ok) {
    throw new Error('global and repository configuration paths must have readable existing ancestors');
  }
  const sameIdentity = repositoryPhysical.identity !== null
    && globalPhysical.identity !== null
    && repositoryPhysical.identity.device === globalPhysical.identity.device
    && repositoryPhysical.identity.inode === globalPhysical.identity.inode;
  if (repositoryPhysical.physicalPath === globalPhysical.physicalPath || sameIdentity) {
    throw new Error('global and repository configuration paths must be different');
  }
  const repositorySnapshot = inspectJsonObject(repositoryPath);
  const globalSnapshot = inspectJsonObject(globalPath);
  assertConfigContainers(repositorySnapshot.value, repositorySnapshot.path);
  assertConfigContainers(globalSnapshot.value, globalSnapshot.path);
  const provider = providerChanges(options, root, repositorySnapshot.value, globalSnapshot.value);
  const preferences = preferenceChanges(options, provider.after, globalSnapshot.value);
  const calendar = calendarChanges(options, preferences.globalAfter);
  const planning = planningChanges(options, calendar.globalAfter);
  const repositoryChanges = {
    ...provider.changes,
    ...preferences.repositoryChanges,
  };
  const writes = [
    writePlan(repositorySnapshot, repositoryPhysical, preferences.repositoryAfter, 'repository', repositoryChanges, 0o644),
    writePlan(globalSnapshot, globalPhysical, planning.globalAfter, 'global', {
      ...preferences.globalChanges,
      ...calendar.globalChanges,
      ...planning.globalChanges,
    }, 0o600),
  ].filter(Boolean);
  const plan = {
    schemaVersion: PLAN_VERSION,
    operation: 'apply-configuration',
    repositoryRoot: root,
    globalConfigPath: globalPath,
    provider: options.provider,
    readOnly: true,
    inputs: {
      provider: options.provider,
      repo: root,
      userHome: path.resolve(options.userHome),
      globalConfig: globalPath,
      githubRepository: options.githubRepository,
      clickupListId: options.clickupListId,
      clickupNudgeSuppressStatuses: options.clickupNudgeSuppressStatuses,
      clickupStatusAliases: options.clickupStatusAliases,
      markdownPath: options.markdownPath,
      markdownSection: options.markdownSection,
      startTaskMode: options.startTaskMode,
      preferenceScope: options.preferenceScope,
      codexWorktreeFlow: options.codexWorktreeFlow,
      reportingTimeZone: options.reportingTimeZone,
      calendarMode: options.calendarMode,
      calendarProfile: options.calendarProfile,
      planningWorkingHours: options.planningWorkingHours,
    },
    writes,
  };
  return { ...plan, planHash: sha256Text(JSON.stringify(plan)) };
}

function parseMode(value, label) {
  if (typeof value !== 'string' || !/^0[0-7]{3}$/.test(value)) throw new Error(`${label} is invalid`);
  return Number.parseInt(value, 8);
}

function validateApplyPlan(plan) {
  if (!isRecord(plan) || plan.schemaVersion !== PLAN_VERSION || plan.operation !== 'apply-configuration') {
    throw new Error('unsupported configuration plan');
  }
  const { planHash, ...unsigned } = plan;
  if (typeof planHash !== 'string' || sha256Text(JSON.stringify(unsigned)) !== planHash) {
    throw new Error('configuration plan hash does not match its payload');
  }
  if (!isRecord(plan.inputs)) throw new Error('configuration plan inputs are invalid');
  // Not redundant with the deterministic rebuild below: the rebuild re-runs the
  // planner on THESE inputs, so an unvalidated input is honored by both sides.
  validatePlanInputs({
    provider: null,
    repo: null,
    userHome: null,
    globalConfig: null,
    githubRepository: null,
    clickupListId: null,
    clickupNudgeSuppressStatuses: null,
    clickupStatusAliases: null,
    markdownPath: null,
    markdownSection: null,
    startTaskMode: null,
    preferenceScope: null,
    codexWorktreeFlow: null,
    reportingTimeZone: null,
    calendarMode: null,
    calendarProfile: null,
    planningWorkingHours: null,
    ...plan.inputs,
  });
  const root = resolveRepositoryRoot(plan.repositoryRoot);
  const allowed = new Set([
    path.join(root, '.dale.json'),
    path.resolve(plan.globalConfigPath),
  ]);
  if (!Array.isArray(plan.writes) || plan.writes.length > 2) throw new Error('configuration plan writes are invalid');
  for (const write of plan.writes) {
    if (!isRecord(write) || !allowed.has(path.resolve(write.path)) || !isRecord(write.after)) {
      throw new Error('configuration plan contains an invalid write target');
    }
    if (typeof write.beforePhysicalPath !== 'string'
      || write.beforeIdentity !== null
        && (!isRecord(write.beforeIdentity)
          || !Number.isInteger(write.beforeIdentity.device)
          || !Number.isInteger(write.beforeIdentity.inode))) {
      throw new Error('configuration plan contains invalid physical target evidence');
    }
    if (!['repository', 'global'].includes(write.scope)) throw new Error('configuration plan scope is invalid');
    if (write.scope === 'repository' && path.resolve(write.path) !== path.join(root, '.dale.json')) {
      throw new Error('repository configuration target does not match the plan root');
    }
    if (write.scope === 'global' && path.resolve(write.path) !== path.resolve(plan.globalConfigPath)) {
      throw new Error('global configuration target does not match the plan');
    }
    parseMode(write.afterMode, 'afterMode');
  }
  return plan;
}

function preflightWrite(write) {
  const physical = inspectPhysicalPath(write.path);
  if (!physical.ok
    || physical.physicalPath !== write.beforePhysicalPath
    || JSON.stringify(physical.identity) !== JSON.stringify(write.beforeIdentity)) {
    throw new Error(`${write.path} physical target changed after planning; run plan again`);
  }
  const current = inspectJsonObject(write.path);
  if (current.exists !== write.existed) throw new Error(`${write.path} changed after planning; run plan again`);
  if (current.sha256 !== write.beforeSha256) throw new Error(`${write.path} changed after planning; run plan again`);
  const currentMode = current.mode === null ? null : formatMode(current.mode);
  if (currentMode !== write.beforeMode) throw new Error(`${write.path} mode changed after planning; run plan again`);
}

function applyConfigPlan(input) {
  const plan = validateApplyPlan(input);
  const locks = [...new Set(plan.writes.map((write) => path.join(path.dirname(write.path), '.dale-setup.lock')))].sort();
  const applyUnderLocks = (index) => {
    if (index === locks.length) {
      // Everything that READS the world happens here, holding every lock —
      // the same ordering applyInstallPlan already used. The deterministic
      // rebuild used to run before the first lock was taken, so a concurrent
      // apply touching the OTHER configuration file could land between the
      // check and the lock that was supposed to make the check meaningful.
      for (const write of plan.writes) preflightWrite(write);
      const expected = buildConfigPlan(plan.inputs);
      if (JSON.stringify(expected) !== JSON.stringify(plan)) {
        throw new Error('configuration plan is stale or was not produced by the deterministic planner');
      }
      for (const write of plan.writes) {
        // Re-checked immediately before its own write: with two targets, the
        // first write is the last thing that could have disturbed the second.
        preflightWrite(write);
        atomicWriteJson(write.path, write.after, parseMode(write.afterMode, 'afterMode'));
      }
      return;
    }
    const result = withDirectoryLock(locks[index], () => applyUnderLocks(index + 1));
    if (!result.acquired) throw new Error(`timed out waiting for setup lock ${locks[index]}`);
  };
  applyUnderLocks(0);
  return {
    ok: true,
    operation: plan.operation,
    planHash: plan.planHash,
    applied: plan.writes.map((write) => ({ path: write.path, scope: write.scope, mode: write.afterMode })),
    noChanges: plan.writes.length === 0,
  };
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  if (command === 'plan') {
    console.log(JSON.stringify(buildConfigPlan(parsePlanArgs(argv)), null, 2));
    return;
  }
  if (command === 'apply') {
    if (argv.length) throw new Error('apply accepts the plan only through stdin');
    console.log(JSON.stringify(applyConfigPlan(await readSetupPlanFromStdin('a configuration')), null, 2));
    return;
  }
  throw new Error(usage());
}

// No isCliEntry guard, by the convention in docs/ARCHITECTURE.md: this module
// exports nothing, so there is nothing to import without side effects, and the
// guard's only remaining effect would be a way to exit 0 having done nothing.
try {
  await main();
} catch (error) {
  console.error(`  ! ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
