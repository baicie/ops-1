import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import type { PluginDetail, PluginSummary } from '@opsweave/platform-client/contracts';
import { createSession } from '../src/session';
import { ConsoleRoot } from '../src/router';
import { PluginsPage, PluginDetailPage } from '../src/plugins';
import { detail, manifestFields, pluginId, pluginAudit, summaries } from '../src/plugins/model';
import { eligible, options, perform, type Action } from '../src/plugins/write';

const ME = '/api/v1/auth/me';
const PLUGINS = '/api/v1/plugins';
const ID = 'org.example.one';
const API = PLUGINS + '/' + ID;
const LIST = '/admin/plugins';
const DETAIL = LIST + '/' + ID;
const NOW = '2026-12-26T01:00:00Z';
const AUDIT = '/api/v1/audit?subjectType=plugin&subjectId=' + ID + '&limit=50';
const identity = {
  user: { id: 'user-1', displayName: 'Local Test', role: 'admin' }, csrfToken: 'local-fixture',
  access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
  applications: { applications: [], denied: [] },
};
const row: PluginSummary = {
  id: ID, name: 'One', state: 'INSTALLED', activeVersion: '1.0.0', latestVersion: '2.0.0', publisher: 'Example',
  signatureState: 'VERIFIED', hasBackend: true, hasFrontend: false, desiredReplicas: 2, readyInstances: 1,
  totalInstances: 2, isSystem: false, updatedAt: NOW,
};
const system = { ...row, id: 'org.system', isSystem: true };
const pkg = {
  version: '2.0.0', status: 'VERIFIED', signatureState: 'VERIFIED', imageRef: 'example.invalid/one@sha256:123',
  bundleDigest: 'sha256:abc', artifactDigest: 'sha256:xyz', createdAt: NOW,
};
const deployment = {
  id: 'deployment-a', pluginId: ID, version: '2.0.0', generation: 3, desiredReplicas: 2, readyInstances: 2,
  totalInstances: 2, status: 'READY', createdAt: NOW, updatedAt: NOW, placement: {}, resources: { cpuMillis: 500, memoryMiB: 128 },
  instances: [{ id: 'inst-a', deploymentId: 'deployment-a', nodeId: 'node-a', slot: 0, restartCount: 0,
    generation: 3, desiredAction: 'START', state: 'UNKNOWN', lastError: 'untrusted detail' }],
};
const plugin: PluginDetail = {
  ...row, activeRevision: { id: 'rev-a', version: '1.0.0', generation: 5, status: 'ACTIVE' },
  manifest: { id: ID, version: '2.0.0', schemaVersion: '1.1', compatibility: { kernelApiMajor: 1, webSdkMajor: 2 } },
  packageVersions: [pkg, { ...pkg, version: '1.0.0' }], deployments: [deployment],
  permissions: ['read:sample'], provides: [{ pluginId: ID, version: '2.0.0', name: 'sample', major: 1, direction: 'PROVIDES' }], requires: [],
};
const disabled = { ...plugin, state: 'DISABLED', activeRevision: null, activeVersion: null };
const activated = { ...plugin, activeVersion: '2.0.0', activeRevision: { ...plugin.activeRevision!, version: '2.0.0', generation: 6 } };
const scope = { seesAll: false, readableSubjectTypes: [], requested: { subjectType: 'plugin', mayRead: false } };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const fetcher = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
const calls = () => fetcher.mock.calls.map(([path]) => path);
const byId = (id: string) => document.querySelector<HTMLElement>('[data-testid="' + id + '"]');
const query = (selector: string) => document.querySelector<HTMLElement>(selector);
let dispose: (() => void) | undefined;

async function settle() {
  for (let i = 0; i < 5; i++) {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise(resolve => setTimeout(resolve, 0));
  }
}

