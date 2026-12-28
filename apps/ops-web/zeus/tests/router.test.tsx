import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import { ApiError } from '@opsweave/platform-client/core/transport';
import { WorkspaceRoot } from '../src/app';
import { RouteErrorPage } from '../src/pages/gate';
import { Shell } from '../src/shell/shell';
import { appBasename, routes } from '../src/router';
import { createSessionController } from '../src/session/session';
import type { SessionController } from '../src/session/session';
import { createObservabilitySource } from '../src/resources/observability';
import type { ObservabilitySource } from '../src/resources/observability';
import {
  ADMIN,
  auditEvent,
  authorizedBody,
  deniedBody,
  fakeHttp,
  fleetNode,
  fleetResponse,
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

function opsBackend() {
  return makeFetch(async (url) => {
    if (url.pathname === '/api/v1/apps/opsweave.ops/observability/fleet') {
      return jsonResponse(fleetResponse([fleetNode({ id: 'node-1', name: 'ow-node-a' })]));
    }
    if (url.pathname.endsWith('/observability/nodes/node-1')) return jsonResponse(fleetNode({ id: 'node-1', name: 'ow-node-a' }));
    if (url.pathname.endsWith('/observability/nodes/node-1/instances')) return jsonResponse([instance()]);
    if (url.pathname.endsWith('/observability/nodes/node-1/history')) return jsonResponse([historySample()]);
    if (url.pathname === '/api/v1/audit') return jsonResponse([auditEvent()]);
    return jsonResponse({ code: 'NOT_FOUND' }, 404);
  });
}

function mountWithRouter(path: string, session: SessionController, source: ObservabilitySource) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const router = createRouter({
    routes,
    basename: '/app',
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const navigate = vi.spyOn(router, 'navigate');
  const disposeRender = render(() => <WorkspaceRoot router={router} session={session} source={source} />, container);
  return {
    container,
    router,
    navigate,
    dispose: () => {
      disposeRender();
      router.dispose();
      container.remove();
    },
  };
}

describe('candidate session, login and router (Z11)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    window.localStorage.clear();
    visibleChange('visible');
    vi.stubGlobal('fetch', makeFetch(url => {
      if (url.pathname === '/api/v1/version') return jsonResponse({ version: '1.0' });
      if (url.pathname === '/api/v1/extensions') return jsonResponse([]);
    }).fetchImpl);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  it('derives /app from the trailing-slash base URL exactly once', () => {
    expect(appBasename('/app/')).toBe('/app');
    expect(appBasename('/app')).toBe('/app');
  });

  it('sends an unauthenticated deep link to /login?next=... without issuing any Ops request', async () => {
    const { http } = fakeHttp({ me: vi.fn(async () => { throw new ApiError(401, 'UNAUTHORIZED', 'no'); }) });
    const session = createSessionController({ http });
    const ops = opsBackend();
    const source = createObservabilitySource({ fetchImpl: ops.fetchImpl });
    const app = await renderApp({ path: '/app/observability/nodes/node-42', session, source });
    await flush(4);

    expect(app.router.location().pathname).toBe('/login');
    expect(app.router.location().search).toBe('?next=%2Fobservability%2Fnodes%2Fnode-42');
    expect(app.container.querySelector('[data-testid=login-page]')).not.toBeNull();
    expect(ops.calls.length).toBe(0);
    expect(app.container.querySelector('[data-testid=observability-entity]')).toBeNull();
    app.dispose();
  });

  it('submitting the login form twice issues ONE login request and ONE final navigation to the validated next path', async () => {
    let releaseLogin!: (body: ReturnType<typeof authorizedBody>) => void;
    const login = vi.fn(() => new Promise<ReturnType<typeof authorizedBody>>((resolve) => { releaseLogin = resolve; }));
    const { http } = fakeHttp({ me: vi.fn(async () => { throw new ApiError(401, 'UNAUTHORIZED', 'no'); }) });
    http.login = login;
    const session = createSessionController({ http });
    await session.bootstrap();
    const ops = opsBackend();
    const source = createObservabilitySource({ fetchImpl: ops.fetchImpl });
    const app = mountWithRouter('/app/login?next=%2Fobservability%2Fnodes%2Fnode-42', session, source);
    await flush();

    const email = app.container.querySelector('input[type=email]') as HTMLInputElement;
    const password = app.container.querySelector('input[type=password]') as HTMLInputElement;
    email.value = 'admin@opsweave.local';
    email.dispatchEvent(new Event('input', { bubbles: true }));
    password.value = 'OpsWeave!2026';
    password.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();

    const form = app.container.querySelector('[data-testid=login-form]') as HTMLFormElement;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(login).toHaveBeenCalledTimes(1);
    expect(login).toHaveBeenCalledWith('admin@opsweave.local', 'OpsWeave!2026');
    expect(app.navigate).not.toHaveBeenCalled();

    releaseLogin(authorizedBody());
    await flush(5);
    expect(app.navigate).toHaveBeenCalledTimes(1);
    expect(app.router.location().pathname).toBe('/observability/nodes/node-42');
    // the node page loaded through the real route, and its deep link is under /app only once
    expect(app.container.querySelector('[data-testid=observability-entity]')).not.toBeNull();
    expect(app.container.querySelector('[data-testid=back-to-observability]')?.getAttribute('href')).toBe('/app/observability');
    app.dispose();
  });

  it('shows the login error and stays on the page when credentials are refused', async () => {
    const login = vi.fn(async () => { throw new ApiError(401, 'INVALID_CREDENTIALS', 'nope'); });
    const { http } = fakeHttp({ me: vi.fn(async () => { throw new ApiError(401, 'UNAUTHORIZED', 'no'); }) });
    http.login = login;
    const session = createSessionController({ http });
    await session.bootstrap();
    const source = createObservabilitySource({ fetchImpl: opsBackend().fetchImpl });
    const app = mountWithRouter('/app/login', session, source);
    await flush();
    (app.container.querySelector('[data-testid=login-form]') as HTMLFormElement)
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flush(4);
    expect(login).toHaveBeenCalledTimes(1);
    expect(app.container.querySelector('[data-testid=login-error]')).not.toBeNull();
    expect(app.router.location().pathname).toBe('/login');
    expect(app.navigate).not.toHaveBeenCalled();
    app.dispose();
  });

  it('a signed-in visitor on /login is sent once to the validated return address; an external next falls back to home', async () => {
    const { http } = fakeHttp();
    const session = createSessionController({ http });
    await session.bootstrap();
    const source = createObservabilitySource({ fetchImpl: opsBackend().fetchImpl });
    const app = mountWithRouter('/app/login?next=https%3A%2F%2Fevil.example%2Fapp%2Fobservability', session, source);
    await flush(4);
    expect(app.navigate).toHaveBeenCalledTimes(1);
    expect(app.router.location().pathname).toBe('/home');
    expect(app.container.querySelector('[data-testid=workspace-home]')).not.toBeNull();
    app.dispose();
  });

  it('renders an unknown /app path as the not-found page inside the shell and redirects / to home', async () => {
    const { http } = fakeHttp();
    const session = createSessionController({ http });
    await session.bootstrap();
    const source = createObservabilitySource({ fetchImpl: opsBackend().fetchImpl });
    const notFound = await renderApp({ path: '/app/does-not-exist', session, source, noBootstrap: true });
    await flush();
    expect(notFound.container.querySelector('[data-testid=not-found-page]')).not.toBeNull();
    expect(notFound.container.querySelector('[data-testid=zeus-shell]')).not.toBeNull();
    notFound.dispose();

    const root = await renderApp({ path: '/app/', session, source, noBootstrap: true });
    await vi.waitFor(() => expect(root.router.pathname()).toBe('/home'));
    await vi.waitFor(() => expect(root.container.querySelector('[data-testid=workspace-home]')).not.toBeNull());
    root.dispose();
  });

  it('gates Ops data when the server denies the application, issues no Ops read, and enters after re-verify', async () => {
    const me = vi.fn(async () => deniedBody());
    const { http } = fakeHttp({ me });
    const session = createSessionController({ http });
    await session.bootstrap();
    expect(session.state().phase).toBe('authenticated');
    const ops = opsBackend();
    const source = createObservabilitySource({ fetchImpl: ops.fetchImpl });
    const app = await renderApp({ path: '/app/observability', session, source, noBootstrap: true });
    await flush();

    expect(app.container.querySelector('[data-testid=access-denied-page]')).not.toBeNull();
    expect(app.container.querySelector('[data-testid=observability-page]')).toBeNull();
    expect(app.container.querySelector('[data-testid=access-denied-reason]')?.textContent).toContain('明确拒绝');
    expect(ops.calls.length).toBe(0);

    // the grant arrives; re-verify opens the data entry without a re-login
    me.mockImplementation(async () => authorizedBody());
    await pressZeusButton(app.container.querySelector('[data-testid=gate-reverify]'));
    await flush(6);
    expect(app.container.querySelector('[data-testid=observability-page]')).not.toBeNull();
    expect(ops.calls.length).toBeGreaterThan(0);
    app.dispose();
  });

  it('keeps Ops data closed with a re-verify option when the application declaration is missing', async () => {
    const me = vi.fn(async () => authorizedBody({ applications: undefined }));
    const { http } = fakeHttp({ me });
    const session = createSessionController({ http });
    await session.bootstrap();
    const ops = opsBackend();
    const source = createObservabilitySource({ fetchImpl: ops.fetchImpl });
    const app = await renderApp({ path: '/app/observability', session, source, noBootstrap: true });
    await flush();
    expect(app.container.querySelector('[data-testid=access-denied-page]')).not.toBeNull();
    expect(app.container.querySelector('[data-testid=access-denied-reason]')?.textContent).toContain('应用授权声明');
    expect(ops.calls.length).toBe(0);
    app.dispose();
  });

  it('logout posts with the current CSRF token, clears page memory, and a later deep link cannot restore data', async () => {
    const { http, logout } = fakeHttp();
    const session = createSessionController({ http });
    await session.bootstrap();
    const ops = opsBackend();
    const source = createObservabilitySource({ fetchImpl: ops.fetchImpl });
    const app = await renderApp({ path: '/app/observability', session, source, noBootstrap: true });
    await flush();
    expect(app.container.querySelector('[data-testid=observability-page]')).not.toBeNull();
    window.localStorage.setItem('opsweave-surface-path:workspace', '/app/observability');
    window.localStorage.setItem('opsweave-surface', 'workspace');

    await pressZeusButton(app.container.querySelector('[data-testid=sign-out]'));
    await flush(4);
    expect(logout).toHaveBeenCalledTimes(1);
    expect(logout).toHaveBeenCalledWith('csrf-1');
    expect(session.state().phase).toBe('anonymous');
    expect(app.router.location().pathname).toBe('/login');
    expect(window.localStorage.getItem('opsweave-surface-path:workspace')).toBeNull();
    expect(app.container.querySelector('[data-testid=observability-page]')).toBeNull();

    // browser back into the app: the guard sends the anonymous visitor to /login again, with no data read
    const callsBefore = ops.calls.length;
    await app.router.navigate('/observability');
    await flush(4);
    expect(app.router.location().pathname).toBe('/login');
    expect(app.container.querySelector('[data-testid=observability-page]')).toBeNull();
    expect(ops.calls.length).toBe(callsBefore);
    app.dispose();
  });

  it('reports an unconfirmed server logout on the login page and never reopens the old page', async () => {
    const { http } = fakeHttp({ logout: vi.fn(async () => { throw new ApiError(503, 'UNAVAILABLE', 'down'); }) });
    const session = createSessionController({ http });
    await session.bootstrap();
    const app = await renderApp({
      path: '/app/observability',
      session,
      source: createObservabilitySource({ fetchImpl: opsBackend().fetchImpl }),
      noBootstrap: true,
    });
    await flush();
    await pressZeusButton(app.container.querySelector('[data-testid=sign-out]'));
    await flush(4);
    expect(app.router.location().pathname).toBe('/login');
    expect(app.container.querySelector('[data-testid=login-logout-unconfirmed]')).not.toBeNull();
    expect(app.container.querySelector('[data-testid=observability-page]')).toBeNull();
    app.dispose();
  });

  it('switching account: after logout the next login commits a new user and new session epoch', async () => {
    const login = vi.fn(async (email: string) => {
      if (email === 'second@opsweave.local') {
        return authorizedBody({ user: { ...ADMIN, id: 'user-2', email: 'second@opsweave.local' } as typeof ADMIN });
      }
      return authorizedBody();
    });
    const { http } = fakeHttp({ me: vi.fn(async () => { throw new ApiError(401, 'UNAUTHORIZED', 'no'); }) });
    http.login = login;
    const session = createSessionController({ http });
    await session.bootstrap();
    const app = mountWithRouter('/app/login', session, createObservabilitySource({ fetchImpl: opsBackend().fetchImpl }));
    await flush();

    const form = () => app.container.querySelector('[data-testid=login-form]') as HTMLFormElement;
    const type = (selector: string, value: string) => {
      const input = app.container.querySelector(selector) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    type('input[type=email]', 'first@opsweave.local');
    type('input[type=password]', 'pw');
    await flush();
    form().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flush(5);
    const epochAfterFirst = session.state().sessionEpoch;
    expect(session.state().user?.id).toBe('user-1');
    expect(app.router.location().pathname).toBe('/home');

    await pressZeusButton(app.container.querySelector('[data-testid=sign-out]'));
    await flush(4);
    type('input[type=email]', 'second@opsweave.local');
    type('input[type=password]', 'pw');
    await flush();
    form().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flush(5);
    expect(login).toHaveBeenCalledTimes(2);
    expect(session.state().user?.id).toBe('user-2');
    expect(session.state().sessionEpoch).toBeGreaterThan(epochAfterFirst);
    expect(window.localStorage.getItem('opsweave-surface-owner')).toBe('user-2');
    app.dispose();
  });

  it('renders the route error boundary for a failed loader and the mount boundary for a synchronous render failure', async () => {
    const { http } = fakeHttp();
    const session = createSessionController({ http });
    await session.bootstrap();
    const source = createObservabilitySource({ fetchImpl: opsBackend().fetchImpl });

    const failing = [
      {
        errorElement: RouteErrorPage,
        children: [
          { element: Shell, children: [{ path: 'explodes', loader: () => { throw new Error('loader-boom'); } }] },
        ],
      },
    ];
    const container1 = document.createElement('div');
    document.body.appendChild(container1);
    const router1 = createRouter({
      routes: failing,
      basename: '/app',
      history: createMemoryHistory({ initialEntries: ['/app/explodes'] }),
    });
    const dispose1 = render(() => <WorkspaceRoot router={router1} session={session} source={source} />, container1);
    await vi.waitFor(() => expect(container1.querySelector('[data-testid=route-error-page]')).not.toBeNull());
    expect(container1.textContent).not.toContain('loader-boom');
    dispose1();
    router1.dispose();
    container1.remove();

    const throwing = [
      {
        children: [
          { element: Shell, children: [{ path: 'boom', element: () => { throw new Error('zeus-boom'); } }] },
        ],
      },
    ];
    const container2 = document.createElement('div');
    document.body.appendChild(container2);
    const router2 = createRouter({
      routes: throwing,
      basename: '/app',
      history: createMemoryHistory({ initialEntries: ['/app/boom'] }),
    });
    const dispose2 = render(() => <WorkspaceRoot router={router2} session={session} source={source} />, container2);
    await vi.waitFor(() => expect(container2.querySelector('[data-testid=mount-error-page]')).not.toBeNull());
    expect(container2.textContent).not.toContain('zeus-boom');
    const retry = container2.querySelector('[data-testid=mount-error-reset]') as HTMLElement & { componentOnReady(): Promise<unknown> };
    await retry.componentOnReady();
    expect(retry.querySelector('button')?.getAttribute('aria-label')).toBe('重试');
    dispose2();
    router2.dispose();
    container2.remove();
  });
});
