import { expect, test, type Page } from '@playwright/test';

import { adminMenu } from './support/admin-menu.mjs';
import { checkPreview, reviewLogin } from './support/preview.mjs';

// G06 exercises surface selection with a real login and synthetic grants,
// contribution metadata and native scripts. No fixture is a signed release.
test.use({ serviceWorkers: 'block', trace: 'off', video: 'off' });

const ADMIN_GRANT = { allowedSurfaces: ['workspace', 'admin'], capabilities: ['platform:access', 'workspace:access'] };
const VIEWER_GRANT = { allowedSurfaces: ['workspace'], capabilities: ['workspace:access'] };

/** One plugin per rule the contract states; the ids only exist inside this spec. */
const CATALOG = 'opsweave.test-catalog';   // surface "admin", well formed
const NOTEBOOK = 'opsweave.test-notebook'; // surface "workspace", well formed
const LEGACY = 'dev.opsweave.test-legacy'; // navigation.item.v1 / route.page.v1
const ESCAPER = 'opsweave.test-escaper';   // v2 path inside another plugin's namespace
const GHOST = 'opsweave.test-ghost';       // v2 with a surface the platform does not have
const RUDE = 'opsweave.test-rude';         // v2 on the bare /admin root
const FLAGGED = 'opsweave.test-flagged';   // well formed, but the server rejected it

const CATALOG_PAGE = `/admin/ext/${CATALOG}/manage`;
const NOTEBOOK_PAGE = `/app/ext/${NOTEBOOK}/board`;
const GHOST_PAGE = `/app/ext/${GHOST}/board`;
const FLAGGED_PAGE = `/admin/ext/${FLAGGED}/manage`;
const LEGACY_CLAIM = '/ext/trusted-team/legacy';
const LEGACY_PAGE = `/admin${LEGACY_CLAIM}`;

function extension(pluginId: string, contributions: unknown[], rejections: unknown[] = []) {
  return {
    pluginId,
    publisher: 'trusted-team',
    version: '0.0.1',
    activationRevision: 7,
    assetBase: `/assets/trusted-team/${pluginId}/0.0.1`,
    remoteEntry: 'frontend/remoteEntry.zeus-v1.js',
    contributions,
    rejections,
  };
}

/**
 * What the stubbed server ships. Several entries are deliberately out of contract,
 * and the viewer test reuses this same body: a server that forgets to filter must still not
 * hand the console to a user without `platform:access`.
 */
const PAYLOAD = [
  extension(CATALOG, [
    { kind: 'route.page.v2', id: 'catalog-page', surface: 'admin', path: CATALOG_PAGE, requiredCapabilities: ['platform:access'] },
    { kind: 'navigation.item.v2', id: 'catalog-nav', surface: 'admin', path: CATALOG_PAGE, titleKey: 'plugin.catalog.title', requiredCapabilities: ['platform:access'] },
  ]),
  extension(NOTEBOOK, [
    { kind: 'route.page.v2', id: 'notebook-page', surface: 'workspace', path: NOTEBOOK_PAGE },
    { kind: 'navigation.item.v2', id: 'notebook-nav', surface: 'workspace', path: NOTEBOOK_PAGE },
  ]),
  // The server stamps `surface` on a v1 contribution too; the client must still treat it as v1.
  extension(LEGACY, [
    { kind: 'route.page.v1', id: 'legacy-page', path: LEGACY_CLAIM, surface: 'admin' },
    { kind: 'navigation.item.v1', id: 'legacy-nav', path: LEGACY_CLAIM, surface: 'admin' },
  ]),
  // Well-formed, but the server refused it: the server's verdict wins over the payload.
  extension(FLAGGED, [
    { kind: 'route.page.v2', id: 'flagged-page', surface: 'admin', path: FLAGGED_PAGE, titleKey: 'plugin.flagged.title' },
    { kind: 'navigation.item.v2', id: 'flagged-nav', surface: 'admin', path: FLAGGED_PAGE },
  ], [
    { code: 'UNEXPECTED_FIELD', pluginId: FLAGGED, contributionId: 'flagged-page', kind: 'route.page.v2', detail: 'titleKey' },
    { code: 'UNEXPECTED_FIELD', pluginId: FLAGGED, contributionId: 'flagged-nav', kind: 'navigation.item.v2', detail: 'titleKey' },
  ]),
  extension(ESCAPER, [
    { kind: 'route.page.v2', id: 'escaper-page', surface: 'admin', path: CATALOG_PAGE },
  ]),
  extension(GHOST, [
    { kind: 'route.page.v2', id: 'ghost-page', surface: 'ops', path: GHOST_PAGE },
  ]),
  extension(RUDE, [
    { kind: 'navigation.item.v2', id: 'rude-nav', surface: 'admin', path: '/admin' },
  ]),
];

