// Receives only ephemeral local accounts via stdin from zeus-local.py.
// Use actual Kernel responses. No browser recording or authentication artifacts.
import { adminMenu } from '../ui/support/admin-menu.mjs';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { externalDirectory } from '../ui/support/zeus-targets.mjs';

const { origin, admin, viewer, output, workspace } = JSON.parse(readFileSync(0, 'utf8'));
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const dir = externalDirectory(process.cwd(), output);
const browser = await chromium.launch();
const records = [];
let stage = 'start';
let status = [];
const matrix = [{ width: 390, height: 844 }, { width: 1024, height: 768 }, { width: 1440, height: 900 }];

async function visit(page, path) {
  await page.goto(origin + path, { waitUntil: 'domcontentloaded' });
  assert.equal(new URL(page.url()).origin, origin);
}
async function shot(page, name) {
  stage = name;
  // The custom element registers before its lazy renderer is ready.
  await page.waitForFunction(() => [...document.querySelectorAll('zw-button.ow-zeus-button')]
    .every(host => !host.getClientRects().length || host.querySelector(':scope > button[part="button"]')));
  await page.evaluate(() => document.fonts.ready);
  const metrics = await page.evaluate(() => ({
    lang: document.documentElement.lang, theme: document.documentElement.dataset.theme,
    width: innerWidth, overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth),
  }));
  if (!workspace) await expect(page.getByTestId('language-switcher')).toHaveValue(metrics.lang);
  if (name.startsWith('login-')) {
    const brand = page.getByTestId('login-brand');
    if (metrics.width === 1440) await expect(brand).toBeVisible();
    else await expect(brand).toBeHidden();
    const box = await page.getByTestId('login-form').boundingBox();
    assert.ok(box && box.y > 0 && box.y + box.height <= page.viewportSize().height);
  }
  assert.equal(metrics.overflow, 0);
  assert.equal(name.endsWith('-' + metrics.theme + '-' + metrics.lang), true);
  await page.screenshot({ path: join(dir, name + '.png'), fullPage: !name.startsWith('drawer-'), animations: 'disabled' });
  records.push({ name, ...metrics });
}
async function signIn(page, account) {
  stage = 'login';
  await expect(page.getByTestId('login-email')).toBeVisible({ timeout: 15000 });
  assert.equal(new URL(page.url()).origin, origin);
  await page.getByTestId('login-email').fill(account.email);
  await page.getByTestId('login-password').fill(account.password);
  await page.getByTestId('login-submit').locator('button').click();
}
async function workspaceCase(page, viewport, theme, lang) {
  const suffix = '-' + viewport.width + '-' + theme + '-' + lang;
  stage = 'workspace-login';
  await visit(page, '/app/home');
  await expect(page.getByTestId('login-email')).toBeVisible({ timeout: 15000 });
  await shot(page, 'login' + suffix);
  await signIn(page, admin);
  stage = 'workspace-home';
  await expect(page.getByTestId('workspace-home')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('business-platform')).toHaveAttribute('data-state', 'ready');
  await expect(page.getByTestId('business-plugins')).not.toHaveAttribute('data-state', 'loading');
  await expect(page.getByTestId('workspace-to-admin')).toBeVisible();
  await shot(page, 'home' + suffix);
  stage = 'workspace-keyboard';
  if (viewport.width <= 1024) {
    const trigger = page.getByTestId('sidebar-trigger').locator('button');
    await trigger.press('Enter');
    await expect(page.getByRole('dialog')).toBeVisible();
    await shot(page, 'drawer' + suffix);
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await trigger.press('Space');
  }
  await page.getByTestId('nav-resources').press('Enter');
  stage = 'workspace-resources';
  await expect(page.getByTestId('surface-not-yet')).toHaveAttribute('data-capability', 'resources');
  await expect(page.locator('#main')).toBeFocused();
  await shot(page, 'resources' + suffix);
  await page.getByTestId('back-to-workspace').click();
  await expect(page.getByTestId('workspace-home')).toBeVisible();
  stage = 'workspace-admin';
  await page.getByTestId('workspace-to-admin').click();
  await expect(page.getByTestId('overview-observed')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('language-switcher')).toHaveValue(lang);
  await adminMenu(page);
  await page.getByTestId('surface-switch-workspace').click();
  await expect(page.getByTestId('workspace-home')).toBeVisible();
  assert.equal(new URL(page.url()).origin, origin);
  stage = 'workspace-sources';
  await visit(page, '/app/sources');
  const sources = page.getByTestId('sources-page');
  await expect(sources).toBeVisible();
  await expect(sources.locator('[data-async-state="empty"]')).toBeVisible();
  await expect(sources.getByTestId('sources-install')).toBeVisible();
  await expect(page.getByTestId('nav-sources')).toHaveCount(0);
  await shot(page, 'sources' + suffix);
  await visit(page, '/app/reports');
  await expect(page.getByTestId('surface-not-yet')).toHaveAttribute('data-capability', 'reports');
  await shot(page, 'reports' + suffix);
  await visit(page, '/app');
  await expect(page.getByTestId('surface-not-yet')).toHaveAttribute('data-capability', 'reports');
  await page.getByTestId('sign-out').locator('button').click();
  await expect(page.getByTestId('login-email')).toBeVisible();
}

