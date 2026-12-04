import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

/**
 * Serves the TASK-69 panel harness. Workspace packages are resolved through the
 * real pnpm workspace, and the app's own investigation component is imported by
 * relative path, so the harness renders the shipped code rather than a copy.
 */
export default defineConfig({
  root: HERE,
  plugins: [react()],
  resolve: {
    // Ordered, regex-based aliases: a plain string alias maps the bare specifier
    // and every subpath to the same directory, which makes `@opsweave/ui/icons`
    // resolve to `packages/ui/src/icons` only if the extensionless file is found.
    // Naming the subpath explicitly is what the CI runner needs.
    alias: [
      { find: /^@opsweave\/ui\/styles$/, replacement: path.join(ROOT, 'packages/ui/src/styles.css') },
      { find: /^@opsweave\/ui\/(.*)$/, replacement: path.join(ROOT, 'packages/ui/src') + '/$1' },
      { find: /^@opsweave\/ui$/, replacement: path.join(ROOT, 'packages/ui/src') },
      { find: /^@opsweave\/platform-client\/i18n$/, replacement: path.join(ROOT, 'packages/platform-client/src/i18n/index.tsx') },
      { find: /^@opsweave\/platform-client\/(.*)$/, replacement: path.join(ROOT, 'packages/platform-client/src') + '/$1' },
      { find: /^@opsweave\/platform-client$/, replacement: path.join(ROOT, 'packages/platform-client/src') },
    ],
    extensions: ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.json', '.css'],
  },
  server: { fs: { allow: [ROOT] } },
});
