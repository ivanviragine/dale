# Task-store providers

The skill owns a normalized facade in `scripts/task-store.mjs`. Workflows call it; adapters alone call provider CLIs or edit Markdown. There is one selected provider per repository and no mirroring.

## Shared task shape

Every task has:

- `ref: { provider, key }`
- `title`, `description`, raw `status`, and binary `state` (`open` or `done`)
- optional `assignee`, `dueDate`, `estimateMs`, `url`, `parentRef`, and `labels`
- `capabilities`, declaring which operations/fields the provider supports

Always inspect `capabilities` before offering an operation.
The boolean field flags describe what the provider can represent across its
read/create APIs. `createFields` and `editFields` are the exact payload fields
accepted by those mutations; a field can therefore be readable or creatable
without being editable. Payload values are validated before an adapter runs:
titles, project/parent/section references, assignees, and labels use their
documented string shapes; descriptions accept string or `null`; ClickUp due
dates accept a non-negative epoch, a non-empty date string, or `null`.

For remote adapters, an edit payload with `description: null` clears the description rather than writing the text `"null"`.

## ClickUp

Configuration:

```json
{
  "tracker": {
    "provider": "clickup",
    "clickup": {
      "listId": "...",
      "statusAliases": {
        "todo": "to do",
        "inProgress": "in progress",
        "blocked": "blocked",
        "review": "in review",
        "done": "done"
      }
    }
  }
}
```

Install and authenticate `cup` manually:

```bash
npm install -g @krodak/clickup-cli
cup init --token <pk_...> --team <teamId>
cup auth
```

Canonical refs are ClickUp task IDs. Full ClickUp task URLs are accepted. A resolved key must start with a letter or digit and contain only letters, digits, `_`, and `-` — native IDs (`86a1b2c3d`) and custom IDs (`ABC-123`) both qualify. Custom IDs are valid lookup inputs, but a successful read returns the provider task ID in `ref`; workflows use that fetched identity for downstream event linkage and mutations. Anything else, in either the bare, `clickup:`-prefixed, or URL form, is rejected with `INVALID_REF` before any `cup` command runs, so a reference extracted from untrusted text can never reach `cup` as an option. This adapter supports rich statuses, assignees, dates, estimates, parents, comments, and links. Creation needs `tracker.clickup.listId` unless the payload supplies `project`. When `followUpTarget` is `same-list-as-parent`, a payload with `parent` and no explicit `project` uses the fetched parent's list before falling back to `listId` only when the fetched parent has no list. A parent lookup failure is surfaced and prevents creation. It defaults to `--assignee me`; a non-empty `assignee` payload overrides the default and `null` omits assignment.

ClickUp `edit` also accepts `estimateMs`: a positive whole number of minutes expressed in milliseconds (up to 1000 hours), sent as `cup update --time-estimate <duration>` (for example `1h30m`); `null` clears it. Zero is rejected because `cup` reads `0` as "clear". Because `cup update --json` reports only the task id and name, every ClickUp edit reads the task back with `cup task <id> --json` and returns that full task. Like every edit, it runs only after the user approves the exact payload.

