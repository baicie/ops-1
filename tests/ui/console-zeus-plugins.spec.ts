import { adminMenu } from './support/admin-menu.mjs';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { externalDirectory } from './support/zeus-targets.mjs';
import {
  catalog, datasetId, datasets, greeting, hello, hold, integration, pluginFixture, repository, screens, sources,
} from './support/zeus-plugin-fixture';

test.use({ serviceWorkers: 'block' });
type Screen = typeof screens[number];
const action = (page: Page, id: string) => page.getByTestId(id).locator('button');
const link = (page: Page, screen: Screen) => page.locator('a[href="' + screen.route + '"]').first();
let out: string;
test.beforeAll(() => {
  out = mkdtempSync(join(externalDirectory(repository, process.env.OPS_ZEUS_VISUAL_OUT ?? ''), 'plugins-'));
});

async function ready(page: Page, screen: Screen) {
  await expect(page).toHaveURL(screen.route);
  const view = page.getByTestId('extension-root').getByTestId(screen.marker);
  await expect(view).toBeVisible();
  if (screen === hello) await expect(view.getByTestId('hello-response')).toContainText('TypeScript');
  if (screen === catalog) await expect(view.locator('[data-dataset-id="' + datasetId + '"]')).toBeVisible();
  if (screen === integration) {
    await expect(view.getByTestId('integration-source-row')).toHaveCount(1);
    await expect(view.getByTestId('integration-empty-runs')).toBeVisible();
  }
  await expect(view.getByRole('alert')).toHaveCount(0);
  await page.waitForFunction(() => [...document.querySelectorAll('zw-button')].every(node =>
    !node.getClientRects().length || node.querySelector('button')));
  await page.evaluate(() => document.fonts.ready);
}

async function open(page: Page, screen: Screen) {
  await page.goto(screen.route);
  await ready(page, screen);
}
async function screenshot(page: Page, name: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), name).toBeLessThanOrEqual(1);
  await expect(page.locator('body')).not.toContainText(/RAW_GATEWAY_FAILURE|PREVIEW_PRIVATE_VALUE|local-fixture/);
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', fullPage: true });
}
async function viewport(page: Page, width: number) {
  await page.setViewportSize({ width, height: width === 390 ? 844 : width === 1024 ? 768 : 900 });
}

for (const width of [1440, 1024, 390]) for (const theme of ['light', 'dark']) for (const lang of ['en', 'zh-CN']) {
  const suffix = '-' + width + '-' + theme + '-' + lang;
  test('native plugin pages' + suffix, async ({ page, baseURL }) => {
    const state = await pluginFixture(page, baseURL);
    await viewport(page, width);
    await page.addInitScript(({ lang, theme }) => {
      localStorage.setItem('opsweave-locale', lang);
      localStorage.setItem('opsweave-theme', theme);
    }, { lang, theme });
    for (const screen of screens) {
      const before = state.assets.length;
      await open(page, screen);
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.getByTestId(screen.marker)).toHaveAttribute('lang', lang);
      await screenshot(page, screen.slug + suffix);
      expect(state.assets.slice(before), screen.slug).toEqual([screen.asset]);
      expect(state.errors).toEqual([]);
      expect(state.posts).toEqual([]);
    }
  });
}

