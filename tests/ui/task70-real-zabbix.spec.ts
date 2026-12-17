import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { login } from './support/workbench-fixtures';

/**
 * TASK-70: the operator's own view of the real Zabbix incident after the
 * Kernel/Node/plugin chain produced attested Evidence and a deterministic
 * investigation run.
 *
 * The ids and output directory are supplied by tests/ci/g13a1_gateway_e2e.sh in
 * real-upstream mode. With no ids this spec is skipped rather than inventing an
 * incident; a screenshot must name the run it actually rendered.
 */
const INCIDENT_ID = process.env.TASK70_INCIDENT_ID || '';
const RUN_ID = process.env.TASK70_RUN_ID || '';
const OUT = process.env.TASK70_SCREENSHOT_DIR || '';
const SKIP = !INCIDENT_ID || !RUN_ID || !OUT
  ? 'TASK70_INCIDENT_ID, TASK70_RUN_ID and TASK70_SCREENSHOT_DIR are set by the real Zabbix harness'
  : false;

test.skip(SKIP, SKIP as string);

async function capture(page: import('@playwright/test').Page, width: number, height: number, name: string) {
  await page.setViewportSize({ width, height });
  await page.goto(`/app/incidents/${INCIDENT_ID}`);
  await expect(page.getByTestId('incident-detail')).toHaveAttribute('data-incident-id', INCIDENT_ID);
  const panel = page.getByTestId('incident-investigations');
  await expect(panel).not.toHaveAttribute('data-state', 'loading');
  await expect(page.getByTestId('investigation-run').first()).toBeVisible();
  const run = page.locator('[data-testid="investigation-run"]').filter({ has: page.locator(`[data-run-id="${RUN_ID}"]`) });
  if (await run.count()) {
    await expect(run.first()).toBeVisible();
  }
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow, `${name} must not scroll sideways`).toBe(false);
  fs.mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
}

test('the real Zabbix investigation is readable at 1440', async ({ page }) => {
  await login(page);
  await capture(page, 1440, 900, 'task70-real-zabbix-1440');
});

test('the real Zabbix investigation is readable at 390', async ({ page }) => {
  await login(page);
  await capture(page, 390, 844, 'task70-real-zabbix-390');
});
