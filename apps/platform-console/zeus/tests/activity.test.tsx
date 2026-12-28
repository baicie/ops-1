import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import type { AuditEvent } from '@opsweave/platform-client/contracts';
import { createSession } from '../src/session';
import { ConsoleRoot } from '../src/router';
import { ActivityPage } from '../src/activity';
import { initialFilters, parseAudit, subjectFromSearch, subjectLink, summarize } from '../src/activity-model';

const URL = '/admin/activity';
const ME = '/api/v1/auth/me';
const AUDIT = '/api/v1/audit?limit=200';
const identity = {
  user: { id: 'local-1', displayName: 'Local Test' }, csrfToken: 'local-fixture',
  access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
  applications: { applications: [], denied: [] },
};
const scope = { seesAll: true, readableSubjectTypes: [], requested: null };
const restricted = { seesAll: false, readableSubjectTypes: ['job', 'INCIDENT'], requested: null };
function event(index = 1, changes: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id: 'event-' + index, subjectId: 'node-' + index, subjectType: 'node', eventType: 'node.joined',
    result: 'SUCCEEDED', actorType: 'USER', actorId: 'operator', requestId: 'request-' + index, action: 'join',
    occurredAt: new Date(Date.now() - index * 1_000).toISOString(), details: { pluginId: 'dev.example' },
    ...changes,
  };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetcher = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
const calls = () => fetcher.mock.calls.map(([path]) => path);
const byId = (id: string) => document.querySelector<HTMLElement>('[data-testid="' + id + '"]');
const rows = () => document.querySelectorAll('[data-row-key]');
let dispose: (() => void) | undefined;

async function settle() {
  for (let i = 0; i < 5; i++) {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise(resolve => setTimeout(resolve, 0));
  }
}

