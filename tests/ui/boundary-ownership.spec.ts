import { expect, test, type Page } from '@playwright/test';
import { adminMenu } from './support/admin-menu.mjs';
import { checkPreview, reviewLogin } from './support/preview.mjs';

// The header reads the platform overview. Failed plugin views, uploads and
// individual panels own their errors and cannot override the platform verdict.
test.use({ serviceWorkers: 'block', trace: 'off', video: 'off' });
const assetBase = '/assets/acme/acme.fixture/1.0.0';
const remoteEntry = 'frontend/remoteEntry.zeus-v1.js';
const asset = assetBase + '/' + remoteEntry;
const path = '/admin/ext/acme.fixture/page';
const EXTENSION = [{
  pluginId: 'acme.fixture', publisher: 'acme', version: '1.0.0', activationRevision: 1,
  assetBase, remoteEntry, contributions: [{ kind: 'route.page.v2', id: 'page', path, surface: 'admin' }],
}];
const OVERVIEW = {
  health: 'READY', nodesTotal: 1, nodesReady: 1, pluginsInstalled: 1, pluginsAvailable: 0,
  instancesReady: 1, instancesTotal: 1, activeDeployments: 1, attention: [], recentEvents: [],
};

async function login(page: Page) {
  const state = { status: 200, health: 'READY' };
  await page.route('**/api/v1/overview', route => route.fulfill({
    status: state.status, json: state.status === 200 ? { ...OVERVIEW, health: state.health } : { code: 'FIXTURE_DOWN' },
  }));
  await page.route('**/api/v1/diagnostics', route => route.fulfill({
    json: { kernel: { version: '0.0.1', database: 'connected', uptimeSeconds: 120 } },
  }));
  await reviewLogin(page, checkPreview());
  return state;
}

const verdict = (page: Page) => page.getByTestId('health-pill').getAttribute('data-verdict');
const nodeIssue = (page: Page, status: number) => page.route('**/api/v1/nodes*', route => route.fulfill({
  status, json: { code: status === 403 ? 'FORBIDDEN' : 'FIXTURE_DOWN' },
}));
const rejected = async (page: Page) => {
  await expect(page.getByTestId('extension-denied')).toBeVisible();
  await expect(page.getByTestId('extension-root')).toBeEmpty();
};
async function visitExtension(page: Page, script?: string) {
  let requests = 0;
  await page.route('**/api/v1/extensions', route => route.fulfill({ json: EXTENSION }));
  await page.route('**' + asset, route => {
    requests++;
    return script
      ? route.fulfill({ contentType: 'application/javascript', body: script })
      : route.fulfill({ status: 404, body: 'not found' });
  });
  await page.goto(path);
  return () => requests;
}

async function openOverview(page: Page) {
  await adminMenu(page);
  await page.getByTestId('nav-overview').click();
  await expect(page.getByTestId('overview-observed')).toBeVisible();
}

test('a 503 platform reading marks the chrome unavailable until a new route gets valid data', async ({ page }) => {
  const state = await login(page);
  state.status = 503;
  await nodeIssue(page, 503);
  await page.goto('/admin/nodes');
  await expect(page.locator('[data-async-state="error"]')).toBeVisible();
  await expect.poll(() => verdict(page)).toBe('unavailable');
  state.status = 200;
  await openOverview(page);
  await expect.poll(() => verdict(page)).toBe('ready');
});

test('a plugin load failure leaves the platform reading intact', async ({ page }) => {
  await login(page);
  const requests = await visitExtension(page);
  await rejected(page);
  expect(requests()).toBe(1);
  await expect.poll(() => verdict(page)).toBe('ready');
});

