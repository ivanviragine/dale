# Contributing to DALE

Use Node.js 22+ and Git. Run the same hermetic check used in CI from a checkout.

```bash
npm run check
npm pack --dry-run
```

Try terminal changes with `node bin/dale.mjs`. Use the [testing guide](docs/TESTING.md)
for a focused test or a disposable fixture. Keep real task, calendar, and
session data out of fixtures.

Open a [GitHub issue](https://github.com/ivanviragine/dale/issues) for bugs,
questions, or feature requests. Include the DALE version, host and Node
versions, the task provider, and a small reproduction. Use the
[private security reporting route](SECURITY.md) for vulnerabilities.

The [release guide](docs/RELEASING.md) covers packing and publishing.
