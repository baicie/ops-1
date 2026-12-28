import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { externalDirectory } from './support/zeus-targets.mjs';
import { INCIDENT_ID, SOURCE_ID, WORKSPACE_ID, CONTENT_BODY, CONTENT_REF, incident, stubWorld } from './support/incident-collection';
import { investigationRun } from '../../apps/ops-web/zeus/tests/investigation-run';

const list = '/app/incidents';
const detail = list + '/' + INCIDENT_ID;
const investigations = '/app/investigations';
const runs = investigations + '/' + INCIDENT_ID;
const api = '/api/v1/incidents';
const current = api + '/' + INCIDENT_ID;
const evidence = '99999999-9999-4999-8999-999999999999';
const action = (page: Page, id: string) => page.getByTestId(id).locator('button');
let out: string;
test.beforeAll(() => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  out = mkdtempSync(join(externalDirectory(root, process.env.OPS_ZEUS_VISUAL_OUT ?? ''), 'incident-pages-'));
});

async function setup(page: Page, baseURL: string, role = 'admin', options: Parameters<typeof stubWorld>[1] = {}, snapshot?: () => unknown) {
  expect(new URL(baseURL).hostname).toBe('127.0.0.1');
  const state = { role, status: 200, listStatus: 200, reads: [] as string[], unexpected: [] as string[], writes: [] as string[] };
  page.on('pageerror', error => state.unexpected.push(error.name + ' ' + error.message.slice(0, 160)));
  await page.route('**/*', route => {
    const request = route.request();
    const p = new URL(request.url()).pathname;
    const json = (data: unknown, status = 200) => route.fulfill({ status, json: data });
    const failure = (status: number) => json({ code: status === 403 ? 'FORBIDDEN' : 'UNAVAILABLE', message: 'RAW_FIXTURE' }, status);
    if (request.method() === 'GET') {
      if (p.startsWith('/app/')) return route.continue();
      if (p === '/api/v1/auth/me') return json({
        user: { id: incident.owner, role: state.role, displayName: 'Operator' }, csrfToken: 'fixture',
        access: { allowedSurfaces: ['workspace'], capabilities: ['workspace:access'] },
        applications: { applications: [{ applicationId: 'opsweave.ops', permissions: ['observability.read'] }], denied: [] },
      });
      if (p === '/api/v1/business-workspaces') return json([{ workspaceId: WORKSPACE_ID, name: 'Local', member: true }]);
      if (p === '/api/v1/users') return json([{ id: incident.owner, displayName: 'Operator' }]);
      if (p === api) return state.listStatus !== 200 ? failure(state.listStatus)
        : json({ items: [snapshot ? snapshot() : incident], scope: { narrowedTo: null, workspaceCount: 1 }, nextCursor: null });
      if (p === current + '/timeline' || p === api + '/claimable') return json({ items: [] });
      if (p === '/api/v1/investigation-providers') return json({ items: [{ providerId: 'test-fixture-v1', displayName: 'Local', enabled: true }] });
      if (p === '/api/v1/entities') return json({ items: [], scope: { workspaceId: WORKSPACE_ID, incidentId: INCIDENT_ID } });
      if (p === current + '/investigations') return state.status === 200
        ? json([investigationRun(INCIDENT_ID, evidence)]) : failure(state.status);
      if (p === current + '/evidence/' + evidence + '/content') return route.fulfill({ body: CONTENT_BODY, contentType: 'application/json' });
    }
    state.unexpected.push(request.method() + ' ' + p);
    return route.abort();
  });
  const world = await stubWorld(page, options);
  // Route handlers run last-registered first. Guard the shared stubs as well.
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== baseURL || (request.method() !== 'GET' && (state.role !== 'admin' || request.headers()['x-csrf-token'] !== 'fixture'))) {
      state.unexpected.push('blocked ' + request.method() + ' ' + url.pathname);
      return route.abort();
    }
    (request.method() === 'GET' ? state.reads : state.writes).push(url.pathname);
    if (snapshot && request.method() === 'GET' && url.pathname === current) return route.fulfill({ json: snapshot() });
    return route.fallback();
  });
  return { state, world };
}

async function shot(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => [...document.querySelectorAll('zw-button')].every(host =>
    !host.getClientRects().length || host.querySelector('button')));
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', fullPage: !await page.getByRole('dialog').isVisible() });
}

