import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { INCIDENT_ID, WORKSPACE_ID, SOURCE_ID, CONTENT_BODY, CONTENT_REF, stubWorld } from './support/incident-collection';
import { signInOps } from './support/g12-zeus';
import { WORKBENCH_ADMIN_EMAIL, WORKBENCH_ADMIN_PASSWORD } from './support/workbench-fixtures';

/**
 * G13-A: the Incident evidence panel can collect real telemetry and save it.
 *
 * The plugin and Kernel are stubbed here, deliberately: this spec proves the UI
 * contract - that collect and save are separate steps, that the bytes the plugin
 * signs are the bytes the UI posts, and that a TIMEOUT is never offered as
 * saveable evidence. The real plugin -> Kernel path is the golden-path harness's
 * job; neither replaces the other.
 */

async function openDialog(page: Page) {
  await signInOps(page, WORKBENCH_ADMIN_EMAIL, WORKBENCH_ADMIN_PASSWORD);
  // The Zeus detail page loads the audit and investigation panels for this
  // synthetic incident too. A real 404 on either read revokes the visible scope.
  const api = `**/api/v1/incidents/${INCIDENT_ID}`;
  await page.route(api + '/timeline', route => route.fulfill({ json: { items: [] } }));
  await page.route(api + '/investigations', route => route.fulfill({ json: [] }));
  await page.route('**/api/v1/entities?*', route => route.fulfill({
    json: { items: [], scope: { workspaceId: WORKSPACE_ID, incidentId: INCIDENT_ID } },
  }));
  await page.goto(`/app/incidents/${INCIDENT_ID}`);
  await expect(page.getByTestId('incident-evidence')).toBeVisible();
  await page.evaluate(() => { (window as unknown as { __beforeDoc: number }).__beforeDoc = document.documentElement.scrollWidth; });
  await page.getByTestId('incident-collect-open').getByRole('button').click();
  await expect(page.getByTestId('incident-collect')).toBeVisible();
}

test('collect and save are separate steps, and the posted bytes are the signed bytes', async ({ page }) => {
  const world = await stubWorld(page);
  await openDialog(page);

  await expect(page.getByTestId('incident-collect')).toHaveAttribute('data-collect-state', 'initial');
  await page.getByTestId('incident-collect-source').selectOption(SOURCE_ID);
  await page.getByTestId('incident-collect-host').selectOption('10084');
  await page.getByTestId('incident-collect-item-10401').check();

  // Nothing is saved by collecting.
  await page.getByTestId('incident-collect-run').click();
  expect(world.posted(), 'collect must not write evidence').toBeNull();
  await expect(page.getByTestId('incident-collect-result')).toHaveAttribute('data-outcome', 'OK');
  await expect(page.getByTestId('incident-collect-content-ref')).toHaveText(CONTENT_REF);

  await page.getByTestId('incident-collect-save').click();
  await expect(page.getByTestId('incident-collect-saved')).toBeVisible();

  const posted = world.posted() as {
    content: { contentType: string; body: string };
    contentRef: string;
    attestation: { signature: string };
    kind: string;
  };
  const attestationRequest = world.attested() as { incidentId: string; kind: string };
  expect(attestationRequest.incidentId).toBe(INCIDENT_ID);
  expect(attestationRequest.kind).toBe('METRIC_SNAPSHOT');
  expect(posted.kind).toBe('METRIC_SNAPSHOT');
  expect(posted.content.contentType).toBe('application/json');
  expect(posted.content.body).toBe(CONTENT_BODY);
  expect('sha256:' + crypto.createHash('sha256').update(posted.content.body, 'utf8').digest('hex')).toBe(posted.contentRef);
  expect(posted.attestation.signature).toHaveLength(43);

  // The re-read after save is what puts the row on the page.
  await expect(page.locator('[data-evidence-row="99999999-9999-4999-8999-999999999999"]')).toBeVisible();
});

test('a TIMEOUT collection is displayed as TIMEOUT and cannot be saved', async ({ page }) => {
  await stubWorld(page, { collectOutcome: 'TIMEOUT' });
  await openDialog(page);
  await page.getByTestId('incident-collect-source').selectOption(SOURCE_ID);
  await page.getByTestId('incident-collect-host').selectOption('10084');
  await page.getByTestId('incident-collect-item-10401').check();
  await page.getByTestId('incident-collect-run').click();
  await expect(page.getByTestId('incident-collect')).toHaveAttribute('data-collect-state', 'timeout');
  await expect(page.getByTestId('incident-collect-timeout')).toBeVisible();
  await expect(page.getByTestId('incident-collect-save')).toBeDisabled();
});

test('a forbidden source list is a permission wall, not an empty list', async ({ page }) => {
  await stubWorld(page, { sourcesStatus: 403 });
  await openDialog(page);
  await expect(page.getByTestId('incident-collect')).toHaveAttribute('data-collect-state', 'forbidden');
  await expect(page.getByTestId('incident-collect-forbidden')).toBeVisible();
  await expect(page.getByTestId('incident-collect-empty')).toHaveCount(0);
});

