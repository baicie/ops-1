import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

/**
 * The workspace packages' real `exports` maps, used as aliases.
 *
 * A directory alias bypasses them: `@opsweave/ui/icons` then resolves to
 * `src/icons`, while the exported file is `src/Icons.tsx`. That works on a
 * case-insensitive filesystem and fails on the Linux CI runner - which is the
 * failure this replaces. The aliases are DERIVED, so a new export cannot be
 * forgotten here.
 */
function workspaceAliases() {
  const aliases = [];
  for (const [name, dir] of [
    ['@opsweave/ui', 'packages/ui'],
    ['@opsweave/platform-client', 'packages/platform-client'],
  ]) {
    const manifest = JSON.parse(readFileSync(path.join(ROOT, dir, 'package.json'), 'utf8'));
    for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
      if (typeof target !== 'string') continue;
      const specifier = subpath === '.' ? name : `${name}/${subpath.slice(2)}`;
      const pattern = specifier.includes('*') ? null : new RegExp(`^${specifier.replace(/[/.]/g, '\\$&')}$`);
      if (pattern) {
        aliases.push({ find: pattern, replacement: path.join(ROOT, dir, target) });
      }
    }
  }
  return aliases;
}

/**
 * Serves the TASK-69 panel harness. Workspace packages are resolved through the
 * real pnpm workspace, and the app's own investigation component is imported by
 * relative path, so the harness renders the shipped code rather than a copy.
 */
export default defineConfig({
  root: HERE,
  plugins: [react()],
  resolve: {
    // The workspace packages declare their subpaths in `exports` (`./icons` ->
    // `./src/Icons.tsx`). A directory alias would bypass that map and fail on a
    // case-sensitive runner, which is exactly what CI reported. These two
    // resolvers DELEGATE to the real `exports`; they exist because this config
    // is loaded from `tests/ui`, where the package self-reference is not
    // resolved by the workspace link.
    alias: workspaceAliases(),
  },
  server: { fs: { allow: [ROOT] } },
});
