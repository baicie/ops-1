import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import { valid } from '../../../../contracts/examples/cluster-observation-v1.json';
import { CLUSTERS, clusterPath, type ClusterDetail, type Target } from '../../src/clusters/model';
import { WorkspaceRoot } from '../src/app';
import { ClustersPage } from '../src/pages/clusters';
import { createSessionController } from '../src/session/session';
import { createObservabilitySource } from '../src/resources/observability';
import { setLocale, t } from '../src/i18n';
import { authorizedBody, fakeHttp, flush, jsonResponse, makeFetch, pressZeusButton, visibleChange } from './support';

const ws = valid.ClusterDetail.workspaceId;
const id = valid.ClusterDetail.cluster.clusterId;
const other = '00000000-0000-4000-8000-000000000109';
const detailPath = clusterPath(ws, id);
const api = '/api/v1/apps/opsweave.ops/workspaces/';
const byId = (testId: string) => document.querySelector<HTMLElement>('[data-testid="' + testId + '"]');
const links = () => [...document.querySelectorAll<HTMLAnchorElement>('[data-testid="target-link"]')];
const press = async (testId: string) => { byId(testId)!.click(); await flush(); };
const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
let dispose: () => void;
beforeEach(() => { vi.useFakeTimers(); visibleChange('visible'); });
afterEach(() => {
  dispose?.();
  setLocale('en');
  visibleChange('visible');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
});

function fixture() {
  const detail = structuredClone(valid.ClusterDetail) as ClusterDetail;
  const state = {
    history: async (_url: URL) => jsonResponse({}, 404),
    detail, members: [ws], reads: [] as string[], status: 200, granted: true, sessionGrant: true,
    beforeRead: async (_path: string, _signal?: AbortSignal | null) => {},
  };
  const grants = (enabled: boolean) => ({ applications: [{ applicationId: 'opsweave.ops', permissions: enabled ? ['clusters.read'] : [] }], denied: [] });
  const requests = makeFetch(async (url, init) => {
    const path = url.pathname;
    if (path === '/api/v1/applications') return jsonResponse(grants(state.granted));
    if (path === '/api/v1/business-workspaces') return jsonResponse([ws, other].map(workspaceId => ({
      workspaceId, name: 'Space ' + workspaceId.slice(-3), member: state.members.includes(workspaceId),
    })));
    state.reads.push(path);
    await state.beforeRead(path, init?.signal);
    if (state.status !== 200) return jsonResponse({
      code: state.status === 404 ? 'OBSERVATION_DISABLED' : 'OBSERVATION_UNAVAILABLE', message: 'RAW ERROR', requestId: 'req-123',
    }, state.status, state.status === 429 ? { 'retry-after': '90' } : {});
    if (path.endsWith('/history')) return state.history(url);
    if (path === api + ws + '/clusters/' + id) return jsonResponse(state.detail);
    if (path === api + ws + '/clusters') return jsonResponse(valid.ClusterList);
    if (path === api + other + '/clusters') return jsonResponse({ workspaceId: other, asOf: detail.asOf, items: [] });
    throw new TypeError('Unexpected request');
  });
  vi.stubGlobal('fetch', requests.fetchImpl);
  const me = vi.fn(async () => authorizedBody({ applications: grants(state.sessionGrant) }));
  const session = createSessionController({ http: fakeHttp({ me }).http });
  const mount = async (path = detailPath) => {
    const router = createRouter({
      basename: '/app',
      routes: [
        { path: 'observability/clusters', element: ClustersPage },
        { path: 'observability/clusters/:clusterId', element: ClustersPage },
      ],
      history: createMemoryHistory({ initialEntries: [path] }),
    });
    await session.bootstrap();
    const source = createObservabilitySource({ fetchImpl: requests.fetchImpl });
    const container = document.createElement('div');
    document.body.append(container);
    const stop = render(() => <WorkspaceRoot router={router} session={session} source={source} />, container);
    dispose = () => { stop(); router.dispose(); session.dispose(); container.remove(); };
    await flush();
    return router;
  };
  return { state, mount, me, session, calls: requests.calls };
}

