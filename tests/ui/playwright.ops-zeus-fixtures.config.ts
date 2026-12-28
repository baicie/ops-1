import { defineConfig, devices } from '@playwright/test';
import { resolve } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { externalDirectory } from './support/zeus-targets.mjs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

/**
 * Z16 browser fixture tier for the Zeus application (B).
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
const out = externalDirectory(repoRoot, rawOut.trim());

const port = Number(process.env.OPS_ZEUS_VISUAL_PORT || '4174');
if (!Number.isInteger(port) || port < 1024 || port > 65535) refuse('Invalid fixture port');
// Optionally pin a long-lived test to an external, private snapshot so
// rebuilding the development checkout cannot mix old and new script hashes.
const pin = process.env.OPS_ZEUS_SNAPSHOT;
const snapshot = pin ? externalDirectory(repoRoot, pin) : null;
if (snapshot && !/^[/A-Za-z0-9_.-]+$/.test(snapshot)) refuse('Invalid snapshot path');
const baseURL = `http://127.0.0.1:${port}`;
// The existing Sources audit opens its own browser contexts. Pin its server
// and output here rather than inheriting a running site or tracked paths.
process.env.OPSWEAVE_URL = baseURL;
process.env.SOURCES_OUT = resolve(out, 'sources');
process.env.V3_CHANNEL = 'chromium';

export default defineConfig({
  testDir: '.',
  testMatch: ['ops-zeus-fixtures.spec.ts', 'ops-zeus-incidents.spec.ts', 'ops-zeus-extensions.spec.ts', 'cluster-observation.spec.ts', 'cluster-history-preview.spec.ts', 'sources-audit.spec.ts'],
  timeout: 180_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  outputDir: mkdtempSync(resolve(out, 'artifacts-')),
  use: {
    baseURL,
    headless: true,
    trace: 'retain-on-failure',
    video: 'off',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `pnpm --fail-if-no-match --filter @opsweave/ops-web exec vite preview --host 127.0.0.1 --port ${port} --strictPort` + (snapshot ? ' --outDir ' + snapshot : ''),
    cwd: repoRoot,
    url: `${baseURL}/app/index.html`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
