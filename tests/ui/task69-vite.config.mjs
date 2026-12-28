import { defineConfig } from 'vite';
import zeus from '@zeus-js/vite-plugin';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = fileURLToPath(new URL('../../', import.meta.url));
const app = fileURLToPath(new URL('../../apps/ops-web/', import.meta.url));

// Import components from their production directories, so pnpm resolves the
// workspace export maps and the compiler sees exactly one runtime.
export default defineConfig({
  root: here,
  plugins: [zeus()],
  // The dependency scanner runs before the native template compiler.
  optimizeDeps: {
    entries: ['task69-panel.html', 'task79-entity.html'],
    rolldownOptions: { transform: { jsx: 'preserve' } },
  },
  resolve: { dedupe: ['@zeus-js/zeus'] },
  css: { postcss: app },
  server: { fs: { allow: [root] }, strictPort: true },
});
