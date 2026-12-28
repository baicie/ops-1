import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Measure each Zeus KPI group in its rendered layout.
 *
 * IncidentDetail uses a real seeded incident; Jobs, Pipelines and Governance answer from
 * response fixtures on the endpoints the pages already read (the same technique as admin-polish:
 * the component tree, stylesheet and browser stay real). Each card is asserted to carry a value
 * state, never "NaN"/"undefined", and the band is asserted to hold its columns at 1440/1024/390
 * in both themes and both languages.
 */
const ADMIN_EMAIL = process.env.OPSWEAVE_ADMIN_EMAIL || 'admin@opsweave.local';
const ADMIN_PASSWORD = process.env.OPSWEAVE_ADMIN_PASSWORD || 'OpsWeave!2026';
const OUT = process.env.METRIC_MATRIX_OUT || path.resolve('../../artifacts/ui/visual-v1/metric-cards');
const JOB_ID = '11111111-1111-4111-8111-111111111111';
const PIPELINE_ID = 'metric-card-fixture-pipeline';
const NOW = new Date().toISOString();

const JOB_VIEW = {
  jobId: JOB_ID,
  pipelineId: PIPELINE_ID,
  pipelineRevision: 2,
  status: 'RUNNING',
  currentFence: 3,
  currentLeaseId: 'lease-fixture',
  attempts: 1,
  maxAttempts: 3,
  lastErrorCode: null,
  startedAt: new Date(Date.now() - 60_000).toISOString(),
  finishedAt: null,
  createdAt: new Date(Date.now() - 90_000).toISOString(),
  updatedAt: NOW,
};

const PIPELINE_DETAIL = {
  pipelineId: PIPELINE_ID,
  name: 'Metric card fixture',
  latestRevision: 2,
  createdAt: NOW,
  updatedAt: NOW,
  latest: {
    pipelineId: PIPELINE_ID,
    revision: 2,
    digest: 'sha256:' + 'a'.repeat(64),
    status: 'PUBLISHED',
    publishedAt: NOW,
    definition: {
      pipelineId: PIPELINE_ID, revision: 2, digest: 'sha256:' + 'a'.repeat(64), status: 'PUBLISHED',
      name: 'Metric card fixture',
      nodes: ['a', 'b'].map((nodeId) => ({ nodeId, type: 'fixture', typeVersion: 1 })),
      edges: [],
    },
  },
  revisions: [{ revision: 2, digest: 'sha256:' + 'a'.repeat(64), status: 'PUBLISHED', publishedAt: NOW }],
};

const GOVERNANCE_SUMMARY = {
  datasetCount: 0,
  datasetsWithQualityRuns: 0,
  latestQuality: { passed: 0, failed: 0, error: 0, pending: 0, unknown: 0 },
  lineageWindowCount: 0,
  lineageWindow: '24h',
  recentFailures: [],
};

const VIEWPORTS = [
  { w: 1440, h: 900 },
  { w: 1024, h: 768 },
  { w: 390, h: 844 },
];
const THEMES = ['light', 'dark'] as const;
const LOCALES = ['en', 'zh-CN'] as const;

async function login(page: Page) {
  await page.goto('/login');
  await page.fill('input[type=email]', ADMIN_EMAIL);
  await page.fill('input[type=password]', ADMIN_PASSWORD);
  await page.click('[data-testid="login-submit"]');
  await page.waitForURL((url) => !/\/login$/.test(url.pathname));
}

async function columnsOf(page: Page, selector: string): Promise<number> {
  return page.locator(selector).evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').filter(Boolean).length);
}

async function expectCards(page: Page, surface: 'incident' | 'job' | 'pipeline' | 'governance', label: string) {
  const consoleGrid = surface === 'pipeline' || surface === 'governance';
  const cards = page.locator(consoleGrid ? '.console-metric' : '.ow-metric');
  await expect(cards, label + ': card count').toHaveCount(4);
  const values = cards.locator(consoleGrid ? 'dd:first-of-type' : '.ow-metric-value');
  await expect(values).toHaveCount(4);
  if (surface === 'incident') {
    await expect(cards.locator('.ow-metric-value:is([data-metric-state=ready],[data-metric-state=noData],[data-metric-state=unknown])')).toHaveCount(4);
  } else if (surface === 'job') {
    await expect(page.locator('[data-async-state=ready] .job-stats')).toBeVisible();
    await expect(values.nth(0).locator('[data-status=RUNNING]')).toBeVisible();
    await expect(values.nth(1)).toHaveText(/\d/);
    await expect(values.nth(2)).toHaveText('1 / 3');
    await expect(values.nth(3)).toHaveText(/30/);
  } else if (surface === 'pipeline') {
    await expect(values.nth(0)).toHaveText('r2');
    await expect(values.nth(1)).toHaveText('2');
    await expect(page.getByTestId('pipeline-last-run').locator('[data-status=RUNNING]')).toBeVisible();
    await expect(values.nth(3)).toHaveAttribute('title', /\d/);
  } else {
    for (const [i, measured] of ['true', 'false', 'true', 'true'].entries()) {
      await expect(cards.nth(i)).toHaveAttribute('data-measured', measured);
    }
    await expect(values.nth(0)).toHaveText('0');
    await expect(values.nth(2)).toHaveText('0');
  }
  const texts = await values.allInnerTexts();
  for (const value of texts) {
    expect(value.trim(), label + ': empty value').not.toBe('');
    expect(value, label + ': invented value').not.toMatch(/NaN|undefined/);
  }
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, label + ': horizontal overflow').toBeLessThanOrEqual(1);
}