Read-only extras on ClickUp tasks: `project` (the list id, when `cup` returns the list object) and `listName` (the list's name — `cup assigned --json` reports only the name, `cup task --json` the full list). List names are not unique across spaces, so the cockpit's list chips can merge same-named lists.

## GitHub Issues

Configuration:

```json
{
  "tracker": {
    "provider": "github",
    "github": { "repository": "owner/repo" }
  }
}
```

Install `gh` and complete `gh auth login`. When `repository` is omitted, the adapter infers it from a GitHub `origin` remote. Canonical refs are `owner/repo#123`; full issue URLs and `#123`/`123` with a configured repository are accepted.

GitHub Issues supports binary open/done state, assignees, labels, parents, comments, and related links represented by a comment. Creation defaults to `--assignee @me`; a non-empty `assignee` payload overrides the default and `null` omits assignment. It does not expose the ClickUp-style workflow, due-date, or estimate capabilities used here.

## Markdown TODO files

Configuration:

```json
{
  "tracker": {
    "provider": "markdown",
    "markdown": { "path": "TODO.md", "section": "Current" }
  }
}
```

No external CLI is required. The path must stay inside the repository, and the task file itself cannot be a symbolic link. Canonical refs are `TODO.md#<32-hex-id>`. The adapter reads ordinary GFM task-list lines outside fenced code blocks and preserves unrelated content, line endings, and file mode.

New tasks include a hidden marker:

```markdown
- [ ] Example task <!-- dale:id=0123456789abcdef0123456789abcdef -->
```

An existing unmarked checkbox is returned as `<path>#line-N` with `stable: false`. It must be adopted before editing or completing; adoption is itself an approval-gated file write. `list` returns only open tasks, while direct `get` calls can still resolve completed tasks. Markdown supports create, edit, and binary open/done state, but not comments, links, parents, assignees, dates, or estimates.

Writes hold an adjacent cross-process lock across the stale-hash check and same-directory atomic replacement. They reject stale content, duplicate IDs, task-file symlinks, and paths outside the repository. Section-targeted creation uses headings recognized outside fenced code and validates the planned task before replacement.

## Errors

The facade returns structured codes such as `PROVIDER_REQUIRED`, `TRANSPORT_ERROR`, `TRANSPORT_TIMEOUT`, `INVALID_REF`, `INVALID_SHAPE`, `UNSUPPORTED_CAPABILITY`, `UNSUPPORTED_STATUS`, `UNSTABLE_TASK`, `DUPLICATE_ID`, `STALE_WRITE`, `LOCK_TIMEOUT`, and `INVALID_PATH`. Remote `cup`/`gh` commands have a 60-second default timeout; `DALE_REMOTE_TIMEOUT_MS` may override it from 10ms through 10 minutes. Surface the error; do not silently switch provider or transport.

### Unreachable host versus rejected credential

A `TRANSPORT_ERROR` whose message carries a network marker — Node's for `cup` (`fetch failed`, `ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `socket hang up`, `timed out`, a TLS/proxy failure) or Go's for `gh` (`no such host`, `connection refused`, `i/o timeout`, `certificate signed by unknown authority`, "check your internet connection") — also carries a `repair` field: the provider CLI could not reach its service. Relay that, not a re-authentication suggestion — the common cause is a sandbox with networking disabled, and the fix is to enable network access or run provider operations outside the sandbox. The request never reached the service, so the stored credential was never checked — it is neither confirmed good nor implicated.

`doctor` applies the same rule to its own probes. `provider.clickup.auth` and `provider.github.auth` report:

- `pass` — authentication verified.
- `fail` — the CLI is not installed, or the provider positively rejected the credential (401/403, `unauthorized`, `invalid token`, `revoked`, "not logged in"). Repair advice names `cup init` / `gh auth login`.
- `warn` — the provider could not be reached, so authentication could not be verified. Doctor exits 0 when this is the only finding. Repair advice names network access only; it never suggests re-authenticating.

Auth markers are tested before network markers, so text matching both stays a `fail`, and an unclassifiable failure also stays a `fail`. GitHub's sole evidence-scoped exception happens later, at doctor's decision point: when current-session Codex evidence positively denies outbound networking and `gh` exists, doctor reports the result as unverified before consuming credential-looking `gh` text. Missing `gh` remains a `fail`; without positive denial GitHub keeps the normal auth-first rule, and ClickUp's JSON/fallback classifier is unchanged. Doctor reads `cup`/`gh` output only to pick between fixed messages and never records or prints it — run `cup auth --json` or `gh auth status` yourself to see the underlying error.

### Naming the sandbox instead of guessing at it

`unreachable` says the request never arrived; it does not say why. For Codex specifically, doctor's `sandbox.codex-network` check answers that from evidence — the process markers Codex exports and `[sandbox_workspace_write] network_access` / `sandbox_mode` in `$CODEX_HOME/config.toml`, with no `codex` subprocess and no network call, `--offline` included. It reports:

- `pass` — no Codex sandbox was detected, or the environment and the file agree that network access is enabled. A "no sandbox detected" pass asserts **nothing** about network availability; other hosts have sandboxes this check cannot see.
- `warn` — network access is denied, the configured `sandbox_mode` makes the setting inert, the file already enables it while the session still reports it denied (a restart or an override), or the posture could not be determined. Never `fail`, so a sandboxed run still exits 0.

When current-session Codex posture positively denies outbound networking — `disabled`, or `conflict` when the file says `true` but the active session remains denied — an installed GitHub CLI is unverified before free-text credential classification and its repair points to `sandbox.codex-network` or provider operations outside the sandbox. Missing `gh`, unsandboxed GitHub rejection, and ClickUp's existing auth-first classification and repair behavior retain their normal rules. Doctor automatically recommends `setup-sandbox` only for positive `disabled` posture with a configurable file; the direct planner remains an intentional desired-state command and may plan an absent or false setting without observed denial. See [Configuration](../docs/CONFIGURATION.md#codex-sandbox-network-access) for the approval-gated change and its other non-widening posture repairs.
