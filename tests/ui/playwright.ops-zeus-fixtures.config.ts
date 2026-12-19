import { defineConfig, devices } from '@playwright/test';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

/**
 * Z16 browser fixture tier for the Zeus candidate (B).
 *
 * The candidate is served by Vite's preview server at its real `/app` base.
 * Auth and observability responses are route-intercepted fixtures owned by this
 * tier; nothing here is a live claim. Live session/login/benchmark evidence is
 * collected separately by ops-zeus-session.spec.ts and
 * ops-zeus-benchmark.spec.ts against an explicitly authorised Kernel.
 *
 * Run:
 *   OPS_ZEUS_VISUAL_OUT="$(mktemp -d)" pnpm --fail-if-no-match \
 *     --filter @opsweave/ui-tests exec playwright test \
 *     --config=playwright.ops-zeus-fixtures.config.ts
 */
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

function refuse(message: string): never {
  console.error('playwright.ops-zeus-fixtures: ' + message);
  process.exit(2);
}

const rawOut = process.env.OPS_ZEUS_VISUAL_OUT;
if (!rawOut || !rawOut.trim()) {
  refuse('OPS_ZEUS_VISUAL_OUT is required; use mktemp -d outside the repository.');
}
const out = resolve(rawOut.trim());
const fromRepo = relative(repoRoot, out);
if (fromRepo === '' || (!fromRepo.startsWith('..') && !isAbsolute(fromRepo))) {
  refuse(`OPS_ZEUS_VISUAL_OUT must be outside the repository (got ${out}).`);
}
if (out === resolve('/')) refuse('OPS_ZEUS_VISUAL_OUT must not be the filesystem root.');

const port = Number(process.env.OPS_ZEUS_VISUAL_PORT || '4174');
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: '.',
  testMatch: ['ops-zeus-fixtures.spec.ts'],
  timeout: 180_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  outputDir: resolve(out, 'artifacts'),
  use: {
    baseURL,
    headless: true,
    trace: 'retain-on-failure',
    video: 'off',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `pnpm --fail-if-no-match --filter @opsweave/ops-web-zeus exec vite preview --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: repoRoot,
    url: `${baseURL}/app/index.html`,
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