/** A remote entry that registers exactly what the host contract asks a plugin for. */
function remoteEntry(pluginId: string, pages: Record<string, string>, navigation: Record<string, { label: string }>): string {
  return `window.__OPSWEAVE_REMOTES__[${JSON.stringify(pluginId)}] = {
    register(host) {
      if (host.pluginId !== ${JSON.stringify(pluginId)} || host.renderer !== 'zeus-v1' || host.signal.aborted) {
        throw Error('INVALID_HOST');
      }
      const pages = Object.entries(${JSON.stringify(pages)});
      const components = Object.fromEntries(pages.map(([id, title]) => [id, container => {
        const heading = document.createElement('h1');
        heading.dataset.testid = 'plugin-page';
        heading.textContent = title;
        container.appendChild(heading);
        return () => heading.remove();
      }]));
      return { components, navigation: ${JSON.stringify(navigation)} };
    }
  };`;
}

const REMOTE_ENTRIES: Record<string, string> = {
  [CATALOG]: remoteEntry(CATALOG, { 'catalog-page': 'Catalog sheet' }, { 'catalog-nav': { label: 'Catalog sheet' } }),
  [NOTEBOOK]: remoteEntry(NOTEBOOK, { 'notebook-page': 'Notebook board' }, { 'notebook-nav': { label: 'Notebook board' } }),
  [LEGACY]: remoteEntry(LEGACY, { 'legacy-page': 'Legacy page' }, { 'legacy-nav': { label: 'Legacy page' } }),
  [ESCAPER]: remoteEntry(ESCAPER, { 'escaper-page': 'Escaper page' }, {}),
  [GHOST]: remoteEntry(GHOST, { 'ghost-page': 'Ghost page' }, {}),
  [RUDE]: remoteEntry(RUDE, {}, { 'rude-nav': { label: 'Rude item' } }),
};

async function harness(page: Page, grant: 'admin' | 'viewer') {
  const pageErrors: string[] = [];
  const scripts: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.name));
  const patchGrant = async (route: import('@playwright/test').Route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const body = await response.json();
    body.access = grant === 'admin' ? ADMIN_GRANT : VIEWER_GRANT;
    body.applications = { applications: [{ applicationId: 'opsweave.ops', permissions: [] }], denied: [] };
    await route.fulfill({ response, json: body });
  };
  await page.route('**/api/v1/auth/me', patchGrant);
  await page.route('**/api/v1/auth/login', patchGrant);
  await page.route('**/api/v1/extensions', route => route.fulfill({ json: PAYLOAD }));
  await page.route('**/assets/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/admin/') || path.startsWith('/app/')) return route.continue();
    const entry = PAYLOAD.find(item => path === item.assetBase + '/' + item.remoteEntry);
    scripts.push(entry?.pluginId ?? 'unknown');
    if (!entry || !Object.hasOwn(REMOTE_ENTRIES, entry.pluginId)) return route.abort();
    return route.fulfill({ contentType: 'application/javascript', body: REMOTE_ENTRIES[entry.pluginId] });
  });
  await reviewLogin(page, checkPreview());
  return { pageErrors, scripts };
}

const link = (page: Page, path: string) => page.locator(`a[href="${path}"]`);
const plugin = (page: Page) => page.getByTestId('extension-root').getByTestId('plugin-page');
async function openExtensions(page: Page, workspace = false) {
  if (workspace) {
    const opener = page.getByTestId('sidebar-trigger').locator('button');
    if (await opener.isVisible()) await opener.click();
  } else await adminMenu(page);
  await page.getByTestId('extensions-menu').press('Enter');
}

