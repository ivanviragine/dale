import { createHash } from 'node:crypto';
import activityEvents from './activity-events.js';
import { primaryStatusAlias, resolveWorkflowStatuses, statusMatchesAlias } from './clickup-status-aliases.mjs';
import { isRecord } from './records.js';
import { githubTaskParts } from './task-refs.js';

const { canonicalTaskRef, deduplicateActivityEvents } = activityEvents;
const DEFAULT_MAX_VERIFICATION_AGE_MS = 5 * 60 * 1000;
const DEFAULT_MAX_LOCAL_ACTIVITY_AGE_MS = 24 * 60 * 60 * 1000;

export function refMatches(event, taskRef) {
  const left = canonicalTaskRef(event.taskRef);
  const right = canonicalTaskRef(taskRef);
  if (!left || !right || left.provider !== right.provider) return false;
  if (left.key === right.key) return true;
  if (left.provider !== 'github') return false;
  // Symmetric event-filter rule, unlike task-refs' asymmetric ledger lookup:
  // a shorthand on either side matches when the numbers agree, narrowing by
  // the event's own entity repository when exactly one side is qualified.
  const leftParts = githubTaskParts(left);
  const rightParts = githubTaskParts(right);
  if (!leftParts || !rightParts || leftParts.number !== rightParts.number) return false;
  if (leftParts.repository && rightParts.repository) return leftParts.repository === rightParts.repository;
  const qualifiedRepository = leftParts.repository || rightParts.repository;
  return !qualifiedRepository || event.entity?.repository === qualifiedRepository;
}

function isFresh(timestamp, now, maxAgeMs) {
  return Number.isFinite(timestamp) && timestamp <= now + 60_000 && now - timestamp <= maxAgeMs;
}

// An alias may list several workspace statuses: the first is the mutation
// target, while any of them means the task is already in that workflow state.
function workflowAlias(value, fallback) {
  return {
    target: primaryStatusAlias(value, fallback) || fallback,
    matches: (status) => statusMatchesAlias(status, value, fallback),
  };
}

function pullRequestKey(value) {
  if (!value) return null;
  const repository = String(value.repository || value.entity?.repository || '').toLowerCase();
  const number = Number(value.number || value.entity?.number);
  return repository && Number.isInteger(number) ? `${repository}#${number}` : null;
}

function eventEvidence(event) {
  return {
    eventId: event.id,
    kind: event.kind,
    ts: event.ts,
    source: event.source,
    entity: event.entity,
    evidence: event.evidence,
  };
}

function suggestionId(reasonCode, ref, payload, evidence) {
  const material = JSON.stringify([reasonCode, ref, payload, evidence.map((item) => item.eventId).sort()]);
  return `ws1_${createHash('sha256').update(material).digest('hex').slice(0, 24)}`;
}

function proposedSuggestion({ reasonCode, task, pullRequest = null, status, events, explanation }) {
  const operation = 'set-status';
  const payload = { ref: task.ref.key, status };
  const evidence = events.map(eventEvidence);
  return {
    id: suggestionId(reasonCode, task.ref, payload, evidence),
    reasonCode,
    provider: task.ref.provider,
    canonicalRef: task.ref,
    operation,
    payload,
    evidence,
    verification: {
      task: { ref: task.ref, status: task.status, state: task.state, verifiedAt: task.verifiedAt },
      pullRequest: pullRequest ? {
        repository: pullRequest.repository,
        number: pullRequest.number,
        state: pullRequest.state,
        isDraft: pullRequest.isDraft,
        reviewDecision: pullRequest.reviewDecision || null,
        headSha: pullRequest.headSha || null,
        verifiedAt: pullRequest.verifiedAt,
      } : null,
    },
    explanation,
    requiresApproval: true,
  };
}

