import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import { createSession } from '../src/session';
import { ConsoleRoot } from '../src/router';
import { OpsCenterPage } from '../src/ops-center';
import { t, updateLocale } from '../src/messages';

const ME = '/api/v1/auth/me';
const NODES = '/api/v1/nodes';
const PLUGINS = '/api/v1/plugins';
const SUMMARY = '/api/v1/overview';
const ROUTE = '/admin/ops-center';
const NOW = '2026-12-26T01:00:00Z';
const identity = {
  user: { id: 'user-1', displayName: 'Fixture', role: 'admin' }, csrfToken: 'local-fixture',
  access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
  applications: { applications: [], denied: [] },
};
const node = { id: 'node-1', name: 'node one', generation: 1, status: 'READY', stale: false, os: 'linux', arch: 'arm64',
  enrolledAt: NOW, lastSeenAt: NOW, labels: {}, capabilities: [], instancesReady: 1, instancesTotal: 1,
  resourceSnapshot: { sampledAt: NOW, memoryUsedBytes: 0, memoryTotalBytes: 1024 } };
const plugin = { id: 'example.fixture', name: 'Sample plugin', activeVersion: '1.0.2', latestVersion: '2.0.1',
  isSystem: false, state: 'ACTIVE', readyInstances: 1, totalInstances: 1 };
const summary = { nodesReady: 1, nodesTotal: 1, instancesReady: 1, instancesTotal: 1, pluginsInstalled: 1,
  activeDeployments: 1, health: 'READY', attention: [] };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetcher = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
const calls = () => fetcher.mock.calls.map(([path]) => path);
const by = (id: string) => document.querySelector<HTMLElement>('[data-testid="ops-center-' + id + '"]');
const selector = (q: string) => document.querySelector<HTMLElement>(q);
type Handler = (path: string, init: RequestInit) => Response | Promise<Response> | undefined;
let dispose: (() => void) | undefined;
const settle = async () => { await vi.advanceTimersByTimeAsync(0); };

