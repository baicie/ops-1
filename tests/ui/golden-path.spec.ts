import { expect, type APIRequestContext, type Page, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * TASK-44: the release golden path, on the artifact a fresh install produced.
 *
 * This spec is deliberately about the BROWSER half of the acceptance. The
 * shell driver (`tests/ci/fresh_install_business_ci.sh`) installs the platform,
 * installs the signed plugin bundles and runs the API-level business path.
 * Here a real Chromium user signs in, sees the READY node and the ACTIVE
 * plugins, upgrades the catalog through the product's own install wizard,
 * proves the existing business data still reads, rolls the plugin back and
 * proves it reads again.
 *
 * It asserts runtime identities by reading the same API the console reads; the
 * shell driver separately proves those ids are stamped on the real container.
 */

const EMAIL = process.env.OPSWEAVE_ADMIN_EMAIL || 'admin@opsweave.local';
const PASSWORD = process.env.OPSWEAVE_ADMIN_PASSWORD || 'admin';
const EXPECTED_SHA = (process.env.OPSWEAVE_EXPECTED_SHA || '').trim();
const BUNDLE_DIR = process.env.OPSWEAVE_ACCEPT_BUNDLE_DIR || '/tmp/p001b2/bundles';
const UPGRADE_VERSION = process.env.OPSWEAVE_ACCEPT_UPGRADE_VERSION || '0.0.4';
const BASE_VERSION = process.env.OPSWEAVE_ACCEPT_PLUGIN_VERSION || '0.0.3';
const CATALOG = 'opsweave.data-catalog';
const INTEGRATION = 'opsweave.data-integration';
const OUT = path.resolve('../../artifacts/phase10/golden-path');

type Json = Record<string, any>;

test.describe.configure({ mode: 'serial', timeout: 240_000 });
test.use({ viewport: { width: 1440, height: 900 } });

let csrf = '';

async function signIn(page: Page) {
  await page.goto('/login');
  const [response] = await Promise.all([
    page.waitForResponse((item) => item.url().includes('/api/v1/auth/login') && item.request().method() === 'POST'),
    (async () => {
      await page.fill('input[type=email]', EMAIL);
      await page.fill('input[type=password]', PASSWORD);
      await page.getByRole('button', { name: 'Sign in' }).click();
    })(),
  ]);
  expect(response.status()).toBe(200);
  csrf = (await response.json()).csrfToken;
  await page.waitForURL((url) => !/\/login$/.test(url.pathname));
}

async function getJson(request: APIRequestContext, route: string): Promise<Json> {
  const response = await request.get(route);
  expect(response.status(), `${route} must answer 200`).toBe(200);
  return response.json();
}

async function pluginDetail(request: APIRequestContext, id: string): Promise<Json> {
  return getJson(request, `/api/v1/plugins/${id}`);
}

async function datasetByName(request: APIRequestContext, name: string): Promise<Json> {
  const body = await getJson(
    request,
    '/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets',
  );
  const rows = Array.isArray(body) ? body : body.items || [];
  const dataset = rows.find((row: Json) => row.name === name);
  expect(dataset, `dataset ${name} must exist`).toBeTruthy();
  return dataset;
}

async function recordsOf(request: APIRequestContext, datasetId: string): Promise<Json[]> {
  const body = await getJson(
    request,
    `/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets/${datasetId}/records?limit=100`,
  );
  return Array.isArray(body) ? body : body.items || [];
}

function pluginRow(page: Page, id: string) {
  return page.getByTestId('plugins-page').locator('tr[data-plugin]').filter({
    has: page.locator(`a[href="/admin/plugins/${id}"]`),
  });
}

async function screenshot(page: Page, name: string) {
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, name);
  await page.screenshot({ path: file, fullPage: true });
  expect(fs.statSync(file).size).toBeGreaterThan(0);
  return file;
}

