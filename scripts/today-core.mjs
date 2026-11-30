// Pure task-first model and plain-text renderer for the read-only `today`
// cockpit. Collection remains in work-status.mjs; keeping rendering separate
// makes provider content deterministic, testable, and incapable of triggering
// Git, provider, session, or configuration mutations.

import { statusAliasValues } from './clickup-status-aliases.mjs';
import { renderPlanningSections } from './planning-core.mjs';
import { isRecord } from './records.js';
import { blockedEvidence } from './task-blocked.mjs';
import { PROVIDERS, reportTaskRefIdentityKey, taskRefIdentityKey } from './task-refs.js';
import { compact as compactText, oneLine } from './text.mjs';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function compact(value, max = 240) {
  return compactText(value, max, { ellipsis: true });
}

function compareText(a, b) {
  return String(a || '').localeCompare(String(b || ''), 'en');
}

function normalizedRef(value) {
  if (!isRecord(value) || !PROVIDERS.includes(value.provider) || typeof value.key !== 'string' || !value.key.trim()) {
    return null;
  }
  const key = oneLine(value.key);
  return key ? { provider: value.provider, key } : null;
}

function nonNegativeInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : 0;
}

// Number() maps null, '', [] and false to 0, so a bare Number.isFinite guard
// turns an ABSENT value into epoch 0 rather than reporting it as absent.
// Only a real number or a numeric string counts as supplied.
function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizedLocalGit(value) {
  if (!isRecord(value)) return null;
  if (value.ok !== true) {
    return {
      ok: false,
      repoAvailable: value.repoAvailable !== false,
      error: {
        code: oneLine(value.error?.code) || 'GIT_ERROR',
        message: oneLine(value.error?.message) || 'Local Git inspection failed',
      },
    };
  }
  const changes = isRecord(value.changes) ? value.changes : {};
  const latest = isRecord(value.latestCommit) ? value.latestCommit : null;
  const staged = nonNegativeInteger(changes.staged);
  const unstaged = nonNegativeInteger(changes.unstaged);
  const untracked = nonNegativeInteger(changes.untracked);
  return {
    ok: true,
    repoAvailable: value.repoAvailable !== false,
    repoRoot: oneLine(value.repoRoot) || null,
    checkoutKind: ['primary', 'linked-worktree'].includes(value.checkoutKind) ? value.checkoutKind : 'unknown',
    checkedOutBranch: oneLine(value.checkedOutBranch) || null,
    detachedHead: Boolean(value.detachedHead),
    recordedBranch: oneLine(value.recordedBranch) || null,
    recordedBranchExists: typeof value.recordedBranchExists === 'boolean' ? value.recordedBranchExists : null,
    recordedBranchCheckedOut: Boolean(value.recordedBranchCheckedOut),
    head: oneLine(value.head) || null,
    latestCommit: latest ? {
      sha: oneLine(latest.sha) || null,
      subject: oneLine(latest.subject),
      committedAt: oneLine(latest.committedAt) || null,
    } : null,
    changes: {
      staged,
      unstaged,
      untracked,
      files: nonNegativeInteger(changes.files),
      dirty: Boolean(changes.dirty) || staged + unstaged + untracked > 0,
    },
    error: null,
  };
}

// Grouping identity uses the shared report identity rule (see task-refs.js):
// ClickUp/GitHub stay global while relative Markdown refs keep their checkout
// scope so equal TODO.md#<id> references in different repositories never merge.
// When a synthetic caller omits scope for an isolated Markdown task, fall back
// to the unscoped canonical key rather than dropping the task.
function refKey(ref, scope = null) {
  return reportTaskRefIdentityKey(ref, scope) || taskRefIdentityKey(ref);
}

function refLabel(ref) {
  return ref ? `${ref.provider}:${ref.key}` : 'untracked';
}

