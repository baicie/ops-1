import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { login } from './support/workbench-fixtures';

/**
 * TASK-89/TASK-90: the operator's real view of the Scenario A lifecycle.
 *
 * The ids are supplied by the real Zabbix harness after the deterministic
 * provider actually ran hypothesis -> gap -> query -> RESOLVED -> revision.
 * Without ids the spec is skipped: a screenshot must name a run that exists.
 */
const INCIDENT_ID = process.env.TASK90_INCIDENT_ID || '';
const RUN_ID = process.env.TASK90_RUN_ID || '';
const OUT = process.env.TASK90_SCREENSHOT_DIR || '';
const SKIP = !INCIDENT_ID || !RUN_ID || !OUT
  ? 'TASK90_INCIDENT_ID, TASK90_RUN_ID and TASK90_SCREENSHOT_DIR are set by the real harness'
  : false;

test.skip(SKIP, SKIP as string);

async function capture(page: import('@playwright/test').Page, width: number, height: number, name: string) {
  await page.setViewportSize({ width, height });
  await page.goto(`/app/incidents/${INCIDENT_ID}`);
  await expect(page.getByTestId('incident-detail')).toHaveAttribute('data-incident-id', INCIDENT_ID);
  const panel = page.getByTestId('incident-investigations');
  await expect(panel).not.toHaveAttribute('data-state', 'loading');
  const run = page.locator(`[data-run-id="${RUN_ID}"]`).first();
  await expect(run).toBeVisible();
  await expect(page.getByTestId('investigation-gap-status').first()).toHaveText(/resolved/i);
  await expect(page.getByTestId('investigation-gap-resolved').first()).toBeVisible();
  await expect(page.getByTestId('investigation-trace-row').filter({ hasText: /gap|query|revision/i }).first()).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow, `${name} must not scroll sideways`).toBe(false);
  fs.mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
}

test('the real dynamic investigation is readable at 1440', async ({ page }) => {
  await login(page);
  await capture(page, 1440, 900, 'task90-scenario-a-1440');
});

test('the real dynamic investigation is readable at 390', async ({ page }) => {
  await login(page);
  await capture(page, 390, 844, 'task90-scenario-a-390');
});
