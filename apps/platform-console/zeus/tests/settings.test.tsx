import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import { ConsoleRoot } from '../src/router';
import { createSession } from '../src/session';
import { setLocale, t } from '../src/messages';
import { DiagnosticsPage, SettingsPage } from '../src/settings';
import { parseDiagnostics, parsePolicies, settingsSections } from '../src/settings-model';

const SETTINGS = '/admin/settings';
const DIAGNOSTICS = SETTINGS + '/diagnostics';
const ME = '/api/v1/auth/me';
const POLICIES = '/api/v1/settings/runtime-policies';
const EXTENSIONS = '/api/v1/extensions';
const DIAG = '/api/v1/diagnostics';
const identity = {
  user: { id: 'test-1', displayName: 'Local Test', role: 'admin' }, csrfToken: 'local-test',
  access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
  applications: { applications: [], denied: [] },
};
const policy = { environment: 'local-development', sessionHours: 0 };
const section = { kind: 'settings.section.v1', id: 'settings', path: '/ext/dev/settings', surface: 'admin' };
const plugin = { pluginId: 'dev.example', contributions: [section] };
const event = {
  id: 'evt-1', eventType: 'node.joined', actorType: 'user', actorId: 'local', action: 'join', result: 'REJECTED',
  subjectType: 'node', subjectId: 'node-1', details: {}, occurredAt: '2026-01-01T00:00:00Z',
};
const sample = {
  kernel: { version: '1.0.0', apiMajor: 1, uptimeSeconds: 0, database: 'connected', runtimeProtocol: 'http-json-v1',
    dataDir: 'test-data-dir', webDist: 'test-dist' },
  counts: { packages: 0, readyInstances: 4, deployments: 1000 },
  nodes: [{ id: 'node-1', name: 'one', status: 'UNKNOWN', lastSeenAt: null }],
  recentEvents: [event], policies: { 'bundle.signature': 1, 'placement.fence': 1, extra: 20 },
  jobs: { backlog: 0, window: '24h', avgRunSeconds24h: null },
  bootstrap: { note: 'bootstrap-note' },
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetcher = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
const copied = vi.fn<(value: string) => Promise<void>>();
const byId = (id: string) => document.querySelector<HTMLElement>('[data-testid="' + id + '"]');
const query = (selector: string) => document.querySelector<HTMLElement>(selector);
const calls = () => fetcher.mock.calls.map(([path]) => path);
const body = () => document.body.textContent ?? '';
let dispose: (() => void) | undefined;

async function settle() {
  for (let i = 0; i < 4; ++i) {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise(resolve => setTimeout(resolve, 0));
  }
}

async function press(id: string) {
  const element = byId(id) as HTMLElementTagNameMap['zw-button'];
  expect(element, id).toBeTruthy();
  const ready = element.componentOnReady();
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(60);
  await ready;
  element.querySelector('button')!.click();
  await settle();
}

function visibility(value: 'hidden' | 'visible') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value });
  document.dispatchEvent(new Event('visibilitychange'));
}

async function mount(path = SETTINGS, role = 'admin', access = identity.access) {
  const session = createSession();
  const root = document.body.appendChild(document.createElement('div'));
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    routes: [{ path: SETTINGS, element: SettingsPage }, { path: DIAGNOSTICS, element: DiagnosticsPage }],
  });
  fetcher.mockResolvedValueOnce(json({ ...identity, access, user: { ...identity.user, role } }));
  await session.verify();
  const stop = render(() => <ConsoleRoot router={router} session={session} />, root);
  dispose = () => { stop(); router.dispose(); root.remove(); dispose = undefined; };
  await settle();
  return { session, router };
}

beforeEach(() => {
  setLocale('en');
  visibility('visible');
  localStorage.clear();
  copied.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copied } });
  fetcher.mockReset().mockImplementation(async path => {
    if (path === ME) return json(identity);
    if (path === EXTENSIONS) return json([plugin]);
    if (path === POLICIES) return json(policy);
    if (path === DIAG) return json(sample);
    throw new Error('unexpected read');
  });
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  dispose?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'clipboard');
});

