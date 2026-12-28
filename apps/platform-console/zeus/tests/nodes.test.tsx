import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import type { NodeView } from '@opsweave/platform-client/contracts';
import { createSession } from '../src/session';
import { ConsoleRoot } from '../src/router';
import { NodeDetailPage, NodesPage } from '../src/nodes';
import { at, nodeState, ratio, segments, samples, validNode, type Sample } from '../src/nodes/model';
import { enroll, revoke } from '../src/nodes/write';

const ME = '/api/v1/auth/me';
const NODES = '/api/v1/nodes';
const ISSUE = NODES + '/enrollment-tokens';
const ID = '00000000-0000-4000-8000-000000000012';
const OTHER = '00000000-0000-4000-8000-000000000013';
const API = NODES + '/' + ID;
const LIST = '/admin/nodes';
const DETAIL = LIST + '/' + ID;
const NOW = '2026-12-26T01:00:00Z';
const AUDIT = '/api/v1/audit?subjectType=node&subjectId=' + ID + '&limit=20';
const identity = {
  user: { id: 'user-1', displayName: 'Local Test', role: 'admin' }, csrfToken: 'local-fixture',
  access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
  applications: { applications: [], denied: [] },
};
const sample: Sample = {
  nodeId: ID, generation: 1, sampledAt: NOW, observedAt: NOW,
  cpuUtilization: 0, memoryUsedBytes: 0, memoryTotalBytes: 1024, filesystemUsedBytes: 512, filesystemTotalBytes: 1024,
};
const node: NodeView = {
  id: ID, name: 'sample-1', generation: 1, status: 'READY', stale: false, os: 'linux', arch: 'arm64',
  enrolledAt: NOW, lastSeenAt: NOW, labels: { zone: 'lab' }, capabilities: ['storage'],
  resourceSnapshot: sample, instancesReady: 1, instancesTotal: 2,
};
const instance = {
  id: 'in-1', pluginId: 'dev.test', version: '1.2.0', slot: 0, state: 'UNKNOWN', restartCount: 0, observedAt: NOW,
};
const scope = { seesAll: false, readableSubjectTypes: ['job'], requested: { subjectType: 'node', mayRead: false } };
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
      { path: LIST, element: NodesPage }, { path: LIST + '/:id', element: NodeDetailPage },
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
  if (path === NODES) return json([node]);
  if (path === API) return json(node);
  if (path === API + '/instances') return json([instance]);
  if (path.startsWith(API + '/resource-history')) return json([sample]);
  if (path === AUDIT) return json({ events: [], scope });
  if (path === ISSUE) return json({ token: 'temporary-fixture', expiresAt: new Date(Date.now() + 300_000).toISOString() });
  return json({}, 404);
}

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

it('distinguishes revoked, unreachable and stale nodes and filters on effective state', async () => {
  fetcher.mockImplementation(async () => json([
    node, { ...node, id: OTHER, name: 'other', stale: true, os: 'test', resourceSnapshot: null },
  ]));
  await mount();
  expect(calls()).toEqual([ME, NODES]);
  expect(byId('nodes-summary')).toBeTruthy();
  expect(query('[data-node-state="stale"]')).toBeTruthy();
  expect(query('[data-resource="resources"]')).toBeNull();
  query('[data-filter="ready"]')!.click();
  await settle();
  expect(query('[data-node-state="stale"]')).toBeNull();
  expect(query('[data-resource="cpu"]')?.textContent).toContain('0');
  expect(query('[data-resource="memory"]')?.textContent).toContain('0');
  expect(query('[data-resource="sampled-at"]')?.getAttribute('datetime')).toBe(NOW);
  const select = byId('nodes-os') as HTMLSelectElement;
  select.value = 'test';
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
  expect(query('[data-empty-state="filtered"]')).toBeTruthy();
  await press('nodes-clear');
  expect(query('[data-node-state="stale"]')).toBeTruthy();
  expect(calls()).toEqual([ME, NODES]);
  expect(nodeState({ ...node, stale: true, status: 'UNREACHABLE' })).toBe('unreachable');
  expect(nodeState({ ...node, stale: true, status: 'UNREACHABLE', revokedAt: NOW })).toBe('revoked');
});

it('preserves keyboard disclosure controls and restores focus on Escape', async () => {
  await mount();
  const trigger = byId('row-actions')!;
  trigger.click();
  expect(trigger.parentElement?.hasAttribute('open')).toBe(true);
  const details = query('[data-action="details"]')!;
  expect(details.getAttribute('href')).toBe(DETAIL);
  expect(query('[data-action="instances"]')?.getAttribute('href')).toBe(DETAIL + '#instances');
  details.focus();
  details.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(document.activeElement).toBe(trigger);
  expect(trigger.parentElement?.hasAttribute('open')).toBe(false);
});