it('auto-selects only a sole membership, navigates through the list and localizes existing facts', async () => {
  const { mount, state } = fixture();
  const router = await mount(CLUSTERS);
  expect(router.search()).toBe('?workspaceId=' + ws);
  expect(byId('cluster-link')?.getAttribute('href')).toBe(detailPath);
  await press('cluster-link');
  expect(byId('target-http')?.textContent).toBe('503');
  expect(links()).toHaveLength(3);
  expect(byId('cluster-coverage')?.textContent).toBe('3 / 3');
  setLocale('zh-CN');
  await flush();
  expect(byId('clusters-attention')?.textContent).toBe(t('clusters.attention'));
  await press('clusters-back');
  expect(byId('clusters-list')).toBeTruthy();
  expect(state.reads).toHaveLength(3);
});

it('announces each failing service once, preserves uncertainty and clears only on a new healthy check', async () => {
  const { mount, state } = fixture();
  const { cluster, targets } = state.detail;
  const target = targets[0];
  const poll = async () => { await vi.advanceTimersByTimeAsync(10_000); await flush(); };
  const alert = () => byId('cluster-http-alert');
  await mount();
  const first = alert();
  expect(first?.getAttribute('role')).toBe('alert');
  expect(first?.dataset.alertTargetId).toBe(target.targetId);
  expect(first?.dataset.state).toBe('active');
  expect(first?.textContent).toContain(target.name);
  expect(first?.textContent).toContain('503');
  expect(first?.querySelector('time')?.dateTime).toBe(target.lastHttp?.occurredAt);
  const initialCopy = first?.textContent;
  await poll();
  expect(alert()).toBe(first);
  setLocale('zh-CN');
  await flush();
  expect(alert()?.textContent).not.toBe(initialCopy);
  expect(state.reads).toHaveLength(2);

  cluster.state = 'PARTIAL';
  Object.assign(cluster.counts, { unhealthy: 0, unknown: 1 });
  Object.assign(target, { state: 'UNKNOWN', reason: 'TIMEOUT', lastAttempt: valid.TargetView.lastAttempt });
  await poll();
  expect(alert()?.dataset.state).toBe('unconfirmed');
  expect(alert()?.textContent).toContain('503');
  expect(byId('target-http')?.textContent).toBe(t('clusters.emptyValue'));
  target.reason = 'COLLECTOR_UNAVAILABLE';
  await poll();
  expect(alert()?.dataset.state).toBe('unconfirmed');
  Object.assign(cluster.counts, { unknown: 0, noData: 1 });
  Object.assign(target, { state: 'NO_DATA', reason: 'AWAITING_SAMPLE' });
  await poll();
  expect(alert()?.dataset.state).toBe('unconfirmed');
  cluster.state = 'HEALTHY';
  Object.assign(cluster.counts, { noData: 0, healthy: 3 });
  const next = targets[1].lastHttp;
  Object.assign(target, { state: 'HEALTHY', reason: 'HTTP_OK', lastAttempt: next, lastHttp: next });
  await poll();
  expect(alert()).toBeNull();
  expect(document.querySelector('[data-target-id="' + target.targetId + '"] [data-testid=target-http]')?.textContent).toBe('200');
  expect(state.reads).toHaveLength(6);
});

it('isolates alerts by target and ignores a past binding, a disabled target and a previous success', async () => {
  const { mount, state } = fixture();
  const { cluster, targets } = state.detail;
  const alerts = () => [...document.querySelectorAll<HTMLElement>('[data-testid=cluster-http-alert]')];
  cluster.state = 'PARTIAL';
  cluster.counts = { healthy: 0, unhealthy: 1, disabled: 0, unknown: 2, noData: 0 };
  Object.assign(targets[1], { state: 'UNKNOWN', reason: 'STALE', lastHttp: targets[0].lastHttp });
  Object.assign(targets[2], { state: 'UNKNOWN', reason: 'COLLECTOR_UNAVAILABLE' });
  await mount();
  expect(alerts().map(a => [a.dataset.alertTargetId, a.dataset.state])).toEqual([
    [targets[0].targetId, 'active'], [targets[1].targetId, 'unconfirmed'],
  ]);
  cluster.state = 'UNKNOWN';
  Object.assign(cluster.counts, { unhealthy: 0, disabled: 1 });
  Object.assign(targets[0], { state: 'DISABLED', reason: 'TARGET_DISABLED' });
  targets[1].bindingGeneration++;
  await vi.advanceTimersByTimeAsync(10_000);
  await flush();
  expect(byId('cluster-detail')).toBeTruthy();
  expect(alerts()).toHaveLength(0);
});