function normalizedLocation(value) {
  if (!isRecord(value) || typeof value.repo !== 'string' || !value.repo) return null;
  const ts = Number(value.ts);
  const repo = oneLine(value.repo);
  if (!repo) return null;
  const git = normalizedLocalGit(value.git);
  const tool = oneLine(value.tool) || null;
  const sessionId = oneLine(value.sessionId) || null;
  const sessionInputs = Array.isArray(value.sessions) && value.sessions.length
    ? value.sessions
    : tool || sessionId ? [{ ...value.session, tool, sessionId, ts }] : [];
  const sessions = sessionInputs.filter(isRecord).map((rawSession) => {
    const rawTs = Number(rawSession.ts);
    const normalizedSessionId = oneLine(rawSession.sessionId) || null;
    return {
      tool: oneLine(rawSession.tool) || null,
      sessionId: normalizedSessionId,
      ts: Number.isFinite(rawTs) && rawTs >= 0 ? rawTs : 0,
      available: typeof rawSession.available === 'boolean' ? rawSession.available : null,
      status: oneLine(rawSession.status) || (normalizedSessionId ? 'unverified' : 'missing'),
      reason: oneLine(rawSession.reason) || null,
    };
  });
  return {
    repo,
    worktree: oneLine(value.worktree) || repo,
    branch: oneLine(value.branch) || '(unknown branch)',
    tool,
    sessionId,
    sessions,
    ts: Number.isFinite(ts) && ts >= 0 ? ts : 0,
    active: value.active !== false,
    repoAvailable: value.repoAvailable !== false && git?.repoAvailable !== false,
    git,
    commandSafe: value.commandSafe !== false
      && !/[\r\n\u0000-\u001f\u007f]/.test(value.repo)
      && (value.sessionId == null || !/[\r\n\u0000-\u001f\u007f]/.test(String(value.sessionId))),
  };
}

function locationKey(location) {
  return `${location.repo}\n${location.branch}`;
}

function mergeSessions(left, right) {
  const merged = new Map();
  for (const session of [...left, ...right]) {
    const key = JSON.stringify([session.tool, session.sessionId]);
    const previous = merged.get(key);
    if (!previous || session.ts > previous.ts) merged.set(key, session);
  }
  return [...merged.values()].sort((a, b) => b.ts - a.ts
    || compareText(a.tool, b.tool)
    || compareText(a.sessionId, b.sessionId));
}

function mergeLocations(...collections) {
  const merged = new Map();
  for (const collection of collections) {
    for (const raw of Array.isArray(collection) ? collection : []) {
      const location = normalizedLocation(raw);
      if (!location) continue;
      const key = locationKey(location);
      const previous = merged.get(key);
      if (!previous) merged.set(key, location);
      else {
        const newest = location.ts > previous.ts ? location : previous;
        const sessions = mergeSessions(previous.sessions, location.sessions);
        merged.set(key, {
          ...newest,
          active: previous.active || location.active,
          sessions,
          tool: sessions[0]?.tool || newest.tool,
          sessionId: sessions[0]?.sessionId || newest.sessionId,
          commandSafe: previous.commandSafe && location.commandSafe,
        });
      }
    }
  }
  return [...merged.values()].sort((a, b) => b.ts - a.ts
    || compareText(a.repo, b.repo)
    || compareText(a.branch, b.branch));
}

function reviewStatus(verification, state, isDraft) {
  if (state !== 'open') return null;
  if (isDraft) return 'draft';
  const decision = oneLine(verification?.reviewDecision).toUpperCase();
  if (decision === 'CHANGES_REQUESTED') return 'changes requested';
  if (decision === 'APPROVED') return 'approved';
  if (decision === 'REVIEW_REQUIRED') return 'review required';
  if (nonNegativeInteger(verification?.reviewRequestCount) > 0) return 'review requested';
  return verification?.ok === true ? 'awaiting review' : null;
}