it('loads history, instances and restricted audit only after the primary identity and preserves sample clocks', async () => {
  await mount(DETAIL);
  expect(calls().slice(0, 2)).toEqual([ME, API]);
  expect(calls()).toContain(AUDIT);
  expect(calls()).toContain(API + '/instances');
  expect(calls().some(path => path.startsWith(API + '/resource-history?limit=100&resolution=raw&from='))).toBe(true);
  expect(query('[data-observation]')?.dataset.observation).toBe(NOW);
  expect(query('[data-empty-state="restricted"]')).toBeTruthy();
  expect(query('[data-testid="node-instances"] a')?.getAttribute('href')).toBe('/admin/instances/in-1/logs');
  expect(query('[data-testid="node-instances"] [data-indicator="unknown"]')).toBeTruthy();
  await press('node-history-6');
  expect(calls().at(-1)).toContain('resolution=hour');
  await press('node-history-24');
  expect(calls().at(-1)).toContain('resolution=hour');
  expect(calls()).toHaveLength(7);
});

it('does not join graph lines across missing samples, clock gaps or generation changes', () => {
  const shift = (minutes: number) => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();
  const history = [
    sample, { ...sample, observedAt: shift(1), cpuUtilization: null },
    { ...sample, observedAt: shift(2) }, { ...sample, observedAt: shift(3), generation: 2 },
    { ...sample, observedAt: shift(20), generation: 2 },
  ];
  expect(segments(history, 1)).toHaveLength(4);
  expect(segments([sample, { ...sample, observedAt: shift(60) }], 6)).toHaveLength(1);
  expect(samples([{ ...sample, nodeId: OTHER }], API + '/resource-history')).toBeNull();
  expect(ratio(0, 100)).toBe(0);
  expect(ratio(0, undefined)).toBeNull();
  expect(ratio(2, 1)).toBeNull();
  expect(validNode({ ...node, instancesReady: 4 })).toBe(false);
  expect(at(null)).not.toBe('0');
});

it.each(['operator', 'viewer'])('keeps %s read-only in both list and detail', async role => {
  const { router, session } = await mount(LIST, role);
  await press('nodes-join');
  expect(byId('node-join-dialog')).toBeNull();
  expect((query('[data-action="revoke"]') as HTMLButtonElement).disabled).toBe(true);
  const owner = new AbortController();
  expect(await revoke(session, owner.signal, ID)).toBeNull();
  expect(await enroll(session, owner.signal, 'test', 30)).toBeNull();
  await router.navigate(DETAIL);
  await settle();
  expect(byId('node-revoke')).toBeNull();
  expect(fetcher.mock.calls.some(([, init]) => init.method)).toBe(false);
});

it('issues one scoped request, shows the token only on demand and clears it on dismissal', async () => {
  await mount();
  await press('nodes-join');
  expect(byId('node-join-dialog')?.hasAttribute('open')).toBe(true);
  await press('node-confirm');
  const request = fetcher.mock.calls.find(([path]) => path === ISSUE)![1];
  expect(request.method).toBe('POST');
  expect(new Headers(request.headers).get('x-csrf-token')).toBe('local-fixture');
  expect(JSON.parse(String(request.body))).toEqual({ label: 'role=node', ttlMinutes: 30 });
  expect((byId('node-issued-value') as HTMLInputElement).value).toBe('');
  await press('node-token-toggle');
  expect((byId('node-issued-value') as HTMLInputElement).value).toBe('temporary-fixture');
  expect(document.querySelector('pre')?.textContent).not.toContain('temporary-fixture');
  expect(JSON.stringify(localStorage)).not.toContain('temporary-fixture');
  await press('node-dialog-close');
  expect(byId('node-join-dialog')).toBeNull();
  await press('nodes-join');
  expect(byId('node-issued')).toBeNull();
  expect(calls().filter(path => path === ISSUE)).toHaveLength(1);
});

it('keeps the token lifetime in the API bounds before sending', async () => {
  await mount();
  await press('nodes-join');
  (byId('node-join-ttl') as HTMLInputElement).value = '1441';
  await press('node-confirm');
  expect(calls()).toEqual([ME, NODES]);
});