function visibility(value: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { value, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

async function mount(path = URL, body = identity) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const session = createSession();
  const router = createRouter({
    routes: [{ path: URL, element: ActivityPage }, { path: '/admin/other', element: () => <div /> }],
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  fetcher.mockResolvedValueOnce(json(body));
  await session.verify();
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
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(60);
  await ready;
  host.querySelector('button')!.click();
  await settle();
}

async function setInput(id: string, value: string) {
  const control = byId(id) as HTMLSelectElement | HTMLInputElement;
  expect(control, id).toBeTruthy();
  control.value = value;
  control.dispatchEvent(new Event(control.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  await settle();
}

beforeEach(() => {
  visibility('visible');
  localStorage.clear();
  fetcher.mockReset();
  fetcher.mockImplementation(async path => path === ME ? json(identity) : json({ events: [event()], scope }));
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  dispose?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('uses one protected, bounded query and opens only safe object links', async () => {
  await mount(URL + '?subjectType=node&next=https%3A%2F%2Foutside.example');
  expect(calls()).toEqual([ME, AUDIT + '&subjectType=node']);
  expect(fetcher.mock.calls[1][1]).toMatchObject({ credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
  expect(rows().length).toBe(1);
  const disclosure = byId('activity-disclosure')!;
  disclosure.click();
  await settle();
  expect(disclosure.getAttribute('aria-expanded')).toBe('true');
  expect(byId('activity-detail')?.textContent).toContain('request-1');
  expect(byId('activity-payload')?.querySelector('a')?.getAttribute('href')).toBe('/admin/plugins/dev.example');
  const link = byId('activity-detail')!.querySelector('a')!;
  expect(link.getAttribute('href')).toBe('/admin/nodes/node-1');
  link.focus();
  link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await settle();
  expect(document.activeElement).toBe(disclosure);
  expect(byId('activity-detail')).toBeNull();
});

it('refuses data reads without the platform capability', async () => {
  await mount(URL, { ...identity, access: { allowedSurfaces: ['admin'], capabilities: [] } });
  expect(calls()).toEqual([ME]);
  expect(rows().length).toBe(0);
});

it('filters locally, clears, and reloads the subject through the canonical address', async () => {
  const { router } = await mount();
  byId('activity-filter-toggle')!.click();
  await settle();
  await setInput('filter-range', '1h');
  await setInput('filter-event-type', 'node.joined');
  await setInput('filter-actor', 'USER operator');
  await setInput('filter-result', 'SUCCEEDED');
  expect(byId('activity-filter-toggle')!.dataset.activeCount).toBe('4');
  await setInput('activity-search', 'other');
  expect(document.querySelector('[data-empty-state="filtered"]')).toBeTruthy();
  expect(calls()).toEqual([ME, AUDIT]);
  expect(router.location().search).toBe('');
  await press('activity-clear');
  expect((byId('activity-search') as HTMLInputElement).value).toBe('');
  expect((byId('filter-range') as HTMLSelectElement).value).toBe('all');
  expect((byId('filter-result') as HTMLSelectElement).value).toBe('');
  expect(rows().length).toBe(1);
  await setInput('filter-subject', 'node');
  expect(router.location().search).toBe('?subjectType=node');
  expect(calls()).toEqual([ME, AUDIT, AUDIT + '&subjectType=node']);
  await router.navigate(-1);
  await settle();
  expect(calls().at(-1)).toBe(AUDIT);
});

it('restores focus when the keyboard closes the filter disclosure', async () => {
  await mount();
  const toggle = byId('activity-filter-toggle')!;
  toggle.click();
  await settle();
  const select = byId('filter-range')!;
  select.focus();
  select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await settle();
  expect(byId('activity-filter-panel')).toBeNull();
  expect(document.activeElement).toBe(toggle);
});

it('folds before paginating, shows constituent clocks and closes details on a page change', async () => {
  const events = [event(), event(2, { subjectId: 'node-1' }), event(3, { subjectId: 'node-1' }),
    ...Array.from({ length: 25 }, (_, i) => event(i + 4))];
  fetcher.mockImplementation(async () => json({ events, scope }));
  await mount();
  expect(rows().length).toBe(25);
  byId('activity-disclosure')!.click();
  await settle();
  expect(byId('activity-members')?.children.length).toBe(3);
  await press('activity-next');
  expect(rows().length).toBe(1);
  expect(byId('activity-detail')).toBeNull();
  await press('activity-previous');
  expect(rows().length).toBe(25);
});

it.each([
  ['', restricted, 'restricted', 'every-kind'],
  ['?subjectType=node', { ...restricted, requested: { subjectType: 'node', mayRead: false } }, 'restricted', 'one-kind'],
  ['', scope, 'none', null],
  ['', null, 'none', null],
])('distinguishes a bounded ledger from no recorded events %s %o', async (search, returned, kind, ask) => {
  fetcher.mockImplementation(async () => json({ events: [], scope: returned }));
  await mount(URL + search);
  const empty = document.querySelector('[data-empty-state]');
  expect(empty?.getAttribute('data-empty-state')).toBe(kind);
  expect(empty?.getAttribute('data-restricted-ask')).toBe(ask);
});

it('denies malformed and conflicting responses and accepts the historical array shape', () => {
  expect(parseAudit([event()], '')?.scope).toBeNull();
  for (const data of [null, {}, { events: [event()], scope: restricted }, { events: [null] },
    { events: [], scope: { ...scope, seesAll: 1 } }, { events: [event(1, { occurredAt: 'invalid' })] },
    { events: Array.from({ length: 201 }, (_, i) => event(i)) }]) {
    expect(parseAudit(data, '')).toBeNull();
  }
  expect(parseAudit([event()], 'plugin')).toBeNull();
  expect(subjectFromSearch('?subjectType=node&subjectType=job')).toBe('');
  expect(subjectFromSearch('?subjectType=unknown')).toBe('');
  for (const id of ['..', '%2f', 'a/b', 'a\\b', '%2e%2e', null]) expect(subjectLink('node', id)).toBeNull();
  expect(subjectLink('constructor', 'a')).toBeNull();
});

it('narrows by actual occurrence time and searches the loaded payload without extra requests', () => {
  const list = { scope, events: [event(), event(9000)] };
  const model = summarize(list, { ...initialFilters, range: '1h', query: 'DEV.EXAMPLE' }, '', Date.now());
  expect(model.shown).toBe(1);
});

it('retains only same-scope rows during a failed poll, and recovers after backoff', async () => {
  vi.useFakeTimers();
  await mount();
  const initial = rows()[0].textContent;
  const receivedAt = new Date().toISOString();
  fetcher.mockRejectedValueOnce(new TypeError('opaque failure text'));
  await vi.advanceTimersByTimeAsync(8_000);
  const stale = document.querySelector('[data-notice="stale"]');
  expect(stale?.getAttribute('data-observed-at')).toBe(receivedAt);
  expect(document.body.textContent).not.toContain('opaque failure text');
  expect(rows()[0].textContent).toBe(initial);
  expect(document.querySelector('[data-async-state="error"]')).toBeNull();
  await vi.advanceTimersByTimeAsync(15_999);
  expect(calls()).toEqual([ME, AUDIT, AUDIT]);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls()).toEqual([ME, AUDIT, AUDIT, AUDIT]);
  expect(document.querySelector('[data-notice="stale"]')).toBeNull();
});

it('marks a 20s old successful snapshot stale independently of a failed fetch', async () => {
  vi.useFakeTimers();
  await mount();
  const poll = fetcher.mockImplementation(async () => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(20_001);
  expect(poll).toHaveBeenCalledTimes(3);
  expect(document.querySelector('[data-notice="stale"]')).toBeTruthy();
});

it('aborts a timed-out initial load and allows a manual retry', async () => {
  vi.useFakeTimers();
  fetcher.mockImplementation(async (_, init) =>
    new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new TypeError('cancelled')))));
  await mount();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(fetcher.mock.calls[1][1].signal?.aborted).toBe(true);
  expect(document.querySelector('[data-async-state="error"]')).toBeTruthy();
  expect(document.querySelector('[data-empty-state]')).toBeNull();
  fetcher.mockResolvedValueOnce(json([event()]));
  await press('activity-refresh');
  expect(rows().length).toBe(1);
});

it('does not prefetch hidden data and verifies before refreshing after a hidden period', async () => {
  vi.useFakeTimers();
  await mount();
  visibility('hidden');
  await vi.advanceTimersByTimeAsync(71_000);
  expect(calls()).toEqual([ME, AUDIT]);
  expect(rows().length).toBe(0);
  visibility('visible');
  await settle();
  expect(calls()).toEqual([ME, AUDIT, ME, AUDIT]);
  dispose?.();
  visibility('hidden');
  visibility('visible');
  await vi.advanceTimersByTimeAsync(71_000);
  expect(calls()).toHaveLength(4);
});

it('respects a longer Retry-After across subject changes', async () => {
  vi.useFakeTimers();
  const { router } = await mount();
  fetcher.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '40' } }));
  await vi.advanceTimersByTimeAsync(8_000);
  await router.navigate(URL + '?subjectType=node');
  await settle();
  expect(rows().length).toBe(0);
  await vi.advanceTimersByTimeAsync(39_999);
  expect(calls()).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls().at(-1)).toBe(AUDIT + '&subjectType=node');
});

it.each([401, 403, 404])('clears prior rows on %i and stops automatic audit requests', async status => {
  vi.useFakeTimers();
  const { session } = await mount();
  byId('activity-disclosure')!.click();
  await settle();
  fetcher.mockResolvedValueOnce(json({ message: 'private' }, status));
  await vi.advanceTimersByTimeAsync(8_000);
  expect(rows().length).toBe(0);
  expect(byId('activity-detail')).toBeNull();
  expect(document.body.textContent).not.toContain('private');
  expect(session.state().phase).toBe(status === 401 ? 'anonymous' : 'authenticated');
  await vi.advanceTimersByTimeAsync(38_000);
  expect(calls()).toHaveLength(3);
  if (status !== 401) {
    expect(document.querySelector('[data-async-state="forbidden"]')).toBeTruthy();
    await press('activity-refresh');
    expect(calls().slice(-2)).toEqual([ME, AUDIT]);
  }
});

it('aborts obsolete reads on changes of subject, grant and route without reviving old results', async () => {
  let late!: (response: Response) => void;
  fetcher.mockImplementation(async () => new Promise(resolve => { late = resolve; }));
  const { router, session } = await mount();
  const obsolete = fetcher.mock.calls[1][1].signal;
  fetcher.mockResolvedValueOnce(json([event()]));
  await router.navigate(URL + '?subjectType=node');
  await settle();
  expect(obsolete?.aborted).toBe(true);
  late(json({}, 401));
  await settle();
  expect(session.state().phase).toBe('authenticated');
  expect(rows().length).toBe(1);
  await setInput('activity-search', 'private');
  await press('activity-refresh');
  const old = fetcher.mock.calls.at(-1)![1].signal;
  fetcher.mockResolvedValueOnce(json({ ...identity, access: { allowedSurfaces: [], capabilities: [] } }));
  await session.verify();
  await settle();
  expect(old?.aborted).toBe(true);
  expect((byId('activity-search') as HTMLInputElement).value).toBe('');
  expect(rows().length).toBe(0);
  fetcher.mockResolvedValueOnce(json(identity));
  await session.verify();
  await settle();
  const active = fetcher.mock.calls.at(-1)![1].signal;
  await router.navigate('/admin/other');
  await settle();
  expect(active?.aborted).toBe(true);
});

it('keeps keyboard focus on the same event during a poll and closes a removed event', async () => {
  vi.useFakeTimers();
  await mount();
  const disclosure = byId('activity-disclosure')!;
  disclosure.focus();
  disclosure.click();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(document.activeElement).toBe(disclosure);
  expect(byId('activity-detail')).toBeTruthy();
  fetcher.mockResolvedValueOnce(json([event(3)]));
  await vi.advanceTimersByTimeAsync(8_000);
  expect(byId('activity-detail')).toBeNull();
});

it('does not reuse an obsolete detail payload when a keyed row refreshes', async () => {
  vi.useFakeTimers();
  await mount();
  byId('activity-disclosure')!.click();
  await settle();
  fetcher.mockResolvedValueOnce(json([event(1, { details: { pluginId: 'dev.updated' }, result: 'UNMAPPED_RESULT' })]));
  await vi.advanceTimersByTimeAsync(8_000);
  expect(byId('activity-payload')?.textContent).toContain('dev.updated');
  expect(byId('activity-payload')?.textContent).not.toContain('dev.example');
  expect(document.querySelector('[data-status="UNMAPPED_RESULT"]')?.getAttribute('data-tone')).toBe('unknown');
});