function normalizedVerification(value, state, isDraft) {
  if (!isRecord(value)) return null;
  if (value.ok !== true) {
    return { ok: false, error: normalizedError(value.error) };
  }
  const rawCi = isRecord(value.ci) ? value.ci : null;
  const status = oneLine(rawCi?.status).toLowerCase();
  const ci = rawCi && ['passing', 'failing', 'pending', 'none'].includes(status) ? {
    status,
    total: nonNegativeInteger(rawCi.total),
    passing: nonNegativeInteger(rawCi.passing),
    failing: nonNegativeInteger(rawCi.failing),
    pending: nonNegativeInteger(rawCi.pending),
  } : null;
  const verification = {
    ok: true,
    verifiedAt: finiteNumber(value.verifiedAt),
    headRefName: oneLine(value.headRefName) || null,
    headRefOid: oneLine(value.headRefOid) || null,
    reviewDecision: oneLine(value.reviewDecision).toUpperCase() || null,
    reviewRequestCount: nonNegativeInteger(value.reviewRequestCount),
    ci,
    mergeable: oneLine(value.mergeable).toUpperCase() || null,
    mergeStateStatus: oneLine(value.mergeStateStatus).toUpperCase() || null,
  };
  verification.reviewStatus = reviewStatus(verification, state, isDraft);
  return verification;
}

function normalizedPullRequest(value) {
  if (!isRecord(value)) return null;
  const number = Number(value.number);
  const repositoryValue = typeof value.repository === 'string'
    ? value.repository
    : value.repository?.nameWithOwner;
  const repository = oneLine(repositoryValue);
  const title = oneLine(value.title);
  if (!Number.isInteger(number) || number < 1 || !repository || !title) return null;
  const candidates = [];
  const seen = new Set();
  for (const rawRef of Array.isArray(value.taskRefCandidates) ? value.taskRefCandidates : []) {
    const ref = normalizedRef(rawRef);
    const key = refKey(ref);
    if (!ref || seen.has(key)) continue;
    seen.add(key);
    candidates.push(ref);
  }
  const state = oneLine(value.state).toLowerCase() || 'unknown';
  const isDraft = Boolean(value.isDraft);
  return {
    number,
    repository,
    title,
    url: oneLine(value.url) || null,
    state,
    isDraft,
    updatedAt: oneLine(value.updatedAt) || null,
    createdAt: oneLine(value.createdAt) || null,
    taskRefCandidates: candidates,
    localPaths: mergeLocations(value.localPaths),
    verification: normalizedVerification(value.verification, state, isDraft),
  };
}

function pullRequestKey(pr) {
  return pr.url || `${pr.repository}#${pr.number}`;
}

function comparePullRequests(a, b) {
  const aOpen = a.state === 'open' ? 0 : 1;
  const bOpen = b.state === 'open' ? 0 : 1;
  return aOpen - bOpen
    || compareText(b.updatedAt, a.updatedAt)
    || compareText(a.repository, b.repository)
    || a.number - b.number;
}

function blockerEvidence(task, blockedAlias) {
  const evidence = blockedEvidence(task, blockedAlias);
  return evidence ? `${evidence.type}: ${evidence.value}` : null;
}

function taskGroup(rawTask, invalidShapeIndex, blockedAlias) {
  const task = isRecord(rawTask) ? rawTask : {};
  const taskRef = normalizedRef(task.ref);
  if (!taskRef) return { invalidShapeIndex };
  const dueDate = oneLine(task.dueDate);
  return {
    kind: 'task',
    taskRef,
    title: oneLine(task.title) || refLabel(taskRef),
    status: oneLine(task.status) || oneLine(task.state) || 'open',
    state: task.state === 'done' ? 'done' : 'open',
    assignee: oneLine(task.assignee) || null,
    dueDate: dueDate || null,
    labels: [...new Set((Array.isArray(task.labels) ? task.labels : []).map(oneLine).filter(Boolean))]
      .sort(compareText),
    url: oneLine(task.url) || null,
    blocker: blockerEvidence(task, blockedAlias),
    localPaths: mergeLocations(task.localPaths),
    pullRequests: [],
  };
}

