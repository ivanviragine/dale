'use strict';

// The plain-JSON-object predicate, in one place. CommonJS on purpose (like
// porcelain.js and task-refs.js) so the fail-silent hooks can require it and
// the ESM CLIs can import it: this used to be re-declared in 18 modules, half
// of them named isRecord and half isPlainObject, which is exactly the kind of
// helper that drifts silently once one copy starts accepting arrays or class
// instances.
//
// `typeof value === 'object'` already excludes every primitive, so the null
// guard and the array guard are the only two exceptions JSON needs.
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

module.exports = { isRecord };