async function activityCase(page, suffix) {
  stage = 'activity-navigation';
  await adminMenu(page);
  await page.getByTestId('nav-activity').press('Enter');
  const rows = page.getByTestId('activity-disclosure');
  await expect(page.getByTestId('activity-count')).toBeVisible({ timeout: 15000 });
  await expect(rows.first()).toBeVisible();
  await rows.first().press('Enter');
  await expect(page.getByTestId('activity-detail')).toBeVisible();
  await shot(page, 'activity' + suffix);
  stage = 'activity-search';
  const search = page.getByTestId('activity-search');
  await search.fill('unmatched-local-filter');
  await expect(page.locator('[data-empty-state="filtered"]')).toBeVisible();
  await expect(page.getByTestId('activity-detail')).toHaveCount(0);
  assert.equal(new URL(page.url()).search, '');
  await page.getByTestId('activity-clear').locator('button').click();
  await expect(search).toHaveValue('');
  stage = 'activity-filter';
  await page.getByTestId('activity-filter-toggle').click();
  const choice = page.getByTestId('filter-subject');
  const filtered = page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/audit'
    && new URL(r.url()).searchParams.get('subjectType') === 'node');
  await choice.selectOption('node');
  assert.equal((await filtered).status(), 200);
  await expect(page.getByTestId('activity-count')).toBeVisible();
  await expect(choice).toHaveValue('node');
  assert.equal(new URL(page.url()).search, '?subjectType=node');
  await shot(page, 'activity-filter' + suffix);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('activity-filter-toggle')).toBeFocused();
  stage = 'activity-bookmark';
  await page.reload();
  await expect(page.getByTestId('activity-count')).toBeVisible();
  assert.equal(new URL(page.url()).search, '?subjectType=node');
  await visit(page, '/activity');
  await expect(rows.first()).toBeVisible({ timeout: 15000 });
  assert.equal(new URL(page.url()).pathname, '/admin/activity');
  await adminMenu(page);
  await page.getByTestId('nav-overview').click();
  await expect(page.getByTestId('overview-observed')).toBeVisible();
}