function normalizedError(value) {
  if (!isRecord(value)) return { code: 'UNKNOWN_ERROR', message: 'Unknown transport failure' };
  return {
    code: oneLine(value.code) || 'UNKNOWN_ERROR',
    message: compact(value.message || 'Unknown transport failure', 500),
  };
}

function groupRank(group) {
  if (group.localPaths.some((location) => location.repoAvailable && location.active)) return 0;
  if (group.pullRequests.some((pr) => pr.state === 'open')) return 1;
  if (group.blocker) return 2;
  if (group.dueDate) return 3;
  return 4;
}

function compareGroups(a, b) {
  const aLatest = a.localPaths[0]?.ts || 0;
  const bLatest = b.localPaths[0]?.ts || 0;
  return groupRank(a) - groupRank(b)
    || bLatest - aLatest
    || compareText(a.dueDate, b.dueDate)
    || compareText(a.title, b.title)
    || compareText(refLabel(a.taskRef), refLabel(b.taskRef));
}

export function buildTodayDocument(status, { planning: rawPlanning = null } = {}) {
  if (!isRecord(status)) throw new Error('Today input must be a work-status object');
  if (!Number.isInteger(status.sinceDays) || status.sinceDays < 1
    || !DATE_RE.test(status.sinceDate || '') || !DATE_RE.test(status.throughDate || '')) {
    throw new Error('Today input is missing its exact reporting date window');
  }
  if (!Array.isArray(status.tasks) || !Array.isArray(status.prs)) {
    throw new Error('Today input must contain task and pull-request arrays');
  }

  const groups = new Map();
  const limitations = [];
  const planning = isRecord(rawPlanning) && rawPlanning.enabled === true ? rawPlanning : null;
  const reportingTimeZone = oneLine(status.reportingTimeZone) || 'UTC';
  // The collector carries the repository's configured ClickUp blocked-status
  // alias so this report recognizes the same blocked tasks standup does.
  // The alias may be a string or an array of statuses; keep every entry.
  const blockedAliases = statusAliasValues(status.blockedStatusAlias);
  const blockedAlias = blockedAliases.length ? blockedAliases : null;
  const repositoryScope = oneLine(status.repositoryRoot) || null;
  const uniqueScope = (locations) => {
    const scopes = [...new Set((locations || []).map((location) => oneLine(location?.repo)).filter(Boolean))];
    return scopes.length === 1 ? scopes[0] : null;
  };
  const ensureReferencedGroup = (taskRef, scope = null) => {
    const key = refKey(taskRef, scope);
    if (!groups.has(key)) {
      groups.set(key, {
        kind: 'referenced-task', taskRef, title: refLabel(taskRef), status: null, state: null,
        assignee: null, dueDate: null, labels: [], url: null, blocker: null,
        localPaths: [], pullRequests: [],
      });
    }
    return groups.get(key);
  };
  status.tasks.forEach((rawTask, index) => {
    const group = taskGroup(rawTask, index + 1, blockedAlias);
    if (!group.taskRef) {
      limitations.push({ scope: 'task-store', code: 'INVALID_TASK_SHAPE', message: `Ignored task result ${index + 1} with no valid provider-qualified reference.` });
      return;
    }
    const taskScope = oneLine(rawTask?.repo) || repositoryScope || uniqueScope(group.localPaths);
    const key = refKey(group.taskRef, taskScope);
    const previous = groups.get(key);
    if (!previous) groups.set(key, group);
    else previous.localPaths = mergeLocations(previous.localPaths, group.localPaths);
  });

  const untrackedPullRequests = [];
  const seenPullRequests = new Set();
  status.prs.forEach((rawPr, index) => {
    const pr = normalizedPullRequest(rawPr);
    if (!pr) {
      limitations.push({ scope: 'github', code: 'INVALID_PR_SHAPE', message: `Ignored pull-request result ${index + 1} with incomplete identity fields.` });
      return;
    }
    if (pr.verification?.ok === false) {
      limitations.push({ scope: `github:${pr.repository}#${pr.number}`, ...pr.verification.error });
    }
    const prKey = pullRequestKey(pr);
    if (seenPullRequests.has(prKey)) return;
    seenPullRequests.add(prKey);

    if (!pr.taskRefCandidates.length) {
      untrackedPullRequests.push(pr);
      return;
    }
    const prScope = uniqueScope(pr.localPaths) || repositoryScope;
    for (const taskRef of pr.taskRefCandidates) {
      const group = ensureReferencedGroup(taskRef, prScope);
      if (!group.pullRequests.some((candidate) => pullRequestKey(candidate) === prKey)) group.pullRequests.push(pr);
      group.localPaths = mergeLocations(group.localPaths, pr.localPaths);
    }
  });

  const unresolvedLocalWork = [];
  (Array.isArray(status.localWork) ? status.localWork : []).forEach((rawLocation, index) => {
    const location = normalizedLocation(rawLocation);
    if (!location) {
      limitations.push({ scope: 'activity', code: 'INVALID_LOCAL_WORK_SHAPE', message: `Ignored local-work result ${index + 1} with no valid checkout path.` });
      return;
    }
    const taskRef = normalizedRef(rawLocation.taskRef);
    if (taskRef) {
      const group = ensureReferencedGroup(taskRef, location.repo);
      group.localPaths = mergeLocations(group.localPaths, [location]);
    } else unresolvedLocalWork.push(location);
  });
  // A checkout may have older task-linked evidence and newer taskless
  // activity after state is cleared or a branch is reused. Keep that newer
  // taskless observation explicit instead of suppressing it merely because
  // the same path/branch also appears in a task group.
  const untrackedLocalWork = mergeLocations(unresolvedLocalWork);

  const taskStoreTransport = status.transports?.taskStore;
  const githubTransport = status.transports?.github;
  if (taskStoreTransport?.ok === false) {
    const error = normalizedError(taskStoreTransport.error);
    limitations.push({ scope: 'task-store', ...error });
  }
  if (githubTransport?.ok === false && githubTransport.error?.code !== 'PR_VERIFICATION_PARTIAL') {
    const error = normalizedError(githubTransport.error);
    limitations.push({ scope: 'github', ...error });
  }
  if (status.ok !== true && taskStoreTransport?.ok !== false && githubTransport?.ok !== false) {
    limitations.push({ scope: 'collector', code: 'PARTIAL_RESULT', message: 'The collector reported incomplete results without transport details.' });
  }
  if (status.prResultsMayBeTruncated) {
    limitations.push({ scope: 'github', code: 'TRUNCATED_RESULTS', message: 'GitHub reached its search result limit; authored pull requests may be incomplete.' });
  }
  if (status.taskResultsMayBeTruncated) {
    limitations.push({ scope: 'task-store', code: 'TRUNCATED_RESULTS', message: 'The task provider reached its listing limit; open tasks may be incomplete.' });
  }
  for (const warning of Array.isArray(status.taskIdPatternWarnings) ? status.taskIdPatternWarnings : []) {
    if (oneLine(warning)) limitations.push({ scope: 'task-reference', code: 'PATTERN_WARNING', message: compact(warning, 500) });
  }
  if (planning) {
    for (const item of Array.isArray(planning.limitations) ? planning.limitations : []) {
      if (!isRecord(item)) continue;
      limitations.push({
        scope: oneLine(item.scope) || 'calendar',
        code: oneLine(item.code) || 'PARTIAL_RESULT',
        message: compact(item.message || 'Calendar planning evidence is incomplete.', 500),
      });
    }
  }

  const localGitFailures = new Set();
  const collectLocalGitFailures = (locations) => {
    for (const location of locations) {
      if (location.git?.ok !== false) continue;
      // A deleted or moved historical checkout is expected stale evidence,
      // not a collector failure. It remains explicit in the local context.
      if (location.git.error.code === 'PATH_UNAVAILABLE' && !location.repoAvailable) continue;
      const key = `${location.repo}\n${location.branch}\n${location.git.error.code}`;
      if (localGitFailures.has(key)) continue;
      localGitFailures.add(key);
      limitations.push({
        scope: `local-git:${location.repo}`,
        code: location.git.error.code,
        message: location.git.error.message,
      });
    }
  };
  for (const group of groups.values()) collectLocalGitFailures(group.localPaths);
  for (const pr of untrackedPullRequests) collectLocalGitFailures(pr.localPaths);
  collectLocalGitFailures(untrackedLocalWork);

  const taskGroups = [...groups.values()]
    .map((group) => ({ ...group, pullRequests: [...group.pullRequests].sort(comparePullRequests) }))
    .sort(compareGroups);
  untrackedPullRequests.sort(comparePullRequests);
  limitations.sort((a, b) => compareText(a.scope, b.scope)
    || compareText(a.code, b.code)
    || compareText(a.message, b.message));

  return {
    schemaVersion: 1,
    date: planning?.startDate || status.throughDate,
    // Calendar planning takes precedence when present because it supplies the
    // rendered planning date. Without it, use work-status's reporting zone so
    // the header labels the exact evidence window that was collected.
    timeZone: planning?.timeZone || reportingTimeZone,
    window: { days: status.sinceDays, sinceDate: status.sinceDate, throughDate: status.throughDate },
    // Every scope that means "evidence was dropped or a transport failed"
    // must flip partial. `activity` was missing, so malformed localWork
    // records were discarded with an INVALID_LOCAL_WORK_SHAPE limitation
    // while the report still exited 0 with no "Results are partial" banner —
    // the sibling INVALID_TASK_SHAPE/INVALID_PR_SHAPE degradations did flip
    // it. `collector` is redundant today (status.ok is already false
    // whenever it is emitted) and is listed so it stays true if that ever
    // stops holding.
    partial: status.ok !== true || planning?.partial === true || limitations.some((item) => (
      ['task-store', 'github', 'activity', 'collector'].includes(item.scope)
      || item.scope.startsWith('github:')
      || item.scope.startsWith('local-git:')
    )),
    taskGroups,
    untrackedPullRequests,
    untrackedLocalWork,
    planning,
    limitations,
  };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

function resumeSuggestion(location) {
  if (!location.repoAvailable) return `Recorded checkout ${location.repo} is unavailable; locate or clone the repository before resuming.`;
  if (!location.commandSafe) return `Open the recorded checkout manually; its path contains control characters.`;
  const repo = shellQuote(location.repo);
  if (location.git?.ok === false) {
    return `Open ${location.repo} manually; Git inspection failed [${location.git.error.code}]: ${location.git.error.message}`;
  }
  if (location.git?.ok) {
    if (location.git.recordedBranchExists === false) {
      return `Recorded branch ${location.branch} is unavailable in ${location.repo}; inspect local branches before resuming.`;
    }
    if (!location.git.recordedBranchCheckedOut) return `cd ${repo} && git status --short --branch`;
  }
  const resumable = location.sessions.find((session) => (
    session.sessionId && (session.available === true || (session.available === null && !session.reason))
  ));
  const unavailable = location.sessions.find((session) => session.sessionId && session.available === false);
  const unverified = location.sessions.find((session) => (
    session.sessionId && session.available === null && session.reason
  ));
  const session = resumable?.sessionId ? shellQuote(resumable.sessionId) : null;
  if (resumable?.tool === 'codex' && session) return `codex resume ${session} --cd ${repo}`;
  if ((resumable?.tool === 'claude' || resumable?.tool === 'claude-code') && session) {
    return `cd ${repo} && claude --resume ${session}`;
  }
  if (resumable?.tool === 'cursor' && resumable.sessionId) {
    return `Open ${location.repo} in Cursor and resume conversation ${resumable.sessionId}.`;
  }
  if (unavailable) {
    return `Recorded ${unavailable.tool || 'AI'} session ${unavailable.sessionId} is unavailable; cd ${repo} && git status --short --branch`;
  }
  if (unverified) {
    return `Recorded ${unverified.tool || 'AI'} session ${unverified.sessionId} could not be verified; cd ${repo} && git status --short --branch`;
  }
  return `cd ${repo} && git status --short --branch`;
}

function statusLine(group) {
  const facts = [];
  if (group.status) facts.push(`status ${compact(group.status)}`);
  if (group.assignee) facts.push(`assignee ${compact(group.assignee)}`);
  if (group.dueDate) facts.push(`due ${compact(group.dueDate)}`);
  if (group.labels.length) facts.push(`labels ${group.labels.map((label) => compact(label)).join(', ')}`);
  return facts.length ? facts.join(' — ') : 'task details unavailable';
}

function taskHeading(group) {
  const title = compact(group.title);
  const label = compact(refLabel(group.taskRef));
  return oneLine(group.title) === refLabel(group.taskRef) ? title : `${title} (${label})`;
}

function pullRequestLine(pr, indent = '   ') {
  const draft = pr.isDraft ? ', draft' : '';
  const review = pr.verification?.ok && pr.verification.reviewStatus
    ? ` — review ${pr.verification.reviewStatus}`
    : '';
  const ci = pr.verification?.ok && pr.verification.ci
    ? ` — CI ${pr.verification.ci.status} (${pr.verification.ci.total} targeted check${pr.verification.ci.total === 1 ? '' : 's'})`
    : '';
  const unavailable = pr.verification?.ok === false ? ' — review/CI verification unavailable' : '';
  const url = pr.url ? ` — ${compact(pr.url, 500)}` : '';
  return `${indent}- ${compact(pr.repository)}#${pr.number}: ${compact(pr.title)} — ${compact(pr.state)}${draft}${review}${ci}${unavailable}${url}`;
}

function gitLines(location) {
  const git = location.git;
  if (!git) return [];
  if (!git.ok) return [`     Git: unavailable [${compact(git.error.code)}] — ${compact(git.error.message, 500)}`];

  const kind = git.checkoutKind === 'linked-worktree' ? 'linked worktree' : git.checkoutKind === 'primary' ? 'primary checkout' : 'checkout';
  const branch = git.detachedHead ? 'detached HEAD' : `checked out ${compact(git.checkedOutBranch || '(unknown)')}`;
  const head = git.head ? `HEAD ${compact(git.head).slice(0, 12)}` : 'no commits';
  const changes = git.changes.dirty
    ? `${git.changes.staged} staged, ${git.changes.unstaged} unstaged, ${git.changes.untracked} untracked`
    : 'clean';
  const recorded = git.recordedBranchExists === false
    ? ' — recorded branch unavailable'
    : git.recordedBranchExists && !git.recordedBranchCheckedOut
      ? ' — recorded branch is not checked out'
      : '';
  const lines = [`     Git: ${kind} — ${branch} — ${head} — ${changes}${recorded}`];
  if (git.latestCommit?.sha) {
    const committedAt = git.latestCommit.committedAt ? ` — ${compact(git.latestCommit.committedAt)}` : '';
    lines.push(`     Latest commit: ${compact(git.latestCommit.sha).slice(0, 12)} ${compact(git.latestCommit.subject)}${committedAt}`);
  }
  return lines;
}

function resumeRank(location) {
  if (!location.repoAvailable) return 5;
  const hasSession = location.sessions.some((session) => (
    session.sessionId && (session.available === true || (session.available === null && !session.reason))
  ));
  if (location.git?.ok && location.git.recordedBranchCheckedOut) return hasSession ? 0 : 1;
  if (location.git?.ok && location.git.recordedBranchExists) return hasSession ? 2 : 3;
  if (location.git?.ok) return 4;
  if (location.git?.ok === false) return 4;
  return hasSession ? 2 : 3;
}

function sessionLines(location) {
  const notable = location.sessions.filter((session) => (
    location.sessions.length > 1 || !session.sessionId || session.available !== null || session.reason
  ));
  if (!notable.length) return [];
  const lines = ['     Sessions:'];
  for (const session of notable) {
    const tool = compact(session.tool || 'unknown tool');
    const id = session.sessionId ? ` ${compact(session.sessionId)}` : '';
    const state = session.available === true
      ? 'available'
      : session.available === false ? 'unavailable' : session.status === 'missing' ? 'no recorded session ID' : 'unverified';
    const reason = session.reason ? ` — ${compact(session.reason, 500)}` : '';
    lines.push(`     - ${tool}${id} — ${state}${reason}`);
  }
  return lines;
}

function locationLines(locations) {
  if (!locations.length) return ['   Local: no activity-linked checkout'];
  const lines = ['   Local context:'];
  for (const location of locations) {
    const tool = location.tool ? ` — ${compact(location.tool)}` : '';
    const session = location.sessionId ? ` session ${compact(location.sessionId)}` : '';
    const activity = location.ts ? ` — last activity ${new Date(location.ts).toISOString()}` : '';
    const availability = location.repoAvailable ? '' : ' — unavailable';
    lines.push(`   - ${compact(location.repo, 500)} — ${compact(location.branch)}${tool}${session}${activity}${availability}`);
    lines.push(...gitLines(location));
    lines.push(...sessionLines(location));
  }
  const resumeLocation = locations.reduce((best, location) => (
    best === null || resumeRank(location) < resumeRank(best) ? location : best
  ), null);
  lines.push(`   Resume: ${resumeSuggestion(resumeLocation)}`);
  return lines;
}

export function renderToday(document) {
  if (!isRecord(document) || !Array.isArray(document.taskGroups)
    || !Array.isArray(document.untrackedPullRequests) || !Array.isArray(document.limitations)) {
    throw new Error('Today document has an invalid shape');
  }
  const untrackedLocalWork = Array.isArray(document.untrackedLocalWork) ? document.untrackedLocalWork : [];
  const lines = [
    `Today — work cockpit (${document.date} ${document.timeZone})`,
    `Window: ${document.window.sinceDate} through ${document.window.throughDate} (${document.window.days} calendar day${document.window.days === 1 ? '' : 's'})`,
  ];
  if (document.partial) lines.push('Results are partial; see Limitations.');

  const planningLines = renderPlanningSections(document.planning);
  if (planningLines.length) lines.push('', ...planningLines);

  if (!document.taskGroups.length && !document.untrackedPullRequests.length && !untrackedLocalWork.length) {
    lines.push('', 'No open tasks or recently updated authored pull requests found.');
  }

  if (untrackedLocalWork.length) {
    lines.push('', 'Untracked local work');
    for (const [index, location] of untrackedLocalWork.entries()) {
      lines.push(`${index + 1}. No provider-qualified task reference`);
      lines.push(...locationLines([location]));
      lines.push('   Tracking: inspect these changes, then choose or create a task before making provider updates.');
    }
  }

  if (document.taskGroups.length) {
    lines.push('', 'Tasks');
    for (const [index, group] of document.taskGroups.entries()) {
      lines.push(`${index + 1}. ${taskHeading(group)}`);
      lines.push(`   ${statusLine(group)}`);
      if (group.blocker) lines.push(`   Blocker evidence: ${compact(group.blocker)}`);
      lines.push(...locationLines(group.localPaths));
      if (group.pullRequests.length) {
        lines.push('   Pull requests:');
        for (const pr of group.pullRequests) lines.push(pullRequestLine(pr));
      }
    }
  }

  if (document.untrackedPullRequests.length) {
    lines.push('', 'Authored pull requests without a recognized task');
    for (const pr of document.untrackedPullRequests) {
      lines.push(pullRequestLine(pr, ''));
      lines.push(...locationLines(pr.localPaths));
    }
  }

  if (document.limitations.length) {
    lines.push('', 'Limitations');
    for (const item of document.limitations) {
      lines.push(`- ${compact(item.scope)} [${compact(item.code)}] — ${compact(item.message, 500)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
