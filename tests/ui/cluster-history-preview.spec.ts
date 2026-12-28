import { expect, test, type Page, type Route } from '@playwright/test';
import { readFileSync } from 'node:fs';
import type { HistoryPage } from '../../apps/ops-web/src/clusters/model';
import { cluster, detailPath, fixture, workspace } from './support/cluster-fixture';
import { capture, outputDir, prepare, screens } from './support/cluster-screen';

// Real candidate, intercepted loopback GETs only. This exercises the browser,
// not Kernel authorisation, cursor issuance or the observation collector.
test.use({ serviceWorkers: 'block', timezoneId: 'Asia/Shanghai', trace: 'off' });
let directory: string;
test.beforeAll(() => {
  if (process.env.OPSWEAVE_CLUSTER_REAL === '1') throw new Error('Refusing to mix live and fixture history');
  directory = outputDir('fixture');
});

const example: HistoryPage = JSON.parse(readFileSync(
  new URL('../../contracts/examples/cluster-observation-v1.json', import.meta.url), 'utf8',
)).valid.TargetHistory;
const cursors = [null, 'page2_opaque-37', 'page3_opaque-40'];
const path = '/api/v1/apps/opsweave.ops/workspaces/' + workspace + '/clusters/' + cluster;
const targetPath = detailPath + '&targetId=' + example.targetId;
const headers = { 'cache-control': 'private, no-store' };
function messages(locale: string): Record<string, string> {
  return JSON.parse(readFileSync(new URL('../../packages/platform-client/src/i18n/catalogs/' + locale + '.json', import.meta.url), 'utf8'));
}

// Expand the contract example to three pages. Keep its initial gap, another
// gap across pages 1–2, and a binding change across pages 2–3.
function replay(hours: HistoryPage['hours'], page: number, collectorName: string): HistoryPage {
  const end = Date.parse(example.asOf);
  const from = new Date(end - hours * 3_600_000).toISOString();
  const items: HistoryPage['items'] = Array.from({ length: page === 2 ? 3 : 25 }, (_, i) => {
    const index = page * 25 + i;
    const original = example.items[Math.min(index, 1)].observation;
    const ms = Date.parse(original.observedAt) - 30_000 * (Math.max(0, index - 1) + Number(index >= 25));
    const observation = {
      ...original, collectorName, bindingGeneration: index < 50 ? 2 : 1,
      observedAt: new Date(ms).toISOString(),
      // The first record is the exact same attempt as in the detail fixture.
      occurredAt: index === 0 ? original.occurredAt : new Date(ms - 47).toISOString(),
    };
    if (index === 2) Object.assign(observation, { httpStatus: null, reason: 'TIMEOUT', durationMs: 3000 });
    return {
      observation,
      olderBoundary: index === 0 || index === 24 ? 'GAP'
        : index === 25 ? 'ROUTE_CHANGED' : index === 49 ? 'BINDING_CHANGED' : null,
    };
  });
  return { ...example, from, hours, items, nextCursor: cursors[page + 1] ?? null };
}

async function preview(page: Page, origin: string, locale = 'zh-CN', enabled = true) {
  const data = await fixture(page, origin, locale);
  const target = data.detail.targets[0];
  for (const row of [target, target.lastAttempt!, target.lastHttp!]) row.bindingGeneration = 2;
  if (enabled) data.detail.historyEnabled = true;
  const history = path + '/targets/' + target.targetId + '/history';
  const state = {
    data, reads: [] as string[], negotiated: [] as string[],
    send: async (route: Route, json: HistoryPage) => route.fulfill({ headers, json }),
  };
  await page.route(url => url.origin === origin && [path, history].includes(url.pathname), async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === path) {
      state.negotiated.push(request.headers()['x-opsweave-history-preview']);
      return route.fallback();
    }
    if (request.method() !== 'GET') return route.fallback();
    const hours = Number(url.searchParams.get('hours'));
    const index = cursors.indexOf(url.searchParams.get('cursor'));
    state.reads.push(url.search);
    if ((hours !== 1 && hours !== 6 && hours !== 24) || index < 0 || url.searchParams.get('limit') !== '25') {
      return route.fallback();
    }
    return state.send(route, replay(hours, index, target.collectorName));
  });
  return state;
}