test('a failed native mount recovers only after an explicit retry in a clean document', async ({ page }) => {
  const state = await login(page);
  state.health = 'ATTENTION';
  const requests = await visitExtension(page, `window.__OPSWEAVE_REMOTES__['acme.fixture'] = {
    register(host) {
      if (host.renderer !== 'zeus-v1' || host.pluginId !== 'acme.fixture' || host.signal.aborted) throw Error('INVALID_HOST');
      return { components: { page(container) {
        if (!sessionStorage.getItem('fixture.recover')) throw Error('fixture render failure');
        const view = document.createElement('div');
        view.dataset.testid = 'plugin-recovered';
        view.textContent = '✓';
        container.appendChild(view);
        return () => view.remove();
      } } };
    }
  };`);
  await rejected(page);
  await expect.poll(() => verdict(page)).toBe('attention');
  expect(requests()).toBe(1);
  await page.evaluate(() => sessionStorage.setItem('fixture.recover', 'yes'));
  state.health = 'READY';
  await page.getByTestId('extension-retry').click();
  await expect(page.getByTestId('plugin-recovered')).toBeVisible();
  await expect(page.getByTestId('extension-denied')).toHaveCount(0);
  await expect.poll(() => verdict(page)).toBe('ready');
  expect(requests()).toBe(2);
});

test('a 403 platform reading and a 403 node response are both visible', async ({ page }) => {
  const state = await login(page);
  state.status = 403;
  await nodeIssue(page, 403);
  await page.goto('/admin/nodes');
  await expect(page.locator('[data-async-state="forbidden"]')).toBeVisible();
  await expect.poll(() => verdict(page)).toBe('forbidden');
});

test('signing out and back in does not inherit the previous body verdict', async ({ page }) => {
  const state = await login(page);
  state.status = 503;
  await nodeIssue(page, 503);
  await page.goto('/admin/nodes');
  await expect(page.locator('[data-async-state="error"]')).toBeVisible();
  await expect.poll(() => verdict(page)).toBe('unavailable');
  await adminMenu(page);
  await page.getByTestId('sign-out').locator('button').click();
  await expect(page.getByTestId('login-email')).toBeVisible();
  state.status = 200;
  await page.unroute('**/api/v1/nodes*');
  await reviewLogin(page, checkPreview());
  await page.goto('/admin/overview');
  await expect(page.getByTestId('overview-observed')).toBeVisible();
  await expect.poll(() => verdict(page)).toBe('ready');
});

test('a failed upload inside the wizard does not mark the platform unavailable', async ({ page }) => {
  await login(page);
  await page.route('**/api/v1/plugins/packages', route => route.fulfill({ status: 500, json: { code: 'FIXTURE_UPLOAD' } }));
  await page.goto('/admin/plugins/install');
  await expect.poll(() => verdict(page)).toBe('ready');
  await page.getByTestId('install-file').setInputFiles({ name: 'fixture.zip', mimeType: 'application/zip', buffer: Buffer.from('PK fixture') });
  await expect(page.locator('[data-install-error]')).toBeVisible();
  await expect.poll(() => verdict(page)).toBe('ready');
});

test('client-side navigation gets the current verdict and the destination body error', async ({ page }) => {
  const state = await login(page);
  state.status = 503;
  await nodeIssue(page, 503);
  await page.goto('/admin/nodes');
  await expect(page.locator('[data-async-state="error"]')).toBeVisible();
  await expect.poll(() => verdict(page)).toBe('unavailable');
  state.status = 200;
  await openOverview(page);
  await expect.poll(() => verdict(page)).toBe('ready');
  await page.goBack();
  await expect(page.locator('[data-async-state="error"]')).toBeVisible();
  await expect.poll(() => verdict(page)).toBe('ready');
});

test('a missing plugin is still refused after visiting another page and returning by history', async ({ page }) => {
  await login(page);
  const requests = await visitExtension(page);
  await rejected(page);
  await expect.poll(() => verdict(page)).toBe('ready');
  await openOverview(page);
  await page.goBack();
  await rejected(page);
  expect(requests()).toBe(2);
  await expect.poll(() => verdict(page)).toBe('ready');
});

test('a section refusal stays in its panel and leaves the chrome alone', async ({ page }) => {
  await login(page);
  await page.route('**/api/v1/settings/runtime-policies', route => route.fulfill({ status: 403, json: { code: 'FORBIDDEN' } }));
  await page.goto('/admin/settings');
  await expect(page.getByTestId('settings-policies').locator('[data-async-state="forbidden"]')).toBeVisible();
  await expect.poll(() => verdict(page)).toBe('ready');
});
