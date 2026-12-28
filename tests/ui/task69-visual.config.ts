import { defineConfig, devices } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

/** Prefer an already-installed Chromium when the browser cache has one, so the
 *  screenshot harness does not require a network download on an offline host. */
function installedChromium(): string | undefined {
  const cache = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  if (!fs.existsSync(cache)) return undefined;
  for (const entry of fs.readdirSync(cache).sort().reverse()) {
    if (!entry.startsWith('chromium_headless_shell-')) continue;
    const candidate = path.join(
      cache,
      entry,
      'chrome-headless-shell-mac-arm64',
      'chrome-headless-shell',
    );
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** TASK-69 harness runner: one spec, Vite serving tests/ui, bundled Chromium. */
export default defineConfig({
  testDir: HERE,
  testMatch: 'task69-panel.spec.ts',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:5199',
    headless: true,
    trace: 'retain-on-failure',
    storageState: { cookies: [], origins: [] },
  },
  webServer: {
    cwd: path.join(ROOT, 'apps', 'ops-web'),
    command: `node "${ROOT}/node_modules/vite/bin/vite.js" --config "${HERE}/task69-vite.config.mjs" --host 127.0.0.1 --port 5199`,
    url: 'http://127.0.0.1:5199/task69-panel.html',
    reuseExistingServer: false,
    timeout: 60_000,
  },
  projects: [{
    name: 'chromium',
    use: { ...devices['Desktop Chrome'], ...(installedChromium() ? { launchOptions: { executablePath: installedChromium() } } : {}) },
  }],
});
