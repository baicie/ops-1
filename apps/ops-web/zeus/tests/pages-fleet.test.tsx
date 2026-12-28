import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { locale, setLocale } from '../src/i18n';
import { createObservabilitySource } from '../src/resources/observability';
import { createSessionController } from '../src/session/session';
import * as model from '../../src/observability-model';
import type { FleetNode } from '../../src/observability-model';
import {
  authorizedBody,
  fakeHttp,
  fleetNode,
  fleetResponse,
  flush,
  jsonResponse,
  makeFetch,
  pressZeusButton,
  renderApp,
  visibleChange,
} from './support';

const NOW = '2026-12-17T10:00:00.000Z';

function nodesFixture(): FleetNode[] {
  return [
    fleetNode({
      id: 'node-ready',
      name: 'ow-node-a',
      status: 'READY',
      lastSeenAt: NOW,
      stale: false,
      instancesReady: 2,
      instancesTotal: 3,
      resourceSnapshot: {
        sampledAt: NOW,
        cpuUtilization: 0.94,
        memoryUsedBytes: 7 * 1024 ** 3,
        memoryTotalBytes: 8 * 1024 ** 3,
        filesystemUsedBytes: 30 * 1024 ** 3,
        filesystemTotalBytes: 100 * 1024 ** 3,
      },
    }),
    fleetNode({
      id: 'node-degraded',
      name: 'ow-node-b',
      status: 'DEGRADED',
      stale: false,
      instancesReady: 1,
      instancesTotal: 2,
      resourceSnapshot: {
        sampledAt: NOW,
        cpuUtilization: 0.62,
        memoryUsedBytes: 4 * 1024 ** 3,
        memoryTotalBytes: 8 * 1024 ** 3,
      },
    }),
    fleetNode({ id: 'node-nosample', name: 'ow-node-c', status: 'READY', stale: false, resourceSnapshot: null }),
    fleetNode({
      id: 'node-unreachable',
      name: 'ow-node-d',
      status: 'UNREACHABLE',
      stale: true,
      instancesReady: 0,
      instancesTotal: 2,
      resourceSnapshot: { sampledAt: '2026-12-17T09:00:00.000Z', cpuUtilization: 0.33 },
    }),
  ];
}

async function authenticatedSession() {
  const { http, me } = fakeHttp();
  const session = createSessionController({ http });
  await session.bootstrap();
  return { session, me };
}

function fleetSource(respond: (url: URL) => Response | Promise<Response>) {
  const fake = makeFetch(async (url) => {
    if (url.pathname.endsWith('/observability/fleet')) return respond(url);
    return jsonResponse({ code: 'NOT_FOUND' }, 404);
  });
  return {
    source: createObservabilitySource({ fetchImpl: fake.fetchImpl }),
    calls: () => fake.calls.filter((call) => call.endsWith('/observability/fleet')).length,
  };
}

async function mountFleet(path: string, respond: (url: URL) => Response | Promise<Response>) {
  const { session, me } = await authenticatedSession();
  const { source, calls } = fleetSource(respond);
  const app = await renderApp({ path, session, source, noBootstrap: true });
  await flush();
  return { ...app, me, calls };
}

