import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import { createSession } from '../src/session';
import { ConsoleRoot } from '../src/router';
import { GovernancePage } from '../src/governance';
import { catalogAvailable } from '../src/governance-read';
import { InstanceLogsPage } from '../src/instance-logs';
import { updateLocale } from '../src/messages';

const ME = '/api/v1/auth/me';
const NODES = '/api/v1/nodes';
const SPACES = '/api/v1/business-workspaces';
const ROOT = '/api/v1/gateway/opsweave.data-catalog/api/data-catalog';
const GOVERNANCE = '/admin/governance';
const LOGS = '/admin/instances/inst/logs';
const DETAIL = '/api/v1/instances/inst';
const LIVE = DETAIL + '/logs/live';
const NOW = '2026-12-26T01:00:00Z';
const identity = {
  user: { id: 'user-1', displayName: 'Fixture', role: 'admin' }, csrfToken: 'local-fixture',
  access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
  applications: { applications: [], denied: [] },
};
const node = { id: 'node-1', name: 'node one', generation: 1, status: 'READY', stale: false, os: 'linux', arch: 'arm64',
  enrolledAt: NOW, lastSeenAt: NOW, labels: {}, capabilities: [], instancesReady: 1, instancesTotal: 2 };
const workspace = { workspaceId: 'w', member: true, name: 'West' };
const dataset = { datasetId: 'd', workspaceId: 'w', schemaRevision: 12, name: 'Example dataset' };
const run = { datasetId: 'd', runId: 'r1', status: 'FAILED', createdAt: NOW, recordsExamined: 13, recordsFailed: 3 };
const summary = {
  datasetCount: 3, datasetsWithQualityRuns: 1,
  latestQuality: { passed: 0, failed: 1, error: 0, pending: 0, unknown: 2 }, lineageWindowCount: 3, lineageWindow: '1h',
  recentFailures: [{ ...run, datasetName: dataset.name, completedAt: NOW }],
};
const instance = { id: 'inst', streamId: 'inst', nodeId: node.id, nodeName: '', nodeStatus: 'READY',
  pluginId: 'example.plugin', version: '1.0.0', state: 'RUNNING', slot: 0 };
const line = { instanceId: 'inst', nodeId: node.id, eventId: 'e-1', streamId: 'ring-1', streamEpoch: 1, sequence: 1,
  level: 'INFO', channel: 'stdout', message: 'Synthetic greeting', observedAt: NOW, truncated: false };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const fetcher = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
const calls = () => fetcher.mock.calls.map(([path]) => path);
const by = (id: string) => document.querySelector<HTMLElement>('[data-testid="' + id + '"]');
const selector = (query: string) => document.querySelector<HTMLElement>(query);
const frame = (type: string, payload: unknown, cursor = '') =>
  (cursor ? 'id: ' + cursor + '\r\n' : '') + 'event: ' + type + '\r\ndata: ' + JSON.stringify(payload) + '\r\n\r\n';