async function mount(handler?: Handler, account = identity) {
  fetcher.mockImplementation(async (path, init) => {
    const override = handler?.(path, init);
    if (override) return override;
    if (path === ME) return json(account);
    if (path === NODES) return json([node]);
    if (path === SUMMARY) return json(summary);
    if (path === PLUGINS) return json([plugin, { ...plugin, id: 'system', isSystem: true }]);
    return json({}, 404);
  });
  const root = document.createElement('div');
  document.body.appendChild(root);
  const session = createSession();
  await session.verify();
  const router = createRouter({
    routes: [{ path: ROUTE, element: OpsCenterPage }, { path: '/admin/activity', element: () => <div /> }],
    history: createMemoryHistory({ initialEntries: [ROUTE] }),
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
function visibility(state: 'hidden' | 'visible') {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(NOW) + 24 * 60_000 });
  visibility('visible');
  localStorage.clear();
  fetcher.mockReset();
  vi.stubGlobal('fetch', fetcher);
  updateLocale('en', false);
});
afterEach(() => {
  dispose?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('reads three scoped sources once every eight seconds, preserving zero and approved detail links', async () => {
  await mount();
  expect(calls()).toEqual([ME, SUMMARY, NODES, PLUGINS]);
  expect(by('health')?.dataset.health).toBe('READY');
  expect(selector('.ops-node')?.getAttribute('href')).toBe('/admin/nodes/node-1');
  expect(selector('.ops-node-name strong')?.textContent).toBe(node.name);
  expect(selector('.ops-node-metric')?.textContent).toContain('0 B');
  expect(selector('.ops-node')?.textContent).toContain('24m ago');
  expect(selector('.ops-plugin')?.getAttribute('href')).toBe('/admin/plugins/example.fixture');
  expect(selector('.ops-plugin')?.textContent).toContain(plugin.activeVersion);
  expect(selector('[data-plugin-id=system]')).toBeNull();
  expect(by('audit')?.getAttribute('href')).toBe('/admin/activity');
  expect(by('diagnostics')?.getAttribute('href')).toBe('/admin/settings/diagnostics');
  expect(by('join')?.getAttribute('href')).toBe('/admin/nodes');
  expect(by('install')?.getAttribute('href')).toBe('/admin/plugins/install');
  updateLocale('zh-CN', false);
  expect(selector('.ops-node')?.textContent).toContain('24分钟前');
  await vi.advanceTimersByTimeAsync(7999);
  expect(calls()).toHaveLength(4);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls().slice(4)).toEqual([SUMMARY, NODES, PLUGINS]);
  expect(fetcher.mock.calls.every(([, init]) => !init.method || init.method === 'GET')).toBe(true);
});

it('keeps missing memory, stale and revoked readings and no replicas distinct from a healthy answer', async () => {
  await mount(path => {
    if (path === NODES) return json([{ ...node, stale: true, resourceSnapshot: null }, { ...node, id: 'rev', revokedAt: NOW }]);
    if (path === PLUGINS) return json([{ ...plugin, state: 'STAGED', activeVersion: null, readyInstances: 0, totalInstances: 0 }]);
  });
  expect(by('health')?.dataset.health).toBe('ATTENTION');
  expect(selector('[data-node-id=node-1] [data-indicator=stale]')).toBeTruthy();
  expect(selector('[data-node-id=rev] [data-indicator=revoked]')).toBeTruthy();
  expect(selector('.ops-node-metric [data-value=NO_DATA]')).toBeTruthy();
  expect(selector('.ops-readiness [data-value=NO_DATA]')).toBeTruthy();
  expect(selector('.ops-plugin [data-status=STAGED]')).toBeTruthy();
  expect(selector('.ops-plugin')?.textContent).toContain(plugin.latestVersion);
});

it('localizes recognized Kernel attention and suppresses untrusted detail and navigation', async () => {
  let known = true;
  await mount(path => path === SUMMARY ? json({ ...summary, attention: [{
    title: known ? 'Node sample was revoked' : 'unrecognized-title', detail: 'untrusted-detail', link: '/untrusted-link',
  }] }) : undefined);
  expect(by('health')?.dataset.health).toBe('ATTENTION');
  updateLocale('zh-CN', false);
  expect(by('health')?.textContent).toContain(t('kernel.attention.nodeRevoked.title', { node: 'sample' }));
  expect(by('health')?.textContent).not.toContain('untrusted-detail');
  expect(selector('[href="/untrusted-link"]')).toBeNull();
  known = false;
  await press('refresh');
  expect(by('health')?.textContent).toContain(t('overview.attention.count', { count: 1 }));
  expect(by('health')?.textContent).not.toContain('unrecognized-title');
});

it('distinguishes empty results from offline and denied results, then verifies before recovery', async () => {
  let recover = false;
  await mount(path => {
    if (path === NODES) return recover ? json([]) : json({ message: 'opaque' }, 403);
    if (path === PLUGINS) {
      if (recover) return json([{ ...plugin, isSystem: true }]);
      throw new TypeError('unreachable');
    }
  });
  expect(by('health')?.dataset.health).toBe('PARTIAL');
  expect(by('nodes-empty')).toBeNull();
  expect(by('plugins-empty')).toBeNull();
  expect(by('nodes-retry')).toBeTruthy();
  expect(by('plugins-retry')).toBeTruthy();
  expect(document.body.textContent).not.toContain('opaque');
  recover = true;
  await press('nodes-retry');
  expect(calls().filter(path => path === ME)).toHaveLength(2);
  expect(by('nodes-empty')).toBeTruthy();
  expect(by('plugins-empty')).toBeTruthy();
});

it('marks the previous sample stale on timeout and recovers with one read per resource', async () => {
  let stall = false;
  await mount((path, init) => {
    if (path === SUMMARY && stall) return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
  });
  stall = true;
  await vi.advanceTimersByTimeAsync(13_000);
  expect(by('health')?.dataset.health).toBe('STALE');
  expect(selector('[data-source=ops-center-overview] [data-notice=stale]')).toBeTruthy();
  expect(selector('.ops-plugin')).toBeTruthy();
  stall = false;
  const start = calls().length;
  await press('refresh');
  expect(calls().slice(start)).toEqual([SUMMARY, NODES, PLUGINS]);
  expect(by('health')?.dataset.health).toBe('READY');
});

it('suspends hidden reads and blocks stale identity responses after privilege changes', async () => {
  let release!: (response: Response) => void;
  let original!: AbortSignal;
  let defer = true;
  const { session } = await mount((path, init) => {
    if (path === PLUGINS && defer) {
      original = init.signal!;
      return new Promise(resolve => { release = resolve; });
    }
  });
  visibility('hidden');
  await vi.advanceTimersByTimeAsync(16_000);
  expect(calls()).toHaveLength(4);
  expect(original.aborted).toBe(true);
  expect(selector('.ops-node')).toBeNull();
  defer = false;
  visibility('visible');
  await settle();
  release(json({}, 401));
  await settle();
  expect(session.state().phase).toBe('authenticated');
  expect(selector('.ops-plugin')).toBeTruthy();
  fetcher.mockResolvedValueOnce(json({ ...identity, user: { ...identity.user, role: 'operator' } }));
  await session.verify();
  await settle();
  expect(by('join')).toBeNull();
  expect(by('install')).toBeTruthy();
  fetcher.mockResolvedValueOnce(json({ ...identity, user: { ...identity.user, role: 'viewer' } }));
  await session.verify();
  await settle();
  expect(by('install')).toBeNull();
  expect(by('failures')).toBeTruthy();
  fetcher.mockResolvedValueOnce(json({ ...identity, access: { allowedSurfaces: ['admin'], capabilities: [] } }));
  await session.verify();
  await settle();
  expect(selector('.ops-plugin')).toBeNull();
  expect(selector('.ops-node')).toBeNull();
  const count = calls().length;
  await vi.advanceTimersByTimeAsync(16_000);
  expect(calls()).toHaveLength(count);
});

it('drops invalid rows and unknown states instead of announcing healthy status', async () => {
  await mount(path => {
    if (path === SUMMARY) return json({ ...summary, health: 'UNRECOGNIZED' });
    if (path === PLUGINS) return json([{ ...plugin, id: '../outside' }]);
  });
  expect(by('health')?.dataset.health).toBe('UNKNOWN');
  expect(selector('.ops-plugin')).toBeNull();
  expect(by('plugins-empty')).toBeNull();
  expect(by('plugins-retry')).toBeTruthy();
});

it('keeps authenticated reads out of a platform-denied session', async () => {
  await mount(undefined, { ...identity, access: { allowedSurfaces: [], capabilities: ['platform:access'] } });
  expect(calls()).toEqual([ME]);
  expect(by('health')).toBeNull();
});

it('stops polling when leaving for the audit timeline', async () => {
  const { router } = await mount();
  await router.navigate('/admin/activity');
  await vi.advanceTimersByTimeAsync(16_000);
  expect(calls()).toHaveLength(4);
  expect(by('page')).toBeNull();
});

it('ends the session and clears successful sibling resources on current unauthorized responses', async () => {
  let revoked = false;
  const { session } = await mount(path => path === NODES && revoked ? json({ code: 'DENIED' }, 401) : undefined);
  expect(selector('.ops-plugin')).toBeTruthy();
  revoked = true;
  await vi.advanceTimersByTimeAsync(8000);
  expect(session.state().phase).toBe('anonymous');
  expect(by('health')).toBeNull();
  expect(selector('.ops-plugin')).toBeNull();
  expect(selector('.ops-node')).toBeNull();
});

it('can recover the other two sources while the overview is still unavailable', async () => {
  let fault = true;
  await mount(path => path === SUMMARY && fault ? json({}, 500) : undefined);
  expect(by('health')).toBeNull();
  expect(selector('.ops-plugin')).toBeTruthy();
  expect(selector('.ops-node')).toBeTruthy();
  fault = false;
  await press('overview-retry');
  expect(by('health')?.dataset.health).toBe('READY');
  expect(calls().filter(path => path === PLUGINS)).toHaveLength(1);
});