test('echo uses a single bound POST, clears rejected data and recovers by reading', async ({ page, baseURL }) => {
  const state = await pluginFixture(page, baseURL);
  await open(page, hello);
  await action(page, 'hello-echo').press('Enter');
  await expect(page.getByTestId('hello-response')).toContainText('"deliveredSignedContext": true');
  expect(state.posts).toEqual([greeting + '/echo']);
  state.denied = greeting;
  await action(page, 'hello-refresh').click();
  await expect(page.getByTestId(hello.marker).getByRole('alert')).toBeVisible();
  await expect(page.getByTestId('hello-response')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('RAW_GATEWAY_FAILURE');
  await expect(action(page, 'hello-echo')).toBeDisabled();
  state.denied = '';
  await action(page, 'hello-refresh').click();
  await ready(page, hello);
  expect(state.posts).toHaveLength(1);
  expect(state.errors).toEqual([]);
});

test('catalog confirms compatible schema publication and resolves quality, records and lineage', async ({ page, baseURL }) => {
  const state = await pluginFixture(page, baseURL);
  await open(page, catalog);
  await page.locator('[data-dataset-id="' + datasetId + '"] button').press('Enter');
  const fields = page.getByTestId('catalog-draft-fields');
  await expect(fields).toHaveAttribute('data-draft-state', 'ready');
  const draft = JSON.parse(await fields.inputValue());
  draft.push({ name: 'region', ordinal: draft.length, type: 'string', nullable: true });
  await fields.fill(JSON.stringify(draft, null, 2));
  await action(page, 'catalog-create-draft').click();
  await expect(page.getByTestId('catalog-schema-diff')).toContainText('"compatible": true');
  await action(page, 'catalog-publish-draft').click();
  const history = page.getByTestId('catalog-schema-revisions');
  await expect(history).toContainText('"schemaRevision": 2');
  await expect(history).not.toContainText('DRAFT');
  await expect(fields).toHaveAttribute('data-draft-state', 'ready');
  await action(page, 'catalog-load-records').click();
  await expect(page.getByTestId('catalog-records')).toContainText('sample-01');
  await action(page, 'quality-create-rule').click();
  await expect(page.locator('[data-rule-id]')).toHaveCount(1);
  await action(page, 'quality-start-run').click();
  await expect(page.getByTestId('quality-run-detail')).toContainText('FAILED');
  await page.locator('[data-lineage-id] button').click();
  await expect(page.getByTestId('catalog-lineage-detail')).toContainText('NOT_CAPTURED');
  const root = datasets + '/' + datasetId;
  expect(state.posts).toEqual(['/schemas/drafts', '/schemas/2/publish', '/quality-rules', '/quality-runs'].map(path => root + path));
  await screenshot(page, 'catalog-revision-quality-lineage');
  state.denied = root + '/records';
  await action(page, 'catalog-load-records').click();
  await expect(page.getByTestId('catalog-dataset-detail')).toHaveCount(0);
  await expect(page.getByTestId('catalog-notice')).toBeVisible();
  await expect(page.locator('body')).not.toContainText(/sample-01|RAW_GATEWAY_FAILURE/);
  expect(state.errors).toEqual([]);
});

test('integration validates source, redacts previews and retains quality and lineage together', async ({ page, baseURL }) => {
  const state = await pluginFixture(page, baseURL);
  await open(page, integration);
  await action(page, 'integration-select-source').click();
  await action(page, 'integration-test').click();
  await expect(page.getByTestId('integration-preview-result')).toContainText('latencyMs');
  await action(page, 'integration-discover').click();
  await expect(page.getByTestId('integration-discovery')).toContainText('observed_at');
  await action(page, 'integration-preview').click();
  await expect(page.getByTestId('integration-preview-result')).toContainText('"readOnly": true');
  await expect(page.getByTestId('integration-preview-result')).not.toContainText('PREVIEW_PRIVATE_VALUE');
  await page.getByTestId('integration-dataset-id').fill(datasetId);
  await action(page, 'integration-publish-spec').click();
  await action(page, 'integration-run').click();
  await expect(page.getByTestId('integration-run-row')).toContainText('SUCCEEDED');
  await action(page, 'integration-show-quality').click();
  await expect(page.getByTestId('integration-quality')).toContainText('"total": 2');
  await action(page, 'integration-show-lineage').click();
  await expect(page.getByTestId('integration-lineage')).toContainText(datasetId);
  await expect(page.getByTestId('integration-quality')).toBeVisible();
  expect(state.posts.map(path => path.split('/').at(-1))).toEqual(['test', 'discover', 'preview', 'ingestion-specs', 'runs']);
  await screenshot(page, 'integration-run-quality-lineage');
  state.denied = sources;
  await action(page, 'integration-refresh').click();
  await expect(page.getByTestId(integration.marker).getByRole('alert')).toBeVisible();
  for (const id of ['source-row', 'selected', 'preview-result', 'run-row', 'quality', 'lineage']) {
    await expect(page.getByTestId('integration-' + id)).toHaveCount(0);
  }
  await expect(page.locator('body')).not.toContainText('RAW_GATEWAY_FAILURE');
  expect(state.errors).toEqual([]);
});

for (const screen of screens) test('withheld ' + screen.slug + ' cannot load its bundle or request data', async ({ page, baseURL }) => {
  const state = await pluginFixture(page, baseURL);
  state.extensions = state.extensions.filter(entry => entry.pluginId !== screen.view.pluginId);
  await page.goto(screen.route);
  await expect(page.getByTestId('extension-denied')).toBeVisible();
  await expect(page.getByTestId(screen.marker)).toHaveCount(0);
  expect(state.lists).toBeGreaterThan(0);
  expect(state.assets).toEqual([]);
  expect(state.gateway).toEqual([]);
  expect(state.errors).toEqual([]);
});

test('an obsolete entry is refused before downloading a script or exposing a renderer', async ({ page, baseURL }) => {
  const state = await pluginFixture(page, baseURL);
  state.extensions = [{ ...hello.view, remoteEntry: 'frontend/remoteEntry.js' }];
  await page.goto(hello.route);
  await expect(page.getByTestId('extension-denied')).toBeVisible();
  await expect(page.getByTestId('extension-root')).toBeEmpty();
  expect(state.lists).toBeGreaterThan(0);
  expect(state.assets).toEqual([]);
  expect(state.gateway).toEqual([]);
  expect(state.errors).toEqual([]);
  expect(await page.evaluate(() => ['React', 'ReactDOM'].filter(name => Object.hasOwn(window, name)))).toEqual([]);
});

test('language change remounts without downloading the script twice and invalidates old actions', async ({ page, baseURL }) => {
  const state = await pluginFixture(page, baseURL);
  await page.addInitScript(() => localStorage.setItem('opsweave-locale', 'en'));
  await open(page, hello);
  const old = await page.getByTestId('hello-echo').elementHandle();
  await adminMenu(page);
  await page.getByTestId('language-switcher').selectOption('zh-CN');
  await expect(page.getByTestId(hello.marker)).toHaveAttribute('lang', 'zh-CN');
  await ready(page, hello);
  expect(await old.evaluate(node => node.isConnected)).toBe(false);
  await old.evaluate(node => node.dispatchEvent(new CustomEvent('press')));
  await link(page, catalog).click();
  await ready(page, catalog);
  await expect(page.getByTestId(hello.marker)).toHaveCount(0);
  expect(state.assets).toEqual([hello.asset, catalog.asset]);
  expect(state.posts).toEqual([]);
  expect(state.errors).toEqual([]);
  await old.dispose();
});

test('route disposal ignores a late response after another plugin has mounted', async ({ page, baseURL }) => {
  const state = await pluginFixture(page, baseURL);
  await open(page, hello);
  const gate = hold();
  state.pause = { path: greeting, wait: gate.wait };
  try {
    await action(page, 'hello-refresh').click();
    await expect.poll(() => state.gateway.filter(path => path === greeting).length).toBe(2);
    await link(page, integration).click();
    await ready(page, integration);
  } finally { gate.release(); }
  await action(page, 'integration-refresh').click();
  await ready(page, integration);
  await expect(page.getByTestId(hello.marker)).toHaveCount(0);
  await expect(page.getByTestId('hello-response')).toHaveCount(0);
  expect(state.posts).toEqual([]);
  expect(state.errors).toEqual([]);
});

test('focus revalidation drops a revoked activation before reloading the document', async ({ page, baseURL }) => {
  const state = await pluginFixture(page, baseURL);
  await open(page, catalog);
  const before = { sessions: state.sessions, lists: state.lists, navigations: state.navigations, reads: state.gateway.length };
  state.extensions = state.extensions.filter(entry => entry.pluginId !== catalog.view.pluginId);
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await expect.poll(() => state.navigations).toBeGreaterThan(before.navigations);
  await expect(page.getByTestId('extension-denied')).toBeVisible();
  await expect(page.getByTestId(catalog.marker)).toHaveCount(0);
  expect(state.sessions).toBeGreaterThan(before.sessions);
  expect(state.lists).toBeGreaterThan(before.lists);
  expect(state.assets).toEqual([catalog.asset]);
  expect(state.gateway).toHaveLength(before.reads);
  expect(state.errors).toEqual([]);
});

test('a lost acknowledgement cannot silently replay an echo', async ({ page, baseURL }) => {
  const state = await pluginFixture(page, baseURL);
  await open(page, hello);
  state.unavailable = greeting + '/echo';
  await action(page, 'hello-echo').click();
  await expect(page.getByTestId(hello.marker).getByRole('alert')).toBeVisible();
  await expect(action(page, 'hello-echo')).toBeDisabled();
  await action(page, 'hello-refresh').click();
  await ready(page, hello);
  expect(state.posts).toEqual([greeting + '/echo']);
  expect(state.errors).toEqual([]);
});

for (const width of [390, 1440]) test('native extension accessibility ' + width, async ({ page, baseURL }) => {
  const state = await pluginFixture(page, baseURL);
  await viewport(page, width);
  for (const screen of screens) {
    await open(page, screen);
    const report = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect.soft(report.violations.map(v => [v.id, v.nodes.slice(0, 2).map(node => node.target)]), screen.slug).toEqual([]);
  }
  expect(state.errors).toEqual([]);
});

for (const lost of [false, true]) test('logout awaits the only server attempt before unloading extensions ' + lost, async ({ page, baseURL }) => {
  const state = await pluginFixture(page, baseURL);
  state.loseLogout = lost;
  await open(page, hello);
  const navigations = state.navigations;
  const sessions = state.sessions;
  await adminMenu(page);
  await action(page, 'sign-out').click();
  await expect.poll(() => state.navigations).toBeGreaterThan(navigations);
  await expect(page).toHaveURL('/admin/login');
  await expect(page.locator('input[type=password]')).toBeVisible();
  if (lost) {
    await expect(page.getByTestId('login-logout-unconfirmed')).toBeVisible();
    expect(state.sessions).toBe(sessions);
  }
  expect(state.logouts).toBe(1);
  expect(state.signedOut).toBe(!lost);
  expect(state.errors).toEqual([]);
  expect(state.assets).toEqual([hello.asset]);
});

test('legacy extension settings keep tab only and never call the business gateway', async ({ page, baseURL }) => {
  const state = await pluginFixture(page, baseURL);
  const path = hello.route.slice('/admin'.length) + '/settings';
  await page.route(url => url.origin === baseURL && url.pathname === path, async route => {
    // Vite preview has no Kernel fallback outside /admin. Reuse the exact host document.
    const response = await route.fetch({ url: baseURL + '/admin/index.html', maxRedirects: 0 });
    await route.fulfill({ response });
  });
  await page.goto(path + '?tab=info&next=/app/home&redirect=/admin/login');
  await expect(page).toHaveURL(hello.route + '/settings?tab=info');
  await expect(page.getByTestId('extension-root').getByTestId('hello-settings')).toBeVisible();
  await expect(page.getByTestId('hello-page')).toHaveCount(0);
  await screenshot(page, 'settings-legacy');
  expect(state.gateway).toEqual([]);
  expect(state.assets).toEqual([hello.asset]);
  expect(state.errors).toEqual([]);
});

for (const fault of ['workspace', 'missing-parent', 'duplicate', 'withheld']) {
  test('refuses settings with ' + fault + ' before script execution', async ({ page, baseURL }) => {
    const state = await pluginFixture(page, baseURL);
    const entry = structuredClone(hello.view);
    const section = entry.contributions.find(item => item.kind === 'settings.section.v1')!;
    if (fault === 'workspace') section.surface = 'workspace';
    if (fault === 'duplicate') entry.contributions.push({ ...section, id: 'other' });
    if (fault === 'missing-parent') entry.contributions = [section];
    if (fault === 'withheld') Object.assign(entry, { rejections: [{
      code: 'FORBIDDEN', pluginId: entry.pluginId, contributionId: section.id, kind: section.kind, detail: '',
    }] });
    state.extensions = [entry];
    await page.goto(hello.route + '/settings');
    await expect(page.getByTestId('extension-denied')).toBeVisible();
    expect(state.assets).toEqual([]);
    expect(state.gateway).toEqual([]);
    expect(state.errors).toEqual([]);
  });
}