async function stubJobs(page: Page) {
  await page.route('**/api/v1/jobs/' + JOB_ID + '**', (route) => {
    const url = route.request().url();
    if (url.endsWith('/diagnostics')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ jobId: JOB_ID, events: [], attempts: [], leases: [], checkpoints: [], truncated: false }) });
    }
    if (url.endsWith('/result')) return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ code: 'NOT_FOUND', message: 'no result yet' }) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(JOB_VIEW) });
  });
}

async function stubPipelines(page: Page) {
  await page.route('**/api/v1/pipelines/' + PIPELINE_ID, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(PIPELINE_DETAIL) }));
  await page.route('**/api/v1/jobs?pipelineId=' + PIPELINE_ID + '**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [JOB_VIEW], nextCursor: null }) }));
}

async function stubGovernance(page: Page) {
  await page.route('**/api/v1/gateway/opsweave.data-catalog/api/data-catalog/**', (route) => {
    const url = route.request().url();
    const body = url.includes('governance-summary') ? GOVERNANCE_SUMMARY : { items: [] };
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
}

test('metric cards 1440/1024/390 x light/dark x en/zh-CN', async ({ browser }) => {
  test.setTimeout(300_000);
  fs.mkdirSync(OUT, { recursive: true });
  let incidentCombos = 0;
  for (const viewport of VIEWPORTS) {
    for (const theme of THEMES) {
      for (const locale of LOCALES) {
        const label = `r${viewport.w}-${theme}-${locale}`;
        const context = await browser.newContext({ viewport: { width: viewport.w, height: viewport.h }, deviceScaleFactor: 1 });
        await context.addInitScript(([t, l]) => {
          localStorage.setItem('opsweave-theme', t as string);
          localStorage.setItem('opsweave-locale', l as string);
        }, [theme, locale]);
        const page = await context.newPage();
        await login(page);

        // IncidentDetail — real data. The id comes from the list the account can read.
        const list = await page.request.get('/api/v1/incidents?limit=1');
        if (list.ok()) {
          const body = await list.json();
          const incidentId = body?.items?.[0]?.id;
          if (incidentId) {
            await page.goto('/app/incidents/' + incidentId);
            await expect(page.getByTestId('incident-timeline')).toBeVisible();
            await expectCards(page, 'incident', label + ' incident');
            expect(await columnsOf(page, '.summary-grid'), label + ' incident columns').toBe(2);
            await page.screenshot({ path: path.join(OUT, `incident__${label}.png`), fullPage: true });
            incidentCombos += 1;
          }
        }

        await stubJobs(page);
        await page.goto('/admin/jobs/' + JOB_ID);
        await expect(page.getByTestId('page-header')).toBeVisible();
        await expectCards(page, 'job', label + ' job');
        expect(await columnsOf(page, '.job-stats'), label + ' job columns').toBe(viewport.w > 768 ? 4 : 2);
        await expect(page.locator('.job-stats')).toContainText('1 / 3');
        await page.screenshot({ path: path.join(OUT, `job__${label}.png`), fullPage: true });

        await stubPipelines(page);
        await page.goto('/admin/pipelines/' + PIPELINE_ID);
        await expect(page.getByTestId('pipeline-detail-page').locator('.page-header')).toBeVisible();
        await expectCards(page, 'pipeline', label + ' pipeline');
        expect(await columnsOf(page, '.console-metrics'), label + ' pipeline columns').toBe(viewport.w > 768 ? 4 : 2);
        await expect(page.getByTestId('pipeline-stats')).toContainText('r2');
        await page.screenshot({ path: path.join(OUT, `pipeline__${label}.png`), fullPage: true });

        await stubGovernance(page);
        await page.goto('/admin/governance');
        await expect(page.locator('.console-metrics')).toBeVisible();
        await expectCards(page, 'governance', label + ' governance');
        expect(await columnsOf(page, '.console-metrics'), label + ' governance columns').toBe(viewport.w > 768 ? 4 : viewport.w > 640 ? 2 : 1);
        await page.screenshot({ path: path.join(OUT, `governance__${label}.png`), fullPage: true });

        await context.close();
      }
    }
  }
  console.log(`metric-card-matrix: incident measured ${incidentCombos}/12 combinations`);
  expect(incidentCombos, 'a seeded incident must be readable in every combination').toBe(12);
});

test('a missing governance count is UNKNOWN, never a zero', async ({ page }) => {
  await login(page);
  await page.route('**/api/v1/gateway/opsweave.data-catalog/api/data-catalog/**', (route) => {
    const url = route.request().url();
    if (url.includes('governance-summary')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ datasetsWithQualityRuns: 0, latestQuality: GOVERNANCE_SUMMARY.latestQuality, lineageWindow: '24h', recentFailures: [] }),
      });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [] }) });
  });
  await page.goto('/admin/governance');
  const locale = process.env.OPSWEAVE_TEST_LOCALE || 'en';
  const catalog = JSON.parse(fs.readFileSync(path.resolve('../../packages/platform-client/src/i18n/catalogs', locale + '.json'), 'utf8'));
  // Wait for the rejected response. A pending measurement also has data-measured=false.
  await expect(page.getByTestId('governance-failures').getByRole('status')).toHaveText(catalog['web.error.invalid']);
  await expect(page.locator('.console-metrics .console-metric')).toHaveCount(4);
  for (const id of ['datasets', 'lineage']) {
    const card = page.getByTestId('governance-' + id);
    await expect(card).toHaveAttribute('data-measured', 'false');
    await expect(card.locator('dd:first-of-type')).toHaveText(catalog['state.unknown']);
  }
});