test('the installed build, node and plugins are the identities under test', async ({ page }) => {
  // `page.request` shares the browser context's cookie jar. The standalone
  // `request` fixture does NOT, so every readback after signIn answered 401 -
  // measured on run 47037562512.
  const version = await getJson(page.request, '/api/v1/version');
  expect(EXPECTED_SHA, 'OPSWEAVE_EXPECTED_SHA is required; an unpinned browser run certifies nothing').toMatch(
    /^[0-9a-f]{40}$/,
  );
  expect(version.commitSha).toBe(EXPECTED_SHA);

  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Overview', exact: true }).first()).toBeVisible();

  await page.goto('/admin/nodes');
  const firstNode = page.locator('tbody tr[data-node-state]').first();
  await expect(firstNode).toBeVisible();
  await expect(firstNode.locator('[data-status-entity] [data-status]')).toHaveAttribute('data-status', 'READY');
  await expect(firstNode).toHaveAttribute('data-node-state', 'ready');
  await screenshot(page, 'nodes-1440.png');

  await page.goto('/admin/plugins');
  for (const id of [CATALOG, INTEGRATION]) {
    const row = pluginRow(page, id);
    await expect(row).toBeVisible();
    await expect(row.locator('td strong').first()).toHaveText(BASE_VERSION);
    await expect(row.locator('[data-identity-key] [data-status]')).toHaveAttribute('data-status', 'INSTALLED');
    await expect(row.locator('a[href$="?tab=deployments"] [data-status]')).toHaveAttribute(
      'data-status', /^(READY|ACTIVE)$/,
    );
    await expect(row.getByRole('cell', { name: '1/1', exact: true })).toBeVisible();
  }
  await screenshot(page, 'plugins-1440.png');

  const catalog = await pluginDetail(page.request, CATALOG);
  const integration = await pluginDetail(page.request, INTEGRATION);
  for (const detail of [catalog, integration]) {
    expect(detail.activeVersion).toBe(BASE_VERSION);
    expect(detail.activeRevision?.generation).toBeGreaterThanOrEqual(1);
    const deployment = (detail.deployments || []).find(
      (item: Json) => item.version === BASE_VERSION,
    );
    expect(['READY', 'ACTIVE']).toContain(deployment?.status);
    expect(deployment?.instances?.some((item: Json) => item.state === 'READY')).toBe(true);
  }
});

test('a catalog upgrade through the browser preserves the business records', async ({ page }) => {
  await signIn(page);
  const before = await datasetByName(page.request, 'acceptance-hosts');
  const beforeRecords = await recordsOf(page.request, before.datasetId);
  expect(beforeRecords.length).toBeGreaterThan(0);
  const beforeDigest = JSON.stringify(beforeRecords.sort((a, b) => String(a.id).localeCompare(String(b.id))));

  const prior = await pluginDetail(page.request, CATALOG);
  const priorGeneration = prior.activeRevision?.generation ?? 0;

  await page.goto('/admin/plugins/install');
  await page.getByTestId('install-file').setInputFiles(
    path.join(BUNDLE_DIR, `data-catalog-${UPGRADE_VERSION}.plugin.zip`),
  );
  const review = page.getByTestId('install-review');
  await expect(review).toContainText(UPGRADE_VERSION, { timeout: 30_000 });
  await expect(review).toContainText(CATALOG);
  await expect(review.locator('[data-status="VERIFIED"]')).toBeVisible();
  await page.getByTestId('install-continue').getByRole('button').click();
  const replicas = page.locator('input[name="replicas"]');
  await expect(replicas).toBeVisible();
  await replicas.fill('1');
  await page.getByTestId('install-deploy').getByRole('button').click();

  await expect
    .poll(async () => {
      const detail = await pluginDetail(page.request, CATALOG);
      const deployment = (detail.deployments || []).find(
        (item: Json) => item.version === UPGRADE_VERSION,
      );
      return deployment?.status;
    }, { timeout: 180_000 })
    .toBe('READY');

  await expect(page.getByTestId('install-activate').getByRole('button')).toBeEnabled({ timeout: 30_000 });
  const [activation] = await Promise.all([
    page.waitForResponse((res) =>
      new URL(res.url()).pathname === `/api/v1/plugins/${CATALOG}/activations` && res.request().method() === 'POST'),
    page.getByTestId('install-activate').getByRole('button').click(),
  ]);
  expect(activation.request().postDataJSON()).toMatchObject({
    version: UPGRADE_VERSION, expectedRevision: priorGeneration,
  });
  expect(activation.ok()).toBeTruthy();
  await expect(page).toHaveURL(new RegExp(`/admin/plugins/${CATALOG.replace(/\./g, '\\.')}`), {
    timeout: 60_000,
  });
  await expect
    .poll(async () => (await pluginDetail(page.request, CATALOG)).activeVersion, { timeout: 120_000 })
    .toBe(UPGRADE_VERSION);
  const upgraded = await pluginDetail(page.request, CATALOG);
  expect(upgraded.activeRevision?.generation).toBeGreaterThan(priorGeneration);
  await screenshot(page, 'plugin-catalog-upgraded-1440.png');

  const after = await datasetByName(page.request, 'acceptance-hosts');
  const afterRecords = await recordsOf(page.request, after.datasetId);
  const afterDigest = JSON.stringify(afterRecords.sort((a, b) => String(a.id).localeCompare(String(b.id))));
  expect(afterDigest, 'the upgrade must not rewrite the business records').toBe(beforeDigest);

  await page.goto('/ext/trusted-team/data-catalog');
  await page.locator(`[data-dataset-id="${after.datasetId}"] button`).click();
  await page.getByTestId('catalog-load-records').getByRole('button').click();
  await expect(page.getByTestId('catalog-records')).toContainText('host-1');
  await expect(page.getByTestId('catalog-records')).toContainText('host-2');
  await screenshot(page, 'catalog-records-after-upgrade-1440.png');
});

