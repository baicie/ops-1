import { defineConfig } from 'vite';
import { previewOrigin } from './support/preview.mjs';
import react from '@vitejs/plugin-react';

/**
 * The measurement harness for a B3/B4 review run: the LOCAL source tree served against the
 * STAGING kernel.
 *
 * Why this exists: the defects under review are per-row and per-page, so they need rows. A fresh
 * checkout's kernel holds 1 job / 1 node / 2 plugins; staging holds the 14 / 1 / 4 the review
 * measured. Serving the local source through a proxy to staging measures the code in this
 * checkout against the data that produced the finding - no fixture, no invented payload.
 *
 * Set OPSWEAVE_PROXY_TARGET explicitly to the approved staging origin or a local kernel.
 * The proxy never selects a remote host on its own.
 *
 *   OPSWEAVE_PROXY_TARGET=http://127.0.0.1:18199 pnpm --filter @opsweave/platform-console exec vite \
 *     --port 5199 --config ../../tests/ui/vite.staging.config.mjs
 *
 * Not part of the product build: this file only re-points the dev proxy of vite.config.ts.
 */
const target = previewOrigin('OPSWEAVE_PROXY_TARGET');

export default defineConfig({
  plugins: [react()],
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
