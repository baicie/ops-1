import { visibleRows } from './support/cluster-first-results.mjs';
import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';
import { cluster, detailPath, fixture, other, timeoutTarget, workspace } from './support/cluster-fixture';
import { capture, checkScreen, outputDir, prepare, root, screens } from './support/cluster-screen';

test.describe.configure({ timeout: 90_000 });
test.use({ serviceWorkers: 'block', timezoneId: 'Asia/Shanghai', trace: 'off' });
let directory: string;
test.beforeAll(() => {
  if (process.env.OPSWEAVE_CLUSTER_REAL === '1') throw new Error('Do not mix cluster fixtures with live acceptance');
  directory = outputDir('fixture');
});

for (const screen of screens) {
  test('cluster matrix ' + screen.name, async ({ page, baseURL }) => {
    const data = await fixture(page, baseURL!, screen.locale);
    await prepare(page, screen);
    await page.goto(root);
    await checkScreen(page, screen, directory, cluster);
    await expect(page.getByTestId('target-http').first()).toHaveText('503');
    if (screen.width === 1440) {
      // Validate the DOM evidence reader on the same layout used by the local cycle.
      await capture(page, directory, 'redacted-detail-' + screen.name, true);
      const rows = await page.evaluate(visibleRows);
      expect(rows).toHaveLength(3);
      for (const target of data.detail.targets) {
        expect(rows.find(row => row?.id === target.targetId)).toMatchObject({
          collector: target.collectorName, time: target.lastAttempt!.occurredAt,
          http: String(target.lastAttempt!.httpStatus), indicator: target.state === 'HEALTHY' ? 'ready' : 'error',
        });
      }
    }
    expect(data.unexpected).toEqual([]);
  });
}

test('runtime nodes link requires read access and preserves the original route', async ({ page, baseURL }) => {
  const data = await fixture(page, baseURL!);
  data.granted = false;
  const fleet = '/app/observability';
  await page.goto(fleet);
  await expect(page.getByTestId('observability-page')).toBeVisible();
  await expect(page.getByTestId('clusters-entry')).toHaveCount(0);
  await page.goto(detailPath);
  await expect(page.getByTestId('clusters-forbidden')).toBeVisible();
  expect(data.reads).toEqual([]);
  data.granted = true;
  await page.goto(fleet);
  await page.getByTestId('clusters-entry').click();
  await expect(page.getByTestId('clusters-list')).toBeVisible();
  await page.getByTestId('clusters-back').click();
  await expect(page.getByTestId('observability-page')).toBeVisible();
  expect(data.unexpected).toEqual([]);
});

for (const width of [1440, 1024, 390]) {
  test('service details, historical HTTP, keyboard and safe copy at ' + width, async ({ page, baseURL }) => {
    const screen = screens.find(s => s.width === width && s.locale === 'zh-CN' && s.theme === 'dark')!;
    const data = await fixture(page, baseURL!);
    timeoutTarget(data.detail);
    await prepare(page, screen);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (text: string) => { document.documentElement.dataset.copied = text; } },
      });
    });
    await page.goto(detailPath + '&unrelated=discard');
    await expect(page.getByTestId('cluster-coverage')).toHaveText('2 / 3');
    const second = page.locator('[data-target-id="' + data.detail.targets[1].targetId + '"]');
    await expect(second.getByTestId('target-gap')).toBeVisible();
    await expect(second.getByTestId('target-http')).not.toHaveText('200');
    await page.getByTestId('clusters-attention').click();
    await expect(page.getByTestId('target-link')).toHaveCount(2);
    const link = second.getByTestId('target-link');
    await link.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('target-history')).toContainText('200');
    if (width < 1280) await expect(page.getByRole('dialog')).toBeVisible();
    await capture(page, directory, 'unknown-' + screen.name);
    const received = page.getByTestId('target-history').locator('time').last();
    await received.scrollIntoViewIfNeeded();
    await expect(received).toBeInViewport();
    await page.getByTestId('target-copy').click();
    await expect(page.locator('html')).toHaveAttribute('data-copied',
      baseURL + detailPath + '&targetId=' + data.detail.targets[1].targetId);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('cluster-target-facts')).toHaveCount(0);
    await expect(link).toBeFocused();
    await expect(page.getByTestId('clusters-attention')).toHaveAttribute('aria-pressed', 'true');
    await link.click();
    await page.goBack();
    await expect(page.getByTestId('cluster-target-facts')).toHaveCount(0);
    await expect(page.getByTestId('target-link')).toHaveCount(2);
    expect(data.unexpected).toEqual([]);
  });
}