it('loads two independent GET panels, copies only policies, and follows the host locale', async () => {
  await mount();
  expect(calls()).toEqual([ME, POLICIES, EXTENSIONS]);
  for (const [, init] of fetcher.mock.calls) {
    expect(init).toMatchObject({ mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
    expect(init.method ?? 'GET').toBe('GET');
  }
  expect(byId('settings-policies')?.textContent).toContain(policy.environment);
  expect(query('a[href="/admin/ext/dev/settings"]')).toBeTruthy();
  expect(query('a[href="/bootstrap"]')).toBeTruthy();
  expect(query('a[href="/admin/activity"]')).toBeTruthy();
  expect(query('a[href="' + DIAGNOSTICS + '"]')).toBeTruthy();
  await press('settings-copy');
  expect(copied).toHaveBeenCalledWith(JSON.stringify(policy, null, 2));
  setLocale('zh-CN');
  await settle();
  expect(query('h1')?.textContent).toBe(t('page.settings'));
  expect(body()).toContain(t('settings.value.notClaimed'));
  expect(calls()).toHaveLength(3);
});

it.each(['operator', 'viewer'])('does not send privileged GETs for role %s', async role => {
  const { router } = await mount(SETTINGS, role);
  expect(calls()).toEqual([ME, EXTENSIONS]);
  expect(body()).toContain(t('settings.policies.adminOnly'));
  expect(byId('settings-copy')).toBeNull();
  expect(!!query('a[href="/bootstrap"]')).toBe(role === 'operator');
  await router.navigate(DIAGNOSTICS);
  await settle();
  expect(calls()).toEqual([ME, EXTENSIONS]);
  expect(query('[data-async-state="forbidden"]')).toBeTruthy();
});

it('requires the trusted platform grant even for administrators', async () => {
  await mount(SETTINGS, 'admin', { allowedSurfaces: ['admin'], capabilities: [] });
  expect(calls()).toEqual([ME]);
});

it('keeps a policy refusal local and rechecks the session before retrying', async () => {
  let deny = true;
  fetcher.mockImplementation(async path => {
    if (path === ME) return json(identity);
    if (path === EXTENSIONS) return json([plugin]);
    return deny ? json({ message: 'internal-reason' }, 403) : json({});
  });
  const { session } = await mount();
  expect(session.state().admin).toBe(true);
  expect(query('[data-async-state="forbidden"]')).toBeTruthy();
  expect(body()).not.toContain('internal-reason');
  expect(body()).toContain(plugin.pluginId);
  deny = false;
  await press('settings-policies-retry');
  expect(calls().slice(3)).toEqual([ME, POLICIES, EXTENSIONS]);
  expect(body()).toContain(t('settings.policies.none'));
  expect(byId('settings-copy')).toBeNull();
});

it('distinguishes a broken directory from an empty one without hiding recovery', async () => {
  fetcher.mockImplementation(async path => path === POLICIES ? json(policy) : json({}));
  await mount();
  expect(body()).toContain(t('web.error.invalid'));
  expect(body()).not.toContain(t('settings.extensions.empty'));
  expect(body()).toContain(policy.environment);
  expect(query('a[href="/bootstrap"]')).toBeTruthy();
  fetcher.mockResolvedValueOnce(json([]));
  await press('settings-extensions-retry');
  expect(body()).toContain(t('settings.extensions.empty'));
});

it('does not revive refused contributions, foreign paths, traversal or workspace links', () => {
  const bad = ['/admin/settings', '/app/ext/dev', '/ext/../x', '/ext/./x', '/ext/x?a', '/ext/%2e', '//outside.example', '/ext//bad'];
  expect(settingsSections([{ ...plugin, rejections: [{ contributionId: section.id }], contributions: [
    section, ...bad.map((path, id) => ({ ...section, id: String(id), path })),
    { ...section, id: 'x', surface: 'workspace' }, { ...section, id: 'y', requiredCapabilities: ['unknown'] },
    { ...section, id: 'z', kind: 'route.page.v1' },
  ] }])).toEqual([]);
  expect(settingsSections([{ ...plugin, rejections: [{}] }])).toBeNull();
  expect(settingsSections([{ ...plugin, contributions: [{ ...section, surface: undefined }] }])?.[0].href).toBe('/admin/ext/dev/settings');
});

it('keeps the recovery surface independent and copies the exact CLI and diagnostics data', async () => {
  await mount(DIAGNOSTICS);
  expect(calls()).toEqual([ME, DIAG]);
  expect(query('.health-strip [data-status="READY"]')?.textContent).toBe('connected');
  expect(document.querySelectorAll('[data-async-state="ready"]')).toHaveLength(1);
  expect(query('.health-strip')?.textContent).toContain('1,000');
  expect(query('.health-strip [data-value]')).toBeNull();
  expect(query('table [data-value="NO_DATA"]')).toBeTruthy();
  expect(query('time')?.getAttribute('datetime')).toBe(event.occurredAt);
  expect(body()).toContain(t('diagnostics.policy.signature.label'));
  expect(body()).toContain(t('diagnostics.policy.fence.hint'));
  expect(body()).toContain('extra');
  await press('diagnostics-copy');
  expect(copied).toHaveBeenCalledWith(JSON.stringify(sample));
  await press('diagnostics-commands-copy');
  expect(copied).toHaveBeenLastCalledWith(query('.command-block pre')?.textContent);
  copied.mockRejectedValueOnce(new Error('internal-reason'));
  await press('diagnostics-copy');
  expect(body()).toContain(t('error.copyFailed'));
  expect(body()).not.toContain('internal-reason');
  await press('diagnostics-toggle');
  expect(JSON.parse(byId('diagnostics-raw')!.textContent!)).toEqual(sample);
  expect(byId('diagnostics-visual')).toBeNull();
  await press('diagnostics-toggle');
  expect(byId('diagnostics-visual')).toBeTruthy();
  expect(calls()).toEqual([ME, DIAG]);
});

it('distinguishes absent values from measured zero and explicit empty lists', async () => {
  fetcher.mockImplementation(async () => json({ ...sample, kernel: { apiMajor: 1, uptimeSeconds: 0 }, nodes: [], policies: {}, recentEvents: [] }));
  await mount(DIAGNOSTICS);
  expect(document.querySelectorAll('.health-strip [data-value="UNKNOWN"]')).toHaveLength(2);
  expect(body()).toContain(t('diagnostics.nodes.empty'));
  expect(body()).toContain(t('diagnostics.policies.empty'));
  expect(body()).toContain(t('diagnostics.audit.empty'));
  fetcher.mockResolvedValueOnce(json({ kernel: { version: '2.0' } }));
  await press('diagnostics-refresh');
  expect(body()).not.toContain(t('diagnostics.nodes.empty'));
  expect(body()).not.toContain(t('diagnostics.audit.empty'));
  expect(body()).toContain('2.0');
});

it('pins the completed observation through temporary loss, throttles and recovers in raw view', async () => {
  vi.useFakeTimers();
  await mount(DIAGNOSTICS);
  const received = new Date().toISOString();
  expect(query('[data-observed-at]')).toBeNull();
  await press('diagnostics-toggle');
  fetcher.mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '30' } }));
  await vi.advanceTimersByTimeAsync(8_000);
  expect(query('[data-notice="stale"]')?.dataset.observedAt).toBe(received);
  expect(body()).toContain(t('web.error.tryLater'));
  expect(query('.health-strip')).toBeTruthy();
  await press('diagnostics-refresh');
  await vi.advanceTimersByTimeAsync(29_000);
  expect(calls()).toEqual([ME, DIAG, DIAG]);
  fetcher.mockResolvedValueOnce(json({ ...sample, kernel: { version: '2.0' } }));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(query('[data-notice="stale"]')).toBeNull();
  expect(byId('diagnostics-raw')?.textContent).toContain('2.0');
  expect(byId('diagnostics-raw')?.textContent).not.toContain('test-data-dir');
});