it('keeps UNKNOWN separate from history and URL filters separate from the read scope', async () => {
  const { mount, state } = fixture();
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  state.detail.targets[1] = structuredClone(valid.TargetView) as Target;
  Object.assign(state.detail.cluster.counts, { unknown: 1, healthy: 1 });
  state.detail.cluster.state = 'PARTIAL';
  const router = await mount(detailPath + '&extra=discard');
  expect(byId('cluster-coverage')?.textContent).toBe('2 / 3');
  expect(byId('target-gap')?.querySelector('[data-indicator=unknown]')).toBeTruthy();
  expect(byId('target-gap')?.closest('tr')?.querySelector('[data-testid=target-http]')?.textContent).toBe(t('clusters.emptyValue'));
  await press('clusters-attention');
  expect(links()).toHaveLength(2);
  expect(router.search()).toContain('attention=1');
  expect(links()[1].href).toContain('attention=1');
  links()[1].focus();
  links()[1].click();
  await flush();
  expect(byId('target-history')?.textContent).toContain('200');
  expect(router.search()).toContain('attention=1');
  await pressZeusButton(byId('target-copy'));
  expect(writeText).toHaveBeenCalledWith(window.location.origin + clusterPath(ws, id, state.detail.targets[1].targetId));
  byId('target-copy')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await flush();
  expect(byId('target-copy')).toBeNull();
  expect(document.activeElement).toBe(links()[1]);
  expect(byId('clusters-attention')?.getAttribute('aria-pressed')).toBe('true');
  links()[1].click();
  await flush();
  await router.navigate(-1);
  await flush();
  expect(byId('target-history')).toBeNull();
  expect(state.reads).toHaveLength(1);
});

it('never opens a duplicate workspace scope and separates no membership from a valid empty list', async () => {
  const { mount, state } = fixture();
  state.members = [];
  const router = await mount(CLUSTERS);
  expect(byId('clusters-no-membership')).toBeTruthy();
  state.members = [ws, other];
  await pressZeusButton(byId('clusters-refresh'));
  expect(byId('clusters-choose')).toBeTruthy();
  await router.navigate('/observability/clusters?workspaceId=' + ws + '&workspaceId=' + other);
  await flush();
  expect(byId('clusters-forbidden')).toBeTruthy();
  expect(state.reads).toHaveLength(0);
  await router.navigate('/observability/clusters?workspaceId=' + other);
  await flush();
  expect(byId('clusters-empty')).toBeTruthy();
  expect(state.reads).toEqual([api + other + '/clusters']);
});

it('drops target and filter on workspace switch, aborts late data and restores the previous deep link', async () => {
  const { mount, state } = fixture();
  state.members.push(other);
  const previous = detailPath + '&targetId=' + state.detail.targets[0].targetId + '&attention=1';
  const router = await mount(previous);
  expect(byId('target-copy')).toBeTruthy();
  let release!: () => void;
  let signal: AbortSignal | null | undefined;
  state.beforeRead = async (path, abort) => {
    if (!path.includes(other)) return;
    signal = abort;
    await new Promise<void>(resolve => { release = resolve; });
  };
  await press('clusters-workspace');
  const options = document.querySelectorAll<HTMLElement>('[role=option]');
  expect(options.length).toBe(2);
  options[1].click();
  await flush();
  expect(router.search()).toBe('?workspaceId=' + other);
  expect(byId('clusters-loading')).toBeTruthy();
  expect(byId('target-copy')).toBeNull();
  expect(byId('cluster-detail')).toBeNull();
  expect(byId('cluster-http-alert')).toBeNull();
  await router.navigate(-1);
  await flush();
  expect(signal?.aborted).toBe(true);
  release();
  await flush();
  expect(byId('target-copy')).toBeTruthy();
  expect(byId('target-http')?.textContent).toBe('503');
  expect(byId('clusters-empty')).toBeNull();
});

