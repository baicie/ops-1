import { locale, setLocale } from '../src/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as model from '../../src/observability-model';
import * as reads from '../src/resources/observability';
import { createObservabilitySource } from '../src/resources/observability';
import { createSessionController } from '../src/session/session';
import type { AuditEvent, InstanceView } from '@opsweave/platform-client/contracts';
import type { FleetNode, HistorySample } from '../../src/observability-model';
import {
  auditEvent,
  fakeHttp,
  fleetNode,
  flush,
  historySample,
  instance,
  jsonResponse,
  makeFetch,
  pressZeusButton,
  renderApp,
  visibleChange,
} from './support';

const NOW = '2026-12-17T10:00:00.000Z';
const at = (minutesAgo: number): string => new Date(Date.parse(NOW) - minutesAgo * 60_000).toISOString();

const pathOf = (call: string): string => new URL(call, 'http://localhost').pathname;
const count = (calls: string[], suffix: string): number =>
  calls.filter((call) => pathOf(call).endsWith(suffix)).length;

function healthyNode(over: Partial<FleetNode> = {}): FleetNode {
  return fleetNode({
    id: 'node-1',
    name: 'ow-node-a',
    status: 'READY',
    stale: false,
    lastSeenAt: NOW,
    resourceSnapshot: {
      sampledAt: NOW,
      cpuUtilization: 0.94,
      memoryUsedBytes: 7 * 1024 ** 3,
      memoryTotalBytes: 8 * 1024 ** 3,
      filesystemUsedBytes: 30 * 1024 ** 3,
      filesystemTotalBytes: 100 * 1024 ** 3,
    },
    ...over,
  });
}

function instancesFixture(): InstanceView[] {
  return [
    instance({ id: 'inst-ready', desiredAction: 'RUN', state: 'READY', slot: 1, restartCount: 0, observedAt: at(0.2) }),
    instance({ id: 'inst-unhealthy', desiredAction: 'RUN', state: 'UNHEALTHY', slot: 2, restartCount: 3, observedAt: null as unknown as string }),
    instance({ id: 'inst-stopped', desiredAction: 'STOP', state: 'STOPPED', slot: 3, restartCount: 9 }),
  ];
}

function samplesFixture(): HistorySample[] {
  return [
    historySample({ sampleId: 1, observedAt: at(50), sampledAt: at(51), generation: 5, cpuUtilization: 0.2 }),
    historySample({ sampleId: 2, observedAt: at(40), sampledAt: at(41), generation: 5, cpuUtilization: 0.4 }),
    historySample({ sampleId: 3, observedAt: at(20), sampledAt: at(21), generation: 9, cpuUtilization: 0.6 }),
  ];
}

interface Backend {
  node?: () => Response | Promise<Response>;
  instances?: () => Response | Promise<Response>;
  history?: (url: URL) => Response | Promise<Response>;
  audit?: () => Response | Promise<Response>;
}

function backendFetch(backend: Backend) {
  return makeFetch(async (url) => {
    if (url.pathname.endsWith('/observability/nodes/node-1/instances')) {
      return (backend.instances ?? (() => jsonResponse(instancesFixture())))();
    }
    if (url.pathname.endsWith('/observability/nodes/node-1/history')) {
      return (backend.history ?? (() => jsonResponse(samplesFixture())))(url);
    }
    if (url.pathname.endsWith('/observability/nodes/node-1')) {
      return (backend.node ?? (() => jsonResponse(healthyNode())))();
    }
    if (url.pathname === '/api/v1/audit') {
      return (backend.audit ?? (() => jsonResponse([auditEvent()])))();
    }
    return jsonResponse({ code: 'NOT_FOUND' }, 404);
  });
}

async function mountNode(path: string, backend: Backend = {}) {
  const { http, me } = fakeHttp();
  const session = createSessionController({ http });
  await session.bootstrap();
  const fake = backendFetch(backend);
  const source = createObservabilitySource({ fetchImpl: fake.fetchImpl });
  const reverify = vi.spyOn(session, 'reverify');
  const app = await renderApp({ path, session, source, noBootstrap: true });
  await flush();
  return { ...app, calls: fake.calls, me, reverify };
}

