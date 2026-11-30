#!/usr/bin/env node
// DALE — PostToolUse hook (shell and GitHub MCP pull-request tools)
// Records a pending task-status transition when a tool call opens, readies,
// converts to draft, or merges a pull request, so the linked task's status is
// reconciled with that change instead of waiting for a periodic nudge.
//
// Why a tool hook: the Stop hook never calls a provider and so can never SEE
// a PR open. Before this hook, a linked in-progress task whose PR the agent
// had just opened stayed silent for four hours (the started-work reconcile
// threshold) — exactly the "should have moved to review" drift DALE exists
// to prevent. The agent performs that lifecycle step through a tool call DALE
// can observe, so observe it there.
//
// Flow:
//  1. pr-lifecycle.js turns the payload into lifecycle events (offline; no
//     provider or network call, failure responses record nothing).
//  2. Each event belongs to the checkout its command ran in (the session
//     cwd moved by a leading literal `cd`; unknown -> declined), and is
//     attributed to a BRANCH of that checkout: an explicit
//     head/selector branch, a PR number this checkout saw before
//     (pullRequestByBranch), or the current branch for gh's "the PR for this
//     branch" default — recovering the just-departed branch from the reflog
//     when `gh pr merge --delete-branch` already switched to the default
//     branch. An event that cannot be attributed is not recorded: guessing a
//     PR onto the wrong branch would propose a status change on the wrong
//     task.
//  3. Unless the branch's cached task facts already satisfy the event, a
//     pending transition is written to state.json (see transitions.js), where
//     the Stop hook surfaces it until it is resolved.
//  4. On Claude Code, the same guidance is returned immediately as
//     PostToolUse additionalContext and counts as this session's first
//     surfacing — unless the session snoozed transition findings for that
//     repository and branch, in which case it is recorded silently. Codex
//     and Cursor print nothing here (see postToolContext in host-output.js);
//     their first surfacing is the Stop hook's.
//
// Never mutates a task, never blocks the tool call, fails silent. Respects a
// session pause, repository `enabled: false`, `nudgesEnabled: false`, and the
// shared exclusions.

const { createExclusionPolicy } = require('../scripts/exclusions.js');
const {
  currentBranch, defaultBranchNames, isSessionPaused, nearestExistingDirectory, readState,
  resolveCwd, resolveSessionId, resolveToolArg, updateState,
} = require('./state');
const { postToolContext } = require('./host-output');
const { observeLifecycle } = require('./pr-lifecycle');
const {
  TRANSITION_REASON, branchForPullRequest, readPullRequests, readTransitions, recordPullRequest, recordTransition,
  removeTransitions, surfaceKey, taskLinkForBranch, transitionGuidance, transitionId, transitionReason, transitionSatisfied,
} = require('./transitions');
const { repoRoot, loadProjectConfigAtRoot } = require('../scripts/project-config.js');
const { githubRepositoryFromConfig, githubRepositoryFromOrigin } = require('../scripts/github-origin.js');
const { tryProbeGit } = require('../scripts/git-probe.js');
const {
  clearActiveFindings, createFinding, formatFinding, recordActiveFindings, sessionControls, suppressedReasonCodes,
} = require('./nudges');
const { registerSessionRepo } = require('../scripts/activity-store.js');
const path = require('node:path');


// How recent the reflog checkout must be to explain a `gh pr merge
// --delete-branch` that already left the PR's branch. The PostToolUse hook
// runs right after the command; anything older is some other checkout.
const DEPARTED_BRANCH_WINDOW_S = 120;

// `gh pr merge --delete-branch` on the PR's own branch checks out the default
// branch before the hook runs. The newest HEAD reflog row then reads
// "checkout: moving from <pr-branch> to <default>"; take <pr-branch> only from
// that exact, recent shape.
function departedBranch(root, branchNow, nowMs) {
  const row = tryProbeGit(['reflog', '-1', '--date=unix', '--format=%gd%x00%gs', 'HEAD', '--'], { cwd: root, timeoutMs: 500 });
  const match = /^HEAD@\{(\d+)\}\0checkout: moving from (\S+) to (\S+)$/.exec(String(row || '').trim());
  if (!match || match[3] !== branchNow) return null;
  if (Math.abs(nowMs / 1000 - Number(match[1])) > DEPARTED_BRANCH_WINDOW_S) return null;
  return match[2];
}