it('shows missing targets, prior bindings and waiting or disabled checks without a current verdict', async () => {
  const { mount, state } = fixture();
  const { cluster, targets } = state.detail;
  cluster.revision++;
  cluster.state = 'PARTIAL';
  cluster.counts = { healthy: 1, unhealthy: 0, disabled: 1, unknown: 0, noData: 1 };
  Object.assign(targets[0], { state: 'NO_DATA', reason: 'AWAITING_SAMPLE', bindingGeneration: 2 });
  Object.assign(targets[1], { state: 'DISABLED', reason: 'TARGET_DISABLED' });
  const router = await mount(detailPath + '&targetId=' + other + '&targetId=' + targets[0].targetId);
  expect(byId('target-missing')).toBeTruthy();
  expect(byId('target-copy')).toBeNull();
  await router.navigate(clusterPath(ws, id, targets[0].targetId).slice(4));
  await flush();
  expect(byId('target-waiting')).toBeTruthy();
  expect(byId('target-disabled')).toBeTruthy();
  expect(byId('cluster-coverage')?.textContent).toBe('1 / 2');
  expect(byId('target-history')?.querySelector('[data-testid=target-previous]')).toBeTruthy();
  await press('clusters-attention');
  await pressZeusButton(byId('clusters-no-match')!.querySelector('zw-button'));
  expect(links()).toHaveLength(3);
});

it('fails closed on permission revocation and rechecks a changed session grant before access', async () => {
  const { state, session, mount, calls } = fixture();
  state.sessionGrant = false;
  await mount(clusterPath(ws, id, state.detail.targets[0].targetId));
  expect(byId('clusters-forbidden')).toBeTruthy();
  expect(calls).toHaveLength(0);
  state.sessionGrant = true;
  await pressZeusButton(byId('clusters-refresh'));
  expect(byId('target-copy')).toBeTruthy();
  state.granted = false;
  await pressZeusButton(byId('clusters-refresh'));
  expect(byId('clusters-forbidden')).toBeTruthy();
  for (const key of ['target-copy', 'clusters-workspace', 'cluster-coverage', 'cluster-detail', 'cluster-http-alert']) expect(byId(key)).toBeNull();
  expect(document.title).not.toContain(state.detail.cluster.name);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(state.reads).toHaveLength(1);
  state.granted = true;
  await pressZeusButton(byId('clusters-refresh'));
  expect(byId('target-copy')).toBeTruthy();
  state.sessionGrant = false;
  await session.reverify();
  await flush();
  expect(byId('target-copy')).toBeNull();
  expect(byId('clusters-forbidden')).toBeTruthy();
});

it('distinguishes a disabled route from empty, backs off stale reads and rechecks on restore', async () => {
  const { mount, state, me } = fixture();
  state.status = 404;
  await mount();
  expect(byId('clusters-error')?.textContent).toContain(t('clusters.unavailable'));
  expect(byId('clusters-retry')).toBeNull();
  expect(byId('clusters-empty')).toBeNull();
  state.status = 200;
  await pressZeusButton(byId('clusters-refresh'));
  expect(byId('target-http')?.textContent).toBe('503');
  state.status = 503;
  for (const seconds of [10, 20, 40, 60]) {
    await pressZeusButton(byId('clusters-refresh'));
    expect(byId('clusters-retry')?.textContent).toContain(String(seconds));
    expect(byId('target-health')).toBeNull();
    expect(byId('target-http')?.textContent).toBe(t('clusters.emptyValue'));
    expect(byId('cluster-http-alert')?.dataset.state).toBe('unconfirmed');
    expect(byId('clusters-stale')?.textContent).toContain('req-123');
    expect(document.body.textContent).not.toContain('RAW ERROR');
  }
  window.dispatchEvent(new Event('offline'));
  await flush();
  expect(byId('clusters-retry')).toBeNull();
  expect(byId('clusters-stale')?.textContent).toContain(t('clusters.offline'));
  expect(byId('cluster-http-alert')?.dataset.state).toBe('unconfirmed');
  state.status = 200;
  window.dispatchEvent(new Event('online'));
  await flush();
  expect(byId('target-http')?.textContent).toBe('503');
  expect(byId('cluster-http-alert')?.dataset.state).toBe('active');
  visibleChange('hidden');
  await flush();
  expect(byId('cluster-detail')).toBeNull();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(state.reads).toHaveLength(7);
  visibleChange('visible');
  await flush();
  expect(me).toHaveBeenCalledTimes(3);
  expect(state.reads).toHaveLength(8);
  expect(byId('clusters-stale')).toBeNull();
});

