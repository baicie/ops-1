import { defineConfig } from 'vitest/config';
import zeus from '@zeus-js/vite-plugin';

export default defineConfig({
  plugins: [zeus()],
  base: '/app/',
  server: {
    // Local debugging only; it does not replace a Kernel deep-link check.
    proxy: {
      '/api': 'http://127.0.0.1:18181',
      '/assets': 'http://127.0.0.1:18181',
      '/internal': 'http://127.0.0.1:18181',
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rolldownOptions: {
      output: {
        // Keep both catalogs and the router available before the first render.
        // Each app preloads its own hashed files without a shared runtime URL.
        codeSplitting: {
          groups: [
            { name: 'catalogs', test: /\/platform-client\/src\/i18n\/catalogs\/(en|zh-CN)\.json$/ },
            { name: 'zeus-core', test: /\/node_modules\/@zeus-js\/(?:zeus|router)\// },
          ],
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts', 'zeus/tests/**/*.test.{ts,tsx}'],
  },
});
