import { expect, type Page, type Request } from '@playwright/test';
import { performance } from 'node:perf_hooks';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { nativePath, setupExtensions, deferred } from './zeus-ops-extensions';

// Track active timer handles, not registrations. Scheduled callbacks keep
// their native receiver and arguments. Neither callbacks nor DOM nodes are retained.
const timers = `(() => {
  const pending = new Set();
  const recurring = new Set();
  const once = window.setTimeout.bind(window);
  const repeat = window.setInterval.bind(window);
  const clear = window.clearTimeout.bind(window);
  window.setTimeout = (fn, ms, ...args) => {
    if (typeof fn !== 'function') throw Error('Unsupported timer');
    const n = once(function (...params) {
      pending.delete(n);
      return fn.apply(this, params);
    }, ms, ...args);
    pending.add(n);
    return n;
  };
  window.setInterval = (...args) => {
    const n = repeat(...args);
    recurring.add(n);
    return n;
  };
  window.clearTimeout = window.clearInterval = n => {
    pending.delete(n);
    recurring.delete(n);
    clear(n);
  };
  window.timerCounts = () => ({ timers: pending.size, intervals: recurring.size });
})();`;

export async function lifetime(page: Page, baseURL: string | undefined, directory: string, full: boolean) {
  // Compare routes with the same warm-up, capture cadence and starting page.
  // A diagnostic run cannot stand in for either release measurement.
  const mode = process.env.OPS_ZEUS_LIFETIME;
  const diagnostic = mode?.startsWith('diagnostic-') ? mode.slice('diagnostic-'.length) : undefined;
  if (diagnostic !== undefined && (full || !['idle', 'node', 'plugin', 'mixed'].includes(diagnostic))) {
    throw Error('Invalid lifetime diagnostic');
  }
  const useNodes = !diagnostic || diagnostic === 'node' || diagnostic === 'mixed';
  const usePlugin = !diagnostic || diagnostic === 'plugin' || diagnostic === 'mixed';
  const prefix = diagnostic ? 'diagnostic-' : 'lifetime-';
  const target = join(mkdtempSync(join(directory, prefix)), 'samples.jsonl');
  const write = (row: object) => appendFileSync(target, JSON.stringify({ utc: new Date().toISOString(), ...row }) + '\n');
  const control = await setupExtensions(page, baseURL);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(timers);
  const pending = new Set<Request>();
  page.on('request', request => pending.add(request));
  page.on('requestfinished', request => pending.delete(request));
  page.on('requestfailed', request => pending.delete(request));
  const cdp = await page.context().newCDPSession(page);
  const capture = async () => {
    await expect.poll(() => pending.size).toBe(0);
    await page.waitForTimeout(350);
    await cdp.send('HeapProfiler.collectGarbage');
    await cdp.send('HeapProfiler.collectGarbage');
    const { usedSize } = await cdp.send('Runtime.getHeapUsage');
    const { documents, nodes, jsEventListeners } = await cdp.send('Memory.getDOMCounters');
    const extras = await page.evaluate(() => {
      const count = (key: string) => Number(sessionStorage.getItem('synthetic.' + key));
      const timers = Reflect.get(window, 'timerCounts')() as { timers: number; intervals: number };
      return { ...timers, roots: count('mounted') - count('disposed'), mounted: count('mounted'),
        blocked: count('blocked'), aborted: count('aborted'), late: count('delivered') - count('mounted'),
        detached: count('cancelled'), activeViews: document.querySelectorAll(
          '[data-testid="extension-root"],[data-testid="observability-entity"],[data-testid="observability-page"]').length };
    });
    const row = { usedSize, documents, nodes, jsEventListeners, pending: pending.size, ...extras };
    write({ ...row, reads: control.reads, documentsLoaded: control.documents });
    return row;
  };

  const by = (id: string) => page.getByTestId(id);
  await page.goto('/app/resources');
  await expect(by('surface-not-yet')).toBeVisible();
  let switches = 0;
  async function node() {
    const key = ++switches % 2 ? 'node-a' : 'node-b';
    await by('node-link-' + key).click();
    await expect(by('observability-entity')).toContainText('ow-' + key);
    await expect(page.locator('[data-testid="series-cpu"][data-series-state="plotted"]')).toBeVisible();
    await by('back-to-observability').click();
  }
  async function plugin() {
    const link = page.locator('a[href="' + nativePath + '"]');
    if (!await link.isVisible()) await by('extensions-menu').press('Enter');
    const expected = control.reads + 1;
    await link.click();
    await expect(by('sample-output')).toHaveText('sample-' + expected);
    const late = deferred();
    control.paused = late.wait;
    const before = control.reads;
    try {
      await by('sample-refresh').click();
      await expect.poll(() => control.reads).toBe(before + 1);
      await by('nav-resources').click();
      await expect(by('surface-not-yet')).toBeVisible();
    } finally {
      control.paused = undefined;
      late.release();
    }
    await expect(by('extension-root')).toHaveCount(0);
  }
  write({ stage: 'warmup', diagnostic, full, version: page.context().browser()?.version() });
  for (let i = 0; i < 3; i++) {
    await by('nav-observability').click();
    await node();
    await node();
    await plugin();
  }
  const base = await capture();
  const start = performance.now();
  const delay = async (until: number) => {
    const left = start + until - performance.now();
    if (left > 0) await page.waitForTimeout(Math.ceil(left));
  };
  const samples: number[] = [];
  // Keep the original 30-minute gate intact. The additional two-hour
  // observation uses the same cadence and records each half-hour separately.
  const extended = full && process.env.OPS_ZEUS_LIFETIME === 'extended';
  const rounds = extended ? 80 : full || diagnostic || process.env.OPS_ZEUS_LIFETIME === 'cycles' ? 20 : 3;
  const duration = extended ? 7200000 : full || diagnostic ? 1800000 : 0;
  const stride = duration / rounds;
  write({ stage: 'measure', rounds, duration });
  for (let i = 0; i < rounds; i++) {
    if (useNodes) await by('nav-observability').click();
    for (let j = 0; j < 5; j++) {
      if (useNodes) await node();
      await delay((i + (j + 1) / 6) * stride);
    }
    if (usePlugin) await plugin();
    else if (useNodes) await by('nav-resources').click();
    if (diagnostic) await expect(by('surface-not-yet')).toBeVisible();
    await delay((i + 1) * stride);
    const sample = await capture();
    samples.push(sample.usedSize);
    expect(control.failures).toEqual([]);
    expect(control.documents).toBe(1);
    expect(control.scripts).toHaveLength(1);
    const mounts = usePlugin ? i + 4 : 3;
    expect(sample).toMatchObject({ documents: base.documents, pending: 0, roots: 0, late: 0,
      timers: base.timers, intervals: base.intervals, activeViews: 0, mounted: mounts, blocked: mounts,
      detached: mounts, aborted: mounts });
    expect(sample.jsEventListeners).toBeLessThanOrEqual(base.jsEventListeners);
  }
  const elapsed = performance.now() - start;
  const median = (values: number[]) => values.sort((a, b) => a - b)[2];
  const growth = rounds >= 20 ? median(samples.slice(-5)) / median(samples.slice(0, 5)) - 1 : null;
  if (extended) {
    const segments = [0, 20, 40, 60].map(i =>
      median(samples.slice(i + 15, i + 20)) / median(samples.slice(i, i + 5)) - 1);
    write({ stage: 'trend', segments, cumulative: growth });
    for (const segment of segments) expect(segment).toBeLessThanOrEqual(0.10);
  }
  write({ stage: 'result', diagnostic, switches: switches - 6, extensions: usePlugin ? rounds : 0, elapsed, growth, full });
  expect(elapsed).toBeGreaterThanOrEqual(duration);
  if (growth !== null && !extended && !diagnostic) expect(growth).toBeLessThanOrEqual(0.10);
}
