import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import * as path from 'node:path';
import { adminMenu } from './support/admin-menu.mjs';

// The console uses an inline navigation menu above 768px and a disclosure below it.
// The command palette is modal and becomes a sheet at 1024px.
//
// Selectors follow docs/standards/06-ui-ux.md: stable test ids, roles and hrefs - never localised copy -
// except where the assertion *is* about the localized label (a zh navigation search).
// Runs against OPSWEAVE_URL like the rest of the suite.
const EMAIL = process.env.OPSWEAVE_ADMIN_EMAIL || 'admin@opsweave.local';
const PASSWORD = process.env.OPSWEAVE_ADMIN_PASSWORD || 'OpsWeave!2026';
const OUT = path.resolve('../../artifacts/ui-admin-shell-v2');

/**
 * Signs in. The navigation keeps the default `load` semantics and the test's own budget.
 *
 * A `commit` + 30 s variant was measured on run 41597654753 and REVERTED: returning before the
 * bundle executes moved the wait onto the next step, and three cases failed (two `/auth/me`
 * probes at their 20 s budget, one redirect assertion at its 10 s expect budget) where `load` had
 * failed two. Redistributing a slow path's cost between budgets is not a fix; it only changes
 * which line reports it.
 */
async function login(page: Page) {
  await page.goto('/login');
  await page.fill('input[type=email]', EMAIL);
  await page.fill('input[type=password]', PASSWORD);
  await page.click('[data-testid="login-submit"]');
  await expect(page.getByTestId('admin-shell')).toBeVisible();
}

async function useLocale(page: Page, locale: 'en' | 'zh-CN') {
  await adminMenu(page);
  await page.selectOption('[data-testid="language-switcher"]', locale);
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
}

async function useTheme(page: Page, theme: 'light' | 'dark') {
  await adminMenu(page);
  if ((await page.locator('html').getAttribute('data-theme')) === theme) return;
  await page.getByTestId('theme-toggle').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

async function noPageOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, 'horizontal overflow at ' + label).toBeLessThanOrEqual(1);
}

test.describe.configure({ mode: 'serial' });

test('the command palette opens from the keyboard and navigates to a searched page', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);
  await useLocale(page, 'zh-CN');

  // The trigger advertises the shortcut it listens for.
  await expect(page.getByTestId('command-trigger')).toBeVisible();
  await expect(page.getByTestId('command-trigger')).toContainText('⌘K');

  await page.keyboard.press('Control+k');
  const palette = page.getByTestId('command-palette');
  await expect(palette).toBeVisible();
  await expect(page.getByTestId('command-input')).toBeFocused();

  await page.getByTestId('command-input').fill('节点');
  await expect(page.getByTestId('command-option')).toHaveCount(1);
  await expect(page.getByTestId('command-option').first()).toContainText('节点');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/nodes$/);
  await expect(palette).toHaveCount(0);
  // The breadcrumb is derived from the URL, so it must already name the new route.
  await expect(page.locator('.admin-breadcrumb')).toContainText('节点');

  // ArrowDown moves the active option; Enter opens it.
  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/plugins$/);

  // Escape closes without navigating.
  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);
  await expect(page).toHaveURL(/\/plugins$/);
});

test('the current destination follows navigation, reload and browser history', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);
  const current = page.locator('#console-menu nav a[aria-current="page"]');
  await expect(current).toHaveAttribute('href', '/admin/overview');
  await page.getByTestId('nav-nodes').click();
  await expect(current).toHaveAttribute('href', '/admin/nodes');
  await page.reload();
  await expect(current).toHaveAttribute('href', '/admin/nodes');
  await page.goBack();
  await expect(current).toHaveAttribute('href', '/admin/overview');
  await expect(page.getByTestId('admin-navigation-toggle')).toBeHidden();
});

test('at 1024 navigation remains inline and the command sheet restores focus on Escape', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await login(page);
  await useLocale(page, 'zh-CN');
  await expect(page.getByTestId('nav-nodes')).toBeVisible();
  await expect(page.getByTestId('admin-navigation-toggle')).toBeHidden();
  const trigger = page.getByTestId('command-trigger');
  await trigger.click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toHaveClass(/ow-command-sheet/);
  await expect(sheet).toHaveAttribute('aria-modal', 'true');
  await expect(page.getByTestId('command-input')).toBeFocused();
  await expect(sheet.getByTestId('command-option')).toHaveCount(10);
  await page.keyboard.press('Shift+Tab');
  await expect(sheet.getByRole('button')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('command-input')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await noPageOverflow(page, '1024 inline navigation');
});