describe('fleet page (Z13)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    window.localStorage.clear();
    visibleChange('visible');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('separates unavailable states and describes the scope of list and node metrics', async () => {
    const original = locale();
    const rows = [...nodesFixture(),
      fleetNode({ id: 'revoked', status: 'REVOKED', stale: true }),
      fleetNode({ id: 'unknown', status: 'UNKNOWN', stale: true })];
    const app = await mountFleet('/app/observability', () => jsonResponse(fleetResponse(rows)));
    try {
      const card = () => app.container.querySelector('[data-testid=kpi-unobservable]')!.textContent!;
      const scope = () => app.container.querySelector('[data-testid=observability-scope]')!.textContent!;
      setLocale('en');
      await flush();
      expect(card()).toContain('1 unreachable');
      expect(card()).toContain('1 revoked');
      expect(card()).toContain('1 unknown');
      expect(card()).toContain('1 without a sample');
      expect(scope()).toContain('network');
      expect(scope()).toContain('When enough nodes');
      expect(app.container.querySelector('[data-reading-cell=load]')).toBeNull();
      expect(app.container.querySelector('[data-table-note=coverage]')?.textContent).toContain('Open a node');
      expect(app.container.textContent).not.toMatch(/\w+\(s\)/);
      setLocale('zh-CN');
      await flush();
      expect(card()).toContain('1 个不可达');
      expect(card()).toContain('1 个已吊销');
      expect(card()).toContain('1 个未知');
      expect(card()).toContain('1 个无采样');
      expect(scope()).toContain('网络');
      expect(app.container.querySelector('[data-table-note=coverage]')?.textContent).toContain('已隐藏负载列');
      expect(app.calls()).toBe(1);
    } finally {
      app.dispose();
      setLocale(original);
    }
  });

  it('shares a single sorted snapshot and column decision across all rows', async () => {
    const sort = vi.spyOn(model, 'sortRows');
    const summarise = vi.spyOn(model, 'summarise');
    const width = vi.spyOn(model, 'loadColumnEarnsWidth');
    const count = () => ({
      sort: sort.mock.calls.filter(([rows]) => rows.length).length,
      summary: summarise.mock.calls.filter(([nodes]) => nodes.length).length,
      width: width.mock.calls.filter(([rows]) => rows.length).length,
    });
    const app = await mountFleet('/app/observability', () => jsonResponse(fleetResponse(nodesFixture())));
    try {
      expect(app.container.querySelectorAll('tbody tr')).toHaveLength(4);
      expect(count()).toEqual({ sort: 1, summary: 1, width: 1 });
      const search = app.container.querySelector<HTMLInputElement>('[data-testid=observability-search]')!;
      search.value = 'ow-node-a';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await flush();
      expect(app.container.querySelectorAll('tbody tr')).toHaveLength(1);
      expect(count()).toEqual({ sort: 1, summary: 1, width: 2 });
      expect(app.calls()).toBe(1);
    } finally {
      app.dispose();
    }
  });

  it('keeps the focused link through polling, shows new readings and sorts again on blur', async () => {
    const sort = vi.spyOn(model, 'sortRows');
    const rows = nodesFixture().slice(0, 2);
    let response: Response | Promise<Response> = jsonResponse(fleetResponse(rows));
    const app = await mountFleet('/app/observability', () => response);
    const row = () => app.container.querySelector('[data-testid=fleet-row-node-ready]')!;
    const link = () => app.container.querySelector<HTMLAnchorElement>('[data-testid=node-link-node-ready]')!;
    const first = () => app.container.querySelector('tbody tr');
    const count = () => sort.mock.calls.filter(([items]) => items.length).length;
    try {
      const initial = link();
      expect(first()).not.toBe(row());
      initial.focus();
      expect(document.activeElement).toBe(initial);
      let release!: (value: Response) => void;
      response = new Promise<Response>(resolve => { release = resolve; });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(count()).toBe(1);
      expect(link()).toBe(initial);
      const sampledAt = new Date().toISOString();
      rows[0] = { ...rows[0], name: 'renamed', status: 'DEGRADED', instancesReady: 1,
        resourceSnapshot: { ...rows[0].resourceSnapshot!, cpuUtilization: 0.81,
          memoryUsedBytes: 2 * 1024 ** 3, filesystemUsedBytes: 53 * 1024 ** 3, sampledAt } };
      rows[1] = { ...rows[1], status: 'READY' };
      release(jsonResponse(fleetResponse(rows)));
      await flush();
      expect(count()).toBe(2);
      expect(link()).toBe(initial);
      expect(document.activeElement).toBe(initial);
      expect(initial.textContent).toBe('renamed');
      expect(initial.dataset.identityKey).toBe('renamed');
      expect(initial.getAttribute('href')).toBe('/app/observability/nodes/node-ready');
      expect(row().getAttribute('data-observed-at')).toBe(sampledAt);
      expect(row().getAttribute('data-entity-state')).toBe('degraded');
      expect(row().textContent).toContain('81%');
      expect(row().textContent).toContain('25%');
      expect(row().textContent).toContain('53%');
      expect(row().textContent).toContain('1/3');
      expect(first()).not.toBe(row());
      initial.blur();
      await flush();
      expect(first()).toBe(row());
      expect(count()).toBe(2);
      expect(app.calls()).toBe(2);
    } finally {
      app.dispose();
    }
  });

  it('removes old readings on loss and discards focused rows after a denied poll', async () => {
    const rows = nodesFixture().slice(0, 2);
    let response = jsonResponse(fleetResponse(rows));
    const app = await mountFleet('/app/observability', () => response);
    try {
      const row = app.container.querySelector('[data-testid=fleet-row-node-ready]')!;
      row.querySelector<HTMLAnchorElement>('a')!.focus();
      rows[0] = { ...rows[0], status: 'UNREACHABLE', stale: true };
      response = jsonResponse(fleetResponse(rows));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(row.getAttribute('data-entity-state')).toBe('unreachable');
      expect(row.querySelector('[data-indicator=unreachable]')).not.toBeNull();
      expect(row.textContent).not.toContain('94%');
      expect(row.textContent).not.toContain('2/3');
      response = jsonResponse({ code: 'FORBIDDEN' }, 403);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(row.isConnected).toBe(false);
      expect(app.container.querySelector('[data-region=fleet]')).toBeNull();
      expect(app.container.textContent).not.toContain('ow-node-a');
      expect(app.calls()).toBe(3);
    } finally {
      app.dispose();
    }
  });

  it('releases the keyboard order if the focused node disappears', async () => {
    const [ready, degraded] = nodesFixture();
    const third = { ...ready, id: 'node-third', name: 'ow-third' };
    let rows = [ready, degraded, third];
    const app = await mountFleet('/app/observability', () => jsonResponse(fleetResponse(rows)));
    try {
      app.container.querySelector<HTMLAnchorElement>('[data-testid=node-link-node-ready]')!.focus();
      rows = [{ ...degraded, status: 'READY' }, { ...third, status: 'UNREACHABLE' }];
      await vi.advanceTimersByTimeAsync(5_000);
      expect(app.container.querySelector('[data-testid=node-link-node-ready]')).toBeNull();
      expect(app.container.querySelector('tbody tr')?.getAttribute('data-testid')).toBe('fleet-row-node-third');
      rows = [];
      await vi.advanceTimersByTimeAsync(5_000);
      expect(app.container.querySelector('[data-empty-state=fleet]')).not.toBeNull();
      expect(app.container.querySelector('tbody tr')).toBeNull();
    } finally {
      app.dispose();
    }
  });

  it('reads the fleet once on entry, renders the KPI band, the rows and stable identities, then polls every 5s', async () => {
    let response: Response | Promise<Response> = jsonResponse(fleetResponse(nodesFixture()));
    const { container, calls, dispose } = await mountFleet('/app/observability', () => response);
    expect(calls()).toBe(1);
    expect(container.querySelector('[data-testid=observability-page]')).not.toBeNull();
    expect(container.querySelector('[data-region=fleet]')).not.toBeNull();
    expect(container.querySelectorAll('tbody tr').length).toBe(4);

    // KPI counts come from the same snapshot as the rows: 2 reporting, 1 no sample, 1 unobservable.
    expect(container.querySelector('[data-testid=kpi-reporting]')?.textContent).toContain('2/4');
    expect(container.querySelector('[data-testid=kpi-unobservable]')?.textContent).toContain('2');
    expect(container.querySelector('[data-testid=observability-count]')?.textContent).toContain('4');

    // identity keys are readable and never a raw UUID; row states are machine-readable chips.
    const keys = Array.from(container.querySelectorAll('[data-identity-key]')).map((node) => node.getAttribute('data-identity-key') ?? '');
    expect(keys.length).toBe(4);
    for (const key of keys) expect(key).not.toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(new Set(keys).size).toBe(4);
    expect(container.querySelector('[data-testid=fleet-row-node-ready]')?.getAttribute('data-entity-state')).toBe('ready');
    expect(container.querySelector('[data-testid=fleet-row-node-degraded]')?.getAttribute('data-entity-state')).toBe('degraded');
    expect(container.querySelector('[data-testid=fleet-row-node-unreachable]')?.getAttribute('data-entity-state')).toBe('unreachable');
    // an unreachable node's stored counts are not printed as healthy instances
    expect(container.querySelector('[data-testid=fleet-row-node-unreachable]')?.textContent).not.toContain('0/2');

    // one in-flight per key: a second 5s tick while the read is pending produces no request
    let release!: (value: Response) => void;
    response = new Promise<Response>((resolve) => { release = resolve; });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls()).toBe(2);
    await vi.advanceTimersByTimeAsync(3_000); // still inside the 5s read budget
    expect(calls()).toBe(2);
    await pressZeusButton(container.querySelector('[data-testid=observability-refresh]'));
    expect(calls()).toBe(2);
    release(jsonResponse(fleetResponse(nodesFixture())));
    await flush();
    expect(calls()).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls()).toBe(3);
    dispose();
  });

  it('distinguishes an empty fleet from a filtered-empty view and keeps the filter in the URL without extra reads', async () => {
    const empty = await mountFleet('/app/observability', () => jsonResponse(fleetResponse([])));
    expect(empty.container.querySelector('[data-empty-state=fleet]')).not.toBeNull();
    expect(empty.container.querySelector('[data-region=fleet]')).toBeNull();
    const reporting = empty.container.querySelector('[data-testid=kpi-reporting]');
    expect(reporting?.querySelector('[data-metric-state=unknown] [data-value=UNKNOWN]')).not.toBeNull();
    expect(reporting?.textContent).not.toContain('0/0');
    expect(empty.calls()).toBe(1);
    empty.dispose();

    // one healthy node, filtered to a state it does not have: filtered-empty, not an empty fleet
    const filtered = await mountFleet('/app/observability?state=attention', () => jsonResponse(fleetResponse([nodesFixture()[0]])));
    expect(filtered.container.querySelector('[data-empty-state=filtered]')).not.toBeNull();
    expect(filtered.container.querySelector('[data-empty-state=fleet]')).toBeNull();
    expect(filtered.container.querySelector('[data-testid=observability-filter]')).toHaveProperty('value', 'attention');
    expect(filtered.calls()).toBe(1);

    // changing the filter rewrites the URL and the rows, with no new fleet request
    const select = filtered.container.querySelector('[data-testid=observability-filter]') as HTMLSelectElement;
    select.value = 'all';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(filtered.router.location().search).toBe('');
    expect(filtered.router.location().pathname).toBe('/observability');
    expect(filtered.container.querySelectorAll('tbody tr').length).toBe(1);
    expect(filtered.calls()).toBe(1);

    select.value = 'unobservable';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(filtered.router.location().search).toBe('?state=unobservable');
    expect(filtered.container.querySelector('[data-empty-state=filtered]')).not.toBeNull();
    expect(filtered.calls()).toBe(1);

    // the clear action removes the filter and restores the row
    await pressZeusButton(filtered.container.querySelector('[data-testid=observability-clear]'));
    expect(filtered.router.location().search).toBe('');
    expect(filtered.container.querySelectorAll('tbody tr').length).toBe(1);
    filtered.dispose();

    // an unrecognised state degrades to all instead of an empty table
    const invalid = await mountFleet('/app/observability?state=bogus', () => jsonResponse(fleetResponse(nodesFixture())));
    expect(invalid.container.querySelector('[data-testid=observability-filter]')).toHaveProperty('value', 'all');
    expect(invalid.container.querySelectorAll('tbody tr').length).toBe(4);
    invalid.dispose();
  });

  it('filters locally by node name without a request and shows filtered-empty when nothing matches', async () => {
    const { container, calls, dispose } = await mountFleet('/app/observability', () => jsonResponse(fleetResponse(nodesFixture())));
    const search = container.querySelector('[data-testid=observability-search]') as HTMLInputElement;
    search.value = 'nothing-matches-this';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    expect(calls()).toBe(1);
    expect(container.querySelector('[data-empty-state=filtered]')).not.toBeNull();
    search.value = 'ow-node-a';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    expect(container.querySelectorAll('tbody tr').length).toBe(1);
    expect(calls()).toBe(1);
    dispose();
  });

  it('keeps the previous rows as stale with their own observation time when a refresh fails, and clears on success', async () => {
    let mode: 'ok' | 'fail' = 'ok';
    const source = fleetSource(() => (mode === 'ok'
      ? jsonResponse(fleetResponse(nodesFixture()))
      : jsonResponse({ code: 'UNAVAILABLE' }, 503)));
    const { session } = await authenticatedSession();
    const app = await renderApp({ path: '/app/observability', session, source: source.source, noBootstrap: true });
    await flush();
    const observedBefore = app.container.querySelector('[data-testid=observability-freshness]')?.getAttribute('data-observed-at');
    expect(observedBefore).toBe(NOW);

    mode = 'fail';
    await vi.advanceTimersByTimeAsync(5_000);
    expect(app.container.querySelector('[data-testid=observability-refresh-error]')).not.toBeNull();
    expect(app.container.querySelectorAll('tbody tr').length).toBe(4);
    expect(app.container.querySelector('[data-testid=observability-freshness]')?.getAttribute('data-observed-at')).toBe(NOW);
    expect(app.container.querySelector('[data-testid=observability-refresh-error]')?.textContent)
      .toContain('内核处理该请求时失败'); // zh-CN default catalog: localized reason, never the server sentence
    expect(app.container.textContent).not.toContain('UNAVAILABLE');
    expect(source.calls()).toBe(2);

    mode = 'ok';
    await pressZeusButton(app.container.querySelector('[data-testid=observability-stale-retry]'));
    expect(source.calls()).toBe(3);
    expect(app.container.querySelector('[data-testid=observability-refresh-error]')).toBeNull();
    app.dispose();
  });

  it('pauses polling while hidden and, on visible, re-verifies the session before refreshing', async () => {
    const order: string[] = [];
    const { http } = fakeHttp();
    http.me = vi.fn(async () => { order.push('me'); return authorizedBody(); });
    const session = createSessionController({ http });
    await session.bootstrap();
    order.length = 0;

    const fake = makeFetch(async (url) => {
      if (url.pathname.endsWith('/observability/fleet')) {
        order.push('fleet');
        return jsonResponse(fleetResponse(nodesFixture()));
      }
      return jsonResponse({ code: 'NOT_FOUND' }, 404);
    });
    const source = createObservabilitySource({ fetchImpl: fake.fetchImpl });
    const app = await renderApp({ path: '/app/observability', session, source, noBootstrap: true });
    await flush();
    expect(order).toEqual(['fleet']);

    visibleChange('hidden');
    await flush(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(order).toEqual(['fleet']);

    visibleChange('visible');
    await flush(4);
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['fleet', 'me', 'fleet']);
    app.dispose();
  });

  it('clears the table and stops retrying when the fleet read is denied (403)', async () => {
    const { session, me } = await authenticatedSession();
    const { source, calls } = fleetSource(() => jsonResponse({ code: 'FORBIDDEN' }, 403));
    const reverify = vi.spyOn(session, 'reverify');
    const app = await renderApp({ path: '/app/observability', session, source, noBootstrap: true });
    await flush();

    expect(calls()).toBe(1);
    expect(app.container.querySelector('[data-region=fleet]')).toBeNull();
    expect(app.container.querySelector('[data-testid=observability-load-error]')).not.toBeNull();
    expect(app.container.querySelector('[data-testid=observability-load-error]')?.textContent).toContain('无权');
    expect(reverify).toHaveBeenCalledWith(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls()).toBe(1);
    expect(me).toBeDefined();
    app.dispose();
  });
});