async function matrixCase(viewport, theme, lang) {
  status = [];
  const context = await browser.newContext({ viewport, storageState: {
    cookies: [], origins: [{ origin, localStorage: [
      { name: 'opsweave-locale', value: lang }, { name: 'opsweave-theme', value: theme },
    ] }],
  } });
  try {
    const unexpected = [];
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      unexpected.push('origin');
      return route.abort();
    });
    const page = await context.newPage();
    let reads = 0;
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.origin !== origin) unexpected.push('origin');
      if (url.pathname === '/api/v1/overview') reads++;
    });
    page.on('pageerror', () => unexpected.push('pageerror'));
    page.on('response', response => {
      const path = new URL(response.url()).pathname;
      const kind = ['/api/v1/auth/me', '/api/v1/auth/login', '/api/v1/overview', '/api/v1/audit'].indexOf(path);
      if (kind >= 0 && status.length < 12) status.push([['me', 'login', 'overview', 'audit'][kind], response.status()]);
    });
    if (workspace) {
      await workspaceCase(page, viewport, theme, lang);
      assert.deepEqual(unexpected, []);
      console.log(JSON.stringify({ event: 'console-workspace', viewport: viewport.width, theme, lang }));
      return;
    }
    const suffix = '-' + viewport.width + '-' + theme + '-' + lang;
    stage = 'anonymous';
    await visit(page, '/admin/overview');
    await expect(page.getByTestId('login-email')).toBeVisible({ timeout: 20000 });
    assert.equal(reads, 0);
    await shot(page, 'login' + suffix);
    await signIn(page, admin);
    stage = 'authenticated';
    await expect(page.getByTestId('overview-observed')).toBeVisible({ timeout: 20000 });
    assert.equal(new URL(page.url()).pathname, '/admin/overview');
    assert.equal(reads, 1);
    await shot(page, 'overview' + suffix);
    await activityCase(page, suffix);
    const afterActivity = reads;
    if (theme === 'dark' && lang === 'zh-CN') {
      stage = 'preferences';
      await adminMenu(page);
      await page.getByTestId('language-switcher').selectOption('en');
      await page.getByTestId('theme-toggle').locator('button').click();
      await adminMenu(page, false);
      await expect(page.locator('html')).toHaveAttribute('lang', 'en');
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
      assert.equal(reads, afterActivity);
      const refreshed = page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/overview');
      await page.getByTestId('overview-refresh').locator('button').press('Enter');
      assert.equal((await refreshed).status(), 200);
      stage = 'unknown-route';
      await visit(page, '/admin/route-does-not-exist');
      await expect(page.getByTestId('not-found')).toBeVisible();
      await expect(page.getByTestId('overview-page')).toHaveCount(0);
    }
    stage = 'logout';
    await adminMenu(page);
    await page.getByTestId('sign-out').locator('button').click();
    await expect(page.getByTestId('login-page')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('overview-page')).toHaveCount(0);
    await visit(page, '/admin/overview');
    const before = reads;
    await signIn(page, viewer);
    stage = 'forbidden';
    await expect(page.getByTestId('forbidden-panel')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('overview-page')).toHaveCount(0);
    const steps = page.getByTestId('forbidden-recovery').locator('li > div');
    await expect(steps).toHaveCount(3);
    assert.ok(await steps.evaluateAll(items => items.every(item => item.clientWidth >= 200)));
    await page.getByTestId('forbidden-retry').locator('button').press('Enter');
    await expect(page.getByTestId('forbidden-retry-result')).toHaveAttribute('data-still-denied', 'true');
    assert.equal(reads, before);
    if (theme === 'dark' && lang === 'zh-CN') {
      await page.getByTestId('theme-toggle').locator('button').click();
      await page.getByTestId('language-switcher').selectOption(lang);
    }
    await shot(page, 'forbidden' + suffix);
    assert.deepEqual(unexpected, []);
    console.log(JSON.stringify({ event: 'console-matrix', viewport: viewport.width, theme, lang, reads }));
  } finally {
    await context.close();
  }
}

try {
  for (const viewport of matrix) for (const theme of ['light', 'dark']) {
    for (const lang of ['en', 'zh-CN']) await matrixCase(viewport, theme, lang);
  }
  assert.equal(records.length, workspace ? 68 : 60);
  writeFileSync(join(dir, 'geometry.json'), JSON.stringify(records, null, 2), { flag: 'wx' });
} catch (err) {
  console.log(JSON.stringify({ event: 'console-failure', stage, kind: err.name, status,
    line: err.stack?.match(/zeus-console\.mjs:(\d+)/)?.[1], captured: records.length }));
  process.exitCode = 1;
} finally {
  await browser.close();
}
