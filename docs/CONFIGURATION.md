# Configuration

Repository settings live in `<repo>/.dale.json`. Machine defaults live in `~/.dale/config.json`. Repository values win except that exclusion arrays combine additively; `tracker` and its three provider objects are merged independently so a small repository override does not erase unrelated global provider settings.

For the end-to-end user journey these settings support, see [Everyday workflows](WORKFLOWS.md).

Old `.task-work-helper.json` and `.clickup-helper.json` files are not read. This is an intentional breaking rename; migrate reviewed values into `.dale.json` rather than treating an old file as an alias.

## Excluding work from DALE

Add `exclusions` to `~/.dale/config.json` for machine-wide rules, or to a repository's `.dale.json` for additional local rules:

```json
{
  "exclusions": {
    "clickupTasks": ["86abc1234", "TEAM-123"],
    "clickupLists": ["901234567890"],
    "githubRepositories": ["owner/private-repository"],
    "localFolders": ["~/personal", "/absolute/path/to/archive"]
  }
}
```

Open **Settings** in `dale ui` to edit all four machine-wide lists without editing JSON. Enter one item per line, review the rules, and choose **Save exclusions**. **Add selected filters** copies selections with known IDs or paths into the draft. ClickUp summaries with only a list name can still be filtered in the UI (marked “name only”); enter the actual list ID to save an exclusion for those lists. Saving updates only `exclusions`, preserves other configuration and file permissions, clears temporary view filters, and refreshes the cockpit. A stale editor must reload before it can save. Repository-specific `.dale.json` rules remain additive and are managed in their files. The UI accepts up to 200 entries per list, 4096 characters per entry, and 60 KB of rules.

All four categories default to empty arrays. Exclusions apply to task reads and writes, hooks and nudges, activity recording and reports, parked/resumable work, authored PRs, incoming review requests, and the global UI. Explicit operations on an excluded resource return `EXCLUDED`; excluded collections are empty without a provider call when their entire scope is excluded. Existing activity and handoff files are preserved but filtered when read. Remove a rule to make retained evidence eligible again. Refresh an open UI after editing configuration.

Global and repository exclusion arrays are **combined**, including when the repository supplies an empty array. Repository config cannot remove a global exclusion. GitHub `owner/repository` names and ClickUp task IDs are case-insensitive; ClickUp tasks also accept `clickup:ID` and task URLs. Use ClickUp **list IDs**, not display names. GitHub repository rules cover both issues and PRs, plus local clones and linked worktrees identified by their origin or configured GitHub repository.

Folder rules include the named directory and its descendants, follow symlinks, and do not match similarly named siblings. Absolute paths and `~/` are supported. Relative global paths are anchored at the global configuration file's directory; relative repository paths are anchored at that repository's root. A folder rule applies to that location; use a GitHub repository rule to exclude every clone/worktree of the same remote repository.

When list rules are configured, task reads verify ClickUp list IDs (fetching detail for assigned-task summaries that contain only a display name). Verified list membership and native/custom task aliases are cached in `clickup-task-lists.json` beside the global configuration, with private file permissions. Offline hooks and historical readers use this cache and hide ClickUp references whose membership is still unknown. Run a task listing/read and refresh the UI to verify allowed references; provider failures never fall back to showing unverified list members. This can temporarily hide otherwise allowed work until its list is verified. The cache contains IDs only; refreshing task reads updates moved tasks' membership.

## Guided setup and health checks

The bundled `$setup-dale` skill orchestrates deterministic commands rather than constructing JSON edits or installation commands in prose:

```bash
npm run doctor -- --json
npm run setup-config -- plan --repo /path/to/repo --provider github
npm run setup-config -- plan --repo /path/to/repo --provider clickup --clickup-nudge-suppress-statuses '["in progress","in review","blocked"]'
npm run setup-config -- plan --repo /path/to/repo --provider github --calendar-mode agenda --reporting-timezone America/Sao_Paulo --planning-working-hours '{"monday":[["09:00","18:00"]]}'
npm run setup-install -- plan --operation repair
npm run setup-sandbox -- plan
```