test('the mobile disclosure closes on Escape and navigation, and theme persists', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  const toggle = page.getByTestId('admin-navigation-toggle');
  const nodes = page.getByTestId('nav-nodes');
  await expect(toggle).toHaveAttribute('aria-controls', 'console-menu');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(nodes).toBeHidden();
  await noPageOverflow(page, '390 closed menu');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(nodes).toBeVisible();
  await noPageOverflow(page, '390 open menu');
  await nodes.focus();
  await page.keyboard.press('Escape');
  await expect(toggle).toBeFocused();
  await expect(nodes).toBeHidden();
  await useLocale(page, 'zh-CN');
  await useTheme(page, 'dark');
  await nodes.click();
  await expect(page).toHaveURL(/\/admin\/nodes$/);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.reload();
  await expect(page.getByTestId('admin-shell')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await useTheme(page, 'light');
  await noPageOverflow(page, '390 light');
});

test('the served version remains verifiable and the shell never leaks production metadata', async ({ page, request }) => {
  const response = await request.get('/api/v1/version');
  expect(response.ok()).toBeTruthy();
  const served = await response.json();
  expect(served.version).toMatch(/^\d+\.\d+\.\d+/);
  if (process.env.OPSWEAVE_EXPECTED_SHA) expect(served.commitSha).toBe(process.env.OPSWEAVE_EXPECTED_SHA);
  await login(page);
  const shell = page.getByTestId('admin-shell');
  await expect(shell.getByTestId('health-pill')).toHaveAttribute('data-verdict', /.+/);
  if (served.environment === 'PRODUCTION') {
    await expect(shell.locator('[data-version-field="commit"]')).toHaveCount(0);
    if (served.commitSha) await expect(shell).not.toContainText(served.commitSha.slice(0, 7));
  }
});

test('the console keeps its landmarks, destinations, account and preference controls', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);
  await useLocale(page, 'en');
  await expect(page.locator('select[data-testid="language-switcher"]')).toBeVisible();
  const menu = page.locator('#console-menu');
  await expect(menu.locator('nav[aria-label]')).toHaveCount(1);
  await expect(menu.locator('a[href="/admin/nodes"]')).toHaveCount(1);
  await expect(page.locator('a[href="#main-content"]')).toHaveCount(1);
  await expect(page.locator('main#main-content')).toHaveCount(1);
  await expect(menu.locator('a[data-testid^="nav-"]')).toHaveCount(10);
  await expect(menu.locator('a[href="/admin/deployments"]')).toHaveCount(0);
  await expect(page.getByTestId('health-pill')).toBeVisible();
  await expect(page.getByTestId('theme-toggle')).toHaveAccessibleName(/.+/);
  await expect(page.getByTestId('signed-in-as')).toHaveText(/\S/);
  await expect(page.getByTestId('sign-out')).toBeEnabled();
});

test('the admin shell matrix is captured at 1440/1024/390 in both themes and locales', async ({ page }) => {
  test.setTimeout(120_000);
  fs.mkdirSync(OUT, { recursive: true });
  const capture = async (name: string) => {
    const file = path.join(OUT, 'admin-shell-' + name + '.png');
    await page.screenshot({ path: file, animations: 'disabled' });
    expect(fs.statSync(file).size, file).toBeGreaterThan(0);
  };
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);
  await useLocale(page, 'en');
  await useTheme(page, 'light');
  await page.getByTestId('command-trigger').click();
  await page.getByTestId('command-input').fill('nodes');
  await expect(page.getByTestId('command-option')).toHaveAttribute('data-path', '/admin/nodes');
  await capture('1440-en-light-command');
  await page.keyboard.press('Escape');

  for (const [width, height] of [[1440, 900], [1024, 800], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    for (const locale of ['zh-CN', 'en'] as const) {
      await useLocale(page, locale);
      for (const theme of ['light', 'dark'] as const) {
        await useTheme(page, theme);
        await expect(page.getByTestId('theme-toggle')).toBeVisible();
        await expect(page.getByTestId('language-switcher')).toBeVisible();
        await expect(page.getByTestId('nav-overview')).toHaveAttribute('aria-current', 'page');
        await noPageOverflow(page, width + ' ' + locale + ' ' + theme);
        if (width === 390 && locale === 'zh-CN' && theme === 'light') await capture('390-zh-CN-light-menu');
        await adminMenu(page, false);
        await expect(page.getByTestId('health-pill')).toBeVisible();
        await noPageOverflow(page, width + ' ' + locale + ' ' + theme);
        await capture(width + '-' + locale + '-' + theme);
      }
    }
  }
});
