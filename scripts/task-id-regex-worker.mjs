#!/usr/bin/env node

// Disposable execution boundary for repository-configured task-ID regexes.
// The parent process enforces the wall-clock timeout and kills this process if
// V8 gets trapped in excessive backtracking.

const MAX_MATCHES_PER_TEXT = 100;

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  try {
    const payload = JSON.parse(input);
    const regex = new RegExp(payload.source, 'gi');
    const output = (Array.isArray(payload.texts) ? payload.texts : []).map((text) => {
      const matches = [];
      regex.lastIndex = 0;
      let match;
      while (matches.length < MAX_MATCHES_PER_TEXT && (match = regex.exec(String(text || ''))) !== null) {
        matches.push(match[1] || match[0]);
        // RegExp#exec does not advance after a zero-length match.
        if (match[0] === '') regex.lastIndex++;
      }
      return matches;
    });
    process.stdout.write(JSON.stringify(output));
  } catch (error) {
    process.stderr.write(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
});