All three planners are read-only and display the complete proposed scope. Repository planning requires a real Git worktree. Apply commands accept the unchanged plan through stdin only and require the skill to obtain explicit approval first. Configuration application verifies the plan hash, current file hash, existence, target, and mode; refuses malformed or symlinked configuration; preserves unknown keys and existing modes; and uses same-directory atomic replacement. Installation application verifies the plan and ownership ledger before delegating to the inventory-based installer. Doctor validates every documented workflow, task-ID, guard, Calendar, and planning setting; runtime hooks retain conservative availability-preserving fallbacks for malformed cloned configuration.

GitHub and ClickUp authentication stays in `gh auth login` and `cup init`; credentials must never be placed in configuration plans, conversations, or process arguments. Doctor verifies it with `cup auth --json` (falling back to plain `cup auth` for an older CLI) and `gh auth status`, reading their output only to classify the failure and never recording or printing it. A provider it could not reach — a network-denied sandbox, DNS, TLS, or proxy failure, or a probe timeout — is a `warn` saying authentication could not be verified, not a `fail` claiming the credential is invalid, and doctor exits 0 when that is the only finding. GitHub has one evidence-scoped exception: if current-session Codex posture positively says outbound networking is denied, an installed `gh` is `warn`/unverified before its credential-looking local text is interpreted; missing `gh` remains a real failure. Without that posture GitHub keeps its auth-marker-first classifier and official CLI repair, while ClickUp keeps its established JSON/fallback classifier. Only a positive rejection (401/403, `unauthorized`, `invalid token`, `revoked`, "not logged in") and an unclassifiable failure keep the ordinary `fail` that sends you back to `cup init` or `gh auth login`. When a user opts into Calendar during `$setup-dale`, `setup-config` can add non-secret machine-global defaults with `--calendar-mode agenda|availability`, optional `--calendar-profile NAME`, and `--planning-working-hours` as a validated JSON object keyed by lowercase weekday. With Calendar mode or working hours and `--reporting-timezone`, the plan writes the same timezone to `planning.timeZone`. The user then completes the separate guided OAuth connection and verification; the plan never contains client JSON paths or tokens.

### Codex sandbox network access

Codex's `workspace-write` sandbox denies outbound network access by default, so `cup` and `gh` fail inside it even when they are installed and authenticated. Doctor's `sandbox.codex-network` check names that cause from evidence alone: the process markers Codex exports (`CODEX_SANDBOX`, and `CODEX_SANDBOX_NETWORK_DISABLED` when the network is denied) and `[sandbox_workspace_write] network_access` plus `sandbox_mode` in `$CODEX_HOME/config.toml`. It spawns no `codex` subprocess and makes no network call, with or without `--offline` — `codex doctor --json` answers the same question but runs live third-party reachability probes, which a read-only, offline-capable doctor cannot use.

The check reports `pass` when no Codex sandbox is observed or when the environment and the file agree that network access is enabled, and `warn` otherwise; it is never a `fail`, so a sandboxed run does not exit 1. `not-observable` reads as "no Codex sandbox detected" and asserts nothing about network availability — Claude Code and Cursor have their own sandboxes this check cannot see, and the generic provider reachability finding stays the path for those. Positive current-session denial is authoritative for GitHub when `gh` exists, including a `conflict` where the file already says `true`: doctor reports authentication as unverified and points to this finding or running provider operations outside the sandbox rather than repeating credential-looking `gh` text. Missing `gh`, unsandboxed rejection, and ClickUp's auth-first behavior stay unchanged. Automatic guidance points at `setup-sandbox` only for positive `disabled` posture and a file the planner would actually plan; conflict, inert mode, unreadable/unscannable configuration, unknown posture, and no observed sandbox retain their restart, manual-edit, mode, review, or no-repair guidance. `setup-sandbox plan` itself is an intentional desired-state planner and may validly plan an absent or false setting without observing current denial.

