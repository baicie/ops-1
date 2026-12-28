import { defineConfig, devices } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { externalDirectory, liveTargets } from './support/zeus-targets.mjs';

/**
 * Z16 live tier for Ops Web A/B verification.
 *
 * Unlike the repository's general Playwright config this one does not fall back
 * to a localhost default. Every input is explicit and refusal is the default:
 *   - OPSWEAVE_URL: loopback may be http (the local Kernel harness); any other
 *     host MUST be https, certificates are verified (ignoreHTTPSErrors: false),
 *     and the origin must appear in OPSWEAVE_AUTHORIZED_ORIGINS.
 *   - OPSWEAVE_TEST_EMAIL + OPSWEAVE_TEST_PASSWORD: a dedicated test account.
 *   - OPSWEAVE_ZEUS_OUT: explicit output directory OUTSIDE the repository, so
 *     raw sessions, traces, screenshots and benchmark samples never land in a
 *     tracked directory.
 * Business APIs are never intercepted by the live specs; fixture-marked cases
 * live behind an explicit environment flag and are not part of this tier's
 * claims.
 *
 * Example (local Kernel harness):
 *   OPSWEAVE_URL=http://127.0.0.1:18299 \
 *   OPSWEAVE_TEST_EMAIL=admin@opsweave.local OPSWEAVE_TEST_PASSWORD=... \
 *   OPSWEAVE_ZEUS_OUT="$(mktemp -d)" \
 *   pnpm --filter @opsweave/ui-tests exec playwright test \
 *     --config=playwright.ops-live.config.ts ops-zeus-session.spec.ts
 */

function refuse(message: string): never {
  console.error('playwright.ops-live: ' + message);
  process.exit(2);
}

function required(name: string): string {
  const value = process.env[name];
  if (!value || !value.trim()) {
    refuse(`${name} is required. Live Ops Web runs need an explicit target, a dedicated test account and a temp output directory.`);
  }
  return value.trim();
}

required('OPSWEAVE_URL');
required('OPSWEAVE_TEST_EMAIL');
required('OPSWEAVE_TEST_PASSWORD');
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
let baseURL: string;
let out: string;
try {
  baseURL = liveTargets().main;
  out = externalDirectory(repoRoot, required('OPSWEAVE_ZEUS_OUT'));
} catch (error) {
  refuse((error as Error).message);
}

const testLocale = process.env.OPSWEAVE_TEST_LOCALE || 'en';
const pinnedLocale = {
  cookies: [],
  origins: [
    {
      origin: baseURL,
      localStorage: [{ name: 'opsweave-locale', value: testLocale }],
    },
  ],
};

export default defineConfig({
  testDir: '.',
  testMatch: ['ops-zeus-session.spec.ts', 'ops-zeus-benchmark.spec.ts'],
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  outputDir: mkdtempSync(resolve(out, 'pw-')),
  use: {
    baseURL,
    storageState: pinnedLocale,
    headless: true,
    // Never disabled: loopback http is not affected, and a remote test target
    // must present a valid certificate.
    ignoreHTTPSErrors: false,
    trace: 'off',
    video: 'off',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
