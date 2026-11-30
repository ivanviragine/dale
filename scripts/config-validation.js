'use strict';

const { isRecord } = require('./records.js');
const { PROVIDERS } = require('./task-refs.js');
const { oneLine } = require('./text.js');
const {
  CLICKUP_LIST_KEYS, GITHUB_REPOSITORY_KEYS, GITHUB_REPOSITORY_RE, markdownSectionName,
} = require('./tracker-config.js');
const { resolveWorkflowStatuses, validStatusAliasConfigValue } = require('./clickup-status-aliases.js');

// The container-shape assertion setup and doctor share, beside the field
// rules it complements: workflowConfigProblems below REPORTS on a config it
// can read, while this REFUSES one whose containers are the wrong type at
// all — a `tracker` set to a string has no fields to report on, and merging
// into it would destroy whatever the user meant to write.
function assertConfigContainers(value, label) {
  if (!isRecord(value)) throw new Error(`${label} must contain a JSON object; leaving it untouched`);
  for (const key of ['tracker', 'standup', 'taskIdPatterns', 'primaryCheckoutGuard', 'calendar', 'planning', 'exclusions']) {
    if (Object.hasOwn(value, key) && !isRecord(value[key])) {
      throw new Error(`${label}.${key} must be a JSON object; leaving it untouched`);
    }
  }
  if (isRecord(value.tracker)) {
    for (const provider of PROVIDERS) {
      if (Object.hasOwn(value.tracker, provider) && !isRecord(value.tracker[provider])) {
        throw new Error(`${label}.tracker.${provider} must be a JSON object; leaving it untouched`);
      }
    }
    if (isRecord(value.tracker.clickup) && Object.hasOwn(value.tracker.clickup, 'statusAliases')
      && !isRecord(value.tracker.clickup.statusAliases)) {
      throw new Error(`${label}.tracker.clickup.statusAliases must be a JSON object; leaving it untouched`);
    }
  }
  if (isRecord(value.standup) && Object.hasOwn(value.standup, 'template')) {
    if (!isRecord(value.standup.template)) {
      throw new Error(`${label}.standup.template must be a JSON object; leaving it untouched`);
    }
    for (const key of ['headings', 'optionalSections']) {
      if (Object.hasOwn(value.standup.template, key) && !isRecord(value.standup.template[key])) {
        throw new Error(`${label}.standup.template.${key} must be a JSON object; leaving it untouched`);
      }
    }
  }
  if (isRecord(value.planning)) {
    for (const key of ['workingHours', 'meetingBuffer']) {
      if (Object.hasOwn(value.planning, key) && !isRecord(value.planning[key])) {
        throw new Error(`${label}.planning.${key} must be a JSON object; leaving it untouched`);
      }
    }
  }
}

function positiveInteger(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.ceil(value) : fallback;
}

function nonNegative(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function numberAtLeast(value, fallback, { integer = false, minimum = 0 } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum) return fallback;
  return integer ? Math.ceil(value) : value;
}

function normalizePrimaryCheckoutGuard(config = {}) {
  const guard = isRecord(config.primaryCheckoutGuard) ? config.primaryCheckoutGuard : {};
  return {
    disabled: guard.disabled === true,
    block: Array.isArray(guard.block)
      ? [...new Set(guard.block
        .filter((extension) => typeof extension === 'string')
        .map((extension) => extension.trim().toLowerCase())
        .filter(Boolean)
        .map((extension) => extension.startsWith('.') ? extension : `.${extension}`))]
      : [],
    warnOthers: guard.warnOthers !== false,
    reeditCount: positiveInteger(guard.warnReeditCount, 10),
    rewarnMinutes: nonNegative(guard.warnRewarnMinutes, 30),
  };
}

function normalizeNudgeConfig(config = {}, defaults) {
  const mode = config.nudgeMode === 'auto' ? 'auto' : 'remind';
  return {
    mode,
    dirtyFileThreshold: numberAtLeast(config.nudgeDirtyFileThreshold, defaults.dirtyFileThreshold[mode], {
      integer: true,
      minimum: 1,
    }),
    minutesThreshold: numberAtLeast(config.nudgeMinutesThreshold, defaults.minutesThreshold),
    startedMinutesThreshold: numberAtLeast(config.nudgeStartedMinutesThreshold, defaults.startedMinutesThreshold),
  };
}

