# Releasing DALE

Prepare the next SemVer version in a PR against `master`. Keep the version in
`package.json` and all three host plugin manifests aligned. Include changes
that affect the CLI, reports, host installation, or upgrades in the notes.

Wait for the checks and merge. Create and push one annotated version tag at the
merged commit. Wait for both Linux jobs and the macOS job in the CI run for
that tag. Then dispatch the npm staging workflow on the same tag.

```bash
gh workflow run stage-npm.yml --ref vX.Y.Z
```

The workflow checks the tag, manifests, and tag CI, then packs and installs
the tarball for a CLI smoke test. It retains that exact tarball in the run.
The `npm` environment accepts version tags. Register `ivanviragine/dale`,
`stage-npm.yml`, and environment `npm` in the package’s Trusted Publisher
settings. Allow staging and leave direct publishing and dist-tag controls off.

In npm’s **Staged Packages** tab, review and approve the exact version with
2FA. Once the registry lists it, attach the tested tarball to the GitHub
release for the same tag.

```bash
npm view @ivanviragine/dale version
npm view @ivanviragine/dale@X.Y.Z dist.integrity
npx --yes --package @ivanviragine/dale@X.Y.Z dale --version
```

Replace `X.Y.Z` with the new version. Compare the registry integrity with the
release tarball, check npm’s provenance, and verify the quickstart from a
fresh Git checkout.

Check the Staged Packages tab and the public registry before retrying a
failed upload. If Trusted Publishing is unavailable and the version is
available to publish, use the same tested tarball with an interactive
`npm publish` and 2FA. If GitHub publication fails after npm approves the
version, recover the GitHub asset from the registry. For a bad release,
publish a corrected version and deprecate the affected one where appropriate.
Release tags are protected from updates and deletion.