for (const screen of screens) {
  test('history matrix ' + screen.name, async ({ page, baseURL }) => {
    const state = await preview(page, baseURL!, screen.locale);
    const text = messages(screen.locale);
    await prepare(page, screen);
    await page.goto(targetPath);
    const open = page.getByTestId('history-open');
    await expect(open).toBeVisible();
    expect(state.negotiated).toEqual(['1']);
    expect(state.reads).toEqual([]);
    await open.press('Enter');
    const list = page.getByTestId('history-list');
    const rows = list.getByRole('listitem');
    await expect(rows).toHaveCount(25);
    await expect(page.locator('html')).toHaveAttribute('data-theme', screen.theme);
    await expect(page.locator('html')).toHaveAttribute('lang', screen.locale);
    await expect(rows.first()).toContainText('503');
    const latest = state.data.detail.targets[0].lastAttempt!;
    const target = page.locator(`tr[data-target-id="${example.targetId}"] time`);
    await expect(target).toHaveAttribute('datetime', latest.occurredAt!);
    await expect(rows.first().locator('time').last()).toHaveAttribute('datetime', latest.occurredAt!);
    const prior = rows.nth(1).locator('time');
    const received = example.items[1].observation.observedAt;
    await expect(prior.first()).toHaveAttribute('datetime', received);
    await expect(prior.last()).toHaveAttribute('datetime', new Date(Date.parse(received) - 47).toISOString());
    await expect(rows.nth(1)).toContainText('200');
    await expect(rows.nth(2).locator('strong')).toHaveText(text['clusters.reason.timeout']);
    await expect(rows.first().getByTestId('history-boundary')).toHaveText(text['clusters.history.gap']);
    await expect(page.getByTestId('history-newer')).toBeDisabled();
    if (screen.width < 1280) await expect(page.getByRole('dialog')).toBeVisible();
    // Chromium's beyond-viewport capture can briefly report a 1x1
    // viewport, crossing the dialog breakpoint and replacing the panel.
    // Fit the full desktop document by height only. Check the original
    // viewport before continuing the keyboard and overflow assertions.
    const desktop = screen.width === 1440;
    if (desktop) await page.setViewportSize({ width: screen.width, height: 1440 });
    try {
      if (desktop) expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true);
      await capture(page, directory, 'history-' + screen.name);
    } finally {
      if (desktop) await page.setViewportSize({ width: screen.width, height: screen.height });
    }
    expect(page.viewportSize()).toEqual({ width: screen.width, height: screen.height });
    await expect(list).toBeVisible();
    const panel = page.locator('aside,dialog').filter({ has: list });
    const clipped = await panel.evaluate(element => [element, ...element.querySelectorAll('section,ol,li,button,time')]
      .filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.tagName));
    expect(clipped).toEqual([]);
    // A tall list must scroll independently and leave navigation usable.
    await list.focus();
    await page.keyboard.press('End');
    await expect(rows.last().getByTestId('history-boundary')).toBeInViewport();
    await page.keyboard.press('Home');
    await expect(rows.first().locator('strong')).toBeInViewport();
    for (const button of await panel.getByRole('button').all()) {
      await button.scrollIntoViewIfNeeded();
      expect(await button.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      })).toBe(true);
    }
    expect(state.reads).toEqual(['?hours=1&limit=25']);
    expect(state.data.unexpected).toEqual([]);
  });
}

test('disabled preview preserves the existing service view and never reads history', async ({ page, baseURL }) => {
  const state = await preview(page, baseURL!, 'zh-CN', false);
  await page.goto(targetPath);
  await expect(page.getByTestId('cluster-target-facts')).toBeVisible();
  await expect(page.getByTestId('history-open')).toHaveCount(0);
  await expect(page.getByTestId('target-timeline')).toHaveCount(0);
  expect(state.negotiated).toEqual(['1']);
  expect(state.reads).toEqual([]);
  expect(state.data.unexpected).toEqual([]);
});

