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
    alias: {
      '@opsweave/ui/styles': path.join(ROOT, 'packages/ui/src/styles.css'),
      '@opsweave/ui': path.join(ROOT, 'packages/ui/src'),
      '@opsweave/platform-client/i18n': path.join(ROOT, 'packages/platform-client/src/i18n/index.tsx'),
      '@opsweave/platform-client': path.join(ROOT, 'packages/platform-client/src'),
    },
  },
  server: { fs: { allow: [ROOT] } },
});