test('a revoked grant clears the target, counts, copy source and the previous response', async ({ page, baseURL }) => {
  const data = await fixture(page, baseURL!);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(detailPath);
  await page.getByTestId('target-link').first().click();
  await expect(page.getByTestId('target-copy')).toBeVisible();
  data.granted = false;
  await page.getByTestId('clusters-refresh').click();
  await expect(page.getByTestId('clusters-forbidden')).toBeVisible();
  for (const id of ['clusters-list', 'cluster-detail', 'target-copy', 'cluster-coverage', 'clusters-workspace']) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
  await expect(page.locator('body')).not.toContainText(data.detail.cluster.name);
  await capture(page, directory, 'revoked-1440');
  expect(data.unexpected).toEqual([]);
});

test('space selection and back navigation drop an in-flight response from a previous visit', async ({ page, baseURL }) => {
  const data = await fixture(page, baseURL!);
  data.member.push(other);
  await page.goto(root);
  await expect(page.getByTestId('clusters-choose')).toBeVisible();
  expect(data.reads).toEqual([]);
  const select = page.getByTestId('clusters-workspace');
  await select.click();
  await page.getByRole('option').first().click();
  await page.getByTestId('cluster-link').click();
  await page.getByTestId('clusters-attention').click();
  await page.getByTestId('target-link').first().click();
  await expect(page.getByTestId('target-copy')).toBeVisible();
  let finish!: () => void;
  const delayed = new Promise<void>(resolve => { finish = resolve; });
  data.onRead = async path => { if (path.includes(other)) await delayed; };
  await select.click();
  await page.getByRole('option').last().click();
  await expect(page.getByTestId('clusters-loading')).toBeVisible();
  await expect(page.getByTestId('cluster-detail')).toHaveCount(0);
  await expect(page.getByTestId('target-copy')).toHaveCount(0);
  await expect(page).toHaveURL(root + '?workspaceId=' + other);
  await expect.poll(() => data.reads.some(path => path.includes(other))).toBe(true);
  await page.goBack();
  await expect(page.getByTestId('target-copy')).toBeVisible();
  finish();
  await expect(page.getByTestId('target-http').first()).toHaveText('503');
  await expect(page.getByTestId('clusters-empty')).toHaveCount(0);
  expect(data.unexpected).toEqual([]);
});

test('inaccessible, ambiguous, empty and missing scopes do not select another resource', async ({ page, baseURL }) => {
  const data = await fixture(page, baseURL!);
  for (const path of [root + '?workspaceId=' + other, detailPath + '&workspaceId=' + other]) {
    await page.goto(path);
    await expect(page.getByTestId('clusters-forbidden')).toBeVisible();
  }
  data.member.length = 0;
  await page.goto(root);
  await expect(page.getByTestId('clusters-no-membership')).toBeVisible();
  expect(data.reads).toEqual([]);
  data.member.push(workspace);
  data.empty = true;
  await page.goto(root);
  await expect(page.getByTestId('clusters-empty')).toBeVisible();
  data.empty = false;
  await page.goto(detailPath + '&targetId=' + other);
  await expect(page.getByTestId('target-missing')).toBeVisible();
  await expect(page.getByTestId('target-copy')).toHaveCount(0);
  expect(data.unexpected).toEqual([]);
});