it('distinguishes timeout, offline, upgrade shape failure and recovery', async () => {
  vi.useFakeTimers();
  fetcher.mockImplementation(async (_path, init) =>
    new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new Error('abort')))));
  await mount(DIAGNOSTICS);
  await vi.advanceTimersByTimeAsync(5_001);
  expect(body()).toContain(t('web.error.timeout'));
  fetcher.mockRejectedValueOnce(new TypeError('offline'));
  await press('diagnostics-retry');
  expect(body()).toContain(t('state.unreachable'));
  fetcher.mockResolvedValueOnce(json({ kernel: [] }));
  await press('diagnostics-retry');
  expect(body()).toContain(t('web.error.invalid'));
  fetcher.mockResolvedValueOnce(json(sample));
  await press('diagnostics-retry');
  expect(query('.health-strip')).toBeTruthy();
});

it.each([401, 403, 503])('retains only the transient observation on HTTP %s', async status => {
  const { session } = await mount(DIAGNOSTICS);
  await press('diagnostics-toggle');
  fetcher.mockResolvedValueOnce(json({ message: 'internal-reason' }, status));
  await press('diagnostics-refresh');
  expect(body()).not.toContain('internal-reason');
  expect(!!query('[data-notice="stale"]')).toBe(status === 503);
  expect(!!byId('diagnostics-raw')).toBe(status === 503);
  expect(body().includes('test-data-dir')).toBe(status === 503);
  expect(session.state().phase).toBe(status === 401 ? 'anonymous' : 'authenticated');
});

