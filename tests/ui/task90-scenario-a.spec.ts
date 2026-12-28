import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { selectInvestigation } from './support/g13a1-ops';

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
const SKIP_REASON = 'TASK90_INCIDENT_ID, TASK90_RUN_ID and TASK90_SCREENSHOT_DIR are set by the real harness';
const SKIP = !INCIDENT_ID || !RUN_ID || !OUT;

test.skip(SKIP, SKIP_REASON);

async function capture(page: import('@playwright/test').Page, width: number, height: number, name: string) {
  await page.setViewportSize({ width, height });
  const report = await selectInvestigation(page, INCIDENT_ID, RUN_ID);
  const gap = report.getByTestId('investigation-gap').first();
  await expect(gap).toHaveAttribute('data-gap-status', 'RESOLVED');
  await expect(gap.getByTestId('investigation-gap-status')).toBeVisible();
  await expect(gap.getByTestId('investigation-gap-resolved')).toBeVisible();
  await expect(report.locator('[data-testid="investigation-trace-row"][data-trace-kind="GAP_UPDATED"][data-trace-status="RESOLVED"]').first()).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow, `${name} must not scroll sideways`).toBe(false);
  fs.mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
}

test('the real dynamic investigation is readable at 1440', async ({ page }) => {
  await capture(page, 1440, 900, 'task90-scenario-a-1440');
});

test('the real dynamic investigation is readable at 390', async ({ page }) => {
  await capture(page, 390, 844, 'task90-scenario-a-390');
});