test.afterEach(async ({ page }) => {
  // The app keeps polling during teardown; without this an in-flight /auth/me fetch fails
  // with "route.fetch: Test ended" and marks an otherwise passing test red.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test.describe.configure({ mode: 'serial' });

test('an admin contribution reaches the console navigation and its own outlet only', async ({ page }) => {
  const seen = await harness(page, 'admin');
  await openExtensions(page);
  await expect(page.getByTestId('workspace-sidebar')).toHaveCount(0);
  await expect(link(page, CATALOG_PAGE)).toBeVisible();
  await expect(link(page, NOTEBOOK_PAGE)).toHaveCount(0);
  expect(seen.scripts).toEqual([]);
  await link(page, CATALOG_PAGE).click();
  await expect(page).toHaveURL(CATALOG_PAGE);
  await expect(plugin(page)).toHaveText('Catalog sheet');
  expect(seen.scripts).toEqual([CATALOG]);
  expect(seen.pageErrors).toEqual([]);
});

test('a workspace contribution reaches the workspace navigation and the /app/ext outlet', async ({ page }) => {
  const seen = await harness(page, 'admin');
  await adminMenu(page);
  await page.getByTestId('surface-switch-workspace').click();
  await expect(page.getByTestId('workspace-home')).toBeVisible();
  await openExtensions(page, true);
  const workspaceNav = page.getByTestId('workspace-sidebar');
  const notebook = workspaceNav.locator(`a[href="${NOTEBOOK_PAGE}"]`);
  await expect(notebook).toBeVisible();
  await expect(link(page, CATALOG_PAGE)).toHaveCount(0);
  expect(seen.scripts).toEqual([]);
  await notebook.click();
  await expect(page).toHaveURL(NOTEBOOK_PAGE);
  await expect(plugin(page)).toHaveText('Notebook board');
  expect(seen.scripts).toEqual([NOTEBOOK]);
  expect(seen.pageErrors).toEqual([]);
});

test('v1 contribution metadata and its historical /ext URL work with a native script', async ({ page }) => {
  const seen = await harness(page, 'admin');
  await openExtensions(page);
  await expect(link(page, LEGACY_PAGE)).toBeVisible();
  expect(seen.scripts).toEqual([]);
  await page.goto(LEGACY_CLAIM);
  await expect(page).toHaveURL(LEGACY_PAGE);
  await expect(plugin(page)).toHaveText('Legacy page');
  expect(seen.scripts).toEqual([LEGACY]);
  expect(seen.pageErrors).toEqual([]);
});

test('out-of-contract contributions never fetch code or claim a host path', async ({ page }) => {
  const seen = await harness(page, 'admin');
  await page.goto(CATALOG_PAGE);
  await expect(plugin(page)).toHaveText('Catalog sheet');
  await expect(page.getByTestId('extension-denied')).toHaveCount(0);
  await page.goto('/admin');
  await expect(page).toHaveURL('/admin/overview');
  await expect(page.getByTestId('overview-page')).toBeVisible();
  await openExtensions(page);
  await expect(page.getByTestId('nav-nodes')).toBeVisible();
  await expect(link(page, CATALOG_PAGE)).toBeVisible();
  await expect(link(page, FLAGGED_PAGE)).toHaveCount(0);
  for (const path of [FLAGGED_PAGE, GHOST_PAGE]) {
    await page.goto(path);
    await expect(page.getByTestId('extension-denied')).toBeVisible();
    await expect(page.getByTestId('extension-root')).toBeEmpty();
    await expect(plugin(page)).toHaveCount(0);
  }
  await expect(page.getByTestId('workspace-sidebar')).toBeVisible();
  expect(seen.scripts).toEqual([CATALOG]);
  expect(seen.pageErrors).toEqual([]);
});

test('a viewer without platform:access never receives an admin contribution', async ({ page }) => {
  const seen = await harness(page, 'viewer');
  await expect(page).toHaveURL('/app/home');
  await expect(page.getByTestId('workspace-home')).toBeVisible();
  await openExtensions(page, true);
  const notebook = page.getByTestId('workspace-sidebar').locator(`a[href="${NOTEBOOK_PAGE}"]`);
  await expect(notebook).toBeVisible();
  await expect(link(page, CATALOG_PAGE)).toHaveCount(0);
  await expect(link(page, LEGACY_PAGE)).toHaveCount(0);
  expect(seen.scripts).toEqual([]);
  await notebook.click();
  await expect(plugin(page)).toHaveText('Notebook board');
  for (const path of [CATALOG_PAGE, LEGACY_CLAIM]) {
    await page.goto(path);
    await expect(page).toHaveURL('/admin/403');
    await expect(page.getByTestId('forbidden-panel')).toBeVisible();
    await expect(page.getByTestId('admin-shell')).toHaveCount(0);
  }
  expect(seen.scripts).toEqual([NOTEBOOK]);
  expect(seen.pageErrors).toEqual([]);
});
