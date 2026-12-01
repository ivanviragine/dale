# Releasing DALE

Prepare the next SemVer version in a PR against `master`. Keep the version in
`package.json` and all three host plugin manifests aligned. Include changes
that affect the CLI, reports, host installation, or upgrades in the notes.

Wait for the checks and merge. From the resulting commit, run `npm run check`
and `npm pack --dry-run`. Create and push one annotated version tag pointing
to that commit. Check the tag CI run, including its macOS lane.

Pack from a clean checkout at that tag with `npm pack`. Publish that exact
tarball as `@ivanviragine/dale` using an authorized npm account, then attach it
to the matching GitHub release.

```bash
npm view @ivanviragine/dale version
npm view @ivanviragine/dale@X.Y.Z dist.integrity
npx --yes --package @ivanviragine/dale@X.Y.Z dale --version
```

Replace `X.Y.Z` with the new version. Compare the registry integrity with the
release tarball and verify the terminal quickstart from a fresh Git checkout.

If the upload fails, check whether the registry already received that
version before retrying with the same tarball. If GitHub publication fails
after npm accepts it, restore the GitHub release using the registry tarball.
For a bad release, publish a corrected version and deprecate the affected
npm version when appropriate. Release tags are protected from updates and
deletion.