test('a phone can open, collect and save from the evidence panel', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await stubWorld(page);
  await openDialog(page);
  await page.getByTestId('incident-collect-source').selectOption(SOURCE_ID);
  await page.getByTestId('incident-collect-host').selectOption('10084');
  await page.getByTestId('incident-collect-item-10401').check();
  await page.getByTestId('incident-collect-run').click();
  await expect(page.getByTestId('incident-collect-save')).toBeVisible();
  await page.getByTestId('incident-collect-save').click();
  await expect(page.getByTestId('incident-collect-saved')).toBeVisible();
});

const MATRIX = [
  { width: 1440, height: 900, theme: 'light', locale: 'en' },
  { width: 1440, height: 900, theme: 'dark', locale: 'zh-CN' },
  { width: 1024, height: 900, theme: 'light', locale: 'zh-CN' },
  { width: 1024, height: 900, theme: 'dark', locale: 'en' },
  { width: 768, height: 900, theme: 'dark', locale: 'en' },
  { width: 390, height: 844, theme: 'light', locale: 'zh-CN' },
  { width: 390, height: 844, theme: 'dark', locale: 'en' },
  { width: 390, height: 844, theme: 'light', locale: 'en' },
];

for (const combo of MATRIX) {
  test(`collect dialog at ${combo.width}/${combo.theme}/${combo.locale}`, async ({ page }) => {
    await page.setViewportSize({ width: combo.width, height: combo.height });
    await page.addInitScript(([theme, locale]) => {
      localStorage.setItem('opsweave-theme', theme as string);
      localStorage.setItem('opsweave-locale', locale as string);
    }, [combo.theme, combo.locale]);
    await stubWorld(page);
    await openDialog(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', combo.theme);
    await expect(page.locator('html')).toHaveAttribute('lang', combo.locale);
    await page.getByTestId('incident-collect-source').selectOption(SOURCE_ID);
    await page.getByTestId('incident-collect-host').selectOption('10084');
    await page.getByTestId('incident-collect-item-10401').check();
    await page.getByTestId('incident-collect-run').click();
    await expect(page.getByTestId('incident-collect-result')).toBeVisible();
    const metrics = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth,
      body: document.body.scrollWidth,
      iw: window.innerWidth,
      wide: [...document.querySelectorAll('body *')]
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .filter((el) => ![...el.children].some((child) => child.scrollWidth > child.clientWidth + 1))
        .slice(0, 12)
        .map((el) => `${el.tagName}.${(el as HTMLElement).className} sw=${el.scrollWidth} cw=${el.clientWidth} text=${(el.textContent || '').slice(0, 60)}`),
    }));
    const overflow = metrics.doc > metrics.iw;
    const offenders = overflow
      ? await page.evaluate(() => [...document.querySelectorAll('body *')]
          .map((el) => ({ el, rect: el.getBoundingClientRect() }))
          .filter(({ rect }) => rect.right > window.innerWidth + 1)
          .slice(0, 8)
          .map(({ el, rect }) => `${el.tagName}.${(el as HTMLElement).className} right=${Math.round(rect.right)} text=${(el.textContent || '').slice(0, 40)}`))
      : [];
    const beforeDoc = await page.evaluate(() => (window as unknown as { __beforeDoc: number }).__beforeDoc);
    expect(overflow, `the dialog must not scroll sideways: before=${beforeDoc} ${JSON.stringify(metrics)} ${offenders.join(' | ')}`).toBe(false);
    const out = path.resolve('../../artifacts/ui/g13-collect');
    fs.mkdirSync(out, { recursive: true });
    await page.screenshot({ path: path.join(out, `collect-${combo.width}-${combo.theme}-${combo.locale}.png`), fullPage: true });
  });
}

test('changing the host drops the previous result instead of leaving it saveable', async ({ page }) => {
  await stubWorld(page);
  await openDialog(page);
  await page.getByTestId('incident-collect-source').selectOption(SOURCE_ID);
  await page.getByTestId('incident-collect-host').selectOption('10084');
  await page.getByTestId('incident-collect-item-10401').check();
  await page.getByTestId('incident-collect-run').click();
  await expect(page.getByTestId('incident-collect-result')).toBeVisible();

  await page.getByTestId('incident-collect-host').selectOption('10085');
  await expect(page.getByTestId('incident-collect-result')).toHaveCount(0);
  await expect(page.getByTestId('incident-collect-save')).toBeDisabled();
});

test('a save in flight cannot be dismissed, and reports saved only after the write', async ({ page }) => {
  await stubWorld(page, { delaySaveMs: 800 });
  await openDialog(page);
  await page.getByTestId('incident-collect-source').selectOption(SOURCE_ID);
  await page.getByTestId('incident-collect-host').selectOption('10084');
  await page.getByTestId('incident-collect-item-10401').check();
  await page.getByTestId('incident-collect-run').click();
  await page.getByTestId('incident-collect-save').click();
  await expect(page.getByTestId('incident-collect-cancel')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('incident-collect')).toBeVisible();
  await expect(page.getByTestId('incident-collect-saved')).toBeVisible();
});