function attributeBranch(observation, { state, branchNow, defaults, root, now }) {
  if (observation.headBranch) return observation.headBranch;
  // The remaining forms mean "the branch checked out when gh ran", which the
  // branch read after the call answers only if nothing later in the call may
  // have switched it (`gh pr ready && git switch feat/B`).
  const currentBranchAnswers = !observation.branchMovedAfter;
  // A create's number comes from its OUTPUT (the new PR's URL), not from a
  // selector: its head is the current branch unless --head named another.
  if (observation.event.startsWith('pr-opened')) return currentBranchAnswers ? branchNow : null;
  if (observation.number) {
    return branchForPullRequest(state, { repository: observation.repository, number: observation.number }, now);
  }
  if (!branchNow || !currentBranchAnswers) return null;
  if (!defaults.has(branchNow)) return branchNow;
  return observation.event === 'pr-merged' ? departedBranch(root, branchNow, now) : null;
}

function knownPullRequest(state, branch, now) {
  const entry = readPullRequests(state, now).find((candidate) => candidate.branch === branch);
  return entry ? { repository: entry.repository, number: entry.number, url: entry.url } : null;
}

// Record one checkout's observations. Returns what was recorded, with the
// config and root needed to describe it, or null when nothing applies here.
function recordInCheckout(directory, observations, { sessionId, tool, now, willSurface }) {
  const lookupDir = nearestExistingDirectory(directory);
  const root = lookupDir ? repoRoot(lookupDir) : null;
  if (!root) return null;
  const config = loadProjectConfigAtRoot(root);
  if (config.enabled === false || config.nudgesEnabled === false) return null;
  const exclusions = createExclusionPolicy(config, { root });
  if (exclusions.record({ repo: root })) return null;

  const localRepository = githubRepositoryFromConfig(config) ?? githubRepositoryFromOrigin(root, { timeoutMs: 500 });
  const branchNow = currentBranch(root);
  const defaults = defaultBranchNames(root, config);
  // Attribution reads Git (the reflog), so it happens before the state lock
  // is taken; the locked updater then re-reads the freshest state.
  const snapshot = readState(root).data;
  const attributed = [];
  // Events are attributed IN ORDER against a working copy of the PR map, so
  // a later operation in the same call can use the PR identity an earlier
  // one established: `gh pr create … && gh pr merge 42` merges the PR the
  // create just reported, which the pre-call snapshot has never seen.
  let attribution = snapshot;
  for (const observation of observations) {
    if (observation.repository && localRepository && observation.repository !== localRepository) continue;
    if (observation.repository && exclusions.repository(observation.repository)) continue;
    const branch = attributeBranch(observation, { state: attribution, branchNow, defaults, root, now });
    // Never attach a task transition to an integration branch: tasks are
    // never cached there, so a "linked task" on main can only be wrong.
    if (!branch || defaults.has(branch)) continue;
    if (exclusions.record({ repo: root, branch, taskRef: snapshot.taskRefByBranch?.[branch] })) continue;
    attributed.push({ observation, branch });
    if (observation.number) {
      attribution = recordPullRequest(attribution, branch, {
        repository: observation.repository || localRepository || null,
        number: observation.number,
        url: observation.url || null,
      }, now);
    }
  }
  if (attributed.length === 0) return null;

  // A transition the session has snoozed for this repository and branch is
  // still RECORDED — snooze hides a reminder, it does not decide the status —
  // but it is neither shown now nor marked surfaced, so the Stop hook raises
  // it once the snooze expires, exactly as it would any other finding.
  const controls = willSurface ? sessionControls(sessionId, now) : null;
  const snoozed = (branch) => !!controls
    && suppressedReasonCodes(sessionId, root, branch, now, controls).has(TRANSITION_REASON);

  const recorded = [];
  // Branches whose previous pending transition this update superseded or
  // retired: their old findings must leave the ledger with them.
  const retiredBranches = new Set();
  updateState(root, (current) => {
    let next = current;
    recorded.length = 0;
    retiredBranches.clear();
    for (const { observation, branch } of attributed) {
      if (readTransitions(next, now).some((pendingTransition) => pendingTransition.branch === branch)) {
        retiredBranches.add(branch);
      }
      // A selector names only the number; keep what this checkout already
      // knows about that same PR (its URL from the create) rather than
      // overwriting the map with a thinner record.
      const known = knownPullRequest(next, branch, now);
      const sameKnown = known && known.number === observation.number ? known : null;
      const pullRequest = observation.number
        ? {
          repository: observation.repository || sameKnown?.repository || localRepository || null,
          number: observation.number,
          url: observation.url || sameKnown?.url || null,
        }
        : known;
      if (pullRequest?.number) next = recordPullRequest(next, branch, pullRequest, now);
      const link = taskLinkForBranch(next, branch);
      if (transitionSatisfied(observation.event, link, config)) {
        // The newest lifecycle event defines what the task should show. If
        // the task already shows it, an older transition on this branch is
        // obsolete too (ready -> back to draft on an in-progress task).
        next = removeTransitions(next, (pendingTransition) => pendingTransition.branch === branch, now).state;
        continue;
      }
      const shown = willSurface && !snoozed(branch);
      const transition = {
        branch,
        id: transitionId({ repoPath: root, branch, event: observation.event, pullRequest, observedAt: now }),
        event: observation.event,
        observedAt: now,
        source: observation.source,
        tool,
        sessionId,
        pullRequest,
        surfacedAt: shown ? { [surfaceKey(sessionId)]: now } : {},
      };
      next = recordTransition(next, transition, now);
      recorded.push({ transition, link, shown });
    }
    // Report only what is still pending once the whole call is applied: a
    // create superseded by a merge in the same command is not a notice.
    const outstanding = new Set(readTransitions(next, now).map((pendingTransition) => pendingTransition.id));
    const kept = recorded.filter((entry) => outstanding.has(entry.transition.id));
    recorded.length = 0;
    recorded.push(...kept);
    return next;
  });
  // A superseded or now-satisfied transition takes its finding with it, in
  // every session: left behind, it is an obsolete entry that makes `snooze
  // this` ambiguous next to the transition that replaced it. Only findings
  // carrying the transition reason are retired; drift findings stay.
  for (const branch of retiredBranches) {
    clearActiveFindings(root, branch, now, { reasonCode: TRANSITION_REASON });
  }
  return recorded.length ? { root, config, recorded } : null;
}

