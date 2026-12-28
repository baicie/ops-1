import { test, expect, type Page } from '@playwright/test';
import { dirname, join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { capture, checkScreen, prepare, root, screens } from './support/cluster-screen';
import { loadRegistration, matchFrame, visibleRows } from './support/cluster-first-results.mjs';

test.skip(process.env.OPSWEAVE_CLUSTER_REAL !== '1', 'NOT_RUN without an approved pilot and cluster-real.config.ts');

async function authenticate(page: Page, origin: string) {
  // Never follow a login redirect or print an error body, cookie or access token.
  const login = await page.request.post(origin + '/api/v1/auth/login', {
    data: { email: process.env.OPSWEAVE_TEST_EMAIL, password: process.env.OPSWEAVE_TEST_PASSWORD },
    maxRedirects: 0, timeout: 10_000,
  }).catch(() => null);
  if (!login || login.status() !== 200) throw new Error('Pilot login failed');
  await login.dispose();
}

test('approved three-service pilot with real reads', async ({ context, baseURL }, info) => {
  if (!baseURL || info.project.name !== 'cluster-live') throw new Error('Use cluster-real.config.ts');
  const directory = dirname(info.project.outputDir);
  const workspace = process.env.OPS_CLUSTER_WORKSPACE_ID!;
  const cluster = process.env.OPS_CLUSTER_ID!;
  const phase = process.env.OPS_CLUSTER_PHASE || 'measured';
  const run = phase === 'first-results' ? loadRegistration(process.env, workspace, cluster) : null;
  if (run) test.setTimeout(run.start + 900_000 - Date.now() + 30_000);
  let timing = null;
  const list = root + '?workspaceId=' + workspace;
  const detail = root + '/' + cluster + '?workspaceId=' + workspace;
  const api = '/api/v1/apps/opsweave.ops/workspaces/' + workspace + '/clusters';
  const first = await context.newPage();
  await authenticate(first, baseURL);
  const expected = process.env.OPS_CLUSTER_EXPECTED_COMMIT;
  if (expected) {
    if (!/^[a-f0-9]{40}$/.test(expected)) throw new Error('Use the complete candidate commit');
    const version = await first.request.get(baseURL + '/api/v1/version', { maxRedirects: 0 });
    const matches = version.ok() && (await version.json()).commitSha === expected;
    await version.dispose();
    if (!matches) throw new Error('Served build differs from the requested candidate');
  }
  await first.close();
  // Keep this run on one authenticated session. No route handlers or fixture
  // imports. Failure scenarios are driven by the authorized external harness.
  for (const screen of phase === 'measured' ? screens : [screens[0]]) {
    const page = await context.newPage();
    await prepare(page, screen);
    const snapshots = new Set<string>();
    let current: Promise<unknown> | undefined;
    let invalid = false;
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.origin !== baseURL || request.method() !== 'GET') invalid = true;
      if (url.pathname.includes('/workspaces/') && ![api, api + '/' + cluster].includes(url.pathname)) invalid = true;
    });
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.origin !== baseURL || ![api, api + '/' + cluster].includes(url.pathname)) return;
      if (run && url.pathname === api + '/' + cluster) {
        current = response.status() === 200 ? response.json().catch(() => null) : undefined;
      }
      if (response.status() === 200) {
        const cache = response.headers()['cache-control'] || '';
        if (!cache.includes('no-store') || !cache.includes('private')) invalid = true;
        snapshots.add(url.pathname);
      }
    });
    await page.goto(phase === 'revoked' ? detail : list, { waitUntil: 'domcontentloaded' });
    if (run) {
      await page.locator('[data-cluster-id="' + cluster + '"]').getByTestId('cluster-link').click();
      await expect.poll(async () => {
        const reading = current;
        if (!reading) return false;
        const body = await reading;
        const rows = await page.evaluate(visibleRows);
        if (reading !== current) return false;
        timing = matchFrame(run, body, rows, Date.now());
        return timing !== null;
      }, {
        timeout: Math.max(1, run.start + 900_000 - Date.now()), intervals: [100, 250, 500],
        message: 'Three current HTTP samples were not visible before the registration deadline',
      }).toBe(true);
      expect(snapshots.size).toBe(2);
      await capture(page, directory, 'first-results-' + screen.name, true);
    } else if (phase === 'revoked') {
      await expect(page.getByTestId('clusters-forbidden')).toBeVisible();
      await expect(page.getByTestId('target-link')).toHaveCount(0);
      await expect(page.getByTestId('cluster-coverage')).toHaveCount(0);
      expect(snapshots.size).toBe(0);
      await capture(page, directory, 'revoked-' + screen.name, true);
    } else {
      await checkScreen(page, screen, directory, cluster, true);
      expect(snapshots.size).toBe(2);
      if (phase === 'gap') {
        await expect(page.getByTestId('target-gap').first()).toBeVisible();
        await page.locator('[data-target-id]').filter({ has: page.getByTestId('target-gap') })
          .first().getByTestId('target-link').click();
        await expect(page.getByTestId('target-history')).toBeVisible();
        await capture(page, directory, 'gap-' + screen.name, true);
      } else {
        await expect(page.getByTestId('target-health')).toHaveCount(3);
        const statuses = await page.getByTestId('target-http').allTextContents();
        expect(statuses).toHaveLength(3);
        expect(statuses.every(item => /^[2-5]\d\d$/.test(item))).toBe(true);
        if (phase === 'http-failure') expect(statuses.includes('503')).toBe(true);
        if (phase === 'recovered') expect(statuses.every(item => item.startsWith('2'))).toBe(true);
        const target = page.getByTestId('target-link').first();
        await target.focus();
        await page.keyboard.press('Enter');
        await expect(page.getByTestId('target-copy')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(target).toBeFocused();
      }
    }
    expect(invalid).toBe(false);
    await page.close();
  }
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify({
    ...(run ? { timing } : {}),
    kind: 'live', phase, checkedAt: new Date().toISOString(), matchedCommit: expected || null,
    screens: phase === 'measured' ? screens.length : 1,
  }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
});
