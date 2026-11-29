/**
 * Is this module the program being run?
 *
 * THE DEFECT THIS REPLACES, measured 2026-11-29:
 *
 *     import.meta.url === `file://${process.argv[1]}`
 *
 * compares two strings, and `process.argv[1]` is the path as the CALLER typed it.
 * Through a symlink the two differ, the guard is false, and the module does what a
 * module does when imported: it defines its functions and exits 0. Nothing runs,
 * nothing is checked, and the exit code says success.
 *
 * Reproduced before the fix:
 *
 *     $ node tests/ci/check-l0-discovery.mjs
 *     L0 unpinned actions: 130 on mutable tags, 130 in the baseline
 *     L0 discovery: 0 problem(s)
 *     $ ln -s "$PWD/tests/ci/check-l0-discovery.mjs" /tmp/linked.mjs
 *     $ node /tmp/linked.mjs
 *     (no output)
 *     $ echo $?
 *     0
 *
 * A checker that silently becomes a no-op is worse than one that fails: a red step
 * gets read, and a green step that printed nothing gets skimmed.
 *
 * `realpathSync` on both sides resolves the entry point and the module to the same
 * physical file, so a symlinked, relative or `./`-prefixed invocation all agree.
 * The `catch` is deliberate: an unreadable path means this is not the program, and
 * returning false leaves the module importable rather than throwing at import time.
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * `metaUrl` HAS NO DEFAULT, and that is the whole point.
 *
 * The first version defaulted it to `import.meta.url` inside this module. A default
 * parameter is evaluated in the scope where the function is DEFINED, so it resolved
 * to `lib/is-entry-point.mjs` - never the caller. Every guard became "does the
 * process entry path equal THIS HELPER'S path", which is false, and every checker
 * went silently inert. Caught by running one directly and seeing no output.
 *
 * The caller must pass its own `import.meta.url`; there is no way for a helper to
 * learn it otherwise.
 */
export function isEntryPoint(metaUrl, argv1 = process.argv[1]) {
  if (!metaUrl || !argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}