it('reads the enrollment audit once on loss without replaying or reconstructing the token', async () => {
  await mount();
  await press('nodes-join');
  fetcher.mockRejectedValueOnce(new TypeError('private rejection text')).mockResolvedValueOnce(json([]));
  await press('node-confirm');
  expect(calls()).toEqual([ME, NODES, ISSUE, '/api/v1/audit?subjectType=enrollment_token&limit=20']);
  expect(byId('node-write-result')?.dataset.result).toBe('verify.readbackFailed');
  expect(byId('node-confirm')).toBeNull();
  expect(document.body.textContent).not.toContain('private rejection text');
});

it('requires confirmation and checks actual revocation even when the DELETE reply was lost', async () => {
  await mount(DETAIL);
  await press('node-revoke');
  expect(byId('confirm-dialog')).toBeTruthy();
  expect(fetcher.mock.calls.filter(([, init]) => init.method === 'DELETE')).toHaveLength(0);
  fetcher.mockRejectedValueOnce(new TypeError('lost')).mockResolvedValueOnce(json({ ...node, revokedAt: NOW }));
  await press('node-confirm');
  expect(byId('node-write-result')?.dataset.result).toBe('nodeDetail.revoked.title');
  const who = fetcher.mock.calls.filter(([, init]) => init.method === 'DELETE');
  expect(who).toHaveLength(1);
  expect(who[0][0]).toBe(API);
  expect(new Headers(who[0][1].headers).get('x-csrf-token')).toBe('local-fixture');
});

it.each([
  [json(node), 'verify.unchanged'],
  [json({ ...node, id: OTHER, revokedAt: NOW }), 'verify.readbackFailed'],
  [json({}, 404), 'notFound.title'],
  [json({}, 403), 'verify.readbackFailed'],
  [json({}, 500), 'verify.readbackFailed'],
] as const)('does not confirm absent, unchanged or mismatched read-back %#', async (reply, key) => {
  const session = await signIn();
  fetcher.mockResolvedValueOnce(json({})).mockResolvedValueOnce(reply);
  const result = await revoke(session, new AbortController().signal, ID);
  expect(result?.key).toBe(key);
  expect(calls()).toEqual([ME, API, API]);
  session.dispose();
});

it('shows an empty list only on a valid empty response, and clears a malformed response', async () => {
  fetcher.mockImplementation(async () => json([]));
  await mount();
  expect(query('[data-empty-state="none"]')).toBeTruthy();
  fetcher.mockResolvedValueOnce(json([{ id: ID, status: 'READY' }]));
  await press('nodes-refresh');
  expect(query('[data-empty-state]')).toBeNull();
  expect(query('[data-async-state="error"]')).toBeTruthy();
  fetcher.mockResolvedValueOnce(json([node]));
  await press('nodes-retry');
  expect(byId('nodes-summary')).toBeTruthy();
});

it('retains a marked same-scope snapshot during offline backoff and recovers', async () => {
  vi.useFakeTimers();
  await mount();
  fetcher.mockRejectedValueOnce(new TypeError('private response'));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(query('[data-notice="stale"]')?.dataset.observedAt).toMatch(/Z$/);
  expect(query('[data-node-state="stale"]')).toBeTruthy();
  expect(byId('nodes-join')?.querySelector('button')?.disabled).toBe(true);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(calls()).toEqual([ME, NODES, NODES]);
  await vi.advanceTimersByTimeAsync(1);
  expect(query('[data-notice="stale"]')).toBeNull();
  expect(calls()).toHaveLength(4);
  expect(document.body.textContent).not.toContain('private response');
});

