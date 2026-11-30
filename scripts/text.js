'use strict';

// Text that reaches a terminal, Markdown document, JSON rendering, or a
// persisted provider cache must be one printable line. The CommonJS owner
// lets hooks and configuration normalization share the exact same boundary;
// text.mjs re-exports it for the ESM callers.
const ANSI_CSI = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g;

function oneLine(value) {
  return String(value ?? '')
    .replace(ANSI_CSI, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function compact(value, max = 500, { ellipsis = false } = {}) {
  const text = oneLine(value);
  if (text.length <= max) return text;
  return ellipsis && max > 0 ? `${text.slice(0, max - 1)}…` : text.slice(0, Math.max(0, max));
}

module.exports = { compact, oneLine };