async function collect(page: Page) {
  await action(page, 'incident-collect-open').click();
  await page.getByTestId('incident-collect-source').selectOption(SOURCE_ID);
  await page.getByTestId('incident-collect-host').selectOption('10084');
  await page.getByTestId('incident-collect-item-10401').check();
  await page.getByTestId('incident-collect-run').click();
  await expect(page.getByTestId('incident-collect-result')).toBeVisible();
  await expect(page.getByTestId('incident-collect-source')).toHaveValue(SOURCE_ID);
  await expect(page.getByTestId('incident-collect-host')).toHaveValue('10084');
}

for (const width of [390, 1024, 1440]) for (const theme of ['light', 'dark']) for (const lang of ['en', 'zh-CN']) {
  const suffix = '-' + width + '-' + theme + '-' + lang;
  async function display(page: Page) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : width === 1024 ? 768 : 900 });
    await page.addInitScript(({ lang, theme }) => {
      localStorage.setItem('opsweave-locale', lang);
      localStorage.setItem('opsweave-theme', theme);
    }, { lang, theme });
  }

  test('incident finality' + suffix, async ({ page, baseURL }) => {
    const signed = {
      ...incident, revision: 2, status: 'CONCLUDED', humanVerdict: {
        incidentId: INCIDENT_ID, verdict: 'INCONCLUSIVE', rationale: 'Insufficient evidence', decidedBy: incident.owner,
        decidedAt: incident.updatedAt, consideredEvidenceCount: 0, consideredEvidenceDigest: null, snapshotKind: 'RECORDED',
      },
    };
    const closed = { ...signed, status: 'CLOSED', revision: 3, closedAt: incident.updatedAt, closedBy: incident.owner, closureNote: 'Case complete' };
    let record: typeof incident | typeof signed | typeof closed = incident;
    const { state } = await setup(page, baseURL!, 'admin', {}, () => record);
    await display(page);
    await page.goto(detail);
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    if (width === 390) await page.getByTestId('investigation-tab-analysis').press('End');

    async function checkForm(kind: 'verdict' | 'close', field: string) {
      const id = 'incident-' + kind;
      const form = page.getByTestId(id + '-form');
      const warning = form.locator('#' + id + '-warning');
      await expect(warning).toBeVisible();
      await expect(form).toHaveAccessibleName(await page.locator('#' + id + '-heading').innerText());
      await expect(form).toHaveAccessibleDescription(await warning.innerText());
      await page.getByTestId(field).focus();
      await page.keyboard.press('Tab');
      await expect(action(page, id + '-submit')).toBeFocused();
      await form.evaluate(el => el.scrollIntoView({ block: 'center' }));
      await expect(warning).toBeInViewport();
      await shot(page, 'finality-' + kind + suffix);
    }

    await checkForm('verdict', 'incident-verdict-rationale');
    record = signed;
    await action(page, 'incident-refresh').click();
    await expect(page.getByTestId('incident-verdict-final')).toBeVisible();
    await expect(page.getByTestId('incident-verdict-form')).toHaveCount(0);
    await checkForm('close', 'incident-close-note');
    record = closed;
    await action(page, 'incident-refresh').click();
    const final = page.getByTestId('incident-closure-final');
    await expect(final).toBeVisible();
    await expect(page.getByTestId('incident-close-form')).toHaveCount(0);
    await expect(page.getByTestId('incident-verdict-form')).toHaveCount(0);
    await final.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await expect(final).toBeInViewport();
    await shot(page, 'finality-closed' + suffix);
    expect(state.writes).toEqual([]);
    expect(state.unexpected).toEqual([]);
  });

  test('incident and investigation pages' + suffix, async ({ page, baseURL }) => {
    const { state, world } = await setup(page, baseURL!);
    await display(page);
    await page.goto(list);
    await expect(page.getByTestId('incidents-table')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await shot(page, 'queue' + suffix);
    await page.getByTestId('incidents-table').locator('a[href="' + detail + '"]').click();
    await expect(page).toHaveURL(detail);
    await expect(page.getByTestId('investigation-status')).toBeVisible();
    await expect(page.getByTestId('incident-evidence')).toBeVisible();
    await shot(page, 'evidence' + suffix);
    await collect(page);
    await expect(page.getByTestId('incident-collect-content-ref')).toHaveText(CONTENT_REF);
    expect(world.posted()).toBeNull();
    await shot(page, 'collect' + suffix);
    await page.getByTestId('incident-collect-cancel').click();
    await page.goto(investigations);
    await expect(page.getByTestId('investigation-incident-option')).toBeVisible();
    const title = page.getByTestId('investigation-incident-option').locator('.investigation-rail-title');
    expect(await title.evaluate(el => el.clientWidth)).toBeGreaterThan(100);
    expect(await title.evaluate(el => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight))).toBeLessThan(4);
    await shot(page, 'select' + suffix);
    await page.getByTestId('investigation-incident-option').click();
    await expect(page).toHaveURL(runs);
    await expect(page.getByTestId('investigation-status')).toBeVisible();
    await shot(page, 'analysis' + suffix);
    if (width === 390) await page.getByTestId('investigation-tab-detail').click();
    await page.getByTestId('investigation-open-incident').click();
    await expect(page).toHaveURL(detail);
    expect(state.writes).toHaveLength(1);
    expect(state.unexpected).toEqual([]);
  });
}