describe('node detail page (Z14) and history (Z15)', () => {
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

  it('shares snapshot work between the node cards and panels on every poll', async () => {
    const readings = vi.spyOn(model, 'nodeReadings');
    const expected = vi.spyOn(reads, 'expectedRunningInstances');
    const runs = vi.spyOn(model, 'foldEvents');
    const app = await mountNode('/app/observability/nodes/node-1');
    const counts = () => [readings, expected, runs].map(spy => spy.mock.calls.length);
    try {
      expect(counts()).toEqual([1, 1, 1]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(counts()).toEqual([2, 2, 1]);
    } finally {
      app.dispose();
    }
  });

  it('preserves refresh focus and translation and requests each detail resource once per activation', async () => {
    const { container, calls, dispose } = await mountNode('/app/observability/nodes/node-1');
    const original = locale();
    const control = container.querySelector<HTMLButtonElement>('[data-testid=node-refresh] button')!;
    const before = control.textContent;
    const reads = () => ['/nodes/node-1', '/instances', '/history', '/audit'].map(path => count(calls, path));
    try {
      expect(control.type).toBe('button');
      expect(reads()).toEqual([1, 1, 1, 1]);
      control.focus();
      control.click();
      await flush();
      expect(reads()).toEqual([2, 2, 2, 2]);
      expect(document.activeElement).toBe(control);
      setLocale(original === 'en' ? 'zh-CN' : 'en');
      await flush();
      expect(control.textContent).not.toBe(before);
      expect(reads()).toEqual([2, 2, 2, 2]);
    } finally {
      dispose();
      setLocale(original);
    }
  });

  it('shares timestamp parsing and formatters between all three history plots', async () => {
    const stamps = samplesFixture().map(s => s.observedAt);
    const parse = vi.spyOn(Date, 'parse');
    const date = vi.spyOn(Intl, 'DateTimeFormat');
    const digits = vi.spyOn(Intl, 'NumberFormat');
    const app = await mountNode('/app/observability/nodes/node-1');
    try {
      expect(app.container.querySelectorAll('[data-series-state="plotted"]')).toHaveLength(3);
      const estimates = () => ({
        firstStamp: parse.mock.calls.filter(([value]) => value === stamps[0]).length,
        dates: date.mock.calls.filter(([, opts]) => opts?.timeZone === 'UTC').length,
        bytes: digits.mock.calls.filter(([, opts]) => opts?.minimumFractionDigits !== undefined).length,
      });
      const initial = estimates();
      expect.soft(initial.firstStamp).toBe(1);
      expect.soft(initial.dates).toBeLessThanOrEqual(1);
      expect.soft(initial.bytes).toBeLessThanOrEqual(2);
      app.container.querySelector<HTMLButtonElement>('[data-testid=window-6]')!.click();
      await flush();
      expect(estimates()).toEqual({ ...initial, firstStamp: 2 });
      expect(count(app.calls, '/history')).toBe(2);
    } finally {
      app.dispose();
    }
  });

  it('keeps the fixed grid and localized ticks aligned across history redraws', async () => {
    const app = await mountNode('/app/observability/nodes/node-1');
    try {
      for (const hours of [1, 6, 24]) {
        if (hours !== 1) {
          app.container.querySelector<HTMLButtonElement>(`[data-testid=window-${hours}]`)!.click();
          await flush();
        }
        const plots = app.container.querySelectorAll('[data-series-state="plotted"]');
        expect(plots).toHaveLength(3);
        const percent = new Intl.NumberFormat(locale(), { style: 'percent', maximumFractionDigits: 0 });
        for (const plot of plots) {
          for (const selector of ['path.ow-series-line', 'circle.ow-series-dot']) {
            const marks = [...plot.querySelectorAll(selector)];
            expect(marks.length).toBeGreaterThan(0);
            for (const mark of marks) expect(mark.namespaceURI).toBe('http://www.w3.org/2000/svg');
          }
          const ticks = [...plot.querySelectorAll('.ow-series-axis span')].map(el => el.textContent);
          expect(ticks).toEqual([1, 0.5, 0].map(value => percent.format(value)));
          const lines = [...plot.querySelectorAll('.ow-series-grid line')];
          expect(lines.map(line => ['x1', 'y1', 'x2', 'y2'].map(key => line.getAttribute(key))))
            .toEqual([0.5, 60, 119.5].map(y => ['0', String(y), '480', String(y)]));
        }
      }
      expect(count(app.calls, '/history')).toBe(3);
    } finally {
      app.dispose();
    }
  });

  it('keeps the current chart and keyboard focus when polling unrelated resources', async () => {
    let refresh = false;
    const app = await mountNode('/app/observability/nodes/node-1', {
      node: () => jsonResponse(refresh
        ? healthyNode({ resourceSnapshot: { ...healthyNode().resourceSnapshot!, cpuUtilization: 0.21 } })
        : healthyNode()),
    });
    try {
      const selected = app.container.querySelector<HTMLButtonElement>('[data-testid=window-1]')!;
      const chart = app.container.querySelector('[data-testid=series-cpu]')!;
      selected.focus();
      const cpu = () => app.container.querySelector('[data-testid=reading-cpu]')!.textContent;
      expect(cpu()).toContain('94%');
      refresh = true;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(cpu()).toContain('21%');
      expect(chart.isConnected).toBe(true);
      expect(document.activeElement === selected).toBe(true);
    } finally {
      app.dispose();
    }
  });

  it('uses the existing node read for paired network rates and discards them on failure or denial', async () => {
    const current = healthyNode({ resourceSnapshot: {
      sampledAt: NOW, networkRxBytesPerSecond: 2048, networkTxBytesPerSecond: 0,
    } });
    const replies = [jsonResponse(healthyNode()), jsonResponse(current), jsonResponse({ code: 'BUSY' }, 503),
      jsonResponse(current), jsonResponse({ code: 'FORBIDDEN' }, 403)];
    const { container, calls, dispose } = await mountNode('/app/observability/nodes/node-1', {
      node: () => replies.shift()!,
    });
    const value = (id: string) => container.querySelector('[data-testid="' + id + '"]')?.textContent;
    expect(value('reading-network')).toContain('NO_DATA');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(value('reading-network-rx')).toContain('2.0 KiB');
    expect(value('reading-network-tx')).toContain('0 B');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(value('reading-network')).toContain('UNKNOWN');
    expect(value('reading-network-rx')).toBeUndefined();
    // The first failed read doubles the normal 10 s cadence.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(count(calls, '/nodes/node-1')).toBe(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(value('reading-network-rx')).toContain('2.0 KiB');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(value('reading-network')).toBeUndefined();
    expect(count(calls, '/nodes/node-1')).toBe(5);
    dispose();
  });

  it('reads node/instances on a 10s timer and audit/history once; renders readings, expected-running instances and events', async () => {
    const { container, calls, dispose } = await mountNode('/app/observability/nodes/node-1');
    expect(count(calls, '/nodes/node-1')).toBe(1);
    expect(count(calls, '/instances')).toBe(1);
    expect(count(calls, '/history')).toBe(1);
    expect(count(calls, '/api/v1/audit')).toBe(1);

    expect(container.querySelector('[data-testid=node-state]')?.getAttribute('data-entity-state')).toBe('ready');
    expect(container.querySelector('[data-testid=reading-cpu]')?.getAttribute('data-reading')).toBe('reading');
    expect(container.querySelector('[data-testid=reading-cpu]')?.textContent).toContain('94%');

    // instances: only desiredAction=RUN counts and is listed (the STOP row is inventory)
    expect(container.querySelector('[data-testid=reading-instances]')?.textContent).toContain('1');
    expect(container.querySelectorAll('[data-testid^=instance-]').length).toBe(2);
    expect(container.querySelector('[data-testid=instance-inst-stopped]')).toBeNull();
    // a never-observed instance prints the UNKNOWN token, not a time or a healthy state
    expect(container.querySelector('[data-testid=instance-inst-unhealthy]')?.textContent).toContain('UNKNOWN');

    // audit trail: result chip localized + one-shot
    expect(container.querySelector('[data-testid=event-event-1]')).not.toBeNull();
    // the shared status-tone table owns the code->state mapping; SUCCESS is not one of its codes
    // (protocol code shown verbatim, state falls back to unknown)
    const resultChip = container.querySelector('[data-testid=event-event-1] [data-indicator]');
    expect(resultChip?.getAttribute('data-indicator')).toBe('unknown');
    expect(resultChip?.textContent).toContain('SUCCESS');

    // the 10s reads poll; the audit trail and history do not
    await vi.advanceTimersByTimeAsync(10_000);
    expect(count(calls, '/nodes/node-1')).toBe(2);
    expect(count(calls, '/instances')).toBe(2);
    expect(count(calls, '/history')).toBe(1);
    expect(count(calls, '/api/v1/audit')).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(count(calls, '/nodes/node-1')).toBe(3);
    expect(count(calls, '/instances')).toBe(3);
    expect(count(calls, '/history')).toBe(1);
    expect(count(calls, '/api/v1/audit')).toBe(1);
    dispose();
  });

  it('closes only the audit panel when the audit read is denied; node and instances keep updating', async () => {
    const { container, calls, dispose } = await mountNode('/app/observability/nodes/node-1', {
      audit: () => jsonResponse({ code: 'FORBIDDEN' }, 403),
    });
    expect(container.querySelector('[data-testid=observability-events-unavailable]')).not.toBeNull();
    expect(container.querySelector('[data-testid=observability-events-unavailable]')?.textContent).toContain('无权');
    expect(container.querySelector('[data-testid=observability-events]')?.textContent).toContain('无法读取审计日志');
    // the other three regions stay populated
    expect(container.querySelector('[data-testid=node-state]')).not.toBeNull();
    expect(container.querySelector('[data-testid=reading-cpu]')?.textContent).toContain('94%');
    expect(container.querySelector('[data-testid=observability-instances]')).not.toBeNull();
    expect(container.querySelector('[data-testid=series-cpu]')).not.toBeNull();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(count(calls, '/nodes/node-1')).toBe(2);
    expect(count(calls, '/instances')).toBe(2);
    expect(count(calls, '/history')).toBe(1);
    expect(count(calls, '/api/v1/audit')).toBe(1);
    dispose();
  });

  it('a denied instances read shows the failure in its own panel and stops polling it', async () => {
    const { container, calls, reverify, dispose } = await mountNode('/app/observability/nodes/node-1', {
      instances: () => jsonResponse({ code: 'FORBIDDEN' }, 403),
    });
    const unavailable = container.querySelector('[data-testid=observability-instances-unavailable]');
    expect(unavailable).not.toBeNull();
    expect(unavailable?.textContent).toContain('无权');
    expect(container.querySelector('[data-testid=observability-instances-loading]')).toBeNull();
    expect(container.querySelector('[data-testid=node-state]')).not.toBeNull();
    expect(reverify).toHaveBeenCalledWith(true);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(count(calls, '/instances')).toBe(1);
    expect(count(calls, '/nodes/node-1')).toBe(2);
    dispose();
  });

  it('a missing history response shows a failure instead of an endless loading state', async () => {
    const { container, dispose } = await mountNode('/app/observability/nodes/node-1', {
      history: () => jsonResponse({ code: 'NOT_FOUND' }, 404),
    });
    const failed = container.querySelector('[data-testid=history-failed]');
    expect(failed).not.toBeNull();
    expect(failed?.textContent).toContain('不存在');
    expect(container.querySelector('[data-testid=history-loading]')).toBeNull();
    expect(container.querySelector('[data-testid=series-cpu]')).toBeNull();
    dispose();
  });

  it('a 404 of the main object invalidates the whole detail scope, cancels the other reads and ignores a late history response', async () => {
    let releaseHistory!: (value: Response) => void;
    const { container, calls, dispose } = await mountNode('/app/observability/nodes/node-1', {
      node: () => jsonResponse({ code: 'NOT_FOUND' }, 404),
      history: () => new Promise<Response>((resolve) => { releaseHistory = resolve; }),
    });
    expect(count(calls, '/nodes/node-1')).toBe(1);
    expect(container.querySelector('[data-testid=node-missing]')).not.toBeNull();
    expect(container.querySelector('[data-testid=observability-entity]')?.textContent).not.toContain('94%');

    // no timers survive the invalidation; the other three reads are cancelled
    await vi.advanceTimersByTimeAsync(30_000);
    expect(count(calls, '/nodes/node-1')).toBe(1);
    expect(count(calls, '/instances')).toBe(1);
    expect(count(calls, '/history')).toBe(1);
    expect(count(calls, '/api/v1/audit')).toBe(1);

    // a late history response must not resurrect any region
    releaseHistory(jsonResponse(samplesFixture()));
    await flush();
    expect(container.querySelector('[data-testid=node-missing]')).not.toBeNull();
    expect(container.querySelector('[data-testid^=series-]')).toBeNull();
    expect(container.querySelector('[data-testid=observability-history]')).toBeNull();
    dispose();
  });

  it('a 403 of the main object closes the detail scope and asks the session to re-verify', async () => {
    const { container, calls, reverify, dispose } = await mountNode('/app/observability/nodes/node-1', {
      node: () => jsonResponse({ code: 'FORBIDDEN' }, 403),
    });
    expect(container.querySelector('[data-testid=node-denied]')).not.toBeNull();
    expect(container.querySelector('[data-testid=node-denied]')?.textContent).toContain('无权');
    expect(reverify).toHaveBeenCalledWith(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(count(calls, '/nodes/node-1')).toBe(1);
    dispose();
  });

  it('keeps unknown status distinct from heartbeat loss even with stale resources', async () => {
    const app = await mountNode('/app/observability/nodes/node-1', {
      node: () => jsonResponse(healthyNode({ status: 'UNKNOWN', stale: true })),
    });
    try {
      expect(app.container.querySelector('[data-testid=node-state]')?.getAttribute('data-entity-state')).toBe('unknown');
      expect(app.container.querySelector('[data-testid=node-notice-unreachable]')).toBeNull();
      expect(app.container.querySelector('[data-testid=reading-cpu]')?.textContent).toContain('UNKNOWN');
      expect(app.container.querySelector('[data-testid=reading-memory]')?.textContent).not.toContain('GiB');
    } finally {
      app.dispose();
    }
  });

  it('an unreachable node reports UNKNOWN readings and never shows its inventory copies as healthy', async () => {
    const unreachable = healthyNode({
      status: 'UNREACHABLE',
      stale: true,
      resourceSnapshot: { sampledAt: at(60), cpuUtilization: 0.33, memoryUsedBytes: 1, memoryTotalBytes: 2 },
    });
    const { container, dispose } = await mountNode('/app/observability/nodes/node-1', {
      node: () => jsonResponse(unreachable),
    });
    expect(container.querySelector('[data-testid=node-state]')?.getAttribute('data-entity-state')).toBe('unreachable');
    expect(container.querySelector('[data-testid=reading-cpu]')?.getAttribute('data-reading')).toBe('unknown');
    expect(container.querySelector('[data-testid=reading-cpu]')?.textContent).toContain('UNKNOWN');
    expect(container.querySelector('[data-testid=reading-cpu]')?.textContent).not.toContain('33%');
    expect(container.querySelector('[data-testid=observability-instances-unavailable]')).not.toBeNull();
    expect(container.querySelector('[data-testid=reading-instances]')?.textContent).toContain('UNKNOWN');
    expect(container.querySelectorAll('[data-testid^=instance-]').length).toBe(0);
    dispose();
  });

  it('switches windows on the history read only: 1h/6h raw, 24h hour, fixed from/to and limit 500', async () => {
    const { container, calls, dispose } = await mountNode('/app/observability/nodes/node-1');
    const historyUrls = () => calls.filter((call) => pathOf(call).endsWith('/history')).map((call) => new URL(call, 'http://localhost'));
    expect(historyUrls().length).toBe(1);
    expect(historyUrls()[0].searchParams.get('resolution')).toBe('raw');
    expect(historyUrls()[0].searchParams.get('limit')).toBe('500');
    expect(historyUrls()[0].searchParams.get('from')).toBe('2026-12-17T09:00:00.000Z');
    expect(historyUrls()[0].searchParams.get('to')).toBe(NOW);

    (container.querySelector('[data-testid=window-6]') as HTMLButtonElement).click();
    await flush();
    expect(historyUrls().length).toBe(2);
    expect(historyUrls()[1].searchParams.get('resolution')).toBe('raw');
    expect(historyUrls()[1].searchParams.get('from')).toBe('2026-12-17T04:00:00.000Z');
    expect(historyUrls()[1].searchParams.get('to')).toBe(NOW);
    // node/instances/audit were not re-read by the window switch
    expect(count(calls, '/nodes/node-1')).toBe(1);
    expect(count(calls, '/instances')).toBe(1);
    expect(count(calls, '/api/v1/audit')).toBe(1);
    expect(container.querySelector('[data-testid=observability-entity-freshness]')?.getAttribute('data-window')).toBe('6');

    (container.querySelector('[data-testid=window-24]') as HTMLButtonElement).click();
    await flush();
    expect(historyUrls().length).toBe(3);
    expect(historyUrls()[2].searchParams.get('resolution')).toBe('hour');
    expect(historyUrls()[2].searchParams.get('from')).toBe('2026-12-16T10:00:00.000Z');
    expect(historyUrls()[2].searchParams.get('limit')).toBe('500');
    expect(count(calls, '/nodes/node-1')).toBe(1);
    expect(count(calls, '/instances')).toBe(1);
    dispose();
  });

  it('localizes history captions and accessible chart labels without re-fetching or changing the plot', async () => {
    const { container, calls, dispose } = await mountNode('/app/observability/nodes/node-1');
    const original = locale();
    const series = () => container.querySelector('[data-testid=series-cpu]')!;
    const note = () => series().querySelector('.ow-series-note')!.textContent;
    const svg = () => series().querySelector('svg')!;
    const path = () => svg().querySelector('.ow-series-line')!.getAttribute('d');
    const first = { note: note(), chart: svg().getAttribute('aria-label'), path: path() };
    try {
      setLocale(original === 'en' ? 'zh-CN' : 'en');
      await flush();
      expect(note()).not.toBe(first.note);
      expect(svg().getAttribute('aria-label')).not.toBe(first.chart);
      expect(svg().getAttribute('aria-label')).toContain(note());
      expect(path()).toBe(first.path);
      expect(count(calls, '/history')).toBe(1);
    } finally {
      dispose();
      setLocale(original);
    }
  });

  it('draws broken segments from observedAt (not sampledAt), out-of-order rows and a missing column', async () => {
    const seconds = (ago: number): string => new Date(Date.parse(NOW) - ago * 1_000).toISOString();
    const samples: HistorySample[] = [
      // out of order on purpose
      historySample({ sampleId: 6, observedAt: seconds(29 * 60), sampledAt: seconds(29 * 60 + 30), generation: 9, cpuUtilization: 0.4 }),
      historySample({ sampleId: 1, observedAt: seconds(50 * 60), sampledAt: seconds(50 * 60 + 30), generation: 5, cpuUtilization: 0.2 }),
      historySample({ sampleId: 4, observedAt: seconds(30 * 60), sampledAt: seconds(30 * 60 + 30), generation: 5, cpuUtilization: 0.3 }),
      historySample({ sampleId: 8, observedAt: seconds(28 * 60), sampledAt: seconds(28 * 60 + 30), generation: 9, cpuUtilization: 0.45 }),
      historySample({ sampleId: 2, observedAt: seconds(49.5 * 60), sampledAt: seconds(49.5 * 60 + 30), generation: 5, cpuUtilization: 0.21 }),
      historySample({ sampleId: 7, observedAt: seconds(28.5 * 60), sampledAt: seconds(28.5 * 60 + 30), generation: 9, cpuUtilization: null, memoryUsedBytes: 4 * 1024 ** 3, memoryTotalBytes: 8 * 1024 ** 3 }),
      historySample({ sampleId: 3, observedAt: seconds(49 * 60), sampledAt: seconds(49 * 60 + 30), generation: 5, cpuUtilization: 0.22 }),
      historySample({ sampleId: 5, observedAt: seconds(30 * 60 - 30), sampledAt: seconds(30 * 60 + 60), generation: 5, cpuUtilization: 0.31 }),
      historySample({ sampleId: 9, observedAt: seconds(27 * 60), sampledAt: seconds(27 * 60 + 30), generation: 9, cpuUtilization: 0.66 }),
      // observedAt outside the 1h window although sampledAt is inside: must NOT be plotted
      historySample({ sampleId: 10, observedAt: seconds(90 * 60), sampledAt: seconds(50 * 60), generation: 5, cpuUtilization: 0.99 }),
    ];
    const { container, dispose } = await mountNode('/app/observability/nodes/node-1', {
      history: () => jsonResponse(samples),
    });

    const cpu = container.querySelector('[data-testid=series-cpu]');
    expect(cpu?.getAttribute('data-series-state')).toBe('plotted');
    // 8 plotted points in 4 segments: 3 points, a >60s silence gap, 2 points, a generation break,
    // 1 point, a missing reading, 2 points. The out-of-window sample is not plotted at all.
    expect(cpu?.getAttribute('data-points')).toBe('8');
    expect(cpu?.getAttribute('data-missing')).toBe('1');
    expect(cpu?.getAttribute('data-gaps')).toBe('3');
    expect(cpu?.querySelectorAll('path').length).toBe(4);
    // Dense series use a continuous line. Only the isolated third segment needs a dot.
    expect(cpu?.querySelectorAll('circle').length).toBe(1);
    expect(cpu?.querySelectorAll('.ow-series-axis span').length).toBe(3);
    expect(cpu?.querySelectorAll('.ow-series-grid line').length).toBe(3);
    expect(cpu?.querySelectorAll('time[datetime]').length).toBe(2);

    const memory = container.querySelector('[data-testid=series-memory]');
    expect(memory?.getAttribute('data-points')).toBe('9');
    expect(memory?.getAttribute('data-missing')).toBe('0');
    expect(memory?.getAttribute('data-gaps')).toBe('2');

    // the window summary counts every sample the response held; freshness keeps the fetched window
    expect(container.querySelector('[data-testid=observability-entity-freshness]')?.getAttribute('data-samples')).toBe('10');
    expect(container.querySelector('[data-testid=observability-entity-freshness]')?.getAttribute('data-gaps')).toBe('3');
    expect(container.querySelector('[data-testid=history-truncated]')).toBeNull();
    dispose();
  });

  it('shows no samples for an empty history, all-missing for a metric with no readings, and a truncation hint at the 500 cap', async () => {
    const empty = await mountNode('/app/observability/nodes/node-1', { history: () => jsonResponse([]) });
    expect(empty.container.querySelector('[data-testid=series-cpu]')?.getAttribute('data-series-state')).toBe('empty');
    expect(empty.container.querySelector('[data-testid=series-cpu]')?.textContent).toContain('没有采样');
    empty.dispose();

    const noCpu = [historySample({ observedAt: at(10), cpuUtilization: null })];
    const missing = await mountNode('/app/observability/nodes/node-1', { history: () => jsonResponse(noCpu) });
    expect(missing.container.querySelector('[data-testid=series-cpu]')?.getAttribute('data-series-state')).toBe('empty');
    expect(missing.container.querySelector('[data-testid=series-cpu]')?.textContent).toContain('全部');
    expect(missing.container.querySelector('[data-testid=series-memory]')?.getAttribute('data-points')).toBe('1');
    missing.dispose();

    const full = Array.from({ length: 500 }, (_, index) => historySample({
      sampleId: index,
      observedAt: new Date(Date.parse(NOW) - index * 6_000).toISOString(),
      sampledAt: at(0),
      generation: 5,
      cpuUtilization: 0.5,
    }));
    const capped = await mountNode('/app/observability/nodes/node-1', { history: () => jsonResponse(full) });
    expect(capped.container.querySelector('[data-testid=history-truncated]')).not.toBeNull();
    expect(capped.container.querySelector('[data-testid=history-truncated]')?.textContent).toContain('500');
    capped.dispose();
  });

  it('pauses every read while hidden and, on visible, re-verifies the session before resuming', async () => {
    const { container, session, calls, me, dispose } = await mountNode('/app/observability/nodes/node-1');
    expect(container.querySelector('[data-testid=series-cpu]')).not.toBeNull();
    const before = calls.length;

    visibleChange('hidden');
    await flush(2);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(calls.length).toBe(before);

    const reverify = vi.spyOn(session, 'reverify');
    me.mockClear();
    visibleChange('visible');
    await flush(4);
    expect(reverify).toHaveBeenCalledWith(true);
    expect(me).toHaveBeenCalled();
    // node + instances resume immediately; the one-shot history/audit are resumed too
    expect(count(calls, '/nodes/node-1')).toBe(2);
    expect(count(calls, '/instances')).toBe(2);
    expect(count(calls, '/history')).toBe(2);
    expect(count(calls, '/api/v1/audit')).toBe(2);
    dispose();
  });
});
