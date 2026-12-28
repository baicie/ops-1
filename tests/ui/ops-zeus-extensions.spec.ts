import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { externalDirectory } from './support/zeus-targets.mjs';
import { expect, test, type Page } from '@playwright/test';
import {
  adminPath, deepLink, deferred, detailPath, counterId, counterPath, nativeId, nativePath, setupExtensions,
} from './support/zeus-ops-extensions';

test.use({ serviceWorkers: 'block', trace: 'off', video: 'off' });
const button = (page: Page, id: string) => page.getByTestId(id).locator('button');
const link = (page: Page, href: string) => page.locator('a[href="' + href + '"]');
const count = (page: Page, name: string) => page.evaluate(key => Number(sessionStorage.getItem('synthetic.' + key)), name);
const forbiddenGlobals = (page: Page) => page.evaluate(() => ['React', 'ReactDOM'].filter(name => Object.hasOwn(window, name)));
async function ready(page: Page, reading = 1, marker = 'sample-page') {
  const view = page.getByTestId('extension-root').getByTestId(marker);
  await expect(view).toBeVisible();
  await expect(view.getByTestId('sample-output')).toHaveText('sample-' + reading);
}
async function denied(page: Page) {
  await expect(page.getByTestId('extension-denied')).toBeVisible();
  await expect(page.getByTestId('extension-root')).toBeEmpty();
}
async function visibility(page: Page, hidden: boolean) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: value ? 'hidden' : 'visible' });
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test('home opens a route without a menu item and checks the new catalog before loading code', async ({ page, baseURL }) => {
  const state = await setupExtensions(page, baseURL);
  const card = page.getByTestId('business-plugins');
  await page.goto('/app/home');
  await expect(card).toHaveAttribute('data-state', 'ready');
  await expect(card.getByRole('link')).toHaveCount(3);
  const entry = card.locator('[data-entry-plugin="fixture.workspace:native-detail"]');
  await expect(entry).toHaveAttribute('href', detailPath);
  expect(state.lists).toBe(1);
  expect(state.scripts).toEqual([]);
  expect(await forbiddenGlobals(page)).toEqual([]);
  const skip = page.locator('a[href="#main"]');
  await skip.focus();
  await expect(skip).toBeFocused();
  await skip.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
  state.extensions[0].contributions = [];
  await entry.press('Enter');
  await expect(page).toHaveURL(detailPath);
  await denied(page);
  expect(state.lists).toBe(2);
  expect(state.scripts).toEqual([]);
  expect(state.documents).toBe(1);
  expect(state.failures).toEqual([]);
});

test('home distinguishes withheld pages from conflicting declarations and clears them on grant changes', async ({ page, baseURL }) => {
  const state = await setupExtensions(page, baseURL);
  const card = page.getByTestId('business-plugins');
  const [native, counter, admin] = state.extensions;
  const [overview, detail] = native.contributions;
  const conflict = { ...overview, id: 'duplicate' };
  const restricted = { ...detail, requiredCapabilities: ['platform:access'] };
  state.extensions = [{ ...native, contributions: [overview, conflict, restricted] }, admin];
  await page.goto('/app/home');
  await expect(card).toHaveAttribute('data-state', 'partial');
  await expect(card.getByRole('link')).toHaveCount(1);
  await expect(card.getByRole('link')).toHaveAttribute('href', detailPath);
  state.extensions[0].contributions = [overview, conflict];
  await button(page, 'business-plugins-retry').click();
  await expect(card).toHaveAttribute('data-state', 'unavailable');
  await expect(card.getByRole('link')).toHaveCount(0);
  state.extensions[0].contributions = [restricted];
  await button(page, 'business-plugins-retry').click();
  await expect(card).toHaveAttribute('data-state', 'ready');
  await expect(card.getByRole('link')).toHaveAttribute('href', detailPath);
  state.platform = false;
  await visibility(page, true);
  await expect(card.getByRole('link')).toHaveCount(0);
  await visibility(page, false);
  await expect(card).toHaveAttribute('data-state', 'empty');
  await expect(card.getByRole('link')).toHaveCount(0);
  await expect(card).not.toContainText(native.pluginId);
  state.extensions = [admin];
  await page.reload();
  await expect(card).toHaveAttribute('data-state', 'empty');
  state.extensions = [counter];
  await page.reload();
  await expect(card).toHaveAttribute('data-state', 'ready');
  await expect(card.getByRole('link')).toHaveAttribute('href', counterPath);
  expect(state.scripts).toEqual([]);
  expect(state.failures).toEqual([]);
});

