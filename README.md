# DALE — Development Activity Linkage Engine

<p align="center">
  <img src="docs/assets/dale-illustration.jpeg" width="440" alt="Retro DALE machine printing a checklist above an orange GO button">
</p>

**Your coding agent tracks the work as you do it.**

Set up DALE in Codex, Claude Code, or Cursor. Its hooks automatically record supported edits, reconcile session commits, and flag work that needs your attention. DALE connects that evidence to ClickUp tasks, GitHub Issues, or Markdown checkboxes and their matching worktrees and pull requests. [What happens automatically](docs/WORKFLOWS.md#what-happens-automatically)

- **Generate a standup from real evidence.** Ask for `standup` and DALE automatically builds a copy-ready update grouped by task from recorded edits and commits, with available GitHub reviews, PRs, and blocker evidence. [Standup workflow](docs/WORKFLOWS.md#produce-a-standup)
- **Give work you already started a task.** When substantial work has no linked task, DALE can draft a ClickUp task, GitHub issue, or Markdown checkbox from the diff and commits. [Untracked work](docs/WORKFLOWS.md#handle-work-that-has-no-task)
- **Catch scope creep and draft a follow-up.** Ask “Am I scope creeping?” to compare your changes with the task and its PRD. At `finish-task`, DALE can propose a follow-up for work that deserves its own task. Tracker changes require your approval. [Scope checks](references/heuristics.md#scope-creep) · [Finish a task](docs/WORKFLOWS.md#finish-a-task)

## One task from pickup to standup

1. **Start.** Ask `start-task DEV-42`. DALE fetches the ClickUp task, looks for its PRD, and links the task to a branch or worktree according to your setup.
2. **Park.** An urgent review interrupts your retry fix. Say “Park this. My next step is to add a timeout regression test.” DALE saves that next step, the task and checkout, and which files are dirty. Your edits stay in the worktree.
3. **Resume.** Ask `resume-work DEV-42`. DALE checks that the checkout and branch still exist, then shows the saved next step and current Git state. It can verify the recorded coding session when the host exposes it locally.
4. **Review.** Ask `finish-task` to compare the delivered changes, tests, and PR evidence with the task and its PRD. DALE can also notice a supported PR action that marks the PR ready and flag that the linked ClickUp task should move to review. It verifies the PR before proposing the status change. [PR lifecycle](docs/WORKFLOWS.md#status-changes-that-follow-a-pull-request)
5. **Report.** Ask `standup --format slack` and tell DALE what you plan to do today. The report labels your plan separately from the activity it observed.

A plain-text standup excerpt from that task might look like this.

```text
Today
- [observed] Add retry handling (clickup:DEV-42)
  - widgets / feat/cu-DEV-42-add-retry-handling — 2 files
- [planned, explicitly supplied] Verify retry behavior in staging after review
```

Ask “What should I work on next?” when you need to choose among open tasks. The agent weighs urgency, dependencies, engineering effort, and current PR and CI evidence. With Google Calendar connected, it can also consider available focus time. [Everyday workflows](docs/WORKFLOWS.md)

## Install

Requires Node.js 22 or newer and Git. Choose a durable location for the checkout if you plan to install the agent integration.

```bash
git clone https://github.com/ivanviragine/dale.git
DALE_SOURCE="$PWD/dale"
```

For a pinned checkout, choose a release tag and pass it to `git clone --branch`. [GitHub Releases](https://github.com/ivanviragine/dale/releases)

### Try a report from source

Run these commands from the Git repository that holds your tasks.

```bash
node "$DALE_SOURCE/bin/dale.mjs" today --no-calendar
node "$DALE_SOURCE/bin/dale.mjs" standup --format markdown --no-calendar
```

These commands use the repository you run them from. To try with local tasks, put an open checkbox such as `- [ ] Add retry handling` in `TODO.md` and set `{"tracker":{"provider":"markdown"}}` in that repository’s `.dale.json`. Markdown needs no provider CLI. If GitHub or another evidence source is unavailable, reports still show available evidence and list the limitation. [Repository configuration](docs/CONFIGURATION.md#tracker-selection)

### Install the CLI from npm

```bash
npm install --global @ivanviragine/dale
dale --version
```

The npm package provides the terminal command. Use the marketplace or durable-checkout setup below for agent skills and hooks. [npm package](https://www.npmjs.com/package/@ivanviragine/dale) · [Terminal commands](docs/WORKFLOWS.md#ways-to-invoke-dale)

### Set up your coding agent

1. Install DALE through a supported marketplace and start a fresh agent session, or point your agent to `skills/setup-dale/SKILL.md` in the durable checkout.
2. Invoke `$setup-dale` or ask your agent to follow that skill. It checks your setup and presents plans for approval before installing or configuring DALE. It also offers optional Google Calendar setup.
3. Choose one task provider for the repository and whether to start tasks in a branch or a linked worktree.

Coding agents should read the complete setup skill before proposing installation or configuration changes. It defines the plan, approval, apply, and verification steps. [Setup skill](skills/setup-dale/SKILL.md)

GitHub Issues requires an authenticated `gh`. ClickUp requires `@krodak/clickup-cli` and `cup init`. Run `node "$DALE_SOURCE/bin/dale.mjs" doctor --offline` to check local prerequisites and configuration. [Provider setup](references/transport.md) · [Health checks and troubleshooting](docs/CONFIGURATION.md#guided-setup-and-health-checks) · [Host commands](docs/WORKFLOWS.md#host-support-matrix)

## Open the global work cockpit

The browser cockpit is in **beta**. It brings due tasks, active work, incoming reviews, and available tasks into one local view. Open a card to see its task, PR, and checkout evidence. **Prepare daily** builds a copyable update from the view you have open and any plans you enter. [Cockpit workflow](docs/WORKFLOWS.md#use-the-global-cockpit)

```bash
node "$DALE_SOURCE/bin/dale.mjs" ui
```

Open the local URL printed in the terminal. You can launch the cockpit from any directory. It discovers repositories through recent DALE activity and parked handoffs. With GitHub access, it can also show your authored PRs and incoming review requests across repositories. [Cockpit architecture](docs/ARCHITECTURE.md#state)

## What DALE records and changes

- Use `activity sync --dry-run` to preview backfilling work outside the agent. Historical commits keep their original timestamps and need persisted evidence for branch or task attribution. [Activity sync](docs/WORKFLOWS.md#record-work-done-outside-the-agent)
- Set `nudgeMode` to `auto` to have DALE run a progress check when a hook flags actionable work. The default `remind` mode surfaces the finding for you to decide whether to check. [Workflow settings](docs/CONFIGURATION.md#workflow-settings)
- Task edits, including Markdown checkbox changes, require explicit approval. The agent shows the target and proposed operation before applying it. [Write boundaries](docs/WORKFLOWS.md#know-what-dale-will-write)
- Optional Google Calendar access is read-only. Agenda mode shows event details, and availability-only mode shows anonymous busy blocks. The agent uses focus capacity to advise on a plan. The terminal `day-plan` and `week-plan` commands show Calendar capacity. [Calendar planning](references/calendar.md)
- Shared exclusion rules keep selected tasks, ClickUp lists, GitHub repositories, and local folders out of DALE’s workflows and reports. [Exclusions](docs/CONFIGURATION.md#excluding-work-from-dale)

## Documentation

- [Everyday workflows](docs/WORKFLOWS.md) for starting, switching, finishing, reviewing, and planning work.
- [Configuration](docs/CONFIGURATION.md) for provider settings, exclusions, reporting timezones, and troubleshooting.
- [PRD context](references/prds.md) for requirements sources and task baselines.
- [Architecture](docs/ARCHITECTURE.md) for evidence collection, state, hooks, and packaging.
- [Testing](docs/TESTING.md) for validation and focused test commands.

## Migration from former names

For a pre-release `task-work-helper` or `clickup-work-helper` installation, use the original pre-release checkout tagged `legacy-installer-final` to uninstall it before installing DALE. Contact the maintainer for migration help if you no longer have that checkout. Review old configuration before migrating values into `.dale.json`. Existing stable Markdown task markers remain readable.

## Development

```bash
npm run check
```

## License

DALE is available under the [MIT License](LICENSE).