test('1/6/24 hour windows, boundaries across pages and cursor reset', async ({ page, baseURL }) => {
  const state = await preview(page, baseURL!);
  const text = messages('zh-CN');
  await page.goto(targetPath);
  await page.getByTestId('history-open').click();
  const windowStart = (hours: number) => new Date(Date.parse(example.asOf) - hours * 3_600_000);
  const time = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'UTC', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const list = page.getByTestId('history-list');
  const rows = list.getByRole('listitem');
  const older = page.getByTestId('history-older');
  const newer = page.getByTestId('history-newer');
  for (const hours of [1, 6, 24]) {
    const selected = page.getByTestId('history-hours-' + hours);
    if (hours !== 1) await selected.click();
    await expect(selected).toHaveAttribute('aria-pressed', 'true');
    await expect(rows).toHaveCount(25);
    await expect(page.getByTestId('target-timeline').locator(':scope > p')).toContainText(time.format(windowStart(hours)));
    await expect(rows.last().getByTestId('history-boundary')).toHaveText(text['clusters.history.gap']);
  }
  await older.click();
  await expect(rows.first().getByTestId('history-boundary')).toHaveText(text['clusters.history.route']);
  await expect(rows.last().getByTestId('history-boundary')).toHaveText(text['clusters.history.binding']);
  await older.click();
  await expect(rows).toHaveCount(3);
  await expect(older).toBeDisabled();
  await expect(page.getByTestId('history-boundary')).toHaveCount(0);
  await newer.click();
  await expect(rows.first().getByTestId('history-boundary')).toHaveText(text['clusters.history.route']);
  await newer.click();
  await expect(newer).toBeDisabled();
  await expect(rows.first().locator('strong')).toContainText('503');
  await older.click();
  await expect(rows.first().getByTestId('history-boundary')).toHaveText(text['clusters.history.route']);
  await page.getByTestId('history-hours-1').click();
  await expect(newer).toBeDisabled();
  expect(state.reads).toEqual([
    '?hours=1&limit=25', '?hours=6&limit=25', '?hours=24&limit=25',
    '?hours=24&limit=25&cursor=' + cursors[1], '?hours=24&limit=25&cursor=' + cursors[2],
    '?hours=24&limit=25&cursor=' + cursors[1], '?hours=24&limit=25',
    '?hours=24&limit=25&cursor=' + cursors[1], '?hours=1&limit=25',
  ]);
  await expect(page).toHaveURL(targetPath);
  await page.getByTestId('history-back').click();
  await expect(page.getByTestId('cluster-target-facts')).toContainText('503');
  expect(state.data.unexpected).toEqual([]);
});

test('empty, expired, offline, wrong snapshot and recovery stay distinct', async ({ page, baseURL }) => {
  const state = await preview(page, baseURL!);
  const text = messages('zh-CN');
  const normal = state.send;
  const list = page.getByTestId('history-list');
  const error = page.getByTestId('history-error');
  const refresh = page.getByTestId('history-refresh');
  await page.goto(targetPath);
  state.send = (route, json) => normal(route, { ...json, items: [], nextCursor: null });
  await page.getByTestId('history-open').click();
  await expect(page.getByTestId('history-empty')).toHaveText(text['clusters.history.empty']);
  await expect(list).toHaveCount(0);
  state.send = route => route.abort('internetdisconnected');
  await refresh.click();
  await expect(error).toHaveText(text['clusters.offline']);
  for (const failure of ['expired', 'failed']) {
    state.send = normal;
    await refresh.click();
    await expect(list).toBeVisible();
    state.send = failure === 'expired'
      ? route => route.fulfill({ status: 400, headers, json: { code: 'HISTORY_CURSOR_INVALID', message: 'RAW ERROR' } })
      : (route, json) => normal(route, {
        ...json, from: new Date(Date.parse(json.from) + 1000).toISOString(), asOf: new Date(Date.parse(json.asOf) + 1000).toISOString(),
      });
    await page.getByTestId('history-older').click();
    await expect(error).toHaveText(text['clusters.history.' + failure]);
    await expect(list).toHaveCount(0);
  }
  state.send = normal;
  await refresh.click();
  await expect(list).toBeVisible();
  expect(state.reads.at(-1)).toBe('?hours=1&limit=25');
  expect(state.data.unexpected).toEqual([]);
});

