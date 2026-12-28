import { defineConfig, devices } from '@playwright/test';
import { join } from 'node:path';
import { checkPreview, isLoopback, previewOrigin } from './support/preview.mjs';
import { outputDir } from './support/cluster-screen';

if (process.env.OPSWEAVE_CLUSTER_REAL !== '1') throw new Error('Real observation requires OPSWEAVE_CLUSTER_REAL=1');
const baseURL = checkPreview(process.env, 'OPSWEAVE_TEST');
if (!isLoopback(new URL(baseURL))) {
  const allowed = (process.env.OPSWEAVE_AUTHORIZED_ORIGINS || '').split(',').filter(Boolean)
    .map(value => previewOrigin('OPSWEAVE_AUTHORIZED_ORIGINS', value.trim()));
  if (!allowed.includes(baseURL)) throw new Error('Unapproved pilot origin');
}
for (const key of ['OPS_CLUSTER_WORKSPACE_ID', 'OPS_CLUSTER_ID']) {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(process.env[key] || '')) {
    throw new Error(key + ' must identify the approved pilot scope');
  }
}
if (!['first-results', 'measured', 'http-failure', 'gap', 'recovered', 'revoked'].includes(process.env.OPS_CLUSTER_PHASE || 'measured')) {
  throw new Error('Unknown OPS_CLUSTER_PHASE');
}

export default defineConfig({
  testDir: '.',
  testMatch: 'cluster-observation-real.spec.ts',
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 12_000 },
  preserveOutput: 'never',
  outputDir: join(outputDir('live'), 'runner'),
  reporter: [['dot']],
  use: {
    baseURL, headless: true, ignoreHTTPSErrors: false, serviceWorkers: 'block',
    screenshot: 'off', video: 'off', trace: 'off',
  },
  projects: [{ name: 'cluster-live', use: { ...devices['Desktop Chrome'] } }],
});