function visibility(value: 'hidden' | 'visible') {
  Object.defineProperty(document, 'visibilityState', { value, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

async function signIn(role = 'admin') {
  const session = createSession();
  fetcher.mockResolvedValueOnce(json({ ...identity, user: { ...identity.user, role } }));
  await session.verify();
  return session;
}

async function mount(path = LIST, role = 'admin') {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const session = await signIn(role);
  const router = createRouter({
    routes: [
      { path: LIST, element: PluginsPage }, { path: LIST + '/:id', element: PluginDetailPage },
      { path: '/admin/other', element: () => <div /> },
    ],
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const stop = render(() => <ConsoleRoot router={router} session={session} />, root);
  dispose = () => {
    stop();
    router.dispose();
    root.remove();
    dispose = undefined;
  };
  await settle();
  return { session, router };
}

async function press(id: string) {
  const host = byId(id) as HTMLElementTagNameMap['zw-button'];
  expect(host, id).toBeTruthy();
  const ready = host.componentOnReady();
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(30);
  await ready;
  host.querySelector('button')!.click();
  await settle();
}

async function answer(path: string) {
  if (path === ME) return json(identity);
  if (path === PLUGINS) return json([row, system]);
  if (path === API) return json(plugin);
  if (path === AUDIT) return json({ events: [], scope });
  return json({}, 404);
}
const posts = () => fetcher.mock.calls.filter(([, init]) => init.method === 'POST');
beforeEach(() => {
  visibility('visible');
  localStorage.clear();
  // jsdom has no modal placement or focus management.
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true, value(this: HTMLDialogElement) { this.open = true; },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true, value(this: HTMLDialogElement) { this.open = false; },
  });
  fetcher.mockReset();
  fetcher.mockImplementation(answer);
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  dispose?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('rejects duplicate IDs, mismatched plugin, deployment and manifest subjects, and malformed selectors', () => {
  expect(pluginId('a/../b')).toBe(false);
  expect(summaries([row, row])).toBeNull();
  expect(detail(plugin, API + 'x')).toBeNull();
  expect(detail({ ...plugin, deployments: [{ ...deployment, pluginId: 'other' }] }, API)).toBeNull();
  expect(detail({ ...plugin, activeVersion: '3.0.0' }, API)).toBeNull();
  expect(pluginAudit([{ id: 'x' }], ID)).toBeNull();
  expect(manifestFields({ ...plugin, manifest: { ...plugin.manifest, version: '1.0.0' } })).toBeNull();
  expect(options('21', '')).toBeNull();
  expect(options('1', 'role=node,broken')).toBeNull();
  expect(options('1', 'role=node,role=node')).toBeNull();
  expect(options('0', '')).toEqual({ desiredReplicas: 0, nodeSelector: {} });
});

it('counts only non-system rows, joins list facts, filters by publisher and clears selection', async () => {
  await mount();
  expect(calls()).toEqual([ME, PLUGINS, API]);
  expect(query('[data-summary-value="installed"]')?.textContent).toBe('1');
  expect(byId('plugins-system-note')).toBeTruthy();
  expect(query('[data-plugin] code[title="sha256:abc"]')).toBeTruthy();
  expect(byId('plugins-select-org.system')).toBeNull();
  byId('plugins-select-all')!.click();
  await settle();
  expect(byId('plugins-batch')).toBeTruthy();
  const field = byId('plugins-search') as HTMLInputElement;
  field.value = 'missing';
  field.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
  expect(query('[data-empty-state="filtered"]')).toBeTruthy();
  expect(byId('plugins-batch')).toBeNull();
  query('[data-summary-key="abnormal"]')!.click();
  await settle();
  expect(field.value).toBe('');
  expect(query('[data-plugin="org.system"]')).toBeNull();
  expect(query('[data-quick-filter="abnormal"]')).toBeTruthy();
  const trigger = byId('row-actions')!;
  trigger.click();
  trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(trigger.parentElement?.hasAttribute('open')).toBe(false);
});

it('reads only the requested tab, supports keyboard deep links and excludes untrusted server text', async () => {
  const { router } = await mount(DETAIL + '?tab=deployments');
  expect(query('[data-deployment]')).toBeTruthy();
  expect(query('a[href="/admin/instances/inst-a/logs"]')).toBeTruthy();
  expect(document.body.textContent).not.toContain('untrusted detail');
  query('[data-tab="deployments"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  await settle();
  expect(byId('plugin-manifest')?.textContent).toContain('webSdkMajor');
  expect(query('[aria-selected="true"]')?.getAttribute('data-tab')).toBe('overview');
  expect(document.body.textContent).toContain(pkg.imageRef);
  await router.navigate(DETAIL + '?tab=versions');
  await settle();
  expect(document.querySelectorAll('[data-package]')).toHaveLength(2);
  query('[data-tab="capabilities"]')!.click();
  await settle();
  expect(document.body.textContent).toContain('sample@1');
  query('[data-tab="permissions"]')!.click();
  await settle();
  expect(document.body.textContent).toContain('read:sample');
  query('[data-tab="events"]')!.click();
  await settle();
  expect(calls().filter(p => p === AUDIT)).toHaveLength(1);
  expect(query('[data-empty-state="restricted"]')).toBeTruthy();
});

it('requires role and explicit confirmation before writing and reports an unchanged 200', async () => {
  await mount(DETAIL, 'operator');
  expect(byId('plugin-uninstall')).toBeNull();
  await press('plugin-disable');
  expect(posts()).toHaveLength(0);
  fetcher.mockResolvedValueOnce(json(plugin)).mockResolvedValueOnce(json({ ok: true }));
  await press('plugin-confirm');
  expect(posts()).toHaveLength(1);
  expect(query('[data-result="verify.unchanged"]')).toBeTruthy();
  expect(byId('plugin-confirm')).toBeNull();
  await press('plugin-close');
  expect(byId('confirm-dialog')).toBeNull();
});

it('blocks stale writes after disconnection and recovers without losing scope', async () => {
  vi.useFakeTimers();
  await mount(DETAIL);
  fetcher.mockRejectedValueOnce(new TypeError('offline'));
  await vi.advanceTimersByTimeAsync(4_000);
  await settle();
  expect(query('[data-notice="stale"]')).toBeTruthy();
  await press('plugin-disable');
  expect(byId('confirm-dialog')).toBeNull();
  await vi.advanceTimersByTimeAsync(8_000);
  await settle();
  expect(query('[data-notice="stale"]')).toBeNull();
  await press('plugin-disable');
  expect(byId('confirm-dialog')).toBeTruthy();
  visibility('hidden');
  await settle();
  expect(byId('confirm-dialog')).toBeNull();
  expect(byId('plugin-manifest')).toBeNull();
  visibility('visible');
  await settle();
  expect(byId('plugin-manifest')).toBeTruthy();
});

it('discards the dialog on permission changes and refuses writes by viewers', async () => {
  const { session } = await mount(DETAIL);
  await press('plugin-disable');
  fetcher.mockResolvedValueOnce(json({ ...identity, user: { ...identity.user, role: 'viewer' } }));
  await session.verify();
  await settle();
  expect(byId('confirm-dialog')).toBeNull();
  expect(byId('plugin-disable')).toBeNull();
  expect(await perform(session, new AbortController().signal, { action: 'disable', targets: [plugin] }, plugin)).toBeNull();
  expect(posts()).toHaveLength(0);
});

it('reconciles a lost activation response once with an independent GET and exact revision', async () => {
  const session = await signIn('operator');
  fetcher.mockResolvedValueOnce(json(plugin)).mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(json(activated));
  const result = await perform(session, new AbortController().signal,
    { action: 'activations', version: '2.0.0', targets: [plugin] }, plugin);
  expect(result?.verified).toBe(true);
  expect(calls()).toEqual([ME, API, API + '/activations', API]);
  expect(JSON.parse(String(posts()[0][1].body))).toEqual({ version: '2.0.0', expectedRevision: 5 });
});

it('fails closed for an unavailable or invalid signature and a system plugin', () => {
  expect(eligible({ ...plugin, isSystem: true }, 'disable')).toBe(false);
  expect(eligible({ ...plugin, packageVersions: [] }, 'rollback', '2.0.0')).toBe(false);
  expect(eligible({ ...plugin, packageVersions: [{ ...pkg, signatureState: 'UNKNOWN' }] }, 'activations', '2.0.0')).toBe(false);
});

it('does not rebase a changed revision or replay a rejected rollback', async () => {
  const session = await signIn();
  const act = () => perform(session, new AbortController().signal,
    { action: 'rollback', version: '2.0.0', targets: [plugin] }, plugin);
  fetcher.mockResolvedValueOnce(json({ ...plugin, activeRevision: { ...plugin.activeRevision, generation: 6 } }));
  expect((await act())?.key).toBe('state.conflict');
  expect(posts()).toHaveLength(0);
  fetcher.mockResolvedValueOnce(json(plugin)).mockResolvedValueOnce(json({ message: 'not for UI' }, 409));
  expect((await act())?.key).toBe('state.conflict');
  expect(posts()).toHaveLength(1);
  expect(JSON.parse(String(posts()[0][1].body))).toEqual({ targetVersion: '2.0.0', expectedRevision: 5 });
});

it('distinguishes failed upgrade from a new deployment generation', async () => {
  const session = await signIn();
  const failed = { ...plugin, deployments: [{ ...deployment, status: 'FAILED' }] };
  const act = () => perform(session, new AbortController().signal,
    { action: 'deployments', version: '2.0.0', targets: [failed] }, failed, options('2', 'role=node')!);
  fetcher.mockResolvedValueOnce(json(failed)).mockResolvedValueOnce(json({}, 202)).mockResolvedValueOnce(json(failed));
  expect((await act())?.key).toBe('verify.unchanged');
  fetcher.mockResolvedValueOnce(json(failed)).mockResolvedValueOnce(json({}, 202)).mockResolvedValueOnce(json({
    ...plugin, deployments: [{ ...deployment, generation: 4, status: 'PENDING' }],
  }));
  expect((await act())?.verified).toBe(true);
  expect(JSON.parse(String(posts()[0][1].body))).toEqual({
    version: '2.0.0', desiredReplicas: 2, nodeSelector: { role: 'node' }, maxInstancesPerNode: 1,
  });
});

it.each([
  ['disable', plugin, disabled],
  ['enable', disabled, { ...disabled, state: 'STAGED' }],
  ['uninstall', plugin, { ...disabled, state: 'UNINSTALLED' }],
] as const)('reports %s only after a fresh state', async (action: Action, before, after) => {
  const session = await signIn();
  fetcher.mockResolvedValueOnce(json(before)).mockResolvedValueOnce(json({})).mockResolvedValueOnce(json(after));
  const result = await perform(session, new AbortController().signal, { action, targets: [before] }, before);
  expect(result?.verified).toBe(true);
  expect(result?.state).toBe(after.state);
});

it('limits concurrent detail fan-out, releases requests on hide and loads newly visible rows again', async () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({ ...row, id: ID + i }));
  const signals: AbortSignal[] = [];
  fetcher.mockImplementation(async (path, init) => {
    if (path === ME) return json(identity);
    if (path === PLUGINS) return json(rows);
    signals.push(init.signal!);
    return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('cancelled'))));
  });
  await mount();
  expect(signals).toHaveLength(3);
  visibility('hidden');
  await settle();
  expect(signals.every(signal => signal.aborted)).toBe(true);
  expect(query('[data-plugin]')).toBeNull();
  visibility('visible');
  await settle();
  expect(signals).toHaveLength(6);
});

it('does not present a timed-out request as an empty plugin list', async () => {
  vi.useFakeTimers();
  fetcher.mockImplementation(async (_, init) => new Promise((_, reject) => {
    init.signal!.addEventListener('abort', () => reject(new Error('cancelled')));
  }));
  await mount();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(query('[data-async-state="error"]')).toBeTruthy();
  expect(query('[data-empty-state]')).toBeNull();
  expect(fetcher.mock.calls[1][1].signal?.aborted).toBe(true);
});

it('handles a serial partial batch, attaching separate idempotency keys and naming each outcome', async () => {
  const other = { ...row, id: 'org.example.two' };
  const second = PLUGINS + '/' + other.id;
  const partner = { ...plugin, ...other, deployments: [], provides: [] };
  let stopped = false;
  fetcher.mockImplementation(async (path, init) => {
    if (path === PLUGINS) return json([row, other]);
    if (path === API) return json(stopped ? disabled : plugin);
    if (path === second) return json(partner);
    if (path === API + '/disable' && init.method === 'POST') { stopped = true; return json({}); }
    if (path === second + '/disable' && init.method === 'POST') return json({}, 409);
    return json({}, 404);
  });
  await mount();
  byId('plugins-select-all')!.click();
  await settle();
  await press('plugins-batch-disable');
  await press('plugin-confirm');
  expect(posts().map(([path]) => path)).toEqual([API + '/disable', second + '/disable']);
  expect(calls().slice(4, 9)).toEqual([API, API + '/disable', API, second, second + '/disable']);
  const keys = posts().map(([, init]) => new Headers(init.headers).get('idempotency-key'));
  expect(keys.every(Boolean)).toBe(true);
  expect(new Set(keys).size).toBe(2);
  expect(query('[data-result="verify.state"]')?.textContent).toContain(ID);
  expect(query('[data-result="state.conflict"]')?.textContent).toContain(other.id);
  expect(byId('plugins-batch')).toBeNull();
});

it('clears forbidden details and never treats a 404 as successful removal', async () => {
  const { session } = await mount(DETAIL);
  fetcher.mockResolvedValueOnce(json(plugin)).mockResolvedValueOnce(json({})).mockResolvedValueOnce(json({}, 404));
  const result = await perform(session, new AbortController().signal, { action: 'uninstall', targets: [plugin] }, plugin);
  expect(result?.key).toBe('verify.readbackFailed');
  fetcher.mockResolvedValueOnce(json({}, 403));
  await press('plugin-refresh');
  expect(query('[data-async-state="forbidden"]')).toBeTruthy();
  expect(byId('plugin-manifest')).toBeNull();
});

it('reserves the installer path and refuses to fetch it as a plugin ID', async () => {
  await mount(LIST + '/install');
  expect(calls()).toEqual([ME]);
  expect(query('[role="alert"]')).toBeTruthy();
});

it('retries missing facts and ages a deployment when package updatedAt is unchanged', async () => {
  vi.useFakeTimers();
  let reads = 0;
  fetcher.mockImplementation(async path => {
    if (path !== API) return answer(path);
    reads++;
    if (reads === 1) return json({}, 503);
    return json({ ...plugin, deployments: [{ ...deployment, status: reads === 2 ? 'PENDING' : 'READY' }] });
  });
  await mount();
  expect(query('[data-plugin] code[title="sha256:abc"]')).toBeNull();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(query('[data-plugin] [data-status="PENDING"]')).toBeTruthy();
  await vi.advanceTimersByTimeAsync(32_000);
  expect(query('[data-plugin] [data-status="READY"]')).toBeTruthy();
  expect(reads).toBe(3);
});