it('blocks unsafe or malformed diagnostics before storage, raw rendering or copying', () => {
  expect(parseDiagnostics({ ...sample, nodes: [sample.nodes[0], sample.nodes[0]] })).toBeNull();
  expect(parseDiagnostics({ ...sample, recentEvents: [{ ...event, details: { csrfToken: 'fixture' } }] })).toBeNull();
  expect(parseDiagnostics({ ...sample, counts: { packages: -1 } })).toBeNull();
  expect(parseDiagnostics({ ...sample, recentEvents: [{}] })).toBeNull();
  expect(parsePolicies({ bad: {} })).toBeNull();
  expect(parsePolicies({ password: 'fixture' })).toBeNull();
  expect(parsePolicies({ code: 'ERROR', message: 'private' })).toBeNull();
});

it('drops both old settings requests when the route changes', async () => {
  const done: Array<(response: Response) => void> = [];
  fetcher.mockImplementation(async path => path === DIAG ? json(sample) : new Promise(resolve => done.push(resolve)));
  const { router } = await mount();
  const signals = fetcher.mock.calls.slice(1).map(([, init]) => init.signal!);
  expect(signals).toHaveLength(2);
  await router.navigate(DIAGNOSTICS);
  await settle();
  expect(signals.every(signal => signal.aborted)).toBe(true);
  done[0](json(policy));
  done[1](json([plugin]));
  await settle();
  expect(body()).not.toContain(plugin.pluginId);
  expect(body()).not.toContain(policy.environment);
  expect(query('.health-strip')).toBeTruthy();
  expect(calls()).toEqual([ME, POLICIES, EXTENSIONS, DIAG]);
});

it('clears during a grant recheck and ignores the old response after a downgrade', async () => {
  const { session } = await mount(DIAGNOSTICS);
  await press('diagnostics-toggle');
  let finish!: (value: Response) => void;
  fetcher.mockImplementationOnce(async () => new Promise(resolve => { finish = resolve; }));
  await press('diagnostics-refresh');
  const active = fetcher.mock.calls.at(-1)![1].signal!;
  fetcher.mockResolvedValueOnce(json({ ...identity, user: { ...identity.user, role: 'operator' } }));
  await session.verify();
  await settle();
  expect(active.aborted).toBe(true);
  finish(json(sample));
  await settle();
  expect(byId('diagnostics-raw')).toBeNull();
  expect(body()).not.toContain('test-data-dir');
  expect(calls()).toEqual([ME, DIAG, DIAG, ME]);
});

it('stops hidden and unmounted reads, rechecks on return and tears down timers', async () => {
  vi.useFakeTimers();
  await mount(DIAGNOSTICS);
  visibility('hidden');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(calls()).toEqual([ME, DIAG]);
  expect(body()).not.toContain('test-data-dir');
  visibility('visible');
  await settle();
  expect(calls()).toEqual([ME, DIAG, ME, DIAG]);
  fetcher.mockImplementationOnce(async () => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(8_000);
  const active = fetcher.mock.calls.at(-1)![1].signal!;
  dispose?.();
  expect(active.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(calls()).toEqual([ME, DIAG, ME, DIAG, DIAG]);
});
