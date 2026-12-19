import { defineConfig } from 'vitest/config';
import zeus from '@zeus-js/vite-plugin';

// ADR-038: one isolated candidate toolchain. Only TSX under this package is
// compiled by the Zeus plugin; the React apps keep their own Vite 7 configs and
// this build writes apps/ops-web/zeus/dist, never apps/ops-web/dist.
export default defineConfig({
  plugins: [zeus()],
  // Same origin path as the React app: the Kernel answers /app/* with one
  // static directory at a time (dev or deployed), so the basename is /app.
  base: '/app/',
  server: {
    // Local debugging only; it does not replace a Kernel deep-link check.
    proxy: {
      '/api': 'http://127.0.0.1:18181',
      '/assets': 'http://127.0.0.1:18181',
      '/internal': 'http://127.0.0.1:18181',
    },
  },
  build: { outDir: 'dist', sourcemap: false },
  test: {
    environment: 'jsdom',
    // Tests live outside src/ so the React app's `vitest run src` filter cannot
    // collect them into its own (non-Zeus) transform pipeline.
    include: ['tests/**/*.test.{ts,tsx}'],
  },
});