export function deriveWorkflowSuggestions({
  events = [],
  task,
  pullRequest = null,
  now = Date.now(),
  maxVerificationAgeMs = DEFAULT_MAX_VERIFICATION_AGE_MS,
  maxLocalActivityAgeMs = DEFAULT_MAX_LOCAL_ACTIVITY_AGE_MS,
  statusAliases = {},
} = {}) {
  const limitations = [];
  if (!isRecord(task) || !isRecord(task.ref)) {
    return { suggestions: [], limitations: [{ code: 'TASK_REQUIRED', message: 'A verified current task is required.' }] };
  }
  let taskRef;
  try {
    taskRef = canonicalTaskRef(task.ref);
  } catch (error) {
    return { suggestions: [], limitations: [{ code: error.code || 'INVALID_TASK_REF', message: error.message }] };
  }
  if (!isFresh(task.verifiedAt, now, maxVerificationAgeMs)) {
    limitations.push({ code: 'STALE_TASK_EVIDENCE', message: 'Current task state was not verified recently enough to suggest a mutation.' });
    return { suggestions: [], limitations };
  }

  let normalizedEvents;
  try {
    normalizedEvents = deduplicateActivityEvents(events).filter((event) => refMatches(event, taskRef));
  } catch (error) {
    limitations.push({ code: error.code || 'INVALID_EVENT', message: error.message });
    return { suggestions: [], limitations };
  }

  // One resolution for every workflow state (see resolveWorkflowStatuses):
  // accepted key spellings, the exact key's precedence, and the defaults are
  // identical to what the hooks, transitions, and cockpit apply.
  const workflow = resolveWorkflowStatuses(statusAliases);
  const aliases = {
    todo: workflowAlias(workflow.todo, 'to do'),
    inProgress: workflowAlias(workflow.inProgress, 'in progress'),
    blocked: workflowAlias(workflow.blocked, 'blocked'),
    review: workflowAlias(workflow.review, 'in review'),
    done: workflowAlias(workflow.done, 'done'),
  };
  const taskIsDone = task.state === 'done' || aliases.done.matches(task.status);
  if (taskIsDone) return { suggestions: [], limitations };

  const normalizedTask = { ...task, ref: taskRef };
  const workflowStatus = taskRef.provider === 'clickup' && task.capabilities?.workflowStatus === true;
  const remoteFresh = pullRequest && isFresh(pullRequest.verifiedAt, now, maxVerificationAgeMs);
  if (pullRequest && !remoteFresh) {
    limitations.push({ code: 'STALE_REMOTE_EVIDENCE', message: 'Pull-request state was not verified recently enough to support a suggestion.' });
  }
  const remoteKey = remoteFresh ? pullRequestKey(pullRequest) : null;
  const remoteEvents = remoteKey
    ? normalizedEvents.filter((event) => pullRequestKey(event) === remoteKey)
    : [];

  const merged = remoteFresh && String(pullRequest.state || '').toUpperCase() === 'MERGED'
    ? remoteEvents.filter((event) => (
      event.kind === 'pr-merged' && ['task-work', 'unknown'].includes(event.evidence.relationship)
    )).at(-1)
    : null;
  if (merged) {
    return {
      suggestions: [proposedSuggestion({
        reasonCode: 'VERIFIED_PR_MERGED',
        task: normalizedTask,
        pullRequest,
        status: taskRef.provider === 'clickup' ? aliases.done.target : 'done',
        events: [merged],
        explanation: 'The linked pull request is currently verified as merged while the task remains open.',
      })],
      limitations,
    };
  }

  // Binary providers intentionally stop here: GitHub Issues and Markdown do
  // not expose in-progress, blocked, or review workflow states.
  if (!workflowStatus) return { suggestions: [], limitations };

  const latestBlocker = normalizedEvents.filter((event) => event.kind === 'blocker-recorded').at(-1);
  const workResumedAfterBlocker = latestBlocker && normalizedEvents.some((event) => (
    ['file-edit', 'commit'].includes(event.kind) && event.ts > latestBlocker.ts
  ));
  if (latestBlocker && !workResumedAfterBlocker && !aliases.blocked.matches(task.status)) {
    return {
      suggestions: [proposedSuggestion({
        reasonCode: 'EXPLICIT_BLOCKER_RECORDED',
        task: normalizedTask,
        status: aliases.blocked.target,
        events: [latestBlocker],
        explanation: 'An explicit blocker was recorded for the linked task.',
      })],
      limitations,
    };
  }

  const ready = remoteFresh
    && String(pullRequest.state || '').toUpperCase() === 'OPEN'
    && pullRequest.isDraft === false
    && String(pullRequest.reviewDecision || '').toUpperCase() !== 'CHANGES_REQUESTED'
    ? remoteEvents.filter((event) => event.kind === 'pr-ready' && event.evidence.relationship === 'task-work').at(-1)
    : null;
  if (ready && !aliases.review.matches(task.status)) {
    return {
      suggestions: [proposedSuggestion({
        reasonCode: 'VERIFIED_PR_READY',
        task: normalizedTask,
        pullRequest,
        status: aliases.review.target,
        events: [ready],
        explanation: 'The linked, authored pull request is currently open and ready for review.',
      })],
      limitations,
    };
  }

  const changesRequested = remoteFresh
    && String(pullRequest.state || '').toUpperCase() === 'OPEN'
    && String(pullRequest.reviewDecision || '').toUpperCase() === 'CHANGES_REQUESTED'
    ? remoteEvents.filter((event) => (
      event.kind === 'review-changes-requested' && event.evidence.relationship === 'task-review'
    )).at(-1)
    : null;
  if (changesRequested && aliases.review.matches(task.status)) {
    const rework = normalizedEvents.find((event) => (
      ['file-edit', 'commit'].includes(event.kind) && event.ts > changesRequested.ts
    ));
    if (rework) {
      return {
        suggestions: [proposedSuggestion({
          reasonCode: 'REWORK_STARTED_AFTER_CHANGES_REQUESTED',
          task: normalizedTask,
          pullRequest,
          status: aliases.inProgress.target,
          events: [changesRequested, rework],
          explanation: 'Review changes were requested and linked rework has since begun.',
        })],
        limitations,
      };
    }
  }

  // A verified, open DRAFT pull request means the task is in progress: not in
  // review (converting a PR back to draft with `gh pr ready --undo` returns a
  // task at review to in progress) and no longer to do or at any other
  // pre-work status. An explicit blocker stands. Only the author's own PR
  // counts.
  const draftPullRequest = remoteFresh
    && String(pullRequest.state || '').toUpperCase() === 'OPEN'
    && pullRequest.isDraft === true
    ? remoteEvents.filter((event) => event.kind === 'pr-opened' && event.evidence.relationship === 'task-work').at(-1)
    : null;
  if (draftPullRequest && !aliases.inProgress.matches(task.status) && !aliases.blocked.matches(task.status)) {
    const backToDraft = aliases.review.matches(task.status);
    return {
      suggestions: [proposedSuggestion({
        reasonCode: backToDraft ? 'VERIFIED_PR_BACK_TO_DRAFT' : 'VERIFIED_DRAFT_PR_OPEN',
        task: normalizedTask,
        pullRequest,
        status: aliases.inProgress.target,
        events: [draftPullRequest],
        explanation: backToDraft
          ? 'The linked, authored pull request is currently verified as a draft while the task is in review.'
          : 'The linked, authored pull request is currently verified as an open draft while the task is not in progress.',
      })],
      limitations,
    };
  }

  const started = normalizedEvents.find((event) => (
    ['file-edit', 'commit'].includes(event.kind) && isFresh(event.ts, now, maxLocalActivityAgeMs)
  ));
  if (started && aliases.todo.matches(task.status)) {
    return {
      suggestions: [proposedSuggestion({
        reasonCode: 'MEANINGFUL_WORK_STARTED',
        task: normalizedTask,
        status: aliases.inProgress.target,
        events: [started],
        explanation: 'A linked file edit or commit shows that implementation work has started.',
      })],
      limitations,
    };
  }

  return { suggestions: [], limitations };
}