test('an anonymous deep link checks access before resolving the deepest workspace page', async ({ page, baseURL }) => {
  const state = await setupExtensions(page, baseURL);
  state.authenticated = false;
  state.platform = false;
  await page.goto(deepLink);
  await expect(page.getByTestId('login-page')).toBeVisible();
  expect(new URL(page.url()).searchParams.get('next')).toBe(deepLink.slice('/app'.length));
  expect(state.lists).toBe(0);
  expect(state.scripts).toEqual([]);
  await page.getByTestId('login-email').fill('reader@example.invalid');
  await page.getByTestId('login-password').fill('synthetic-fixture');
  await button(page, 'login-submit').click();
  await expect(page).toHaveURL(deepLink);
  await ready(page, 1, 'sample-detail');
  await expect(page.getByTestId('sample-page')).toHaveCount(0);
  expect(state.logins).toBe(1);
  expect(state.scripts).toEqual([nativeId]);
  expect(await forbiddenGlobals(page)).toEqual([]);
  await link(page, nativePath).click();
  await ready(page, 2);
  expect(await count(page, 'disposed')).toBe(1);
  expect(await count(page, 'aborted')).toBe(1);
  expect(state.scripts).toEqual([nativeId]);
  expect(state.failures).toEqual([]);
});

test('the workspace menu fetches only metadata, and native views mount and release listeners on demand', async ({ page, baseURL }) => {
  const state = await setupExtensions(page, baseURL);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/app/resources');
  await expect(page.getByTestId('surface-not-yet')).toBeVisible();
  await page.getByTestId('extensions-menu').press('Enter');
  await expect(link(page, nativePath)).toBeVisible();
  await expect(link(page, counterPath)).toBeVisible();
  await expect(link(page, adminPath)).toHaveCount(0);
  expect(state.scripts).toEqual([]);
  expect(await forbiddenGlobals(page)).toEqual([]);
  await link(page, nativePath).click();
  await ready(page);
  expect(state.scripts).toEqual([nativeId]);
  expect(await forbiddenGlobals(page)).toEqual([]);
  await link(page, counterPath).click();
  const counter = page.getByTestId('extension-root').getByTestId('sample-counter');
  await expect(counter).toHaveText('0');
  await counter.press('Enter');
  await expect(counter).toHaveText('1');
  expect(await forbiddenGlobals(page)).toEqual([]);
  expect(await count(page, 'blocked')).toBe(1);
  await link(page, nativePath).click();
  await ready(page, 2);
  await expect(counter).toHaveCount(0);
  expect(await count(page, 'unmounted')).toBe(1);
  expect(state.scripts).toEqual([nativeId, counterId]);
  expect(state.documents).toBe(1);
  expect(state.failures).toEqual([]);
});

test('an obsolete remote entry cannot download code or access the gateway', async ({ page, baseURL }) => {
  const state = await setupExtensions(page, baseURL);
  state.extensions[0].remoteEntry = 'frontend/remoteEntry.js';
  await page.goto(nativePath);
  await denied(page);
  await page.getByTestId('extension-retry').click();
  await expect.poll(() => state.lists).toBeGreaterThan(1);
  await denied(page);
  expect(state.scripts).toEqual([]);
  expect(state.reads).toBe(0);
  expect(await forbiddenGlobals(page)).toEqual([]);
  expect(state.failures).toEqual([]);
});

