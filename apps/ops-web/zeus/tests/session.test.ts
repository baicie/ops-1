import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@opsweave/platform-client/core/transport';
import {
  createSessionController,
  gateReason,
} from '../src/session/session';
import { ADMIN, authorizedBody, deniedBody, fakeHttp } from './support';

function authorizedWith(over: Record<string, unknown>) {
  return authorizedBody(over);
}

describe('session controller (Z11 / host contract H2)', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('probes /auth/me exactly once at startup even when bootstrap runs twice', async () => {
    const { http, me, login, logout } = fakeHttp();
    const session = createSessionController({ http });
    expect(session.state().phase).toBe('loading');
    await session.bootstrap();
    await session.bootstrap();
    expect(me).toHaveBeenCalledTimes(1);
    expect(login).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
    expect(session.state()).toMatchObject({
      phase: 'authenticated',
      user: { id: 'user-1' },
      sessionEpoch: 0,
      grantEpoch: 1,
    });
    expect(session.canOpenOps()).toBe(true);
    expect(session.hasOpsPermission('observability.read')).toBe(true);
    expect(session.hasOpsPermission('incidents.write')).toBe(false);
  });

  it('treats a 401 probe as signed out and a network failure as unknown (not revoked)', async () => {
    const unauthorized = fakeHttp({ me: vi.fn(async () => { throw new ApiError(401, 'UNAUTHORIZED', 'no'); }) });
    const signedOut = createSessionController({ http: unauthorized.http });
    await signedOut.bootstrap();
    expect(signedOut.state().phase).toBe('anonymous');
    expect(signedOut.state().reverifyFailed).toBe(false);

    const down = fakeHttp({ me: vi.fn(async () => { throw new ApiError(503, 'UNAVAILABLE', 'down'); }) });
    const unknown = createSessionController({ http: down.http });
    await unknown.bootstrap();
    expect(unknown.state()).toMatchObject({ phase: 'anonymous', probeFailed: true });
  });

  it('login commits the body as the new session, increments the epoch first and needs no second read', async () => {
    const { http, me, login } = fakeHttp({
      me: vi.fn(async () => authorizedBody()),
      login: vi.fn(async () => authorizedBody({ csrfToken: 'csrf-login' })),
    });
    const session = createSessionController({ http });
    // unauthenticated start: the probe answers 401
    const before = session.state().sessionEpoch;
    const result = await session.login('admin@opsweave.local', 'OpsWeave!2026', '/observability/nodes/node-42');
    expect(login).toHaveBeenCalledTimes(1);
    expect(login).toHaveBeenCalledWith('admin@opsweave.local', 'OpsWeave!2026');
    expect(me).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: true, target: '/observability/nodes/node-42', denied: false });
    expect(session.state().phase).toBe('authenticated');
    expect(session.state().sessionEpoch).toBe(before + 1);
    expect(session.state().user?.id).toBe('user-1');
  });

  it('single-flights ONE /auth/me recheck when the login body omits applications, and closes data entry when the recheck is still missing', async () => {
    const pending: Array<(body: ReturnType<typeof authorizedBody>) => void> = [];
    const me = vi.fn(() => new Promise<ReturnType<typeof authorizedBody>>((resolve) => { pending.push(resolve); }));
    const http = fakeHttp({ me }).http;
    http.login = vi.fn(async () => authorizedBody({ applications: undefined }));
    const session = createSessionController({ http });

    const loginPromise = session.login('admin@opsweave.local', 'pw');
    // let the login settle and the recheck start
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(me).toHaveBeenCalledTimes(1);
    pending[0](authorizedBody());
    const result = await loginPromise;
    expect(result).toEqual({ ok: true, target: '/home', denied: false });
    expect(session.canOpenOps()).toBe(true);
    expect(session.state().applications.source).toBe('declared');
  });

  it('recheck failure leaves the applications missing and sends the login to the gate page', async () => {
    const { http } = fakeHttp({
      me: vi.fn(async () => { throw new ApiError(503, 'UNAVAILABLE', 'down'); }),
      login: vi.fn(async () => authorizedBody({ applications: undefined })),
    });
    const session = createSessionController({ http });
    const result = await session.login('admin@opsweave.local', 'pw');
    expect(result).toEqual({ ok: true, target: '/403', denied: true });
    expect(session.state().phase).toBe('authenticated');
    expect(session.state().applications.source).toBe('missing');
    expect(session.canOpenOps()).toBe(false);
    expect(gateReason(session.state().applications)).toBe('missing');
  });

  it('treats explicit denial[] as a denial and needs workspace + capability + grant for entry', async () => {
    const denied = createSessionController({ http: fakeHttp({ login: vi.fn(async () => deniedBody()) }).http });
    const deniedResult = await denied.login('a', 'b');
    expect(deniedResult).toEqual({ ok: true, target: '/403', denied: true });
    expect(gateReason(denied.state().applications)).toBe('denied');

    const noCapability = authorizedWith({ access: { allowedSurfaces: ['workspace'], capabilities: ['other:cap'] } });
    const noCap = createSessionController({ http: fakeHttp({ login: vi.fn(async () => noCapability) }).http });
    expect((await noCap.login('a', 'b')).target).toBe('/403');

    const noSurface = authorizedWith({ access: { allowedSurfaces: ['admin'], capabilities: ['workspace:access'] } });
    const noSurfaceSession = createSessionController({ http: fakeHttp({ login: vi.fn(async () => noSurface) }).http });
    expect((await noSurfaceSession.login('a', 'b')).target).toBe('/403');
  });

  it('reports a failed login without changing the session intent', async () => {
    const http = fakeHttp({ login: vi.fn(async () => { throw new ApiError(401, 'INVALID_CREDENTIALS', 'nope'); }) }).http;
    const session = createSessionController({ http });
    const result = await session.login('admin@opsweave.local', 'wrong');
    expect(result.ok).toBe(false);
    expect(session.state()).toMatchObject({ phase: 'loading', loginFailed: true, loginPending: false, sessionEpoch: 0 });
    expect(session.canOpenOps()).toBe(false);
  });

  it('only navigates to a whitelisted return address; anything else falls back to the workspace home', async () => {
    const http = fakeHttp().http;
    const session = createSessionController({ http });
    expect(session.returnTarget('/observability/nodes/n-1?window=6')).toBe('/observability/nodes/n-1?window=6');
    expect(session.returnTarget('https://evil.example/app/')).toBe('/home');
    expect(session.returnTarget('//evil.example/app/')).toBe('/home');
    expect(session.returnTarget('/../../admin')).toBe('/home');
    expect(session.returnTarget('/%2e%2e/%2e%2e/admin')).toBe('/home');
    for (const unsafe of ['/login', '/403', '/', '/home?token=secret', '/unknown', '/reports#fragment',
      '/observability?state=stale&state=attention', '/observability/nodes/%252e%252e']) {
      expect(session.returnTarget(unsafe)).toBe('/home');
    }
    expect(session.returnTarget('/observability?state=attention')).toBe('/observability?state=attention');
    expect(session.returnTarget('/reports')).toBe('/reports');
    expect(session.returnTarget(null)).toBe('/home');

    window.localStorage.setItem('opsweave-surface-path:workspace', '/app/observability/nodes/n-9');
    expect(session.returnTarget(null)).toBe('/observability/nodes/n-9');
    window.localStorage.setItem('opsweave-surface-path:workspace', '//evil.example/x');
    expect(session.returnTarget(null)).toBe('/home');
  });

  it('logout closes local access first, sends the captured CSRF token, clears page memory, and reports an unconfirmed server session', async () => {
    let resolveLogout!: () => void;
    const logout = vi.fn(() => new Promise<void>((resolve, reject) => { resolveLogout = resolve; void reject; }));
    const http = fakeHttp({ logout }).http;
    const session = createSessionController({ http });
    await session.login('a', 'b');
    window.localStorage.setItem('opsweave-surface-path:workspace', '/app/observability');
    window.localStorage.setItem('opsweave-surface', 'workspace');
    const epochBefore = session.state().sessionEpoch;

    const pending = session.logout();
    expect(session.state().phase).toBe('anonymous');
    expect(session.state().sessionEpoch).toBe(epochBefore + 1);
    expect(session.canOpenOps()).toBe(false);
    expect(window.localStorage.getItem('opsweave-surface-path:workspace')).toBeNull();
    expect(window.localStorage.getItem('opsweave-surface')).toBeNull();
    expect(logout).toHaveBeenCalledWith('csrf-1');

    resolveLogout();
    await pending;
    expect(session.state().logoutUnconfirmed).toBe(false);

    const failing = createSessionController({
      http: fakeHttp({ logout: vi.fn(async () => { throw new ApiError(503, 'UNAVAILABLE', 'down'); }) }).http,
    });
    await failing.login('a', 'b');
    await failing.logout();
    expect(failing.state()).toMatchObject({ phase: 'anonymous', logoutUnconfirmed: true });
  });

  it('a current 401 ends the session; a 401 stamped with an older session ticket is ignored', async () => {
    const session = createSessionController({ http: fakeHttp().http });
    await session.login('a', 'b');
    const current = session.state().sessionEpoch;
    session.onUnauthorized({ sessionEpoch: current - 1 });
    expect(session.state().phase).toBe('authenticated');
    session.onUnauthorized({ sessionEpoch: current });
    expect(session.state()).toMatchObject({ phase: 'anonymous', user: null });
    expect(session.state().sessionEpoch).toBe(current + 1);
  });

  it('clears the previous owner page memory when a different account signs in', async () => {
    window.localStorage.setItem('opsweave-surface', 'workspace');
    window.localStorage.setItem('opsweave-surface-path:workspace', '/app/observability');
    window.localStorage.setItem('opsweave-surface-owner', 'someone-else');
    const session = createSessionController({ http: fakeHttp().http });
    await session.login('a', 'b');
    expect(window.localStorage.getItem('opsweave-surface-path:workspace')).toBeNull();
    expect(window.localStorage.getItem('opsweave-surface')).toBeNull();
    expect(window.localStorage.getItem('opsweave-surface-owner')).toBe('user-1');
  });

  it('tolerates disabled storage for login and logout', async () => {
    const throwing = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const setThrowing = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    const removeThrowing = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('blocked'); });
    const session = createSessionController({ http: fakeHttp().http });
    await expect(session.login('a', 'b')).resolves.toEqual({ ok: true, target: '/home', denied: false });
    await expect(session.logout()).resolves.toBeUndefined();
    expect(session.state().phase).toBe('anonymous');
    throwing.mockRestore();
    setThrowing.mockRestore();
    removeThrowing.mockRestore();
  });

  it('re-verifies: forced calls are single-flight, the idle gate is one call per 60s, a 401 signs out, a network failure keeps the view', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T10:00:00.000Z'));
    const pending: Array<() => void> = [];
    const me = vi.fn(() => new Promise<ReturnType<typeof authorizedBody>>((resolve) => {
      pending.push(() => resolve(authorizedBody()));
    }));
    const http = fakeHttp({ me }).http;
    http.login = vi.fn(async () => authorizedBody());
    const session = createSessionController({ http, now: () => Date.now() });
    await session.login('a', 'b');
    me.mockClear();

    const forced = session.reverify(true);
    const forcedAgain = session.reverify(true);
    expect(me).toHaveBeenCalledTimes(1);
    expect(forcedAgain).toBe(forced);
    pending.shift()!();
    await forced;

    await session.reverify(false); // within the 60s window: no call
    expect(me).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    const idle = session.reverify(false);
    expect(me).toHaveBeenCalledTimes(2);
    pending.shift()!();
    await idle;

    // a failed re-verify keeps the authenticated view and flags the notice
    me.mockImplementationOnce(async () => { throw new ApiError(503, 'UNAVAILABLE', 'down'); });
    await session.reverify(true);
    expect(session.state().phase).toBe('authenticated');
    expect(session.state().reverifyFailed).toBe(true);

    // a 401 on re-verify ends the session
    me.mockImplementationOnce(async () => { throw new ApiError(401, 'UNAUTHORIZED', 'no'); });
    await session.reverify(true);
    expect(session.state().phase).toBe('anonymous');
  });

  it('re-verification applies a permission change and bumps grantEpoch, closing Ops entry when the grant is gone', async () => {
    const me = vi.fn(async () => authorizedBody());
    const http = fakeHttp({ me }).http;
    http.login = vi.fn(async () => authorizedBody());
    const session = createSessionController({ http });
    await session.login('a', 'b');
    const grantBefore = session.state().grantEpoch;
    expect(session.canOpenOps()).toBe(true);

    me.mockImplementation(async () => deniedBody());
    await session.reverify(true);
    expect(session.state().grantEpoch).toBe(grantBefore + 1);
    expect(session.canOpenOps()).toBe(false);
    expect(gateReason(session.state().applications)).toBe('denied');
  });

  it('exposes the scope ticket tuple', async () => {
    const session = createSessionController({ http: fakeHttp().http });
    await session.login('a', 'b');
    const ticket = session.ticket();
    expect(ticket).toEqual({ sessionEpoch: session.state().sessionEpoch, grantEpoch: session.state().grantEpoch });
    expect(ticket.sessionEpoch).toBe(1);
    expect(ADMIN.id).toBe('user-1');
  });
});