it('honors a longer 429 delay through manual refresh and tab restoration', async () => {
  const { state, mount } = fixture();
  state.status = 429;
  await mount();
  const resumeAt = Date.now() + 90_000;
  expect(byId('clusters-retry')?.textContent).toContain('90');
  state.status = 200;
  await pressZeusButton(byId('clusters-refresh'));
  visibleChange('hidden');
  await flush();
  await vi.advanceTimersByTimeAsync(60_000);
  visibleChange('visible');
  await flush();
  expect(byId('clusters-retry')?.textContent).toContain('30');
  // pressZeusButton can advance fake time while the custom element mounts.
  await vi.advanceTimersByTimeAsync(resumeAt - Date.now() - 1);
  expect(state.reads).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(state.reads).toHaveLength(2);
  expect(byId('clusters-retry')).toBeNull();
  expect(byId('target-http')?.textContent).toBe('503');
});

it('bounds one snapshot read to five seconds and rejects a late 401 after recovery', async () => {
  const { state, mount, session } = fixture();
  let release!: () => void;
  state.beforeRead = () => new Promise<void>(resolve => { release = resolve; });
  await mount();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(byId('clusters-error')?.textContent).toContain(t('clusters.timeout'));
  expect(byId('clusters-retry')).toBeTruthy();
  state.beforeRead = async () => {};
  await vi.advanceTimersByTimeAsync(10_000);
  expect(byId('target-http')?.textContent).toBe('503');
  state.status = 401;
  release();
  await flush();
  expect(session.state().user).toBeTruthy();
  expect(byId('target-http')?.textContent).toBe('503');
  await pressZeusButton(byId('clusters-refresh'));
  expect(session.state().user).toBeNull();
  expect(byId('cluster-detail')).toBeNull();
});

it('keeps keyboard position during a poll, then reorders once focus leaves the table', async () => {
  const { state, mount } = fixture();
  await mount();
  const focused = links()[0];
  focused.focus();
  await flush();
  const { targets, cluster } = state.detail;
  targets[0] = { ...targets[0], state: 'DISABLED', reason: 'TARGET_DISABLED' };
  cluster.counts = { healthy: 2, unhealthy: 0, noData: 0, disabled: 1, unknown: 0 };
  cluster.state = 'HEALTHY';
  await vi.advanceTimersByTimeAsync(10_000);
  await flush();
  expect(state.reads).toHaveLength(2);
  expect(links()[0]).toBe(focused);
  expect(document.activeElement).toBe(focused);
  expect(byId('target-disabled')?.closest('tr')).toBe(focused.closest('tr'));
  expect(byId('target-http')?.textContent).toBe(t('clusters.emptyValue'));
  byId('clusters-attention')!.focus();
  await flush();
  expect(links()[2].textContent).toBe(targets[0].name);
});

it('opens a compact native dialog and revokes its copy source on a rejected refresh', async () => {
  const { state, mount } = fixture();
  const removeEventListener = vi.fn();
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener }));
  // jsdom has no native dialog implementation. Exercise registration and
  // teardown only; browser modality and focus trapping need the UI matrix.
  const showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  const previous = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { value: showModal, configurable: true });
  try {
    await mount(clusterPath(ws, id, state.detail.targets[1].targetId));
    expect(showModal).toHaveBeenCalledTimes(1);
    expect(document.querySelector('dialog[open]')?.contains(byId('target-copy'))).toBe(true);
    state.status = 403;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(document.querySelector('dialog')).toBeNull();
    expect(byId('target-copy')).toBeNull();
    expect(removeEventListener).toHaveBeenCalledOnce();
  } finally {
    if (previous) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', previous);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  }
});