for (const withdrawn of [false, true]) {
  test('a missing native script needs explicit retry and ' + (withdrawn ? 'honors withdrawal' : 'restores the deep link'),
    async ({ page, baseURL }) => {
      const state = await setupExtensions(page, baseURL);
      const entry = state.extensions[1];
      const requests: string[] = [];
      await page.route(baseURL + entry.assetBase + '/' + entry.remoteEntry, async route => {
        const request = route.request();
        expect(request.method()).toBe('GET');
        expect(request.resourceType()).toBe('script');
        requests.push(request.url());
        if (requests.length > 1) return route.fallback();
        return route.fulfill({ status: 404, contentType: 'text/plain', body: 'missing' });
      });
      await page.goto(counterPath);
      await denied(page);
      expect(requests).toHaveLength(1);
      expect(state.documents).toBe(1);
      expect(state.scripts).toEqual([]);
      const lists = state.lists;
      if (withdrawn) state.extensions = state.extensions.filter(item => item.pluginId !== counterId);
      await page.getByTestId('extension-retry').press('Enter');
      await expect.poll(() => state.lists).toBeGreaterThan(lists);
      if (withdrawn) {
        await expect.poll(() => state.documents).toBe(2);
        await denied(page);
        expect(requests).toHaveLength(1);
        expect(state.scripts).toEqual([]);
      } else {
        await expect(page.getByTestId('sample-counter')).toHaveText('0');
        await expect(page).toHaveURL(counterPath);
        expect(requests).toEqual([requests[0], requests[0]]);
        expect(state.scripts).toEqual([counterId]);
        expect(state.documents).toBe(1);
      }
      expect(await forbiddenGlobals(page)).toEqual([]);
      expect(state.reads + state.logins + state.logouts).toBe(0);
      expect(state.failures).toEqual([]);
    });
}

for (const scenario of ['admin-v1', 'missing-capability', 'tie', 'server-refusal', 'asset-mismatch', 'unrecognized-version', 'withheld']) {
  test('refuses ' + scenario + ' before evaluating any script', async ({ page, baseURL }) => {
    const state = await setupExtensions(page, baseURL);
    const row = state.extensions[0];
    const part = row.contributions[0];
    if (scenario === 'missing-capability') {
      state.platform = false;
      part.requiredCapabilities = ['workspace:access', 'platform:access'];
    }
    if (scenario === 'tie') row.contributions.push({ ...part, id: 'other-page' });
    if (scenario === 'server-refusal') row.rejections.push({
      code: 'NAMESPACE_ESCAPE', detail: '', pluginId: nativeId, contributionId: part.id, kind: part.kind,
    });
    if (scenario === 'asset-mismatch') row.assetBase = '/assets/other-publisher/' + nativeId + '/1.0.0';
    if (scenario === 'unrecognized-version') row.remoteEntry = 'frontend/remoteEntry.zeus-v9.js';
    if (scenario === 'withheld') state.extensions = state.extensions.filter(item => item.pluginId !== nativeId);
    await page.goto(scenario === 'admin-v1' ? adminPath : nativePath);
    await denied(page);
    expect(state.lists).toBeGreaterThan(0);
    expect(state.scripts).toEqual([]);
    expect(state.reads).toBe(0);
    expect(await forbiddenGlobals(page)).toEqual([]);
    expect(state.failures).toEqual([]);
  });
}

test('an account without the Ops application cannot enumerate extension metadata', async ({ page, baseURL }) => {
  const state = await setupExtensions(page, baseURL);
  state.granted = false;
  await page.goto(deepLink);
  await expect(page.getByTestId('ops-gate')).toBeVisible();
  await expect(page.getByTestId('zeus-shell')).toHaveCount(0);
  expect(state.lists).toBe(0);
  expect(state.scripts).toEqual([]);
  expect(state.failures).toEqual([]);
});

test('re-entering the foreground checks the active list without mounting a withdrawn page', async ({ page, baseURL }) => {
  const state = await setupExtensions(page, baseURL);
  await page.goto(nativePath);
  await ready(page);
  const before = state.lists;
  await visibility(page, true);
  await expect(page.getByTestId('sample-page')).toHaveCount(0);
  expect(await count(page, 'disposed')).toBe(1);
  state.extensions = state.extensions.filter(entry => entry.pluginId !== nativeId);
  await visibility(page, false);
  await expect.poll(() => state.documents).toBeGreaterThan(1);
  await denied(page);
  expect(state.lists).toBeGreaterThan(before);
  expect(state.scripts).toEqual([nativeId]);
  expect(state.reads).toBe(1);
  expect(state.failures).toEqual([]);
});