`setup-sandbox` plans the one documented change, `[sandbox_workspace_write] network_access = true`, and nothing else. It accepts exactly one UTF-8 BOM at byte zero: the scanner begins after it but retains the complete original source for line/entry spans, edits, and hashes, so apply preserves the BOM and every unrelated byte. A second leading BOM or a later syntactic BOM remains subject to normal TOML rejection; a BOM in valid string/comment content is not normalized away. It refuses rather than writing when the Codex home does not exist (it never creates one), when `config.toml` is a symlink, a non-regular file, larger than 256 KiB, or not valid UTF-8 — an undecodable byte is a file Codex will not load either, and reading it as text would silently rewrite that byte as U+FFFD in a file DALE promises to leave otherwise untouched — when the file uses a TOML shape it will not edit surgically (an inline-table or top-level-dotted spelling, a `[sandbox_workspace_write.network_access]` table already claiming the key, an array-of-tables spelling, a non-boolean value, an unterminated multi-line construct), when a line it reads is one TOML itself rejects and Codex would therefore refuse to load the file (a stray token after a value or a table header, a bare value of no TOML shape, a date or time outside the ranges the grammar admits, an array or inline table whose elements are not separated the way TOML separates them, an inline table that settles the same key twice or lets one key claim a path another already holds, a key or a table settled twice anywhere in the file — a repeated `[[array]]` header, a super-table defined after its child, and a child table repeated under successive array elements are not that and still scan, since a `[[header]]` closes the element before it and each element settles its own children — a key assigned as both a value and a table in the same `[table]`, a table header running into a path an earlier key already settled or a key claiming one a header already declared, an array of tables claiming a path an earlier header already made a table — the plain spelling of that is the ordinary late super-table and still scans — an escape no TOML string defines or a raw control character none admits, inside a `"""`/`'''` block and inside a comment as much as on an ordinary line), when `sandbox_mode` is anything other than `workspace-write` — the key would be inert, and DALE never changes the sandbox mode — and when the file already says `true` while the session still reports the network denied, which is an override to resolve rather than a change to write.

The plan carries the file's physical identity, mode, `beforeSha256`, `afterSha256`, and a byte-range edit — **never the file's contents**. That is a deliberate departure from `setup-config`, whose full-JSON plans are safe only because DALE's own configuration files are credential-free by contract; `config.toml` can hold `[mcp_servers.*.env]` API keys and a plan lives in an agent transcript. Apply revalidates the recorded inputs independently of the unkeyed plan hash, takes a lock in DALE's own directory (never inside `$CODEX_HOME`), rechecks path identity, hash, and mode, rebuilds the plan deterministically, applies the edit in memory, verifies the result hash, and only then writes atomically with the existing mode preserved (0600 for a new file). Every unrelated setting and comment survives byte-for-byte. A plan with no writes goes through the same lock and rebuild: it asserts the key is already `true`, so evidence that went stale between plan and apply is refused rather than reported as `noChanges`.

The setting enables outbound network access for **every** command in the `workspace-write` sandbox, not only DALE's. A narrower scoped allowlist is documented rather than written: in Codex 0.148 the per-domain keys are undocumented and version-coupled, so configure those yourself if you want them. A session's sandbox policy is fixed when the session starts, so the change takes effect only in a **new** Codex session — verifying from inside the session that planned it reports `restart required`, which is neither success nor failure.

## Tracker selection

```json
{
  "tracker": {
    "provider": "clickup",
    "clickup": {
      "listId": null,
      "statusAliases": {
        "todo": "to do",
        "inProgress": "in progress",
        "blocked": "blocked",
        "review": "in review",
        "done": "done"
      },
      "nudgeSuppressStatuses": ["in progress", "in review", "blocked"]
    },
    "github": { "repository": null },
    "markdown": { "path": "TODO.md", "section": null }
  }
}
```

