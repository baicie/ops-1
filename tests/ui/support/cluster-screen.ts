import { expect, type Page } from '@playwright/test';
import { mkdtempSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = '/app/observability/clusters';
export const screens = [1440, 1024, 390].flatMap(width => ['light', 'dark'].flatMap(theme =>
  ['zh-CN', 'en'].map(locale => ({
    width, height: width === 390 ? 844 : width === 1024 ? 768 : 900,
    theme, locale, name: width + '-' + theme + '-' + locale,
  }))));

export function outputDir(kind: 'fixture' | 'live') {
  const requested = process.env.OPS_CLUSTER_VISUAL_OUT;
  if (!requested && kind === 'live') throw new Error('Set OPS_CLUSTER_VISUAL_OUT to a private temporary directory');
  const base = realpathSync(requested || tmpdir());
  const repo = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
  if (base === repo || base.startsWith(repo + '/') || !statSync(base).isDirectory()) {
    throw new Error('Cluster evidence must be outside the repository');
  }
  return mkdtempSync(join(base, 'cluster-' + kind + '-'));
}

export async function prepare(page: Page, screen: typeof screens[number]) {
  const { width, height, theme, locale } = screen;
  await page.setViewportSize({ width, height });
  await page.addInitScript(({ theme, locale }) => {
    localStorage.setItem('opsweave-theme', theme);
    localStorage.setItem('opsweave-locale', locale);
  }, { theme, locale });
}

export async function capture(page: Page, dir: string, name: string, live = false) {
  await page.evaluate(() => document.fonts.ready);
  const path = join(dir, name + '.png');
  if (live) {
    // A locator screenshot scrolls a tall mobile detail behind the sticky
    // account bar. Capture the document rectangle from the top instead.
    await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: 'instant' }));
    const bounds = await page.getByTestId('clusters-page').boundingBox();
    const header = await page.getByTestId('app-header').boundingBox({ timeout: 5000 });
    if (!bounds || !header || bounds.y < header.y + header.height) {
      throw new Error('Cannot separate cluster evidence from account controls');
    }
    await page.screenshot({
      path, animations: 'disabled', fullPage: true, clip: bounds,
      mask: [page.getByTestId('clusters-workspace')], maskColor: '#64748b',
    });
  } else {
    // Screenshots of a modal should reflect the actual viewport. A full-page
    // capture would expose the background below the fixed overlay.
    const dialog = await page.getByRole('dialog').isVisible();
    await page.screenshot({ path, fullPage: !dialog, animations: 'disabled' });
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  const clipping = await page.getByTestId('clusters-page').locator('table, table a, h1, .panel').evaluateAll(nodes =>
    nodes.filter(n => n.clientWidth && n.scrollWidth > n.clientWidth + 2).map(n => n.tagName));
  expect(clipping).toEqual([]);
}

export async function checkScreen(page: Page, screen: typeof screens[number], directory: string, cluster: string, live = false) {
  await expect(page.locator('html')).toHaveAttribute('data-theme', screen.theme);
  await expect(page.locator('html')).toHaveAttribute('lang', screen.locale);
  const link = page.locator('[data-cluster-id="' + cluster + '"]').getByTestId('cluster-link');
  await expect(link).toBeVisible();
  await capture(page, directory, 'list-' + screen.name, live);
  await link.click();
  await expect(page.getByTestId('cluster-detail')).toBeVisible();
  await expect(page.getByTestId('target-link')).toHaveCount(3);
  await capture(page, directory, 'detail-' + screen.name, live);
}
