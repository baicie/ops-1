import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { selectInvestigation } from './support/g13a1-ops';

/**
 * TASK-89: the cross-workspace refusal is visible as a recorded, refused tool
 * invocation in the investigation trace, not as a hidden error.
 *
 * The ids are supplied by the real Zabbix harness after it actually ran the
 * CROSS_SCOPE_PROBE against an incident in another workspace. Without ids the
 * spec is skipped; a screenshot must name a run that exists.
 */
const INCIDENT_ID = process.env.TASK90X_INCIDENT_ID || '';
const RUN_ID = process.env.TASK90X_RUN_ID || '';
const OUT = process.env.TASK90X_SCREENSHOT_DIR || '';
const SKIP_REASON = 'TASK90X_INCIDENT_ID, TASK90X_RUN_ID and TASK90X_SCREENSHOT_DIR are set by the real harness';
const SKIP = !INCIDENT_ID || !RUN_ID || !OUT;

test.skip(SKIP, SKIP_REASON);

async function capture(page: import('@playwright/test').Page, width: number, height: number, name: string) {
  await page.setViewportSize({ width, height });
  const report = await selectInvestigation(page, INCIDENT_ID, RUN_ID);
  await expect(report).toHaveAttribute('data-run-status', 'PARTIAL');
  const refused = report.locator('[data-testid="investigation-trace-row"][data-trace-status="REFUSED"]')
    .filter({ has: page.locator('[data-trace-status-label="REFUSED"]') });
  await expect(refused.first()).toBeVisible();
  await expect(refused.first()).toHaveAttribute('data-trace-kind', 'TOOL_INVOCATION');
  await expect(refused.first().locator('[data-trace-status-label="REFUSED"]')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow, `${name} must not scroll sideways`).toBe(false);
  fs.mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
}

test('the cross-workspace refusal is visible at 1440', async ({ page }) => {
  await capture(page, 1440, 900, 'task90-cross-scope-1440');
});

test('the cross-workspace refusal is visible at 390', async ({ page }) => {
  await capture(page, 390, 844, 'task90-cross-scope-390');
});