test('failure, stale snapshot, disconnect and recovery have separate states', async ({ page, baseURL }) => {
  const data = await fixture(page, baseURL!);
  data.status = 404;
  await page.goto(detailPath);
  await expect(page.getByTestId('clusters-error')).toBeVisible();
  await expect(page.getByTestId('clusters-retry')).toHaveCount(0);
  await expect(page.getByTestId('clusters-empty')).toHaveCount(0);
  const refresh = page.getByTestId('clusters-refresh');
  data.status = 200;
  await refresh.click();
  await expect(page.getByTestId('target-health')).toHaveCount(3);
  for (const status of [503, 502]) {
    data.status = status;
    await refresh.click();
    await expect(page.getByTestId('clusters-stale')).toBeVisible();
    await expect(page.getByTestId('clusters-retry')).toBeVisible();
    await expect(page.getByTestId('target-health')).toHaveCount(0);
    await expect(page.getByTestId('target-http').first()).not.toHaveText('503');
    await expect(page.locator('body')).not.toContainText('RAW ERROR');
  }
  await page.context().setOffline(true);
  await expect(page.getByTestId('clusters-retry')).toHaveCount(0);
  data.status = 200;
  await page.context().setOffline(false);
  await expect(page.getByTestId('target-health')).toHaveCount(3);
  await expect(page.getByTestId('clusters-stale')).toHaveCount(0);
  await expect(page.getByTestId('target-http').first()).toHaveText('503');
  expect(data.unexpected).toEqual([]);
});

test('binding replacement, disabled checks and clearing a filter after recovery', async ({ page, baseURL }) => {
  const data = await fixture(page, baseURL!);
  const { cluster, targets } = data.detail;
  cluster.revision++;
  cluster.state = 'PARTIAL';
  cluster.counts = { healthy: 1, unhealthy: 0, disabled: 1, unknown: 0, noData: 1 };
  Object.assign(targets[0], { state: 'NO_DATA', reason: 'AWAITING_SAMPLE', bindingGeneration: 2 });
  Object.assign(targets[1], { state: 'DISABLED', reason: 'TARGET_DISABLED' });
  await page.goto(detailPath + '&targetId=' + targets[0].targetId);
  await expect(page.getByTestId('target-waiting')).toBeVisible();
  await expect(page.getByTestId('target-disabled')).toBeVisible();
  await expect(page.getByTestId('cluster-coverage')).toHaveText('1 / 2');
  await expect(page.getByTestId('target-history').getByTestId('target-previous')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByTestId('clusters-attention').click();
  await page.getByTestId('clusters-no-match').getByRole('button').click();
  await expect(page.getByTestId('target-link')).toHaveCount(3);
  expect(data.unexpected).toEqual([]);
});

for (const width of [1440, 390]) {
  test('cluster accessibility at ' + width, async ({ page, baseURL }) => {
    const data = await fixture(page, baseURL!, 'en');
    await prepare(page, screens.find(s => s.width === width && s.locale === 'en' && s.theme === (width === 390 ? 'dark' : 'light'))!);
    await page.goto(root);
    const audit = async (scope: string) => {
      const result = await new AxeBuilder({ page }).include(scope)
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      expect(result.violations.map(violation => ({
        rule: violation.id, nodes: violation.nodes.map(node => node.target),
      }))).toEqual([]);
    };
    await expect(page.getByTestId('cluster-link')).toBeVisible();
    await audit('[data-testid="clusters-page"]');
    await page.getByTestId('cluster-link').click();
    await expect(page.getByTestId('target-link').first()).toBeVisible();
    await audit('[data-testid="clusters-page"]');
    await page.getByTestId('target-link').first().click();
    await expect(page.getByTestId('target-copy')).toBeVisible();
    await audit(width === 390 ? '[role="dialog"]' : '[data-testid="clusters-page"]');
    expect(data.unexpected).toEqual([]);
  });
}

test('maximum workspace and service aliases fit a narrow screen', async ({ page, baseURL }) => {
  const data = await fixture(page, baseURL!, 'en');
  data.names[0] = 'W'.repeat(120);
  data.detail.cluster.name = 'C'.repeat(64);
  data.detail.targets[0].name = 'T'.repeat(64);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(detailPath);
  const select = page.getByTestId('clusters-workspace');
  await select.click();
  const option = page.getByRole('option');
  await expect(option).toBeVisible();
  expect(await option.evaluate(element => element.getBoundingClientRect().right)).toBeLessThanOrEqual(390);
  await page.keyboard.press('Escape');
  await page.getByTestId('target-link').first().click();
  const dialog = page.getByRole('dialog');
  await expect(page.getByTestId('target-copy')).toBeVisible();
  expect(await dialog.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  await expect(dialog.getByRole('button').first()).toBeInViewport();
  expect(data.unexpected).toEqual([]);
});