it('rejects contradictory payloads and discards an unfinished request on unmount', async () => {
  const { state, mount } = fixture();
  state.detail.cluster.state = 'HEALTHY';
  await mount();
  expect(byId('clusters-error')?.textContent).toContain(t('clusters.failed'));
  expect(byId('cluster-detail')).toBeNull();
  expect(byId('target-health')).toBeNull();
  let signal: AbortSignal | null | undefined;
  state.beforeRead = async (_path, abort) => {
    signal = abort;
    await new Promise<void>(resolve => abort?.addEventListener('abort', () => resolve()));
  };
  await vi.advanceTimersByTimeAsync(10_000);
  dispose();
  dispose = () => {};
  expect(signal?.aborted).toBe(true);
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(state.reads).toHaveLength(2);
  expect(byId('clusters-page')).toBeNull();
});

function preview() {
  const ui = fixture();
  const { detail } = ui.state;
  detail.historyEnabled = true;
  const targetId = detail.targets[0].targetId;
  const sample = detail.targets[0].lastAttempt!;
  const page = (hours = 1) => ({
    workspaceId: ws, clusterId: id, targetId, hours, asOf: detail.asOf,
    from: new Date(Date.parse(detail.asOf) - hours * 3600000).toISOString(),
    items: [{ observation: sample, olderBoundary: null }], nextCursor: null,
  });
  ui.state.history = async url => jsonResponse(page(Number(url.searchParams.get('hours'))));
  return { ...ui, targetId, page, start: () => ui.mount(clusterPath(ws, id, targetId)) };
}

it('negotiates history only on demand and shows a break across pages without polling history', async () => {
  const { start, state, targetId, page } = preview();
  const requests: URL[] = [];
  state.history = async url => {
    requests.push(url);
    const first = page(Number(url.searchParams.get('hours')));
    if (url.searchParams.get('cursor')) return jsonResponse(first);
    return jsonResponse({ ...first, items: [{...first.items[0], olderBoundary: 'GAP'}], nextCursor: 'page-2' });
  };
  await start();
  expect(requests).toHaveLength(0);
  await press('history-open');
  expect(requests[0].pathname).toBe(api + ws + '/clusters/' + id + '/targets/' + targetId + '/history');
  expect(byId('history-boundary')?.textContent).toBe(t('clusters.history.gap'));
  await press('history-older');
  expect(requests[1].searchParams.get('cursor')).toBe('page-2');
  expect(byId('history-boundary')).toBeNull();
  await press('history-hours-6');
  expect(requests[2].searchParams.get('hours')).toBe('6');
  expect(requests[2].searchParams.has('cursor')).toBe(false);
  await vi.advanceTimersByTimeAsync(10_000);
  await flush();
  expect(requests).toHaveLength(3);
  expect(byId('history-list')?.textContent).toContain('503');
  await press('history-back');
  expect(byId('history-list')).toBeNull();
  expect(byId('target-copy')).toBeTruthy();
});

it('clears history after access is lost and discards a late old-window response', async () => {
  const { state, start, page } = preview();
  let finish!: (r: Response) => void;
  state.history = async url => url.searchParams.get('hours') === '1'
    ? new Promise<Response>(resolve => { finish = resolve; })
    : jsonResponse({ ...page(24), items: [] });
  await start();
  await press('history-open');
  await press('history-hours-24');
  finish(jsonResponse(page()));
  await flush();
  expect(byId('history-empty')).toBeTruthy();
  expect(byId('history-list')).toBeNull();
  state.history = async () => jsonResponse(page(6));
  await press('history-hours-6');
  expect(byId('history-list')).toBeTruthy();
  state.members = [];
  await vi.advanceTimersByTimeAsync(10_000);
  await flush();
  expect(byId('history-list')).toBeNull();
  expect(byId('clusters-forbidden')).toBeTruthy();
});

it('rejects a history response for another target and never renders a raw server reason', async () => {
  const { state, start, page } = preview();
  state.history = async () => jsonResponse({ ...page(), targetId: other });
  await start();
  await press('history-open');
  expect(byId('history-error')).toBeTruthy();
  expect(byId('history-list')).toBeNull();
  state.history = async () => jsonResponse({code:'HISTORY_CURSOR_INVALID', message:'PRIVATE_RAW'}, 400);
  await press('history-refresh');
  expect(byId('history-error')?.textContent).toContain(t('clusters.history.expired'));
  expect(document.body.textContent).not.toContain('PRIVATE_RAW');
});
