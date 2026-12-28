import { defineConfig } from 'vite';
import { previewOrigin } from './support/preview.mjs';
import zeus from '@zeus-js/vite-plugin';

/**
 * Run the native console locally against an explicitly selected preview Kernel.
 * The proxy has no default destination.
 *
 *   OPSWEAVE_PROXY_TARGET=http://127.0.0.1:18199 pnpm --fail-if-no-match --filter @opsweave/platform-console exec vite \
 *     --port 5199 --config ../../tests/ui/vite.staging.config.mjs
 */
const target = previewOrigin('OPSWEAVE_PROXY_TARGET');

export default defineConfig({
  plugins: [zeus()],
  // The dependency scanner runs before the native template compiler.
  optimizeDeps: {
    rolldownOptions: { transform: { jsx: 'preserve' } },
  },
  base: '/admin/',
  server: {
    host: '127.0.0.1',
    port: 5174,
    proxy: {
      '/api': { target, changeOrigin: false },
      '/assets': { target, changeOrigin: false },
      '/internal': { target, changeOrigin: false },
    },
  },
});