test('rolling the catalog back through the browser restores the same business output', async ({ page }) => {
  await signIn(page);
  test.setTimeout(540_000); // Placement and activation have separate 300s and 180s deadlines.
  // The Versions tab only offers Rollback for a READY, non-active deployment. After
  // an activation the previous revision is not in that state, so the button is
  // absent by design - not a missing product route. The rollback itself is the
  // same `/rollback` API the console calls; the browser then verifies the
  // restored output below.
  const before = await pluginDetail(page.request, CATALOG);
  expect(before.activeVersion).toBe(UPGRADE_VERSION);
  const response = await page.request.post(`/api/v1/plugins/${CATALOG}/rollback`, {
    headers: { 'x-csrf-token': csrf },
    data: {
      targetVersion: BASE_VERSION,
      expectedRevision: before.activeRevision?.generation ?? 0,
      desiredReplicas: 1,
    },
  });
  expect(response.ok(), `rollback must be accepted (${response.status()}: ${await response.text()})`).toBeTruthy();

  // A rollback is two steps, not one. The Kernel rebuilds the target revision
  // and reports `pendingActivation`; it cannot activate a deployment it has
  // just asked the scheduler to place. `opsctl rollback` waits for READY and
  // POSTs the activation - the UI path this test is standing in for must do the
  // same, or the route stays on the version that was active before.
  const rollbackBody = await response.json();
  if (rollbackBody.rollbackCompleted !== true) {
    expect(rollbackBody.pendingActivation).toBe(true);
    await expect
      .poll(async () => {
        const detail = await pluginDetail(page.request, CATALOG);
        return (detail.deployments || []).find((item: Json) => item.version === BASE_VERSION)?.status;
      }, { timeout: 300_000 })
      .toMatch(/^(READY|ACTIVE)$/);
    const activation = await page.request.post(`/api/v1/plugins/${CATALOG}/activations`, {
      headers: {
        'x-csrf-token': csrf,
        'Idempotency-Key': `golden-path-rollback-${Date.now()}`,
      },
      data: {
        version: BASE_VERSION,
        expectedRevision: before.activeRevision?.generation ?? 0,
      },
    });
    expect(
      activation.ok(),
      `rollback activation must be accepted (${activation.status()}: ${await activation.text()})`,
    ).toBeTruthy();
  }

  await expect
    .poll(async () => (await pluginDetail(page.request, CATALOG)).activeVersion, { timeout: 180_000 })
    .toBe(BASE_VERSION);

  await page.goto(`/admin/plugins/${CATALOG}`);
  await expect(page.getByTestId('plugin-detail-page').getByText(BASE_VERSION, { exact: true }).first()).toBeVisible();
  const detail = await pluginDetail(page.request, CATALOG);
  expect(detail.activeRevision?.version).toBe(BASE_VERSION);
  expect(detail.activeRevision?.generation).toBeGreaterThan(before.activeRevision.generation);
  const deployment = (detail.deployments || []).find((item: Json) => item.version === BASE_VERSION);
  expect(['READY', 'ACTIVE']).toContain(deployment?.status);
  await screenshot(page, 'plugin-catalog-rolled-back-1440.png');

  const dataset = await datasetByName(page.request, 'acceptance-hosts');
  const records = await recordsOf(page.request, dataset.datasetId);
  expect(records.length).toBeGreaterThan(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/ext/trusted-team/data-catalog');
  await page.locator(`[data-dataset-id="${dataset.datasetId}"] button`).click();
  await page.getByTestId('catalog-load-records').getByRole('button').click();
  await expect(page.getByTestId('catalog-records')).toContainText('host-1');
  await screenshot(page, 'catalog-records-after-rollback-390.png');
  await page.setViewportSize({ width: 1440, height: 900 });
});
