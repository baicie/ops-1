import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The shared dialog frame at 1440/1024/768/390, light/dark, en/zh-CN.
 *
 * Three frame users are reachable without Docker: ConfirmAction (Access, with one fixture user),
 * the create-incident Modal, and the command palette (centre above 1024, sheet below). The two
 * Sources sheets are measured by sources-audit.spec.ts, which owns their fixture.
 *
 * The assertions are geometry a reviewer can re-derive: the box stays inside the viewport, the
 * head/body/foot are present, the footer is not cut off, one close control exists, Escape closes,
 * and the scroll lock is released. Screenshots go to the untracked visual-v1 directory.
 */
const ADMIN_EMAIL = process.env.OPSWEAVE_ADMIN_EMAIL || 'admin@opsweave.local';
const ADMIN_PASSWORD = process.env.OPSWEAVE_ADMIN_PASSWORD || 'OpsWeave!2026';
const FIXTURE_USER = 'c13ed0ab-dc73-4ee3-b7ec-92672222d67f';
const OUT = process.env.DIALOG_GEOMETRY_OUT || path.resolve('../../artifacts/ui/visual-v1/dialogs');

const VIEWPORTS = [
  { w: 1440, h: 900 },
  { w: 1024, h: 768 },
  { w: 768, h: 900 },
  { w: 390, h: 844 },
];
const THEMES = ['light', 'dark'] as const;
const LOCALES = ['en', 'zh-CN'] as const;

async function login(page: Page) {
  await page.goto('/login');
  await page.fill('input[type=email]', ADMIN_EMAIL);
  await page.fill('input[type=password]', ADMIN_PASSWORD);
  await page.click('[data-testid="login-submit"]');
  await page.waitForURL((url) => !/\/login$/.test(url.pathname));
}

async function expectInViewport(page: Page, element: Locator, label: string) {
  await expect(element).toBeVisible();
  const box = await element.boundingBox();
  const viewport = page.viewportSize()!;
  expect(box, label + ': box').not.toBeNull();
  expect(box!.x, label + ': left').toBeGreaterThanOrEqual(-1);
  expect(box!.y, label + ': top').toBeGreaterThanOrEqual(-1);
  expect(box!.x + box!.width, label + ': right').toBeLessThanOrEqual(viewport.width + 1);
  expect(box!.y + box!.height, label + ': bottom').toBeLessThanOrEqual(viewport.height + 1);
}

async function expectNoPageOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, label + ': horizontal overflow').toBeLessThanOrEqual(1);
}

async function expectScrollReleased(page: Page, label: string) {
  await expect(page.locator(':modal'), label).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.body.hasAttribute('data-scroll-locked')), { timeout: 5_000 })
    .toBe(false);
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).pointerEvents), { timeout: 5_000 })
    .not.toBe('none');
}

async function assertFrame(page: Page, label: string, kind: 'confirm' | 'incident') {
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(el => el.matches(':modal'))).toBe(true);
  const heading = dialog.getByRole('heading');
  await expect(heading).toBeVisible();
  await expect(heading).not.toBeEmpty();
  await expect(dialog).toHaveAccessibleName((await heading.innerText()).trim());

  // Native incident dialogs scroll as a whole and have one Cancel action beside Submit.
  // Access keeps the close icon and footer fixed while its body scrolls.
  const incident = kind === 'incident';
  const body = incident ? dialog.getByTestId('incident-create-form') : dialog.locator('.ow-dialog-body');
  const footer = incident ? body.getByTestId('incident-create-submit').locator('..') : dialog.locator('.ow-dialog-foot');
  await expect(body).toBeVisible();
  const scroller = incident ? dialog : body;
  expect(['auto', 'scroll']).toContain(await scroller.evaluate(el => getComputedStyle(el).overflowY));
  if (incident) {
    await expect(footer.getByRole('button')).toHaveCount(2);
    await expect(footer.getByRole('button').first()).toHaveAccessibleName(/\S/);
  } else {
    await expect(dialog.locator('.ow-dialog-head')).toBeVisible();
    await expect(dialog.locator('.ow-dialog-head button')).toHaveCount(1);
  }
  await expectInViewport(page, footer, label + ' footer');
  await expectInViewport(page, dialog, label + ' frame');
  await expectNoPageOverflow(page, label);
}

async function openConfirm(page: Page) {
  await page.route('**/api/v1/users', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const users = await response.json();
    await route.fulfill({
      response,
      json: [...users, { id: FIXTURE_USER, email: 'geometry@opsweave.local', displayName: 'Geometry Fixture', role: 'viewer', disabled: false, createdAt: new Date().toISOString() }],
    });
  });
  await page.goto('/admin/access');
  const row = page.locator('[data-user="' + FIXTURE_USER + '"]');
  await expect(row).toBeVisible();
  await row.getByTestId('access-user-toggle').getByRole('button').click();
  await expect(page.getByTestId('confirm-dialog')).toBeVisible();
}

async function openModal(page: Page) {
  await page.goto('/app/incidents');
  await expect(page.getByTestId('incidents-page')).toBeVisible();
  const open = page.getByTestId('incident-create-open').getByRole('button');
  await expect(open).toBeEnabled({ timeout: 15_000 });
  await open.click();
  await expect(page.getByRole('dialog')).toBeVisible();
}

async function openPalette(page: Page) {
  await page.goto('/admin/overview');
  await expect(page.locator('.page-header h1')).toBeVisible();
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('dialog')).toBeVisible();
}

test('dialog geometry 1440/1024/768/390 x light/dark x en/zh-CN', async ({ browser }) => {
  test.setTimeout(300_000);
  fs.mkdirSync(OUT, { recursive: true });
  let measured = 0;
  for (const viewport of VIEWPORTS) {
    for (const theme of THEMES) {
      for (const locale of LOCALES) {
        const label = `r${viewport.w}-${theme}-${locale}`;
        const context: BrowserContext = await browser.newContext({
          viewport: { width: viewport.w, height: viewport.h },
          deviceScaleFactor: 1,
        });
        await context.addInitScript(([t, l]) => {
          localStorage.setItem('opsweave-theme', t as string);
          localStorage.setItem('opsweave-locale', l as string);
        }, [theme, locale]);
        const page = await context.newPage();
        await login(page);

        await openConfirm(page);
        await assertFrame(page, label + ' confirm', 'confirm');
        await page.screenshot({ path: path.join(OUT, `confirm__${label}.png`), fullPage: false });
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('confirm-dialog')).toHaveCount(0);
        await expectScrollReleased(page, label + ' confirm');

        await openModal(page);
        await assertFrame(page, label + ' modal', 'incident');
        await page.screenshot({ path: path.join(OUT, `modal__${label}.png`), fullPage: false });
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expectScrollReleased(page, label + ' modal');
        measured += 1;
        await openPalette(page);
        const dialog = page.getByRole('dialog');
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('command-input')).toBeFocused();
        await expectInViewport(page, dialog, label + ' palette');
        await expectNoPageOverflow(page, label + ' palette');
        await page.screenshot({ path: path.join(OUT, `palette__${label}.png`), fullPage: false });
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expectScrollReleased(page, label + ' palette');

        await context.close();
      }
    }
  }
  // A closed create gate is a data fact of the run, not a geometry pass: a run that could not
  // open the modal is red, not a green log line. Every combination is required.
  console.log(`dialog-geometry: modal measured ${measured}/16 combinations`);
  expect(measured, 'the create-incident modal must open for every combination').toBe(16);
});