const encoder = new TextEncoder();
function sse() {
  let sink!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const response = new Response(new ReadableStream({ start(controller) { sink = controller; }, cancel }),
    { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
  return { response, cancel, bytes: (bytes: Uint8Array) => sink.enqueue(bytes),
    send: (text: string) => sink.enqueue(encoder.encode(text)), end: () => sink.close() };
}
type Intercept = (path: string, init: RequestInit) => Promise<Response> | Response | undefined;
let dispose: (() => void) | undefined;
const settle = async () => { await vi.advanceTimersByTimeAsync(0); };
const paint = async () => { await vi.advanceTimersByTimeAsync(45); };

async function mount(path: string, intercept?: Intercept, role = 'admin') {
  fetcher.mockImplementation(async (url, init) => {
    const override = intercept?.(url, init);
    if (override) return override;
    if (url === ME) return json({ ...identity, user: { ...identity.user, role } });
    if (url === NODES) return json([node, { ...node, id: 'node-2', stale: true }, { ...node, id: 'node-3', revokedAt: NOW }]);
    if (url === SPACES) return json([workspace]);
    if (url === ROOT + '/governance-summary?workspaceId=w') return json(summary);
    if (url === ROOT + '/datasets?workspaceId=w') return json({ items: [dataset] });
    if (url === ROOT + '/datasets/d/quality-runs?limit=20') return json({ items: [run] });
    if (url === DETAIL) return json(instance);
    return json({}, 404);
  });
  const root = document.createElement('div');
  document.body.appendChild(root);
  const session = createSession();
  await session.verify();
  const router = createRouter({
    routes: [{ path: GOVERNANCE, element: GovernancePage }, { path: '/admin/instances/:id/logs', element: InstanceLogsPage },
      { path: '/admin/other', element: () => <div /> }],
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const stop = render(() => <ConsoleRoot router={router} session={session} />, root);
  dispose = () => { stop(); router.dispose(); root.remove(); dispose = undefined; };
  await settle();
  return { session, router };
}

async function press(id: string) {
  const host = by(id) as HTMLElementTagNameMap['zw-button'];
  expect(host, id).toBeTruthy();
  const ready = host.componentOnReady();
  await vi.advanceTimersByTimeAsync(30);
  await ready;
  host.querySelector('button')!.click();
  await settle();
}
function change(id: string, value: string, event = 'change') {
  const control = by(id) as HTMLInputElement;
  control.value = value;
  control.dispatchEvent(new Event(event, { bubbles: true }));
}
function visibility(value: string) {
  Object.defineProperty(document, 'visibilityState', { value, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  visibility('visible');
  fetcher.mockReset();
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => {
  dispose?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('selects the sole membership, separates stale and revoked nodes and polls only nodes', async () => {
  await mount(GOVERNANCE);
  expect(selector('[data-dataset=d] [data-status=FAILED]')).toBeTruthy();
  expect(by('governance-lineage')?.textContent).toContain('1h');
  expect(by('governance-ready')?.querySelector('dd')?.textContent).toBe('1');
  expect(selector('[data-node=node-2] [data-indicator=stale]')).toBeTruthy();
  expect(selector('[data-node=node-3] [data-indicator=revoked]')).toBeTruthy();
  expect(by('governance-catalog')).toBeNull();
  expect(by('governance-catalog-unavailable')).toBeTruthy();
  const count = calls().length;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(calls().slice(count)).toEqual([NODES]);
  expect(fetcher.mock.calls.every(([, init]) => !init.method || init.method === 'GET')).toBe(true);
});

it('does not list workspaces belonging to somebody else or issue unscoped catalog reads', async () => {
  await mount(GOVERNANCE, path => path === SPACES ? json([{ ...workspace, member: false }]) : undefined);
  expect(by('governance-no-workspace')).toBeTruthy();
  expect(calls().filter(path => path.startsWith(ROOT))).toEqual([]);
  expect(by('governance-empty')).toBeNull();
  expect(by('governance-passed')?.dataset.measured).toBe('false');
});

it('requires an explicit choice and ignores a late refusal from the previous scope', async () => {
  let release!: (value: Response) => void;
  let signal!: AbortSignal;
  const other = { ...workspace, workspaceId: 'east', name: 'East' };
  const { session } = await mount(GOVERNANCE, (path, init) => {
    if (path === SPACES) return json([workspace, other, { ...workspace, workspaceId: 'private', member: false }]);
    if (path === ROOT + '/datasets?workspaceId=east') {
      signal = init.signal!;
      return new Promise(resolve => { release = resolve; });
    }
    if (path.endsWith('?workspaceId=east')) return json({ ...summary, datasetCount: 8 });
  });
  expect(by('governance-workspace')!.querySelectorAll('option')).toHaveLength(3);
  expect(calls().some(path => path.startsWith(ROOT))).toBe(false);
  change('governance-workspace', 'east');
  await settle();
  expect(by('governance-datasets')?.querySelector('dd')?.textContent).toBe('8');
  change('governance-workspace', 'w');
  await settle();
  expect(signal.aborted).toBe(true);
  release(json({ code: 'LATE' }, 401));
  await settle();
  expect(session.state().phase).toBe('authenticated');
  expect(by('governance-datasets')?.querySelector('dd')?.textContent).toBe('3');
  expect(selector('[data-dataset=d]')).toBeTruthy();
});

it('keeps failed detail unknown, distinguishes no runs and drops foreign datasets', async () => {
  let attempt = 0;
  await mount(GOVERNANCE, path => {
    if (path.includes('/quality-runs?')) return attempt === 0 ? json({ message: 'opaque' }, 503) : json({ items: [] });
    if (path.includes('governance-summary')) return json({ ...summary, datasetsWithQualityRuns: 0 });
    if (attempt === 2 && path.includes('/datasets?')) return json({ items: [{ ...dataset, workspaceId: 'other' }] });
  });
  expect(by('governance-partial')).toBeTruthy();
  expect(by('governance-passed')?.dataset.measured).toBe('false');
  expect(selector('[data-table-note]')).toBeNull();
  ++attempt;
  await press('governance-refresh');
  expect(selector('[data-table-note="demoted:empty"]')).toBeTruthy();
  ++attempt;
  await press('governance-refresh');
  expect(by('governance-quality-state')).toBeTruthy();
  expect(selector('[data-dataset]')).toBeNull();
  expect(by('governance-empty')).toBeNull();
});

it('only recognizes an active, authorized catalog route', () => {
  const route = { kind: 'route.page.v1', id: 'catalog-page', path: '/ext/trusted-team/data-catalog' };
  const active = { publisher: 'trusted-team', pluginId: 'opsweave.data-catalog', version: '1.0.0',
    assetBase: '/assets/trusted-team/opsweave.data-catalog/1.0.0', remoteEntry: 'frontend/remoteEntry.zeus-v1.js',
    activationRevision: 1, contributions: [route] };
  const available = (rows: unknown[]) => catalogAvailable(rows, { allowedSurfaces: ['admin'], capabilities: ['platform:access'] });
  expect(available([active])).toBe(true);
  expect(available([{ ...active, activationRevision: 0 }])).toBeNull();
  expect(available([{ ...active, contributions: [{ ...route, surface: 'workspace' }] }])).toBe(false);
  expect(available([{ ...active, contributions: [{ ...route, requiredCapabilities: ['unknown'] }] }])).toBe(false);
  expect(available([{ ...active, assetBase: '/assets/trusted-team/other/1.0.0' }])).toBeNull();
  expect(available([active, active])).toBeNull();
  expect(available([{ ...active, rejections: [{ pluginId: active.pluginId, contributionId: route.id,
    code: 'FORBIDDEN', kind: route.kind, detail: 'withheld' }] }])).toBe(false);
  expect(catalogAvailable([active], { allowedSurfaces: ['workspace'], capabilities: ['workspace:access'] })).toBe(false);
});

it('requires both operator rights and a successful detail read before streaming', async () => {
  const { session } = await mount(LOGS, path => path === DETAIL ? json({ message: 'opaque' }, 403) : undefined, 'viewer');
  expect(calls()).toEqual([ME]);
  expect(by('instance-logs-denied')).toBeTruthy();
  fetcher.mockResolvedValueOnce(json(identity));
  await session.verify();
  await settle();
  expect(calls()).toEqual([ME, ME, DETAIL]);
  expect(by('logs-error')?.dataset.error).toBe('web.error.forbidden');
  expect(document.body.textContent).not.toContain('opaque');
});

it('decodes split UTF-8 events, preserves pause, search and level semantics, and restores the opaque cursor', async () => {
  const first = sse();
  const second = sse();
  const reads = [first, second];
  await mount(LOGS, path => path.startsWith(LIVE) ? reads.shift()!.response : undefined);
  expect(calls()).toEqual([ME, DETAIL, LIVE]);
  expect(fetcher.mock.calls.at(-1)![1]).toMatchObject({ credentials: 'same-origin', mode: 'same-origin', redirect: 'error' });
  const message = encoder.encode(frame('log', { ...line, message: '合成记录' }, 'opaque/1?x'));
  const cut = message.indexOf(0xe5) + 1;
  first.bytes(message.slice(0, cut));
  first.bytes(message.slice(cut));
  await paint();
  expect(selector('.log-message')?.textContent).toBe('合成记录');
  await press('logs-pause');
  first.send(frame('log', { ...line, eventId: 'e-2', level: 'ERROR', sequence: 2, truncated: true }, 'opaque/2?x'));
  await paint();
  expect(selector('.log-message')?.textContent).toBe('合成记录');
  expect(by('logs-paused')?.dataset.newer).toBe('1');
  await press('logs-pause');
  change('logs-level', 'ERROR');
  change('logs-search', 'GREET', 'input');
  expect(selector('.log-truncated')).toBeTruthy();
  expect(by('logs-count')?.dataset.shown).toBe('1');
  change('logs-search', 'absent', 'input');
  expect(by('logs-empty')).toBeTruthy();
  await press('logs-reconnect');
  expect(first.cancel).toHaveBeenCalled();
  expect(calls().at(-1)).toBe(LIVE + '?cursor=opaque%2F2%3Fx');
  second.send(frame('status', { code: 'NODE_REVOKED', message: 'private detail' }));
  await paint();
  expect(by('logs-error')?.dataset.error).toBe('web.error.forbidden');
  expect(by('instance-logs-meta')).toBeNull();
  expect(document.body.textContent).not.toContain('private detail');
  expect(selector('.terminal')).toBeNull();
  expect(second.cancel).toHaveBeenCalled();
});

it.each(['hide', 'verify', 'reconnect'])('resumes unpainted logs exactly once across %s', async boundary => {
  const first = sse();
  const next = sse();
  const reads = [first, next];
  const { session } = await mount(LOGS, path => path.startsWith(LIVE) ? reads.shift()!.response : undefined);
  const event = (sequence: number) => frame('log', {
    ...line, sequence, eventId: 'e-' + sequence, message: 'entry-' + sequence,
  }, 'opaque/' + sequence);
  first.send(event(1));
  await paint();
  // An interrupted batch can contain a discontinuity resolved by replay.
  first.send(event(2) + event(4));
  await settle();
  expect(by('logs-count')?.dataset.shown).toBe('1');
  if (boundary === 'hide') {
    visibility('hidden');
    await settle();
    visibility('visible');
  } else if (boundary === 'verify') await session.verify();
  else await press('logs-reconnect');
  await settle();
  expect(first.cancel).toHaveBeenCalled();
  expect(calls().filter(path => path.startsWith(LIVE))).toEqual([LIVE, LIVE + '?cursor=opaque%2F1']);
  next.send(event(1) + event(2) + event(2) + event(3));
  await paint();
  expect([...document.querySelectorAll('.log-message')].map(el => el.textContent))
    .toEqual(['entry-1', 'entry-2', 'entry-3']);
  expect(by('logs-gap')).toBeNull();
});

it('shows a gap after a sequence jump, accepts an expired cursor explicitly and drops a foreign line', async () => {
  const first = sse();
  const replacement = sse();
  const reads = [first.response, json({ message: 'untrusted' }, 410), replacement.response];
  await mount(LOGS, path => path.startsWith(LIVE) ? reads.shift()! : undefined);
  first.send(frame('log', line, 'cursor1') + frame('log', { ...line, sequence: 5, eventId: 'e-5' }, 'cursor5'));
  first.end();
  await paint();
  expect(by('logs-gap')?.dataset.code).toBe('GAP');
  expect(by('logs-count')?.dataset.shown).toBe('2');
  await press('logs-reconnect');
  expect(calls().at(-1)).toBe(LIVE + '?cursor=cursor5');
  expect(by('logs-gap')?.dataset.code).toBe('CURSOR_EXPIRED');
  expect(document.body.textContent).not.toContain('untrusted');
  await press('logs-acknowledge');
  expect(calls().at(-1)).toBe(LIVE);
  expect(by('logs-gap')).toBeNull();
  expect(by('logs-count')?.dataset.shown).toBe('0');
  replacement.send(frame('log', { ...line, instanceId: 'other' }, 'wrong'));
  await paint();
  expect(by('logs-error')?.dataset.error).toBe('web.error.invalid');
  expect(document.body.textContent).not.toContain(line.message);
  expect(by('logs-cursor')).toBeNull();
  expect(replacement.cancel).toHaveBeenCalled();
});

it('does not let SSE errors or malformed data fabricate continuity and aborts on heartbeat timeout', async () => {
  const first = sse();
  const replacement = sse();
  const reads = [first.response, replacement.response];
  await mount(LOGS, path => path.startsWith(LIVE) ? reads.shift()! : undefined);
  first.send(frame('gap', { code: 'STREAM_EPOCH_CHANGED', message: 'do not display' })
    + frame('log', line, 'opaque') + 'event: log\nid: partial\ndata: {"unfinished":\n\n');
  await paint();
  expect(by('logs-gap')?.dataset.code).toBe('STREAM_EPOCH_CHANGED');
  expect(by('logs-error')?.dataset.error).toBe('web.error.invalid');
  expect(document.body.textContent).not.toContain('do not display');
  await press('logs-reconnect');
  expect(calls().at(-1)).toBe(LIVE + '?cursor=opaque');
  replacement.send(frame('heartbeat', { observedAt: NOW }));
  await vi.advanceTimersByTimeAsync(34_000);
  expect(by('logs-status')?.dataset.connection).toBe('connected');
  await vi.advanceTimersByTimeAsync(1000);
  expect(by('logs-error')?.dataset.error).toBe('web.error.timeout');
  expect(replacement.cancel).toHaveBeenCalled();
});

it('closes the current stream on hide and revocation, leaving no buffered output', async () => {
  const first = sse();
  const replacement = sse();
  const reads = [first.response, replacement.response];
  const { session } = await mount(LOGS, path => path.startsWith(LIVE) ? reads.shift()! : undefined);
  first.send(frame('log', line, 'cursor-x'));
  await paint();
  const copy = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText: copy } });
  await press('logs-copy');
  expect(copy).toHaveBeenCalledWith(NOW + ' INFO ' + line.message);
  visibility('hidden');
  await settle();
  expect(first.cancel).toHaveBeenCalled();
  expect(selector('.terminal')).toBeNull();
  visibility('visible');
  await settle();
  expect(calls().at(-1)).toBe(LIVE + '?cursor=cursor-x');
  expect(selector('.log-line')).toBeTruthy();
  fetcher.mockResolvedValueOnce(json({ ...identity, user: { ...identity.user, role: 'viewer' } }));
  await session.verify();
  expect(replacement.cancel).toHaveBeenCalled();
  expect(by('instance-logs-denied')).toBeTruthy();
  expect(document.body.textContent).not.toContain(line.message);
});

it('resets the entire log buffer on same-role account change, ignores late transport errors and changes route cleanly', async () => {
  const first = sse();
  let release!: (response: Response) => void;
  let late: AbortSignal | undefined;
  const { session, router } = await mount(LOGS, (path, init) => {
    if (path === LIVE) return first.response;
    if (path.startsWith(LIVE)) {
      late = init.signal!;
      return new Promise(resolve => { release = resolve; });
    }
  });
  first.send(frame('log', line, 'previous-cursor'));
  await paint();
  await press('logs-reconnect');
  const current = sse();
  fetcher.mockResolvedValueOnce(json({ ...identity, user: { ...identity.user, id: 'other' } }))
    .mockResolvedValueOnce(json(instance)).mockResolvedValueOnce(current.response);
  await session.verify();
  await settle();
  expect(late?.aborted).toBe(true);
  expect(calls().at(-1)).toBe(LIVE);
  expect(document.body.textContent).not.toContain(line.message);
  release(json({}, 401));
  await settle();
  expect(session.state().phase).toBe('authenticated');
  await router.navigate('/admin/other');
  await settle();
  expect(current.cancel).toHaveBeenCalled();
  expect(selector('.terminal')).toBeNull();
});

it.each([401, 403])('treats %i as denial, never as an empty event stream', async status => {
  const { session } = await mount(LOGS, path => path === LIVE ? json({ message: 'do not render this' }, status) : undefined);
  expect(session.state().phase).toBe(status === 401 ? 'anonymous' : 'authenticated');
  expect(selector('.terminal')).toBeNull();
  expect(document.body.textContent).not.toContain('do not render this');
  expect(by('logs-empty')).toBeNull();
  if (status === 403) expect(by('logs-error')?.dataset.error).toBe('web.error.forbidden');
});

it('withdraws quality history on denial, rechecks membership and limits dataset fan-out', async () => {
  let refused = true;
  let active = 0;
  let peak = 0;
  const items = Array.from({ length: 52 }, (_, index) => ({ ...dataset, datasetId: 'd-' + index }));
  await mount(GOVERNANCE, path => {
    if (path.startsWith(ROOT + '/datasets?')) return json({ items });
    if (path.includes('/quality-runs?')) {
      if (refused) return json({ message: 'private' }, 403);
      active++;
      peak = Math.max(peak, active);
      return new Promise(resolve => setTimeout(() => { active--; resolve(json({ items: [] })); }, 1));
    }
  });
  expect(by('governance-quality-state')).toBeTruthy();
  expect(by('governance-failures')?.textContent).not.toContain(dataset.name);
  refused = false;
  await press('governance-refresh');
  await vi.advanceTimersByTimeAsync(60);
  expect(calls().filter(path => path === ME)).toHaveLength(2);
  expect(document.querySelectorAll('[data-dataset]')).toHaveLength(50);
  expect(peak).toBe(4);
  updateLocale('en', false);
  const heading = selector('h1')?.textContent;
  updateLocale('zh-CN', false);
  expect(selector('h1')?.textContent).not.toBe(heading);
});

it('keeps the paused snapshot stable while the bounded ring wraps, then follows new matching rows', async () => {
  const live = sse();
  await mount(LOGS, path => path === LIVE ? live.response : undefined);
  live.send(frame('log', line, 'cursor1'));
  await paint();
  change('logs-search', 'greeting', 'input');
  await press('logs-pause');
  live.send(Array.from({ length: 1001 }, (_, index) => frame('log', {
    ...line, message: 'new row', sequence: index + 2, eventId: 'evt-' + index,
  }, 'c-' + index)).join(''));
  await paint();
  expect(by('logs-count')?.dataset.buffered).toBe('1000');
  expect(selector('.log-message')?.textContent).toBe(line.message);
  await press('logs-pause');
  expect(by('logs-count')?.dataset.shown).toBe('0');
  live.send(frame('log', { ...line, eventId: 'last', sequence: 1003 }, 'cursor1003'));
  await paint();
  expect(by('logs-count')?.dataset.shown).toBe('1');
  expect(by('logs-count')?.dataset.buffered).toBe('1000');
});

it('cancels a stalled handshake and offers a fresh connection after offline errors', async () => {
  const live = sse();
  let attempt = 0;
  let signal!: AbortSignal;
  await mount(LOGS, (path, init) => {
    if (path !== LIVE) return;
    attempt++;
    if (attempt === 1) {
      signal = init.signal!;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    }
    if (attempt === 2) throw new TypeError('offline');
    return live.response;
  });
  await vi.advanceTimersByTimeAsync(5000);
  expect(signal.aborted).toBe(true);
  expect(by('logs-error')?.dataset.error).toBe('web.error.timeout');
  await press('logs-reconnect');
  expect(by('logs-error')?.dataset.error).toBe('instanceLogs.error.disconnected');
  await press('logs-reconnect');
  live.send(frame('status', { instanceId: instance.id, nodeId: instance.nodeId, state: 'CONNECTED' }));
  await paint();
  expect(by('logs-status')?.dataset.connection).toBe('connected');
});