test('late read cannot repopulate history after switching windows or losing grants', async ({ page, baseURL }) => {
  const state = await preview(page, baseURL!);
  const normal = state.send;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(targetPath);
  await page.getByTestId('history-open').click();
  await expect(page.getByTestId('history-list')).toBeVisible();
  for (const revoke of [false, true]) {
    let release!: () => void;
    let sent!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const finished = new Promise<void>(resolve => { sent = resolve; });
    state.send = async (route, json) => {
      if (json.hours !== 6) return normal(route, json);
      await pending;
      json.items[0].observation.collectorName = 'Late response';
      try { await normal(route, json); } finally { sent(); }
    };
    await page.getByTestId('history-hours-6').click();
    await expect.poll(() => state.reads.at(-1)).toBe('?hours=6&limit=25');
    await expect(page.getByTestId('history-list')).toHaveCount(0);
    try {
      if (revoke) {
        state.data.granted = false;
        await page.getByTestId('clusters-refresh').click();
        await expect(page.getByTestId('clusters-forbidden')).toBeVisible();
      } else {
        await page.getByTestId('history-hours-24').click();
        await expect(page.getByTestId('history-list')).toBeVisible();
      }
    } finally { release(); }
    await finished;
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.locator('body')).not.toContainText('Late response');
    if (revoke) {
      for (const id of ['target-copy', 'target-timeline', 'history-list', 'cluster-detail']) {
        await expect(page.getByTestId(id)).toHaveCount(0);
      }
    } else {
      await expect(page.getByTestId('history-hours-24')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('history-list')).toBeVisible();
    }
  }
  expect(state.data.unexpected).toEqual([]);
});

test('403 on a continuation clears prior samples and rechecks the grant', async ({ page, baseURL }) => {
  const state = await preview(page, baseURL!);
  await page.goto(targetPath);
  await page.getByTestId('history-open').click();
  await expect(page.getByTestId('history-list')).toBeVisible();
  state.send = route => {
    state.data.granted = false;
    return route.fulfill({ status: 403, headers, json: { code: 'APPLICATION_PERMISSION_FORBIDDEN', message: 'RAW ERROR' } });
  };
  await page.getByTestId('history-older').click();
  await expect(page.getByTestId('clusters-forbidden')).toBeVisible();
  for (const id of ['history-list', 'target-copy', 'history-open', 'cluster-detail']) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
  await expect(page.locator('body')).not.toContainText('RAW ERROR');
  expect(state.reads).toHaveLength(2);
  expect(state.data.unexpected).toEqual([]);
});

test('an authorised detail refresh keeps the same timeline and failed polling removes it', async ({ page, baseURL }) => {
  const state = await preview(page, baseURL!);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(targetPath);
  await page.getByTestId('history-open').click();
  const list = page.getByTestId('history-list');
  await expect(list).toBeVisible();
  await page.getByTestId('history-hours-6').click();
  await expect(list).toBeVisible();
  const refresh = page.getByTestId('clusters-refresh').getByRole('button');
  const poll = page.waitForResponse(r => new URL(r.url()).pathname === path);
  await refresh.click();
  expect((await poll).status()).toBe(200);
  await expect(refresh).toBeEnabled();
  await expect(list).toBeVisible();
  await expect(page.getByTestId('history-hours-6')).toHaveAttribute('aria-pressed', 'true');
  expect(state.reads).toEqual(['?hours=1&limit=25', '?hours=6&limit=25']);
  state.data.status = 502;
  await refresh.click();
  await expect(page.getByTestId('clusters-stale')).toBeVisible();
  await expect(list).toHaveCount(0);
  await expect(page.getByTestId('history-open')).toHaveCount(0);
  state.data.status = 200;
  await refresh.click();
  await expect(page.getByTestId('history-open')).toBeVisible();
  await expect(list).toHaveCount(0);
  expect(state.data.unexpected).toEqual([]);
});
