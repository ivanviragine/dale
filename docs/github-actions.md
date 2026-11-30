# GitHub Actions

`npm run check` is the local validation gate. The repository owner controls
whether Actions runs in repository settings.

When Actions is enabled, Linux checks run on PRs and pushes to `master`, using Node
22 and the supported Node 22.0 floor. macOS runs every Monday at 08:23 UTC,
on `v*` release tags, and through **Run workflow**. Run the manual workflow
on the intended release commit before publishing if no tag is pushed.
Platform-specific failures can therefore be detected later than PR failures.

All checks still execute the full `npm run check` command. This changes the
frequency of macOS coverage, not its test selection.
