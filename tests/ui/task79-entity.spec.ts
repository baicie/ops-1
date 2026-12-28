import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import { serveInvestigationSession } from './task69-session';
import path from 'node:path';

/**
 * TASK-79: the real EntityContext at the required widths and both themes.
 *
 * The fixture represents the Kernel's real wire shape. The spec checks the
 * states before taking a screenshot, then measures overflow after the theme
 * switch, so a committed image cannot stand in for an unvisited branch.
 */
const OUT = process.env.OPSWEAVE_TASK79_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'ow-task79-'));
const INCIDENT = '00000000-0000-4000-8000-000000000001';
const HOST = '00000000-0000-4000-8000-000000000010';
const SERVICE = '00000000-0000-4000-8000-000000000011';

const entityPage = {
  items: [{
    entityId: HOST,
    workspaceId: '00000000-0000-4000-8000-000000000020',
    entityType: 'HOST',
    displayName: 'task70-workload',
    sourceRef: 'zabbix:00000000-0000-4000-8000-000000000030',
    nativeId: '10684',
    attributes: { hostId: '10684', available: 'AVAILABLE' },
    firstSeenAt: '2026-12-04T21:00:00Z',
    lastSeenAt: '2026-12-04T22:01:00Z',
  }],
  nextCursor: null,
  scope: {
    workspaceId: '00000000-0000-4000-8000-000000000020',
    incidentId: INCIDENT,
    workspaceCount: 1,
  },
};

const secondHost = {
  ...entityPage.items[0],
  entityId: '00000000-0000-4000-8000-000000000012',
  displayName: 'db-01',
  nativeId: '10685',
};

const detail = {
  asOf: '2026-12-04T22:00:00Z',
  linkState: 'linked',
  entity: entityPage.items[0],
  source: { sourceRef: 'zabbix:00000000-0000-4000-8000-000000000030', pluginId: 'opsweave.zabbix-source', state: 'READY' },
  metrics: [
    {
      bindingId: '00000000-0000-4000-8000-000000000040',
      workspaceId: '00000000-0000-4000-8000-000000000020',
      entityId: HOST,
      sourceRef: 'zabbix:00000000-0000-4000-8000-000000000030',
      nativeHostId: '10684',
      metricNativeId: '50741',
      metricKey: 'system.cpu.util',
      displayName: 'CPU utilisation',
      unit: '%',
      valueType: 'FLOAT',
      queryable: true,
      firstSeenAt: '2026-12-04T21:00:00Z',
      lastSeenAt: '2026-12-04T22:01:00Z',
      observedAt: '2026-12-04T22:01:00Z',
    },
    {
      bindingId: '00000000-0000-4000-8000-000000000041',
      workspaceId: '00000000-0000-4000-8000-000000000020',
      entityId: HOST,
      sourceRef: 'zabbix:00000000-0000-4000-8000-000000000030',
      nativeHostId: '10684',
      metricNativeId: '50742',
      metricKey: 'system.uname',
      displayName: 'Kernel version',
      unit: null,
      valueType: 'TEXT',
      queryable: false,
      firstSeenAt: '2026-12-04T21:00:00Z',
      lastSeenAt: '2026-12-04T22:01:00Z',
      observedAt: '2026-12-04T22:01:00Z',
    },
    {
      bindingId: '00000000-0000-4000-8000-000000000042',
      workspaceId: '00000000-0000-4000-8000-000000000020',
      entityId: HOST,
      sourceRef: 'zabbix:00000000-0000-4000-8000-000000000030',
      nativeHostId: '10684',
      metricNativeId: '50743',
      metricKey: 'system.memory.util',
      displayName: 'Memory utilisation',
      unit: '%',
      valueType: 'FLOAT',
      queryable: false,
      firstSeenAt: '2026-12-04T21:00:00Z',
      lastSeenAt: '2026-12-04T22:01:00Z',
      observedAt: '2026-12-04T22:01:00Z',
    },
  ],
  relations: [{
    relationId: '00000000-0000-4000-8000-000000000050',
    workspaceId: '00000000-0000-4000-8000-000000000020',
    sourceEntityId: SERVICE,
    targetEntityId: HOST,
    relationKind: 'RUNS_ON',
    assertionKind: 'DECLARED',
    validFrom: '2026-12-04T20:00:00Z',
    validTo: null,
    observedAt: '2026-12-04T20:00:00Z',
    evidenceRef: null,
    sourceRef: 'cmdb:checkout',
  }],
  relationsTruncated: false,
  relatedEntities: [{
    entityId: SERVICE,
    workspaceId: '00000000-0000-4000-8000-000000000020',
    entityType: 'SERVICE',
    displayName: 'checkout',
    sourceRef: 'manual:cmdb',
    nativeId: 'service-checkout',
    attributes: {},
    firstSeenAt: '2026-12-04T20:00:00Z',
    lastSeenAt: '2026-12-04T22:01:00Z',
  }],
};

