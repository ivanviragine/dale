# Everyday workflows

DALE is designed to make a development day feel joined up: start with clarity, stay connected to the purpose of the work, recover quickly after an interruption, and end with progress already ready to communicate. Its hooks maintain local task awareness while you code; the workflow commands let you steer or act on that accumulated context.

The plain-text commands in this guide are requests to the coding agent running the DALE skill. The installable `dale ...` terminal interface and checkout-local `npm run ...` examples invoke the canonical scripts. These terminal commands never mutate a task provider or Calendar events; some update local DALE configuration, credentials, or evidence as described below.

## Ways to invoke DALE

DALE has six layers, in the order you will actually meet them:

1. **Hooks — automatic.** Installed hooks observe edits and commits, preserve task context, detect drift, and surface explainable nudges without being asked. Nothing below replaces this layer.
2. **Natural language — primary.** Ask for what you want (“what am I working on?”, “park this”, “standup”). This is the intended interface and the only one that covers every workflow.
3. **`$dale <intent>` / `$setup-dale` — portable explicit invocation.** Works on every host, and is the fallback wherever host-native commands do not exist.
4. **Host-native slash entry points — optional.** DALE ships thin aliases for three frequent, low-context workflows as bundled skills, which every host exposes with `/` (or `$`). They dispatch into the same canonical workflow as the layers above and add no behavior of their own. See the support matrix below.
5. **`dale …` — installable terminal, cockpit, and automation interface.** The public surface is exactly `doctor`, `today`, `standup`, `day-plan`, `week-plan`, `work-status`, `calendar`, `activity`, and `ui`. Repository-scoped commands preserve the caller's repository and process transport. `dale ui` is deliberately different: it may launch anywhere, treats the caller directory only as process context, binds only to loopback, and turns bounded global known-work evidence into copy-only agent handoffs without provider mutation.
6. **`npm run …` — source-checkout interface.** The same scripts remain directly runnable for repository development and CI, including internal setup and collector boundaries that are deliberately not public `dale` subcommands.

