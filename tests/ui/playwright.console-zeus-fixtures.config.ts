import { defineConfig, devices } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { externalDirectory } from './support/zeus-targets.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const out = externalDirectory(root, process.env.OPS_ZEUS_VISUAL_OUT ?? '');
const port = 48162;
const baseURL = 'http://127.0.0.1:' + port;
export default defineConfig({
  testDir: '.', testMatch: ['console-zeus-nodes.spec.ts', 'console-zeus-management.spec.ts', 'console-zeus-studio.spec.ts', 'console-zeus-plugins.spec.ts'],
  outputDir: mkdtempSync(resolve(out, 'console-results-')),
  timeout: 90_000, expect: { timeout: 10_000 },
  workers: 1, reporter: 'list',
  use: { baseURL, trace: 'off', video: 'off', serviceWorkers: 'block' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'pnpm --fail-if-no-match --filter @opsweave/platform-console exec vite preview --host 127.0.0.1 --strictPort --port ' + port,
    url: baseURL + '/admin/index.html', cwd: root, reuseExistingServer: false, timeout: 60_000,
  },
});