- `tracker.provider`: required default, one of `clickup`, `github`, or `markdown`. A task-store command can explicitly override it with `--provider`; no operation mirrors across providers.
- `tracker.clickup.listId`: default list for task creation. `tracker.clickup.list` is an accepted alias; `listId` wins when both are present.
- `tracker.clickup.statusAliases`: the workspace's status name(s) for each of DALE's five workflow states. See [ClickUp status mapping](#clickup-status-mapping).
- `tracker.clickup.nudgeSuppressStatuses`: optional exact ClickUp status names for which the offline progress hook suppresses work-volume reminders. Matching is case-insensitive and uses the same single-line whitespace/control normalization as cached provider statuses. An explicit array is authoritative, and an empty array suppresses nothing. When omitted, DALE derives the list from the configured `inProgress`, `review`, and `blocked` aliases. Known but unlisted statuses retain ordinary drift checks.
- `tracker.github.repository`: default `owner/repo`. If absent, a GitHub origin may supply it. `tracker.github.repo` is an accepted alias; `repository` wins when both are present.
- `tracker.markdown.path`: task-list path, constrained to the repository; the task file itself cannot be a symbolic link.
- `tracker.markdown.section`: optional heading under which new checkboxes are inserted. Surrounding whitespace is trimmed, so `" Next"` and `"Next"` name the same heading everywhere — validation, `doctor`, and creation.

Both alias spellings are read by the adapters, validated by configuration validation, and diagnosed by `doctor` from one shared reader, so a configuration the adapters serve is never reported as broken.

## ClickUp status mapping

DALE never reasons about literal ClickUp status names. It reasons about five workflow states and reads and sets each through `tracker.clickup.statusAliases`:

| State | Default status | What DALE does with it |
| --- | --- | --- |
| `todo` | `to do` | `start-task` proposes moving to in progress; real work on a task still here is flagged |
| `inProgress` | `in progress` | where `start-task` moves a task; what a draft PR, or a PR converted back to draft, means; the only state that gets the periodic started-work reconcile |
| `blocked` | `blocked` | blocker evidence in `standup`, `today`, and the cockpit; proposed after an explicit blocker is recorded |
| `review` | `in review` | what a non-draft open PR, or a PR marked ready, means |
| `done` | `done` | what a merged PR means; counts as `state: done`, closes a branch's task link, hides the task from the queue |

Map a workspace that names its statuses differently, for example:

```json
{
  "tracker": {
    "clickup": {
      "statusAliases": {
        "inProgress": "working",
        "review": ["code review", "qa"],
        "done": "shipped"
      }
    }
  }
}
```

Rules every DALE component applies identically — hooks, reconcile suggestions, pending PR transitions, nudge suppression, `set-status`, reports, and the cockpit:

- A value is one status name or an array of them. **Every** listed name counts as that state when reading a task, case-insensitively. The **first** name is what DALE sets.
- A mapped state **replaces** its default. With `"inProgress": "working"`, a task at `in progress` is not in progress; list both (`["working", "in progress"]`) while the workspace still uses both.
- An unmapped state keeps its default name. An empty value also falls back to the default.
- Keys are the state names above. The spellings people write (`in_progress`, `In Progress`, `to-do`) are read as the same state, with the exact key's names first, but doctor asks you to rename them. Any other key is only a `set-status` shortcut (`"qa": "QA check"` makes `set-status <ref> qa` send `QA check`); DALE's workflow logic ignores it.
- A status should belong to one state only; doctor warns when one is mapped to two.
- `set-status <ref> inProgress` sends the state's mapped status. So does a state's default name: `set-status <ref> "in progress"` sends `working` in the example above. A status name written exactly as the mapping writes it is sent as itself, even when its words spell another state. This is the form a reconcile suggestion proposes. So with `{ "inProgress": "in review", "review": "code review" }`, an approved `in review` suggestion writes `in review`, and `set-status <ref> review` still writes `code review`. Doctor warns when a status is spelled exactly like another state's key, or like a shortcut key, because that status then takes over the request. Anything else is sent as written.
- Machine-wide and repository mappings merge per state; the repository's wins. A repository key for a state replaces every machine-wide spelling of that state, so a repository `in_progress` overrides a global `inProgress`, and a repository `done` overrides a global `Done`. Shortcut keys merge by exact key.

Set the mapping with `$setup-dale`, which collects the workspace's real status names, confirms each state with you, and writes them through an approval-bound plan (`setup-config.mjs plan --provider clickup --clickup-status-aliases '<JSON object>'`). The plan replaces exactly the states it names (and any old misspelled key for them), keeps everything else, and refuses unknown keys or any status that would mean two states once the plan applies. That check runs against the mapping the runtime reads: the machine-global `statusAliases` merged under the repository's, plus the default name of every state neither one maps. So `inProgress: "in review"` is refused while review still has its default name `in review`, and `review: "qa"` is refused beside a global `done: "qa"`. An ambiguity the plan does not touch does not block it; doctor reports that one. `dale doctor` prints the effective mapping in its `config.clickup-status-mapping` check, marking each state as configured or default, and warns about misspelled keys, duplicate spellings, likely-typo keys, and ambiguous statuses.

ClickUp done detection also treats ClickUp's own closed/done status type, and the literal names `done`, `closed`, `complete`, and `completed`, as done, so a workspace's terminal statuses stay out of the queue even before they are mapped. Blocker evidence likewise also accepts the literal word `blocked` or `blocker`, in a status or a label.

## Workflow settings

- `enabled` (default `true`): when false, bypasses all DALE hooks for this repository, including edit tracking, drift nudges, the primary-checkout guard, and destructive-command filter. It applies from any folder in the repository and to the active branch/worktree's configuration.
- `nudgesEnabled` (default `true`): when false, bypasses only drift nudges for this repository, including pending task-status transitions recorded from pull-request tool calls. Edit tracking, the primary-checkout guard, and destructive-command filter remain active. Changing it is an approval-gated configuration edit.
- `writePolicy`: informational compatibility field. Every task-provider write always requires explicit approval; no value enables automatic writes.
- `followUpTarget`: optional ClickUp creation policy. With `same-list-as-parent`, a create payload that supplies `parent` but not `project` resolves the parent and uses its list; an explicit `project` always wins, and `tracker.clickup.listId` remains the fallback when a successfully fetched parent has no list. A failed parent lookup is surfaced and prevents creation instead of silently falling back.
- `taskIdPatterns.extra`: up to ten extra regex strings for ClickUp candidate extraction. They are safety-screened and executed with a hard timeout. Like every other setting, the value is layered: a machine-global list applies everywhere and a repository list replaces it outright.
- `nudgeMode`: `remind` (default) or `auto`. Auto forces the read-only reconciliation after a threshold but still cannot write.
- `nudgeDirtyFileThreshold`: positive file-count threshold. Defaults depend on nudge mode.
- `nudgeMinutesThreshold`: non-negative minutes for unresolved/unstarted work.
- `nudgeStartedMinutesThreshold`: periodic ClickUp in-progress reconciliation; default 240.
- `defaultBranch` / `defaultBranches`: additional integration branches that should not receive a task cache or merge-only nudge.
- `startTaskMode`: `branch` or `worktree`. If absent globally and locally, the skill asks once before setup.
- `codexWorktreeFlow`: `handoff` or `in-session`.

Nudge reason codes are stable interface values: `work.uncommitted-files`, `work.edited-files`, `work.reconcile-overdue`, `work.commit-landed`, `task.due-overdue`, `task.due-soon`, `task.status-not-started`, and `task.link-stale`. A finding ID combines repository, branch, and each reason's evidence-occurrence key; timestamps do not change an occurrence's identity.

## Google Calendar and planning

`calendar` and `planning` are machine-global settings. They are read directly from `~/.dale/config.json`; values with these names in a repository's `.dale.json` are ignored by Calendar workflows. This prevents a cloned repository from choosing an account, selecting additional calendars, or influencing OAuth permissions.

```json
{
  "calendar": {
    "enabled": true,
    "provider": "google",
    "profile": "default",
    "availabilityCalendars": ["primary"],
    "agendaCalendars": ["primary"],
    "agendaDetails": true
  },
  "planning": {
    "timeZone": "America/Sao_Paulo",
    "workingHours": {
      "monday": [["09:00", "18:00"]],
      "tuesday": [["09:00", "18:00"]],
      "wednesday": [["09:00", "18:00"]],
      "thursday": [["09:00", "18:00"]],
      "friday": [["09:00", "17:00"]]
    },
    "breaks": [
      {
        "name": "Lunch",
        "days": ["monday", "tuesday", "wednesday", "thursday", "friday"],
        "start": "12:00",
        "end": "13:00"
      }
    ],
    "meetingBuffer": { "beforeMinutes": 5, "afterMinutes": 10 },
    "minimumFocusMinutes": 60,
    "planningReserveRatio": 0.2,
    "tentativeEventsBlockTime": true,
    "allDayDefaultEventsBlockTime": false
  }
}
```

Working intervals and breaks are local to `planning.timeZone` and cannot span midnight. Invalid intervals are ignored with an explicit limitation. `minimumFocusMinutes` accepts 15–480 minutes; `planningReserveRatio` accepts 0–0.8; each meeting buffer accepts 0–120 minutes. The connection and complete setup workflow are documented in [references/calendar.md](../references/calendar.md).

## Standup output

```json
{
  "standup": {
    "format": "markdown",
    "timeZone": "America/Sao_Paulo",
    "template": {
      "sectionOrder": ["yesterday", "today", "calendar", "blockers", "pullRequests", "limitations"],
      "headings": {
        "yesterday": "Completed",
        "today": "In progress"
      },
      "optionalSections": {
        "calendar": true,
        "blockers": true,
        "pullRequests": true,
        "limitations": true
      }
    }
  }
}
```

- `standup.format`: default copy-ready format, one of `plain`, `markdown`, `slack`, or `json`. The command's `--format` option overrides it.
- `standup.timeZone`: IANA reporting timezone. It determines the exact Yesterday/Today calendar buckets and is emitted in every result. The command's `--timezone` option overrides it; otherwise the machine timezone is used.
- `standup.template.sectionOrder`: a permutation containing each fixed section ID exactly once. It changes order only; it cannot inject new section types. The six-section shape (including `calendar`) is the only accepted form.
- `standup.template.headings`: optional non-empty, single-line headings keyed by fixed section ID.
- `standup.template.optionalSections`: booleans for `calendar`, `blockers`, `pullRequests`, and `limitations`. Calendar appears only when the machine-global connection is enabled; the other enabled optional sections appear only when evidence exists. Yesterday and Today always appear, including on empty days.

The template schema has no commands, expressions, interpolation, or content-driven instructions. Unknown keys and invalid values fail closed. `standup` and its nested template objects merge across global and repository configuration, so a repository may override one heading without erasing unrelated global standup defaults.

Explicit plans are runtime input rather than configuration: `--plans <file|->` accepts a JSON array of `{ "text": "...", "taskRef": { "provider": "...", "key": "..." } }` objects. `taskRef` is optional. Plans are labeled `explicit`; observed edits are never promoted into planned work.

`standup` reads the configured Calendar agenda for the report's Today date and renders event times in `planning.timeZone`. It also uses authenticated `gh` when available to read the current user's submitted PR reviews across the exact Yesterday/Today window. Use `--no-calendar` or `--no-reviews` to omit either source explicitly. Incomplete enabled reads remain visible as limitations and make the result partial; the command never writes a Calendar event, GitHub object, or activity-ledger entry.

## Primary-checkout guard

```json
{
  "primaryCheckoutGuard": {
    "block": [".py"],
    "warnOthers": true,
    "warnReeditCount": 10,
    "warnRewarnMinutes": 30,
    "disabled": false
  }
}
```

- `block`: normalized extensions denied before an edit in the primary checkout.
- `warnOthers`: warn, without blocking, for other extensions.
- `warnReeditCount` / `warnRewarnMinutes`: debouncing controls.
- `disabled`: standing repository exception. Linked worktrees are always exempt.

Top-level nested objects other than `tracker` and `standup` follow ordinary top-level override semantics. Define the full `primaryCheckoutGuard` object when overriding it.

The retired `tracker.clickup.space` and `tracker.clickup.sprintFolder` fields are ignored. They never had runtime semantics; use the concrete `listId` creation target instead.

## Environment overrides

Tests and advanced integrations may redirect state files with:

- `DALE_GLOBAL_CONFIG`
- `DALE_ACTIVITY_DIR`
- `DALE_PAUSED_SESSIONS`
- `DALE_HANDOFFS`
- `DALE_NUDGE_STATE`
- `DALE_WRITE_WARNS`
- `DALE_GH_SEARCH_LIMIT`
- `DALE_LOCAL_GIT_TIMEOUT_MS`
- `DALE_REMOTE_TIMEOUT_MS`
- `DALE_GOOGLE_CONNECTION`
- `DALE_GOOGLE_ACCESS_TOKEN`
- `DALE_GOOGLE_ACCESS_SCOPES`
- `DALE_GOOGLE_ACCESS_MODE`
- `DALE_GOOGLE_API_BASE`
- `DALE_STATE_DIR`

`DALE_ACTIVITY_DIR` redirects the primary UTC-shard directory. Activity shards are retained indefinitely; the 30-day activity default is a bounded query lookback, not a deletion policy. Commands with an explicit window such as `activity list --since HOURS` may read older retained shards. Schema-v1 UTC shards are the only readable store as of 0.4: the pre-shard `~/.dale/activity.jsonl` file and the `DALE_ACTIVITY_LOG` override are no longer consulted (doctor warns when either is present so nothing is ignored silently). Supplying `DALE_ACTIVITY_DIR` creates an isolated shard-only view.

Local checkout inspection has a 2-second total timeout per unique repository/recorded-branch pair. `DALE_LOCAL_GIT_TIMEOUT_MS` may override it from 50ms through 30 seconds. Inspection failures remain visible evidence and never trigger a Git mutation.

These names are also intentionally breaking; old `TASK_WORK_HELPER_*` and `CLICKUP_HELPER_*` variables are ignored.