Installing `@ivanviragine/dale` exposes layer 5 only. It does not install layers 1–4, register an agent host, edit settings, or invoke `$setup-dale`; use the approval-gated agent setup flow for those integrations. See the [installation guide](../README.md#install) for current npm availability and the source-checkout path. The terminal dispatcher has no `install`, `repair`, `upgrade`, or `uninstall` commands and no self-update behavior. Canonical commands retain their explicit local effects: Calendar connect/disconnect manages local credentials, `calendar status --verify` may persist a refreshed token, activity log/sync/reconcile appends evidence unless `--dry-run` is selected, and the UI's **Save exclusions** updates machine-wide exclusion rules.

Aliases exist only for `today`, `next-task`, and `standup`; setup was already reachable as the `setup-dale` skill. `start-task` and `finish-task` stay conversational: they are context-heavy, often need clarification, and always need approval turns, which a one-shot command surface encourages skipping.

### Host support matrix

DALE ships its aliases as bundled skills, which every host exposes as slash-invocable entry points. That is the forward path on all three: Claude Code and Cursor both mark plugin `commands/` legacy in favor of skills, and Codex has no command concept at all. Nothing new is declared in any manifest — the aliases ride the `skills` key DALE already ships.

| Host | Invocation | Notes |
| --- | --- | --- |
| Claude Code | `/dale:dale-today`, `/dale:dale-next-task`, `/dale:dale-standup` | Namespaced by plugin, so they cannot collide with your own commands or another plugin's |
| Cursor | `/dale-today`, `/dale-next-task`, `/dale-standup` | IDE and CLI. Requires the **Include third-party Plugins, Skills, and other configs** setting; with it off, plugin entry points do not appear in the `/` menu, and the menu can hold a stale cache until the window reloads. Cursor documents no plugin namespace and no collision rule, which is why the names carry a `dale-` prefix |
| Codex | `$dale:dale-today`, `$dale:dale-next-task`, `$dale:dale-standup` | Bundled skills load from the documented `skills` manifest key |
| Any host | `$dale <intent>` / `$setup-dale` | Always available, and the fallback whenever the above is unavailable or unfamiliar |

Setup gains no new alias: `setup-dale` has always been a bundled skill, so it is already invocable the same way (`/dale:setup-dale`, `/setup-dale`, `$setup-dale`). A second, transposed name would only be a name to get wrong.

Nothing about an alias changes what DALE does. Each dispatches into the same canonical `dale` skill that natural language reaches, so approval gating, read-only boundaries, and the destructive-command filter apply identically. Each alias is explicit-invocation only, so the model keeps routing through the canonical skill rather than through a stub: Claude Code and Cursor read that from the skill's frontmatter, and Codex from its `agents/openai.yaml` policy. Both are shipped, because each host ignores the other's mechanism.

Argument placeholders are deliberately absent from these files, because not every host interpolates them into a bundled skill. The aliases take their options from your request instead, so trailing text like `/dale-standup --format slack` reaches the workflow by being part of your message rather than by placeholder substitution. Verified on Claude Code; if a host ever swallows the trailing text, say the option in words instead.

## What happens automatically

After DALE is configured, lifecycle hooks handle the everyday local work without a separate task-management ritual after every edit or commit. While DALE is not paused, they:

- record files changed through a supported host's native editing tools in the active worktree;
- establish a session commit baseline and reconcile commits made after it when the session stops;
- compare local evidence with cached task context and surface explainable task-link, task-state, and due-date findings only when there is something actionable;
- notice when a tool call opens, readies, converts to draft, or merges a pull request, and keep the linked task's now-expected status change visible until it is approved and recorded, or explicitly declined;
- preserve task, repository, branch, worktree, tool, and session context for later recovery and reporting;
- enforce the configured primary-checkout policy.

DALE receives those file-edit events from Claude Code's Edit, Write, and MultiEdit tools; Codex's `apply_patch`; and Cursor's after-file-edit event. Changes made only through a shell command do not create a file-edit record, though later commit reconciliation and explicit workflows can still use their Git evidence. All DALE hooks, including destructive ClickUp and GitHub Issue command filtering, are bypassed while the session is paused or the active repository has `enabled: false`.

### Status changes that follow a pull request

The drift checks stay quiet for a linked task that is already in progress, because nagging healthy work on every commit is noise. A pull request moving through its lifecycle is different: it is an observed fact, and the task's status should follow it. DALE watches the tool calls that move a PR — `gh pr create`, `gh pr ready`, `gh pr ready --undo`, and `gh pr merge` in a shell, and the GitHub MCP server's create, update-draft, and merge tools — and records a **pending status transition** for the PR's branch when the task's cached status does not already reflect it:

| Pull-request event | Expected task status |
| --- | --- |
| Opened for review, or marked ready | ClickUp `review` alias |
| Opened as a draft | ClickUp `inProgress` (or `blocked`) alias |
| Converted back to a draft | ClickUp `inProgress` (or `blocked`) alias |
| Merged | `done` (every provider) |

Each ClickUp status in this table is the workflow state's mapped status — see [ClickUp status mapping](CONFIGURATION.md#clickup-status-mapping) — so a workspace that calls in progress `working` is asked to move to `working`. GitHub Issues and Markdown tasks are only open or done, so only a merge records a transition for them. Nothing is recorded for a command that may not have run (`true || gh pr merge`, a command inside an `if` or loop body) or whose failure the shell could hide (`gh pr merge | cat`, `gh pr ready || true`), `--help`, `--web`, `--dry-run`, `--auto`, a merge-queue reply, a failed command, a PR in another repository, or a PR number this checkout never saw. `gh pr merge --delete-branch` is still attributed to the branch it just deleted, and a command that starts with `cd /other/worktree && …` is attributed to that worktree's branch; when the directory a command ran in cannot be established from its text, the event is skipped rather than pinned on the session's own task.

Claude Code hears about the transition immediately after the tool call, as a regular finding you can explain, snooze, or ignore right away. On every host, the Stop hook then surfaces it as a `task.status-transition-pending` finding, even when every other drift trigger is silent, and repeats it every 30 minutes per session until it is resolved. The finding carries the exact `activity reconcile --branch …` command, which verifies the PR remotely and returns the `set-status` suggestion. The status change itself still waits for your explicit approval. A transition resolves itself once a refetch shows the expected status. If you decline the change, or the merged branch no longer exists, the agent records your decision with `mark-checked --resolve-transition <id>`, which touches nothing but that transition. `snooze`, `ignore … once`, `pause dale`, and `nudgesEnabled: false` work on these findings as on any other; a snooze also silences the immediate Claude Code notice.

Nudges identify the observed evidence, scope, reason, and supported next actions. They do not mutate a task provider. Remote task, pull-request, review, CI, and Calendar facts are collected only by the applicable explicit workflow or read-only collector.

## Before the first task

Run `$setup-dale` to select one default task provider for the repository and choose whether `start-task` should use branches or linked worktrees. It also offers optional, machine-global Google Calendar setup: agenda, availability-only, or skip. If Calendar capacity is wanted, setup collects the real reporting timezone and weekday working hours rather than guessing them. The supported task providers are ClickUp, GitHub Issues, and a repository-local Markdown task list.

Setup produces a read-only plan before it changes installation or configuration state. Review and approve that exact plan before it is applied. Calendar OAuth remains separately approved and browser-driven; it cannot be silently authorized during installation. See [Configuration](CONFIGURATION.md) for all settings.

## Choose what to work on

Ask:

```text
next-task
next-task --days 7
What should I work on next?
```

DALE builds a provisional shortlist from the configured provider's open tasks and recent activity, then separately inventories all current authored pull requests so older review or CI waits are not mistaken for ready work. It target-verifies task relationships before trusting them and inspects relevant code and tests before estimating engineering effort.

The result leads with one recommendation and compares at most three candidates using:

- impact, urgency, dependency readiness, and current in-progress work;
- provider estimates plus a separate engineering-effort range;
- estimated human-written lines changed, including tests;
- current PR, review, CI, blocker, and deadline evidence;
- likely `file:line` touchpoints and delivery risks;
- Calendar fit when complete read-only capacity evidence is available.

This workflow is read-only. It does not start the task, update its status, or reserve Calendar time.

### Use the global cockpit

The browser cockpit is in **beta**. Run `dale ui` from any accessible directory. Use the task, list, repository, and folder filters to narrow the loaded work. Open **Settings** to manage exclusions across DALE; edits take effect only when you choose **Save exclusions**. Other machine settings are preserved, and the cockpit refreshes after saving. The page is the same for equivalent machine evidence whether it starts in a repository, another repository, outside Git, or on detached HEAD. DALE discovers repositories only through recent machine activity and parked handoffs, then queries the global tracker configuration plus behaviorally distinct effective configurations for those known readable repositories. Authored pull requests and incoming review requests are account-wide and do not require a warm local ledger.

The DOM and compact-screen sequence is **Work due**, **Work in progress**, **Work next**, **Unassigned work**, **Week calendar**, then **Today calendar**. One eligible task/PR/local component appears only in its highest-precedence work group: an open due task first; otherwise configured ClickUp workflow status, reporting-window activity, open authored delivery, a still-current incoming review, or a parked handoff proves In progress; otherwise an open provider task is Next; otherwise a live dirty taskless checkout is Unassigned. GitHub Issues and Markdown do not manufacture in-progress workflow states from their status text. Completed task-only, closed/merged delivery-only, and clean inactive taskless components are omitted. Each work group returns up to 100 cards with its own explicit limitation; the first 24 are shown until **Show all** reveals the rest, and filters search every returned card. Repository chips, search, and task/list/repository/folder filters narrow both the browser view and Prepare daily without changing collection or disabling resources. Daily includes matching loaded work, listing up to 24 items per section and counting the remaining matches. Section collapse, Show all, stale disclosures, and compact density only change presentation. Saved exclusions remain the separate control for disabling a scope across DALE.

The machine-global reporting timezone controls due-day and recent-activity classification. Strict date-only due values keep their provider calendar date; due timestamps are converted to the reporting timezone. The planning timezone independently derives one Monday–Sunday Calendar request for each dashboard generation. Week summarizes all seven days, while agenda formatting and task-fit calculations use only the row matching planning `todayDate`. Availability-only access remains useful but anonymous (`Busy`), and Week and Today expose empty, partial, unconfigured, disabled, and unavailable states independently. Open a card’s evidence drawer for the bounded branch, checkout, commit, dirty-tree, session, CI, linkage, recovery, capacity, and source details; open the compact completeness control for bounded unavailable, partial, truncated, or capped source evidence.

Each completed collection is represented by a server-issued snapshot. Concurrent initial tabs may join the same in-flight collection, while reloads and later loads collect new evidence; the refresh button explicitly starts fresh work. Evidence age reflects when providers were collected, not when the browser received the response. When a collection takes longer than the browser feedback delay, a polite still-collecting notice explains that bounded provider calls can take a few minutes; it is informational only and never hides a previously rendered board. A later refresh failure leaves the prior complete board and snapshot usable, shows an inline retry, and reserves the full-page failure state for initial load.

“Prepare daily” uses Work due, Work in progress, Unassigned work, and plans entered explicitly in the drawer from the exact retained snapshot already displayed. Active UI filters apply to work items; explicit plans remain as entered. Changing filters clears the previous daily result and requires rebuilding. With no filters, the whole eligible snapshot is used. Filtered exports identify their scope, and source/collection bounds remain disclosed. Work next is excluded because provider availability is not an explicit plan. Preparation does not query task providers or Calendar again, substitute another snapshot, or post the result. If the snapshot has expired or been evicted, use the drawer's **Refresh the cockpit** control, then build again from the newly displayed snapshot. Use `dale standup` when you want the standalone repository-scoped Yesterday/Today contract instead.

## Start a task

Ask:

```text
start-task owner/repo#123
start-task DEV-123
```

DALE resolves and fetches the task, then briefs its scope, current state, assignee, dates, estimate, dependencies, comments when supported, and provider limitations.

It searches the fetched description for a PRD before asking you for one. Linked Markdown, public pages, Notion, and inline PRDs supply task-relevant requirements and non-goals. When none is found, DALE asks for the source or an explicit no-PRD decision, which it remembers for that task description. Multiple possible PRDs require selection; unavailable or incomplete sources require an accessible read, not a silent assumption that no PRD exists. The selected source and a private versioned baseline follow the task workflow into the chosen worktree. See [PRD context](../references/prds.md).

Before editing, it checks for a dirty tree, detached HEAD, and in-progress Git operations. It then creates or reuses a provider-prefixed branch or linked worktree according to `startTaskMode`:

- ClickUp: `cu-<task-key>`
- GitHub Issues: `gh-<issue-number>`
- Markdown: `todo-<stable-id>`

Bug work uses a `fix/...` branch; other work uses `feat/...`. Once the actual coding context is selected, DALE attaches the authoritative task reference and current state to that branch or worktree.

Branch tokens follow the **Conservative branch-token contract**. The cached `taskRefByBranch` link is authoritative for DALE-created branches. Without that cache, DALE can statelessly recover ClickUp only from an unambiguous 6–9 character mixed-letter-and-digit short ID or a `PREFIX-123` custom ID whose prefix cannot itself be a native short ID. GitHub (`gh-<number>`) and Markdown (`todo-<stable-id>`) tokens remain self-delimiting across other non-alphanumeric slug separators. Opaque or overlapping ClickUp keys such as `abc`, `dev_1`, `abc123-42`, or keys containing several dashes still mint as `cu-<key>`, are activity-indexed, and match literally when the key is known, but a cache-less externally created branch using one must be resolved and cached before `check-progress` can link it to a task.

For ClickUp, DALE may propose moving a configured to-do status to in-progress. It shows the provider, canonical task reference, exact operation, and complete payload, then waits for approval. GitHub Issues and Markdown have only open/done state and do not receive a fabricated in-progress status.

## Stay aligned while coding

DALE observes edits made through supported host editing tools and reconciles commits made after the session baseline. It can also collect verified tests, PR state, reviews, CI, merges, blockers, and bounded work notes. This evidence supports task-aware findings such as:

- substantial work is not linked to a valid task;
- a commit landed but the task state is stale;
- a due date is near or overdue;
- a completed task has fresh work attached to it;
- task reconciliation has been deferred too long.

Ask `check-work` at any time for actionable findings. A clean check is intentionally quiet.

DALE does not infer scope creep automatically through normal started work. Ask “Am I scope creeping?” or use `finish-task` when you want that deliberate comparison.

Each nudge carries a stable finding ID, reason, observation time, scope, concrete evidence, and only the actions supported in that context. Control it with:

```text
explain dale
snooze this for 2 hours
ignore this finding once
pause dale
resume dale
```

Snoozes are scoped to the finding, session, repository, branch, and reason, then expire automatically. Ignore suppresses only the current evidence occurrence. Pause is session-wide and bypasses every DALE hook, including edit tracking, nudges, the primary-checkout guard, and destructive-command filtering. `enabled: false` does the same for the active repository.

`pause dale` first gives the current checkout a bounded chance to record eligible commits, then publishes one session-wide pause boundary. `resume dale` records the matching end without resetting a checkout cursor or scanning repositories; each checkout or linked worktree already associated with the session applies the retained epoch on a later bounded Stop. The interval is half-open (`[pausedAt, resumedAt)`), but Git commit timestamps resolve only to whole seconds, so the complete pause and resume boundary seconds are conservatively excluded when their ordering is ambiguous. Resume waits until the first eligible whole second before reporting success, which makes a commit created after the response eligible even in a secondary checkout that has not run another edit or prompt hook.

An unresumed pause expires after 24 hours. Checkout membership and completed epochs are retained beyond the cursor and pause-expiry windows, and Stop rotates bounded checkout attempts so a large or unhealthy repository set cannot turn one invocation into an unbounded scan. Missing, malformed, or pruned lifecycle evidence skips the uncertain gap and establishes a fresh forward baseline; it never guesses paused work into the ledger. Existing activity shards remain append-only and are not retroactively rewritten or purged. Because Git supplies commit and reflog time only at one-second resolution, deliberately backdating both across a completely unobserved secondary-checkout pause is outside this guarantee.

When a finding suggests `reconcile now`, the first pass is read-only. Task linking, task creation, status changes, comments, and configuration edits remain separate approval-gated operations.

## Reconcile a pull request

On a pull-request branch, DALE can fetch the exact PR and task state, record idempotent typed activity, and produce a provider-aware suggestion:

```bash
npm run activity -- reconcile --provider github --task owner/repo#123
```

By default, this command appends the verified events it discovers to the local machine activity ledger under `~/.dale/activity/`. Add `--dry-run` to collect and preview reconciliation without that local evidence write:

```bash
npm run activity -- reconcile --provider github --task owner/repo#123 --dry-run
```

Without `--task`, reconciliation resolves the task only from one unambiguous evidence tier: the branch cache, verified GitHub closing issues, a provider-prefixed branch token, a qualified PR title/body reference, branch text, or bare PR title/body text, in that order. Thus an explicit PR reference beats an incidental short-ID-shaped word in the branch. Multiple distinct candidates in the first non-empty tier leave the PR events unlinked, produce no task-targeted suggestion, and return usable partial evidence (exit 1). Resolve the ambiguity by supplying `--task` or by linking the branch to the selected task so its cache becomes authoritative. A later resolved reconcile appends refreshed same-ID snapshots, allowing readers to prefer the repaired attribution without rewriting earlier ledger rows.

Neither form mutates GitHub, the selected task provider, or Calendar. The command may suggest a concrete status operation supported by the selected provider, but a suggestion is evidence, not permission. DALE ignores mutation suggestions backed by stale or partial evidence and never applies a valid suggestion without separate approval.

## Finish a task

Ask:

```text
finish-task
```

DALE compares task intent with delivered scope, commits, changed files, tests, PR and CI state, blockers, and date risk. When a PRD is available, it refreshes the source, surfaces changes from the saved baseline, and cites code/tests for relevant requirements as supported, missing, or unverified. An absent, inaccessible, or partial PRD cannot support a complete coverage claim. It then drafts only the task operations justified by that evidence and supported by the provider, such as:

- correcting the task description;
- adding a concise delivery or blocker comment;
- linking related work;
- creating a follow-up;
- proposing review or completion state.

ClickUp review status is suggested only for a non-draft open PR. Completion for any provider requires a confirmed merge or an explicit statement that the work is complete. DALE groups proposed mutations clearly and applies only the group the user approves, then refetches the task before caching its authoritative state.

## Park, switch, and resume tasks

Interruptions should not cost context. Ask:

```text
park this — next step is wiring the retry path
what's parked?
resume-work acme/widgets#42
switch-work cu-abc1234
```

`park-work` captures a durable local snapshot for the current worktree and branch in the machine-wide handoff store (`~/.dale/handoffs.json` — a local write, never a provider one): task reference, branch, HEAD, upstream state, dirty paths, the last tool/session that touched the work, your explicit next step, blocker, and note, and the last real test command and outcome when supplied. It never changes Git state or a task provider; one snapshot exists per worktree+branch, and parking again replaces it.

`resume-work` lists parked handoffs — or matches a task reference, falling back to recent activity for work that was never parked — and validates candidates live (bounded: beyond a fixed inspection cap the remainder is listed unvalidated with an explicit warning): the checkout and branch still exist, HEAD drift since parking, current dirty counts, in-progress Git operations, and whether the recorded session is still locally available. Missing worktrees, deleted branches, and stale sessions are explicit evidence with safe fallbacks, never silent omissions; when a worktree is gone, the recorded main repository is itself validated as the fallback.

`switch-work` composes the two: park the current checkout, then resume or start the target. It prefers a separate task worktree so the current tree's dirty state is untouched; a same-checkout branch switch on a dirty tree stops and asks you to choose a safe action — DALE never stashes, resets, or discards work on its own.

## Record work done outside the agent

Hooks only see edits made through a supported host's editing tools. Work done in an ordinary editor, by a script or formatter, or committed with no session open never becomes activity evidence — so it is missing from `today` and `standup`. Reconcile it on request:

```bash
npm run activity -- sync
npm run activity -- sync --since 168
```

`sync` reads only local Git: uncommitted changes become file-edit evidence stamped with each file's modification time, and commits **you authored or committed** become commit evidence at their committer time. Commits that merely became reachable by cloning or pulling are another person's work and are never recorded as yours, and a commit already in the ledger is left exactly as the hook recorded it — with its original branch, task and session intact. Because those timestamps are real rather than the moment you ran it, re-running an unchanged tree in the same context records nothing new. That is the common case rather than a guarantee: an event's identity also covers the branch and the cached task reference, so switching branches or linking a task between runs records the same file again as a second, honest observation. Use `--dry-run` to preview first — the ledger is append-only with no delete path. It honors `.gitignore`, the repository kill switch, and never contacts a task provider.

Its granularity is honest: it records that a file changed, not a per-save history, and it cannot tell your edit from one Git itself wrote (a stash pop, a conflicted merge, a formatter run). Everything it declines to record is counted and explained in the output — deletions (a removed file has no modification time to record truthfully; a tracked deletion is captured once you commit it, an untracked one is not recoverable), submodules and linked directories, files last modified before the window, and files whose timestamps sit in the future through clock skew.

```bash
npm run activity -- sync --dry-run
```

## Recover interrupted work

Ask:

```text
today
What am I working on?
```

Or run the read-only renderer directly:

```bash
npm run today
npm run today -- --days 7
```

The result groups recent activity and authored PRs under resolved tasks, while leaving untracked work and unmatched PRs visible. For each known location it verifies:

- primary checkout versus linked worktree;
- current and recorded branch state;
- HEAD and latest commit;
- staged, unstaged, and untracked counts;
- locally available Codex or Claude Code session evidence when recorded.

Resume guidance prefers a verified matching checkout and session. A deleted path, detached HEAD, missing branch, stale session, failed Git inspection, or partial remote read receives an explicit safe fallback. Suggested commands are output only.

## Produce a standup

Ask `standup`, optionally with a format, or run:

```bash
npm run standup -- --format plain
npm run standup -- --format markdown
npm run standup -- --format slack
npm run standup -- --format json
```

DALE uses exact Yesterday/Today buckets in the configured reporting timezone. It groups activity by task first and can add authenticated GitHub reviews, evidence-backed blockers and pull requests, and today's read-only Calendar agenda. Available evidence still renders when a transport is partial, with a visible Limitations section.

Observed edits, reviews, and Calendar events are accomplishments or context—not plans. Supply intended work explicitly with `--plans <file|->`. Use `--no-reviews` or `--no-calendar` to omit either source.

## Plan a day or week

With the optional machine-global Google Calendar connection enabled, ask:

```text
day-plan
week-plan
```

When handled through the DALE skill, these requests combine Calendar agenda and capacity with `today` or `work-status` task evidence. The agent can recommend a primary outcome and smaller work for fragmented intervals, or compare plannable capacity with provider or clearly labeled engineering estimates and report deadline feasibility as a range with assumptions.

To inspect Calendar agenda and capacity directly, run:

```bash
npm run day-plan
npm run week-plan
```

These direct CLIs collect Calendar context and render only agenda, busy intervals, focus gaps, and capacity. They do not query tasks, recommend a primary outcome, compare provider estimates, or assess deadline feasibility by themselves.

Calendar evidence is advisory and read-only. It never overrides impact, urgency, dependency readiness, or actionable in-progress work, and DALE never turns free time into an event. See [Google Calendar planning](../references/calendar.md).

## Handle work that has no task

DALE keeps untracked work visible rather than silently attaching it to the nearest task. It can inspect the current diff and commits, draft a title and description, and iterate on that draft with the user.

Task creation occurs only after DALE shows the complete provider-supported payload and receives explicit approval. After creation, the normal branch/worktree and task-cache workflow applies.

## Know what DALE will write

Reads, local analysis, and reversible branch/worktree setup do not require task-write approval. Task-provider mutations, branch-to-task links, and persistent configuration changes require explicit approval, including:

- creating or adopting a task;
- editing a title, description, assignee, date, estimate, or parent;
- changing status or completing a Markdown checkbox;
- adding a comment or related link;
- creating a follow-up;
- linking a branch to a task;
- disabling repository nudges in configuration.

Approval for one operation does not approve a later one. Before a task write, DALE shows the selected provider, canonical reference, exact operation, and complete payload. Before an agent applies a configuration change, it shows the target file, scope, and complete merge payload. In the cockpit, review the exclusion lists and choose **Save exclusions** to authorize that settings change.

While DALE hooks are active, the destructive-command filter blocks destructive ClickUp and GitHub Issue commands. Snooze, ignore, and `nudgesEnabled: false` leave that filter active; `pause dale` and repository-level `enabled: false` bypass all DALE hooks, including the filter. The task-write approval contract still applies. The Markdown adapter has no delete operation, and Calendar access has no event-mutation path.

## Quick reference

| Intent | Request or command | Writes external task state? |
| --- | --- | --- |
| Choose work | `next-task` | No |
| Start work | `start-task <ref>` | Branch/worktree setup only; any proposed provider status write needs approval |
| Check alignment | `check-work` | No |
| Explain or suppress a nudge | `explain dale`, `snooze ...`, `ignore ...` | No provider write |
| Reconcile evidence | `activity reconcile` | No; verified events are appended to the local activity ledger unless `--dry-run` is used |
| Finish work | `finish-task` | Only separately approved task operations |
| Resume work | `today` | No |
| Park work | `park-work` | No provider write; machine-wide handoff store only |
| Resume parked work | `resume-work` | No |
| Switch tasks | `switch-work` | No provider write; parks locally, then start/resume rules apply |
| Report work | `standup` | No |
| Plan capacity | `day-plan`, `week-plan` | No |
| Record bounded evidence | `activity log ...` | Local activity ledger only |

For configuration details, see [Configuration](CONFIGURATION.md). For provider capabilities and reference formats, see [Task-store providers](../references/transport.md). For implementation and trust boundaries, see [Architecture](ARCHITECTURE.md).
