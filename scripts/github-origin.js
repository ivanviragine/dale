'use strict';

// The single home for GitHub repository identity of a local checkout: the
// origin-URL -> owner/repo parser, plus the config-aware
// githubRepositoryForLocalRepo (which pulls in project-config, so this is
// no longer a dependency-free leaf). Five copies of the URL parse used to
// drift (two preserved case, three lowercased, one used a different
// character class); GitHub repository identity is case-insensitive, so every
// producer lowercases here; consumers of THIS resolver never need a
// defensive .toLowerCase(), though strings from other transports (e.g. gh
// output) still do. CommonJS so both the hooks and the ESM CLIs share it.

const { tryProbeGit } = require('./git-probe.js');
const { loadProjectConfig } = require('./project-config.js');
const { githubRepositoryConfig } = require('./tracker-config.js');

function parseGithubOriginUrl(remoteUrl) {
  const trimmed = String(remoteUrl || '').trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.search || url.hash) return null;
      const host = url.hostname.toLowerCase().replace(/\.+$/, '');
      if (host !== 'github.com' && !host.endsWith('.github.com')) return null;
      const match = url.pathname.match(/^\/([^#/\s]+\/[^#/\s]+)$/);
      return match ? match[1].toLowerCase() : null;
    } catch {
      return null;
    }
  }
  // Anchor the host so e.g. notgithub.com never parses as GitHub; '.', '@',
  // '/', and ':' cover subdomain, ssh-user, path, and scp-style prefixes.
  const match = trimmed.match(/(?:^|[/@.:])github\.com[/:]([^#/\s]+\/[^#/\s]+)$/i);
  return match ? match[1].toLowerCase() : null;
}

// The origin probe runs under the shared bounded, GIT_*-sanitized contract.
// It used to be a 5-second execFileSync under the caller's ambient
// environment, which is why activity-sync carried its own sanitized copy of
// this resolver; that copy is gone. `env` is injectable so a caller with an
// already-derived environment can pass it rather than re-deriving one.
function githubRepositoryFromOrigin(cwd, { timeoutMs, env } = {}) {
  return parseGithubOriginUrl(tryProbeGit(['remote', 'get-url', 'origin'], { cwd, timeoutMs, env }));
}

// The config-declared repository, for callers that already hold a loaded
// config (a fork/mirror may intentionally track a different upstream, so this
// always wins over the origin remote).
function githubRepositoryFromConfig(config) {
  return githubRepositoryConfig(config?.tracker?.github);
}

// Config-declared repository first, then the origin remote via the resolver
// above. Callers that already loaded the config compose the two halves
// themselves rather than paying for a second load.
function githubRepositoryForLocalRepo(repo) {
  return githubRepositoryFromConfig(loadProjectConfig(repo)) ?? githubRepositoryFromOrigin(repo);
}

module.exports = {
  parseGithubOriginUrl,
  githubRepositoryFromConfig,
  githubRepositoryFromOrigin,
  githubRepositoryForLocalRepo,
};