function normalizeClickupNudgeSuppressStatuses(config = {}) {
  const clickup = isRecord(config.tracker?.clickup) ? config.tracker.clickup : {};
  const workflow = resolveWorkflowStatuses(clickup.statusAliases);
  const aliasValues = (name) => workflow[name];
  // An explicit list owns the policy, including an empty list. Without one,
  // retain the default workflow behavior through the workspace's configured
  // aliases rather than baking its raw ClickUp status names into the hook.
  const configured = Array.isArray(clickup.nudgeSuppressStatuses)
    ? clickup.nudgeSuppressStatuses
    : [
      ...aliasValues('inProgress'),
      ...aliasValues('review'),
      ...aliasValues('blocked'),
    ];
  return [...new Set(configured
    .filter((status) => typeof status === 'string')
    .map(normalizeWorkflowStatus)
    .filter(Boolean))];
}

function normalizeWorkflowStatus(value) {
  return typeof value === 'string' ? oneLine(value).toLowerCase() : '';
}

function workflowConfigProblems(config = {}) {
  const problems = [];
  const add = (path, expectation) => problems.push({ path, message: `${path} ${expectation}` });
  if (!isRecord(config)) return [{ path: 'config', message: 'config must be an object' }];

  if (config.exclusions !== undefined) {
    if (!isRecord(config.exclusions)) add('exclusions', 'must be an object');
    else for (const [key, values] of Object.entries(config.exclusions)) {
      if (!['clickupTasks', 'clickupLists', 'githubRepositories', 'localFolders'].includes(key)) {
        add(`exclusions.${key}`, 'is not a supported exclusion category');
      } else if (!Array.isArray(values) || !values.every((value) => typeof value === 'string' && value.trim() && !value.includes('\0')
        && (key !== 'githubRepositories' || GITHUB_REPOSITORY_RE.test(value)))) {
        add(`exclusions.${key}`, 'must contain non-empty strings (GitHub repositories use owner/repository)');
      }
    }
  }
  for (const key of ['enabled', 'nudgesEnabled']) {
    if (config[key] !== undefined && typeof config[key] !== 'boolean') add(key, 'must be a boolean');
  }
  if (config.writePolicy !== undefined && (typeof config.writePolicy !== 'string' || !config.writePolicy.trim())) {
    add('writePolicy', 'must be a non-empty string');
  }
  if (config.followUpTarget !== undefined && config.followUpTarget !== 'same-list-as-parent') {
    add('followUpTarget', 'must be same-list-as-parent when configured');
  }
  if (config.nudgeMode !== undefined && !['remind', 'auto'].includes(config.nudgeMode)) {
    add('nudgeMode', 'must be remind or auto');
  }
  for (const [key, minimum, integer] of [
    ['nudgeDirtyFileThreshold', 1, true],
    ['nudgeMinutesThreshold', 0, false],
    ['nudgeStartedMinutesThreshold', 0, false],
  ]) {
    const value = config[key];
    if (value !== undefined && value !== null && (
      typeof value !== 'number' || !Number.isFinite(value) || value < minimum || (integer && !Number.isInteger(value))
    )) add(key, `must be ${integer ? 'an integer' : 'a number'} of at least ${minimum}, or null`);
  }
  if (config.defaultBranch !== undefined && config.defaultBranch !== null
    && (typeof config.defaultBranch !== 'string' || !config.defaultBranch.trim())) {
    add('defaultBranch', 'must be a non-empty string or null');
  }
  if (config.defaultBranches !== undefined && (!Array.isArray(config.defaultBranches)
    || !config.defaultBranches.every((branch) => typeof branch === 'string' && Boolean(branch.trim())))) {
    add('defaultBranches', 'must contain only non-empty strings');
  }

  if (config.taskIdPatterns !== undefined) {
    if (!isRecord(config.taskIdPatterns)) add('taskIdPatterns', 'must be an object');
    else if (config.taskIdPatterns.extra !== undefined) {
      const extra = config.taskIdPatterns.extra;
      if (!Array.isArray(extra) || extra.length > 10
        || !extra.every((pattern) => typeof pattern === 'string' && pattern.length <= 200)) {
        add('taskIdPatterns.extra', 'must contain at most ten strings of at most 200 characters');
      }
    }
  }

  if (config.primaryCheckoutGuard !== undefined) {
    const guard = config.primaryCheckoutGuard;
    if (!isRecord(guard)) add('primaryCheckoutGuard', 'must be an object');
    else {
      if (guard.block !== undefined && (!Array.isArray(guard.block)
        || !guard.block.every((extension) => typeof extension === 'string' && Boolean(extension.trim())))) {
        add('primaryCheckoutGuard.block', 'must contain only non-empty extension strings');
      }
      for (const key of ['warnOthers', 'disabled']) {
        if (guard[key] !== undefined && typeof guard[key] !== 'boolean') add(`primaryCheckoutGuard.${key}`, 'must be a boolean');
      }
      if (guard.warnReeditCount !== undefined && (!Number.isInteger(guard.warnReeditCount) || guard.warnReeditCount < 1)) {
        add('primaryCheckoutGuard.warnReeditCount', 'must be a positive integer');
      }
      if (guard.warnRewarnMinutes !== undefined && (
        typeof guard.warnRewarnMinutes !== 'number' || !Number.isFinite(guard.warnRewarnMinutes) || guard.warnRewarnMinutes < 0
      )) add('primaryCheckoutGuard.warnRewarnMinutes', 'must be a non-negative number');
    }
  }

  const aliases = config.tracker?.clickup?.statusAliases;
  if (aliases !== undefined && (!isRecord(aliases)
    || !Object.values(aliases).every((value) => validStatusAliasConfigValue(value)))) {
    add('tracker.clickup.statusAliases', 'must be an object of non-empty strings or non-empty arrays of non-empty strings');
  }
  const nudgeSuppressStatuses = config.tracker?.clickup?.nudgeSuppressStatuses;
  if (nudgeSuppressStatuses !== undefined && (!Array.isArray(nudgeSuppressStatuses)
    || nudgeSuppressStatuses.length > 50
    || !nudgeSuppressStatuses.every((status) => (
      typeof status === 'string' && Boolean(status.trim()) && status.length <= 240
    )))) {
    add('tracker.clickup.nudgeSuppressStatuses', 'must contain at most 50 non-empty strings of at most 240 characters');
  }
  // Every spelling the adapters accept is validated, not just the long one.
  // `tracker.github.repo` and `tracker.clickup.list` were read by the
  // adapters and validated by nobody, so a typo in either was silent.
  for (const key of CLICKUP_LIST_KEYS) {
    const clickupList = config.tracker?.clickup?.[key];
    if (clickupList !== undefined && clickupList !== null
      && (typeof clickupList !== 'string' || !clickupList.trim())) {
      add(`tracker.clickup.${key}`, 'must be a non-empty string or null');
    }
  }
  for (const key of GITHUB_REPOSITORY_KEYS) {
    const githubRepository = config.tracker?.github?.[key];
    if (githubRepository !== undefined && githubRepository !== null
      && (typeof githubRepository !== 'string' || !GITHUB_REPOSITORY_RE.test(githubRepository))) {
      add(`tracker.github.${key}`, 'must be an owner/repository string or null');
    }
  }
  const markdownPath = config.tracker?.markdown?.path;
  if (markdownPath !== undefined && (typeof markdownPath !== 'string' || !markdownPath.trim())) {
    add('tracker.markdown.path', 'must be a non-empty repository-relative string');
  }
  const markdownSection = config.tracker?.markdown?.section;
  if (markdownSection !== undefined && markdownSection !== null && (
    typeof markdownSection !== 'string' || !markdownSectionName(markdownSection) || /[\r\n]/.test(markdownSection)
  )) add('tracker.markdown.section', 'must be a non-empty single-line string or null');
  return problems;
}

module.exports = {
  isRecord,
  assertConfigContainers,
  normalizeClickupNudgeSuppressStatuses,
  normalizeWorkflowStatus,
  normalizeNudgeConfig,
  normalizePrimaryCheckoutGuard,
  workflowConfigProblems,
};