let input = '';
// Decode as UTF-8 across chunk boundaries (see track-edit.js).
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  try {
    const data = JSON.parse(input);
    // Detection first: this hook runs after EVERY shell call, and almost none
    // of them touch a pull request. The pure, in-memory check keeps those
    // calls free of the pause-store read and every Git probe below.
    const sessionCwd = path.resolve(resolveCwd(data));
    const observations = observeLifecycle(data, { cwd: sessionCwd });
    if (observations.length === 0) return;
    const sessionId = resolveSessionId(data);
    if (isSessionPaused(sessionId)) return;

    // Each event belongs to the checkout its command RAN in (a leading
    // `cd /other-worktree && gh pr ready` names that worktree's branch), not
    // the session's. An event whose directory could not be established is
    // declined rather than attributed to the session checkout's task.
    const byDirectory = new Map();
    for (const observation of observations) {
      if (typeof observation.directory !== 'string') continue;
      if (!byDirectory.has(observation.directory)) byDirectory.set(observation.directory, []);
      byDirectory.get(observation.directory).push(observation);
    }
    const context = {
      sessionId,
      tool: resolveToolArg(process.argv.slice(2)),
      now: Date.now(),
      willSurface: !!postToolContext(''),
    };
    const sessionLookup = nearestExistingDirectory(sessionCwd);
    const sessionRoot = sessionLookup ? repoRoot(sessionLookup) : null;
    const findings = [];
    const guidance = [];
    for (const [directory, group] of byDirectory) {
      const result = recordInCheckout(directory, group, context);
      if (!result) continue;
      // The Stop hook only visits checkouts in the session registry (plus
      // its cwd and recent activity). Register the one that received the
      // transition, so a `cd <other-worktree> && gh pr ready` is surfaced on
      // Codex and Cursor too, whose only surfacing is that Stop.
      if (sessionId) registerSessionRepo(sessionId, result.root, context.now);
      for (const { transition, link, shown } of result.recorded) {
        if (!shown) continue;
        // The very finding the Stop hook would raise (same reason, same
        // occurrence key, same ID), so the notice the user just saw is one
        // they can `explain`, `snooze`, or `ignore … once` — the Stop that
        // follows skips it for the resurface interval and would otherwise
        // leave those controls with no active finding to select.
        const finding = createFinding({
          repoPath: result.root,
          branch: transition.branch,
          taskRef: link.taskRef,
          reasons: [transitionReason(transition, link, result.root, result.config)],
          observedAt: context.now,
          sessionId,
          isCwdRepo: result.root === sessionRoot,
          staleLink: false,
          nudgeMode: result.config.nudgeMode === 'auto' ? 'auto' : 'remind',
          config: result.config,
        });
        if (!finding) continue;
        findings.push(finding);
        guidance.push(transitionGuidance(transition, link, result.root));
      }
    }
    if (findings.length === 0) return;
    recordActiveFindings(sessionId, findings, context.now, { replace: false });

    const message = `DALE: a pull-request lifecycle change just made the linked task's status out of date — ${findings.length} finding${findings.length > 1 ? 's' : ''}:\n`
      + `${findings.map(formatFinding).join('\n')}\n`
      + `Handle this before ending your turn:\n${guidance.map((line) => `- ${line}`).join('\n')}\n`
      + 'Never apply a status change without the user\'s explicit approval; '
      + 'the transition stays pending, and the Stop hook keeps surfacing it, until it is resolved.';
    const response = postToolContext(message);
    if (response) process.stdout.write(JSON.stringify(response));
  } catch {
    // fail silent — an observation hook must never block or break a tool call
  }
});