test('removing an additional capability invalidates the previous grant at the foreground check', async ({ page, baseURL }) => {
  await page.clock.install();
  const state = await setupExtensions(page, baseURL);
  state.extensions[0].contributions.forEach(part => { part.requiredCapabilities = ['workspace:access', 'platform:access']; });
  await page.goto(nativePath);
  await ready(page);
  const sessions = state.sessions;
  state.platform = false;
  state.extensions = state.extensions.filter(entry => entry.pluginId !== nativeId);
  await page.clock.fastForward(61_000);
  await expect.poll(() => state.sessions).toBeGreaterThan(sessions);
  await denied(page);
  expect(await count(page, 'aborted')).toBe(1);
  expect(await count(page, 'disposed')).toBe(1);
  expect(state.scripts).toEqual([nativeId]);
  expect(state.reads).toBe(1);
  expect(state.failures).toEqual([]);
});

test('a subject change with identical grants destroys the original activation', async ({ page, baseURL }) => {
  await page.clock.install();
  const state = await setupExtensions(page, baseURL);
  await page.goto(detailPath);
  await ready(page, 1, 'sample-detail');
  state.userId = '10000000-0000-4000-8000-000000000002';
  await page.clock.fastForward(61_000);
  await expect.poll(() => state.documents).toBeGreaterThan(1);
  await ready(page, 2, 'sample-detail');
  expect(await count(page, 'aborted')).toBe(1);
  expect(await count(page, 'disposed')).toBe(1);
  expect(state.scripts).toEqual([nativeId, nativeId]);
  expect(state.failures).toEqual([]);
});

test('the host rejects a captured API and a late read after leaving the original view', async ({ page, baseURL }) => {
  const state = await setupExtensions(page, baseURL);
  await page.goto(nativePath);
  await ready(page);
  const gate = deferred();
  state.paused = gate.wait;
  try {
    await page.getByTestId('sample-refresh').click();
    await expect.poll(() => state.reads).toBe(2);
    await link(page, counterPath).click();
    await expect(page.getByTestId('sample-counter')).toBeVisible();
  } finally { gate.release(); }
  await expect.poll(() => count(page, 'cancelled')).toBe(1);
  expect(await count(page, 'delivered')).toBe(1);
  expect(await count(page, 'blocked')).toBe(1);
  expect(await count(page, 'disposed')).toBe(1);
  await expect(page.getByTestId('sample-output')).toHaveCount(0);
  expect(state.reads).toBe(2);
  expect(state.failures).toEqual([]);
});

for (const lost of [false, true]) test('logout waits for the server and stays anonymous after ' + (lost ? 'loss' : 'success'),
  async ({ page, baseURL }) => {
    const state = await setupExtensions(page, baseURL);
    await page.goto(nativePath);
    await ready(page);
    const gate = deferred();
    state.pendingLogout = gate.wait;
    state.logoutLost = lost;
    const sessions = state.sessions;
    try {
      await button(page, 'sign-out').click();
      await expect.poll(() => state.logouts).toBe(1);
      await expect(page.getByTestId('sample-page')).toHaveCount(0);
      expect(await count(page, 'disposed')).toBe(1);
      expect(await count(page, 'aborted')).toBe(1);
      expect(state.documents).toBe(1);
    } finally { gate.release(); }
    await expect.poll(() => state.documents).toBeGreaterThan(1);
    await expect(page.getByTestId('login-page')).toBeVisible();
    await expect(page).toHaveURL('/app/login');
    await expect(page.getByTestId('login-logout-unconfirmed')).toHaveCount(lost ? 1 : 0);
    if (lost) {
      expect(state.authenticated).toBe(true);
      expect(state.sessions).toBe(sessions);
    }
    expect(state.scripts).toEqual([nativeId]);
    expect(state.reads).toBe(1);
    expect(state.logouts).toBe(1);
    expect(state.failures).toEqual([]);
  });

