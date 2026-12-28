import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@opsweave/platform-client/core/transport';
import { nextFromSearch } from '../src/pages/login';
import { createSessionController } from '../src/session/session';
import { workspaceDestination } from '../src/shell/destinations';
import { setLocale } from '../src/i18n';
import {
  ADMIN, authorizedBody, deniedBody, fakeHttp, flush, jsonResponse,
  makeFetch, pressZeusButton, renderApp, visibleChange,
} from './support';

const memory = 'opsweave-surface-path:workspace';
const version = '/api/v1/version';
const extensions = '/api/v1/extensions';
const normal = (url: URL) => {
  if (url.pathname === version) return jsonResponse({ version: '1.2.3' });
  if (url.pathname === extensions) return jsonResponse([]);
};

describe('workspace shell and home', () => {
  let app: Awaited<ReturnType<typeof renderApp>> | undefined;
  let api: ReturnType<typeof makeFetch>;
  function backend(handler: Parameters<typeof makeFetch>[0]) {
    api = makeFetch(handler);
    vi.stubGlobal('fetch', api.fetchImpl);
  }
  const find = (id: string) => app!.container.querySelector<HTMLElement>('[data-testid="' + id + '"]');

  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    visibleChange('visible');
    backend(normal);
  });
  afterEach(() => {
    app?.dispose();
    app = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setLocale('en');
    window.localStorage.clear();
  });

  it('keeps sidebar anchors and icons mounted across navigation and locale changes', async () => {
    setLocale('en');
    app = await renderApp({ path: '/app/resources' });
    await flush();
    const anchor = find('nav-observability')!;
    const icon = anchor.querySelector('svg')!;
    expect(anchor.getAttribute('href')).toBe('/app/observability');
    expect(anchor.hasAttribute('aria-current')).toBe(false);
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    anchor.dispatchEvent(click);
    await flush();
    expect(click.defaultPrevented).toBe(true);
    expect(app.router.pathname()).toBe('/observability');
    expect(find('nav-observability')?.isSameNode(anchor)).toBe(true);
    const label = anchor.textContent;
    setLocale('zh-CN');
    await app.router.navigate('/observability/nodes/node-local');
    await flush();
    expect(anchor.getAttribute('aria-current')).toBe('page');
    expect(anchor.textContent).not.toBe(label);
    expect(find('nav-observability')?.querySelector('svg')?.isSameNode(icon)).toBe(true);
    await app.router.navigate('/reports');
    await flush();
    expect(anchor.hasAttribute('aria-current')).toBe(false);
    expect(find('nav-reports')?.getAttribute('aria-current')).toBe('page');
  });

  it('uses only validated workspace callbacks and unique workspace selectors', () => {
    const id = '12345678-0000-4321-9842-000000000001';
    const list = '/observability/clusters';
    const query = '?workspaceId=' + id;
    const detail = list + '/' + id + query + '&targetId=' + id;
    expect(workspaceDestination(list + query)).toBe(list + query);
    expect(workspaceDestination(detail)).toBe(detail);
    for (const invalid of [list + query + '&workspaceId=' + id, list + query + '&targetId=' + id,
      detail + '&other=x', detail + '&targetId=' + id, list + '?workspaceId=bad', detail + '?next=/app/home']) {
      expect(workspaceDestination(invalid)).toBeNull();
    }
    expect(nextFromSearch('?next=%2Fhome&next=%2Freports')).toBeNull();
    for (const page of ['/incidents', '/investigations']) {
      expect(workspaceDestination(page)).toBe(page);
      expect(workspaceDestination(page + '/' + id)).toBe(page + '/' + id);
      for (const suffix of ['?next=outside', '/a/b', '/%2e%2e', '/a?token=secret', '/a#fragment']) {
        expect(workspaceDestination(page + suffix)).toBeNull();
      }
    }
  });

  it.each(['/app', '/app/'])('restores owner memory at %s before writing a new path', async path => {
    localStorage.setItem('opsweave-surface-owner', ADMIN.id);
    localStorage.setItem(memory, '/app/observability?state=attention');
    app = await renderApp({ path });
    await flush();
    expect(app.router.location()).toMatchObject({ pathname: '/observability', search: '?state=attention' });
    expect(localStorage.getItem(memory)).toBe('/app/observability?state=attention');
    expect(api.calls).toEqual([]);
    await app.router.navigate('/unknown');
    await flush();
    expect(find('not-found-page')).not.toBeNull();
    expect(localStorage.getItem(memory)).toBe('/app/observability?state=attention');
  });

  it('requires login even at /403 and never opens the workspace for an anonymous session', async () => {
    const { http } = fakeHttp({ me: async () => { throw new ApiError(401, 'UNAUTHORIZED', 'no'); } });
    app = await renderApp({ path: '/app/403', session: createSessionController({ http }) });
    await flush();
    expect(app.router.pathname()).toBe('/login');
    expect(find('login-form')).not.toBeNull();
    expect(find('access-denied-reason')).toBeNull();
    expect(api.calls).toEqual([]);
  });

  it('recovers after the authenticated 403 gate and does not issue a pre-grant read', async () => {
    const { http, me } = fakeHttp({ me: vi.fn(async () => deniedBody()) });
    app = await renderApp({ path: '/app/403', session: createSessionController({ http }) });
    await flush();
    expect(find('access-denied-reason')).not.toBeNull();
    expect(api.calls).toEqual([]);
    me.mockResolvedValue(authorizedBody());
    await pressZeusButton(find('gate-reverify'));
    await flush();
    expect(find('workspace-home')).not.toBeNull();
    expect(api.calls).toEqual([version, extensions]);
  });

  it('renders only authorized links and truthful states, switches preferences and returns from both planned routes', async () => {
    app = await renderApp({ path: '/app/home' });
    await flush();
    expect(find('workspace-no-admin')).not.toBeNull();
    expect(find('workspace-to-admin')).toBeNull();
    expect(find('business-plugins')?.dataset.state).toBe('empty');
    expect(find('business-platform')?.dataset.state).toBe('ready');
    expect(find('business-platform')?.textContent).toContain('1.2.3');
    expect(find('workspace-home')?.querySelectorAll('[data-source-status=unavailable]')).toHaveLength(2);
    expect(find('workspace-home')?.querySelectorAll('[data-surface-status=shipped]')).toHaveLength(3);
    for (const [id, page] of Object.entries({ awaiting: 'incidents', investigations: 'investigations', evidence: 'investigations' })) {
      expect(find('home-' + id)?.querySelector('a')?.getAttribute('href')).toBe('/app/' + page);
    }
    expect(find('nav-sources')).toBeNull();
    const evidence = find('home-evidence')?.querySelector('a');
    expect(evidence?.getAttribute('href')).toBe('/app/investigations');
    expect(evidence?.textContent).toBe(find('home-investigations')?.querySelector('a')?.textContent);
    expect(find('workspace-home')?.querySelector('[data-capability="sources"] a')?.getAttribute('href')).toBe('/app/sources');
    const heading = find('workspace-home')?.querySelector('h1')?.textContent;
    await pressZeusButton(find('locale-switch'));
    await pressZeusButton(find('theme-switch'));
    await flush();
    expect(find('workspace-home')?.querySelector('h1')?.textContent).not.toEqual(heading);
    expect(localStorage.getItem('opsweave-theme')).toBe(document.documentElement.dataset.theme);
    expect(api.calls).toEqual([version, extensions]);
    for (const id of ['resources', 'reports']) {
      const count = api.calls.length;
      find('nav-' + id)!.click();
      await flush();
      expect(find('surface-not-yet')?.dataset).toMatchObject({ capability: id, surfaceStatus: 'not-shipped' });
      expect(find('nav-' + id)?.getAttribute('aria-current')).toBe('page');
      expect(find('nav-home')?.getAttribute('aria-current')).not.toBe('page');
      expect(api.calls).toHaveLength(count);
      expect(localStorage.getItem(memory)).toBe('/app/' + id);
      find('back-to-workspace')!.click();
      await flush();
      expect(app.router.pathname()).toBe('/home');
      expect(find('workspace-home')).not.toBeNull();
    }
  });

  it('requires both platform surface and platform:access, then uses a native cross-surface href', async () => {
    const granted = { allowedSurfaces: ['admin', 'workspace'], capabilities: ['workspace:access', 'platform:access'] };
    const { http, me } = fakeHttp();
    me.mockResolvedValueOnce(authorizedBody({ access: granted }));
    app = await renderApp({ path: '/app/home', session: createSessionController({ http }) });
    await flush();
    expect(find('workspace-to-admin')?.getAttribute('href')).toBe('/admin/overview');
    me.mockResolvedValue(authorizedBody({ access: { ...granted, capabilities: ['workspace:access'] } }));
    await app.session.reverify(true);
    await flush();
    expect(find('workspace-to-admin')).toBeNull();
    expect(find('workspace-no-admin')).not.toBeNull();
  });

  it('excludes refused pages, never retains links on failed refresh and recovers on retry', async () => {
    const pluginId = 'fixture.workspace';
    const versionString = '1.0.0';
    const page = { kind: 'route.page.v2', surface: 'workspace', path: '/app/ext/' + pluginId + '/one', id: 'one' };
    const item = {
      pluginId, publisher: 'fixture', version: versionString, activationRevision: 1,
      assetBase: '/assets/fixture/' + pluginId + '/' + versionString, remoteEntry: 'frontend/remoteEntry.zeus-v1.js',
      contributions: [page, { ...page, id: 'refused', path: page.path + '/hidden' }],
      rejections: [{ pluginId, contributionId: 'refused', code: 'INVALID', kind: page.kind, detail: '' }],
    };
    let attempt = 0;
    backend(url => {
      if (url.pathname !== extensions) return normal(url);
      if (++attempt === 2) throw new TypeError('offline');
      return jsonResponse([attempt === 1 ? item : { ...item, contributions: [page], rejections: [] }]);
    });
    app = await renderApp({ path: '/app/home' });
    await flush();
    const card = find('business-plugins')!;
    expect(card.dataset.state).toBe('partial');
    expect(card.querySelectorAll('a')).toHaveLength(1);
    expect(card.querySelector('a')?.getAttribute('href')).toBe(page.path);
    expect(card.textContent).not.toContain('refused');
    await pressZeusButton(find('business-plugins-retry'));
    await flush();
    expect(card.dataset.state).toBe('unavailable');
    expect(card.querySelector('a')).toBeNull();
    await pressZeusButton(find('business-plugins-retry'));
    await flush();
    expect(card.dataset.state).toBe('ready');
    expect(card.querySelector('a')?.getAttribute('href')).toBe(page.path);
    expect(api.calls).toEqual([version, extensions, extensions, extensions]);
  });

  it('separates unavailable extensions, forbidden, missing, stale and successful retry', async () => {
    let attempt = 0;
    backend(url => {
      if (url.pathname === extensions) return !attempt ? jsonResponse({}, 403) : jsonResponse([{ name: 'hidden-entry' }]);
      if (url.pathname === version && !attempt) return jsonResponse({}, 404);
      if (attempt === 2) throw new TypeError('hidden-detail');
      return normal(url);
    });
    app = await renderApp({ path: '/app/home' });
    await flush();
    expect(find('business-platform')?.dataset.state).toBe('notFound');
    expect(find('business-plugins')?.dataset.state).toBe('forbidden');
    attempt++;
    await pressZeusButton(find('business-platform-retry'));
    await pressZeusButton(find('business-plugins-retry'));
    await flush();
    expect(find('business-platform')?.dataset.state).toBe('ready');
    expect(find('business-plugins')?.dataset.state).toBe('unavailable');
    attempt++;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(find('business-platform')?.dataset.state).toBe('stale');
    expect(find('business-platform')?.textContent).toContain('1.2.3');
    expect(app.container.textContent).not.toMatch(/hidden-entry|hidden-detail/);
    attempt++;
    await pressZeusButton(find('business-platform-retry'));
    await flush();
    expect(find('business-platform')?.dataset.state).toBe('ready');
  });

  it('pauses on hide and cleans up a timed-out or revoked read, including late success', async () => {
    const signals: AbortSignal[] = [];
    let release!: (response: Response) => void;
    backend((url, init) => {
      if (url.pathname !== version) return normal(url);
      const signal = init!.signal!;
      signals.push(signal);
      return new Promise<Response>((resolve, reject) => {
        if (signals.length === 1) signal.addEventListener('abort', () => reject(new DOMException('Abort', 'AbortError')));
        release = resolve;
      });
    });
    const { http, me } = fakeHttp();
    app = await renderApp({ path: '/app/home', session: createSessionController({ http }) });
    await flush();
    expect(find('business-platform')?.dataset.state).toBe('loading');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(find('business-platform')?.dataset.state).toBe('unavailable');
    visibleChange('hidden');
    await vi.advanceTimersByTimeAsync(90_000);
    expect(signals).toHaveLength(1);
    visibleChange('visible');
    await flush();
    expect(signals).toHaveLength(2);
    me.mockResolvedValue(deniedBody());
    await app.session.reverify(true);
    await flush();
    expect(signals[1].aborted).toBe(true);
    release(jsonResponse({ version: 'late-secret' }));
    await flush();
    expect(find('workspace-home')).toBeNull();
    expect(find('access-denied-reason')).not.toBeNull();
    expect(app.container.textContent).not.toContain('late-secret');
  });

  it('discards stale reads when a recheck reveals a new owner with identical grants', async () => {
    let finish!: (response: Response) => void;
    backend(url => url.pathname === version ? new Promise(resolve => { finish = resolve; }) : normal(url));
    const { http, me } = fakeHttp();
    app = await renderApp({ path: '/app/home', session: createSessionController({ http }) });
    await flush();
    const old = finish;
    const epoch = app.session.state().sessionEpoch;
    me.mockResolvedValue(authorizedBody({ user: { ...ADMIN, id: 'user-2', displayName: 'Other' } }));
    await app.session.reverify(true);
    await flush();
    expect(app.session.state().sessionEpoch).toBeGreaterThan(epoch);
    expect(finish).not.toBe(old);
    finish(jsonResponse({ version: 'new-data' }));
    await flush();
    old(jsonResponse({}, 401));
    await flush();
    expect(find('business-platform')?.textContent).toContain('new-data');
    expect(app.session.state().user?.id).toBe('user-2');
  });

  it('purges the home after a current 401', async () => {
    backend(url => url.pathname === version ? jsonResponse({}, 401) : normal(url));
    app = await renderApp({ path: '/app/home' });
    await flush();
    expect(app.router.pathname()).toBe('/login');
    expect(find('workspace-home')).toBeNull();
    expect(app.session.state().user).toBeNull();
  });
});