test('save requires a separate attestation, preserves bytes and reads the incident evidence back', async ({ page, baseURL }) => {
  const { state, world } = await setup(page, baseURL!, 'admin', { delaySaveMs: 500 });
  await page.goto(detail);
  await collect(page);
  expect(world.posted()).toBeNull();
  await page.getByTestId('incident-collect-save').click();
  await expect(page.getByTestId('incident-collect-cancel')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('incident-collect-saved')).toBeVisible();
  expect(world.attested()).toMatchObject({ incidentId: INCIDENT_ID, kind: 'METRIC_SNAPSHOT' });
  expect(world.posted()).toMatchObject({ contentRef: CONTENT_REF, content: { body: CONTENT_BODY } });
  await page.getByTestId('incident-collect-cancel').click();
  await expect(page.locator('[data-evidence-row="' + evidence + '"]')).toBeVisible();
  expect(state.writes).toHaveLength(3);
  expect(state.reads.filter(p => p === current + '/evidence').length).toBeGreaterThan(1);
  expect(state.unexpected).toEqual([]);
});

test('collection timeout cannot be saved', async ({ page, baseURL }) => {
  const { state, world } = await setup(page, baseURL!, 'admin', { collectOutcome: 'TIMEOUT' });
  await page.goto(detail);
  await collect(page);
  await expect(page.getByTestId('incident-collect-timeout')).toBeVisible();
  await expect(page.getByTestId('incident-collect-save')).toBeDisabled();
  expect(world.posted()).toBeNull();
  expect(state.unexpected).toEqual([]);
});

test('transient failure keeps a stale warning, denial removes cached conclusions and retry recovers', async ({ page, baseURL }) => {
  const { state } = await setup(page, baseURL!);
  await page.goto(runs);
  await expect(page.getByTestId('investigation-status')).toBeVisible();
  state.status = 503;
  await action(page, 'investigation-refresh').click();
  await expect(page.getByTestId('investigation-stale-banner')).toBeVisible();
  state.status = 403;
  await action(page, 'investigation-refresh').click();
  await expect(page.getByTestId('investigation-unavailable')).toBeVisible();
  await expect(page.getByTestId('investigation-status')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('RAW_FIXTURE');
  state.status = 200;
  await action(page, 'investigation-refresh').click();
  await expect(page.getByTestId('investigation-status')).toBeVisible();
  expect(state.writes).toEqual([]);
  expect(state.unexpected).toEqual([]);
});

test('viewer deep links never enable collection or investigation writes', async ({ page, baseURL }) => {
  const { state } = await setup(page, baseURL!, 'viewer');
  await page.goto(detail);
  await expect(page.getByTestId('investigation-status')).toBeVisible();
  await expect(page.getByTestId('incident-collect-open')).toHaveCount(0);
  await page.goto(runs);
  await expect(page.getByTestId('investigation-status')).toBeVisible();
  await expect(page.getByTestId('investigation-start').locator('button:enabled')).toHaveCount(0);
  expect(state.writes).toEqual([]);
  expect(state.unexpected).toEqual([]);
});

for (const width of [390, 1440]) test('incident accessibility at ' + width, async ({ page, baseURL }) => {
  const { state } = await setup(page, baseURL!);
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  for (const url of [detail, runs]) {
    await page.goto(url);
    await expect(page.getByTestId('investigation-status')).toBeVisible();
    const report = await new AxeBuilder({ page }).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();
    expect.soft(report.violations.map(v => [v.id, v.nodes.slice(0, 4).map(n => [n.target, n.failureSummary])])).toEqual([]);
  }
  expect(state.unexpected).toEqual([]);
});