test('workspace native extension surfaces across widths, themes and languages', async ({ browser, baseURL }) => {
  const repo = fileURLToPath(new URL('../../', import.meta.url));
  const folder = mkdtempSync(join(externalDirectory(repo, process.env.OPS_ZEUS_VISUAL_OUT ?? ''), 'workspace-plugins-'));
  for (const width of [390, 1024, 1440]) for (const theme of ['light', 'dark']) for (const lang of ['en', 'zh-CN']) {
    const page = await browser.newPage({ baseURL, serviceWorkers: 'block',
      viewport: { width, height: width === 390 ? 844 : width === 1024 ? 768 : 900 } });
    try {
      const state = await setupExtensions(page, baseURL);
      await page.addInitScript(({ lang, theme }) => {
        localStorage.setItem('opsweave-locale', lang);
        localStorage.setItem('opsweave-theme', theme);
      }, { lang, theme });
      const snap = async (name: string) => {
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
        await page.screenshot({ path: join(folder, [name, width, theme, lang].join('-') + '.png'),
          animations: 'disabled', fullPage: true });
      };
      state.extensions[0].contributions.push({
        ...state.extensions[0].contributions[0], id: 'long-identifier-'.repeat(5), path: nativePath + '/another',
      });
      await page.goto('/app/home');
      const card = page.getByTestId('business-plugins');
      await expect(card).toHaveAttribute('data-state', 'ready');
      expect(await card.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      const detail = card.locator('a[href="' + detailPath + '"]');
      await detail.focus();
      await expect(detail).toBeFocused();
      expect(state.scripts).toEqual([]);
      await snap('directory');
      await detail.press('Enter');
      await ready(page, 1, 'sample-detail');
      await link(page, nativePath).click();
      await ready(page, 2);
      await expect(page.getByTestId('sample-page')).toHaveAttribute('lang', lang);
      await snap('native');
      await link(page, counterPath).click();
      await expect(page.getByTestId('sample-counter')).toHaveText('0');
      await snap('counter');
      expect(state.failures).toEqual([]);
    } finally { await page.close(); }
  }
});

for (const stage of ['before-read', 'before-delivery']) {
  test('periodic grant and activation checks preserve the current read ' + stage, async ({ page, baseURL }) => {
    await page.clock.install();
    const state = await setupExtensions(page, baseURL);
    await page.goto(nativePath);
    await ready(page);
    const check = deferred();
    const confirm = deferred();
    const reading = deferred();
    const sessions = state.sessions;
    const metadata = state.lists;
    let reviewing = false;
    let verifyingCatalog = false;
    await page.route(baseURL + '/api/v1/auth/me', async route => {
      reviewing = true;
      await check.wait;
      await route.fallback();
    });
    await page.route(baseURL + '/api/v1/extensions', async route => {
      verifyingCatalog = true;
      await confirm.wait;
      await route.fallback();
    });
    try {
      // Cross the 60s recheck boundary inside the read's existing 15s deadline.
      await page.clock.fastForward(55_000);
      if (stage === 'before-delivery') {
        state.paused = reading.wait;
        await page.getByTestId('sample-refresh').click();
        await expect.poll(() => state.reads).toBe(2);
      }
      await page.clock.fastForward(6_000);
      await expect.poll(() => reviewing).toBe(true);
      if (stage === 'before-read') await page.getByTestId('sample-refresh').click();
      else reading.release();
      check.release();
      await expect.poll(() => verifyingCatalog).toBe(true);
      expect(state.sessions).toBe(sessions + 1);
      expect(state.lists).toBe(metadata);
      expect(state.reads).toBe(stage === 'before-read' ? 1 : 2);
      await ready(page);
      confirm.release();
      await ready(page, 2);
      expect(state.reads).toBe(2);
      expect(await count(page, 'mounted')).toBe(1);
      expect(await count(page, 'cancelled')).toBe(0);
      expect(state.failures).toEqual([]);
    } finally { reading.release(); check.release(); confirm.release(); }
  });
}