async function serve(page: Page, mode: 'ready' | 'empty' | 'error') {
  await serveInvestigationSession(page);
  await page.route((url) => url.pathname === '/api/v1/entities', async (route) => {
    if (mode === 'error') {
      await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ code: 'FORBIDDEN', message: 'server sentence', requestId: 'r', retryable: false }) });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(mode === 'empty' ? { ...entityPage, items: [] } : entityPage),
    });
  });
  await page.route((url) => url.pathname.startsWith('/api/v1/entities/'), async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(detail) });
  });
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem('opsweave-locale', 'en');
  });
});

test('the entity context names the host, source, metrics and time-valid relation', async ({ page }) => {
  await serve(page, 'ready');
  await page.goto('/task79-entity.html');
  await expect(page.getByTestId('entity-context')).toBeVisible();
  await expect(page.getByTestId('entity-host')).toContainText('task70-workload');
  await expect(page.getByTestId('entity-source')).toContainText('Zabbix');
  await expect(page.getByTestId('entity-as-of')).toContainText('Evaluated at');
  await expect(page.getByTestId('entity-metric')).toHaveCount(3);
  await expect(page.getByTestId('entity-metric').first()).toHaveAttribute('data-queryable', 'true');
  await expect(page.getByTestId('entity-metric').nth(1)).toHaveAttribute('data-queryable', 'false');
  await expect(page.getByTestId('entity-metric').nth(1)).toContainText('Metadata only');
  await expect(page.getByTestId('entity-metric').nth(2)).toContainText('Not bound for queries');
  await expect(page.getByTestId('entity-relation')).toHaveCount(1);
  await expect(page.getByTestId('entity-related-service')).toContainText('checkout');
  await expect(page.getByTestId('entity-relation-source')).toContainText('cmdb:checkout');
  await expect(page.getByTestId('entity-relation-validity')).toContainText('Valid from');
});

test('empty and failed reads are distinct, and neither pretends a host was observed', async ({ page }) => {
  await serve(page, 'empty');
  await page.goto('/task79-entity.html');
  await expect(page.getByTestId('entity-context-empty')).toBeVisible();
  await expect(page.getByTestId('entity-context-empty')).toContainText('No source metadata is linked');
  await expect(page.getByTestId('entity-metric')).toHaveCount(0);

  const errorPage = await page.context().newPage();
  await serve(errorPage, 'error');
  await errorPage.goto('/task79-entity.html');
  await expect(errorPage.getByTestId('entity-context-error')).toContainText('You may read the incident');
  await expect(errorPage.getByTestId('entity-context-error')).not.toContainText('server sentence');
  await errorPage.close();
});

test('a named host absent from the synchronized inventory is unlinked, not replaced by another host', async ({ page }) => {
  await serve(page, 'ready');
  await page.goto('/task79-entity.html');
  await expect(page.getByTestId('entity-host')).toContainText('task70-workload');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.route((url) => url.pathname === '/api/v1/entities', async (route) => {
    const body = {
      ...entityPage,
      items: [{ ...entityPage.items[0], nativeId: '99999', displayName: 'other-host' }, secondHost],
    };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.route((url) => url.pathname.startsWith('/api/v1/entities/'), async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(detail) });
  });
  await page.reload();
  await expect(page.getByTestId('entity-context-empty')).toContainText('does not identify one affected host');
});

test('the required 1440/1024/390 x light/dark x en/zh-CN matrix stays in bounds', async ({ browser }) => {
  test.setTimeout(180_000);
  fs.mkdirSync(OUT, { recursive: true });
  const origin = new URL('http://127.0.0.1:5199').origin;
  for (const locale of ['en', 'zh-CN'] as const) {
    for (const theme of ['light', 'dark'] as const) {
      for (const width of [1440, 1024, 390]) {
        const context = await browser.newContext({
          viewport: { width, height: width === 390 ? 844 : 900 },
          storageState: {
            cookies: [],
            origins: [{
              origin,
              localStorage: [
                { name: 'opsweave-locale', value: locale },
                { name: 'opsweave-theme', value: theme },
              ],
            }],
          },
        });
        const page = await context.newPage();
        await serve(page, 'ready');
        await page.goto('/task79-entity.html');
        await expect(page.getByTestId('entity-context')).toBeVisible();
        const heading = page.getByTestId('entity-context').getByRole('heading', { level: 3 });
        await expect(heading).toBeVisible();
        await expect(heading).toHaveText(locale === 'en' ? 'Entity context' : '实体上下文');
        await expect(page.getByTestId('entity-metric')).toHaveCount(3);
        await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow, `${locale}/${width}/${theme} must not scroll sideways`).toBeLessThanOrEqual(1);
        await page.screenshot({
          path: path.join(OUT, `entity-context-${locale}-${width}-${theme}.png`),
          fullPage: true,
        });
        await context.close();
      }
    }
  }
});