it('marks an initial timeout as an error and does not render it as an empty fleet', async () => {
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

it('honors Retry-After for a 429 and does not repeat one-shot history queries', async () => {
  vi.useFakeTimers();
  await mount(DETAIL);
  fetcher.mockImplementation(async path => path === API
    ? new Response(null, { status: 429, headers: { 'Retry-After': '28' } }) : answer(path));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(query('[data-notice="stale"]')).toBeTruthy();
  await vi.advanceTimersByTimeAsync(27_999);
  expect(calls().filter(path => path === API)).toHaveLength(2);
  expect(calls().filter(path => path.includes('resource-history'))).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls().filter(path => path === API)).toHaveLength(3);
});

it('handles a partial history failure with manual retry while displaying other authorized panels', async () => {
  fetcher.mockImplementation(async path => path.includes('resource-history') ? json({}, 500) : answer(path));
  await mount(DETAIL);
  expect(byId('node-history-retry')).toBeTruthy();
  expect(query('[data-testid="node-instances"] a')).toBeTruthy();
  fetcher.mockResolvedValueOnce(json([sample]));
  await press('node-history-retry');
  expect(query('[data-observation]')).toBeTruthy();
});

it.each([403, 404])('prevents all child reads when primary identity is denied (%i)', async status => {
  fetcher.mockImplementation(async () => json({}, status));
  await mount(DETAIL);
  expect(query('[data-async-state="forbidden"]')).toBeTruthy();
  expect(byId('node-revoke')).toBeNull();
  expect(calls()).toEqual([ME, API]);
});

it('does not present old results after A to B to A navigation', async () => {
  let finish!: (response: Response) => void;
  fetcher.mockImplementation(async () => new Promise(resolve => { finish = resolve; }));
  const { router, session } = await mount(DETAIL);
  const original = fetcher.mock.calls[1][1].signal;
  fetcher.mockImplementation(answer);
  await router.navigate(LIST + '/' + OTHER);
  await settle();
  expect(original!.aborted).toBe(true);
  expect(query('[data-async-state="forbidden"]')).toBeTruthy();
  await router.navigate(DETAIL);
  await settle();
  finish(json({}, 401));
  await settle();
  expect(session.state().phase).toBe('authenticated');
  expect(byId('node-resource-history')).toBeTruthy();
});

it('removes protected content on 401 and cancels all reads after route disposal', async () => {
  vi.useFakeTimers();
  const { session } = await mount(DETAIL);
  fetcher.mockImplementation(async path => path === API ? json({}, 401) : answer(path));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(session.state().phase).toBe('anonymous');
  expect(byId('node-resource-history')).toBeNull();
  expect(byId('node-instances')).toBeNull();
  const before = calls().length;
  dispose?.();
  await vi.advanceTimersByTimeAsync(90_000);
  expect(calls()).toHaveLength(before);
});

it('cancels hidden reads and verifies the user before resuming', async () => {
  vi.useFakeTimers();
  await mount(DETAIL);
  visibility('hidden');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(calls()).toHaveLength(5);
  expect(byId('node-resource-history')).toBeNull();
  visibility('visible');
  await settle();
  expect(calls().slice(5, 7)).toEqual([ME, API]);
  expect(calls()).toHaveLength(10);
  expect(byId('node-resource-history')).toBeTruthy();
});

it('cancels an obsolete token request after a role change and discards the late result', async () => {
  const { session } = await mount();
  await press('nodes-join');
  let finish!: (response: Response) => void;
  fetcher.mockImplementationOnce(async () => new Promise(resolve => { finish = resolve; }));
  await press('node-confirm');
  const signal = fetcher.mock.calls.at(-1)![1].signal;
  fetcher.mockResolvedValueOnce(json({ ...identity, user: { ...identity.user, role: 'viewer' } }));
  await session.verify();
  await settle();
  expect(signal?.aborted).toBe(true);
  finish(json({ token: 'late-test-value', expiresAt: new Date(Date.now() + 300_000).toISOString() }));
  await settle();
  expect(byId('node-join-dialog')).toBeNull();
  expect(document.body.innerHTML).not.toContain('late-test-value');
});

it('closes issued credentials immediately when the page is hidden', async () => {
  await mount();
  await press('nodes-join');
  await press('node-confirm');
  await press('node-token-toggle');
  visibility('hidden');
  await settle();
  expect(byId('node-join-dialog')).toBeNull();
  expect(document.body.innerHTML).not.toContain('temporary-fixture');
});

it('does not reissue or confirm an obviously rejected mutation', async () => {
  const session = await signIn();
  fetcher.mockResolvedValueOnce(json({ message: 'sensitive text' }, 409));
  expect(await revoke(session, new AbortController().signal, ID)).toEqual({ key: 'verify.writeFailed' });
  expect(calls()).toEqual([ME, API]);
  session.dispose();
});

it('pauses the node poll while reconciling a DELETE so a late read cannot overwrite the result', async () => {
  vi.useFakeTimers();
  await mount(DETAIL);
  await press('node-revoke');
  let resolve!: (reply: Response) => void;
  fetcher.mockResolvedValueOnce(json({})).mockImplementationOnce(async () => new Promise(r => { resolve = r; }));
  await press('node-confirm');
  const before = calls().length;
  await vi.advanceTimersByTimeAsync(4_980);
  expect(calls()).toHaveLength(before);
  resolve(json({ ...node, revokedAt: NOW }));
  await settle();
  expect(byId('node-write-result')?.dataset.result).toBe('nodeDetail.revoked.title');
  expect(fetcher.mock.calls.filter(([, init]) => init.method === 'DELETE')).toHaveLength(1);
});
