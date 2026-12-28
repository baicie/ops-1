import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { selectInvestigation } from './support/g13a1-ops';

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

test.skip(Boolean(SKIP), SKIP || undefined);

async function capture(page: import('@playwright/test').Page, width: number, height: number, name: string) {
  await page.setViewportSize({ width, height });
  await selectInvestigation(page, INCIDENT_ID, RUN_ID);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow, `${name} must not scroll sideways`).toBe(false);
  fs.mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
}

test('the real Zabbix investigation is readable at 1440', async ({ page }) => {
  await capture(page, 1440, 900, 'task70-real-zabbix-1440');
});

test('the real Zabbix investigation is readable at 390', async ({ page }) => {
  await capture(page, 390, 844, 'task70-real-zabbix-390');
});
