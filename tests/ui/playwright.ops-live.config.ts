import { defineConfig, devices } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLoopback, previewOrigin } from './support/preview.mjs';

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

const rawUrl = required('OPSWEAVE_URL');
let baseURL: string;
try {
  baseURL = previewOrigin('OPSWEAVE_URL', rawUrl);
} catch (error) {
  refuse((error as Error).message);
}
const origin = new URL(baseURL);
const loopback = isLoopback(origin);
if (!loopback) {
  // previewOrigin already refuses http; this makes the TLS rule explicit here too.
  if (origin.protocol !== 'https:') refuse('non-loopback OPSWEAVE_URL must be https');
  const authorized = (process.env.OPSWEAVE_AUTHORIZED_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => {
      try { return new URL(value).origin; } catch { return null; }
    })
    .filter((value): value is string => value !== null);
  if (!authorized.includes(origin.origin)) {
    refuse(`target origin ${origin.origin} is not explicitly authorised; set OPSWEAVE_AUTHORIZED_ORIGINS to the approved test origin(s).`);
  }
}

required('OPSWEAVE_TEST_EMAIL');
required('OPSWEAVE_TEST_PASSWORD');
const out = resolve(required('OPSWEAVE_ZEUS_OUT'));
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const fromRepo = relative(repoRoot, out);
if (fromRepo === '' || (!fromRepo.startsWith('..') && !isAbsolute(fromRepo))) {
  refuse(`OPSWEAVE_ZEUS_OUT must be an explicit temp directory OUTSIDE the repository (got ${out}).`);
}
if (out === resolve('/')) refuse('OPSWEAVE_ZEUS_OUT must not be the filesystem root');
mkdirSync(out, { recursive: true });

const testLocale = process.env.OPSWEAVE_TEST_LOCALE || 'en';
const pinnedLocale = {
  cookies: [],
  origins: [
    {
      origin: origin.origin,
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
  outputDir: out,
  use: {
    baseURL,
    storageState: pinnedLocale,
    headless: true,
    // Never disabled: loopback http is not affected, and a remote test target
    // must present a valid certificate.
    ignoreHTTPSErrors: false,
    trace: 'retain-on-failure',
    video: 'off',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
