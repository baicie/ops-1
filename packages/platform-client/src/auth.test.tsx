// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from '@opsweave/platform-client/auth';
import { canOpenApplication, surfaceEntryPath, type AccessInfo } from '@opsweave/platform-client/core/access';

/**
 * Z07 provider flow: the login body establishes the session; when it omits the
 * application grant block, one recheck through `GET /api/v1/auth/me` fills it in
 * without blocking the caller. A body that already declares
 * `applications` (even a denial) does not trigger a second read.
 */

type Auth = ReturnType<typeof useAuth>;
let auth: Auth;
let root: Root;
const USER_A = { id: 'user-a', email: 'a@example.invalid', displayName: 'A', role: 'viewer' as const };
const ACCESS = { allowedSurfaces: ['workspace' as const], capabilities: ['workspace:access'] };
const APPLICATIONS = {
  applications: [{ applicationId: 'opsweave.ops', displayName: 'Ops', surfacePrefix: '/app', permissions: ['incident.read'] }],
  denied: [],
};

function Probe() {
  auth = useAuth();
  return null;
}

function jsonResponse(status: number, body: unknown) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(),
    text: async () => JSON.stringify(body),
  };
}

type Call = { path: string; method: string };

function installFetch(routes: {
  login: () => unknown;
  me: (callIndex: number) =>
    | { status: number; body: unknown }
    | Promise<{ status: number; body: unknown }>;
}) {
  const calls: Call[] = [];
  let meCalls = 0;
  (globalThis as unknown as { fetch: unknown }).fetch = async (path: string, init: RequestInit = {}) => {
    calls.push({ path, method: init.method ?? 'GET' });
    if (path === '/api/v1/auth/login') return jsonResponse(200, routes.login());
    if (path === '/api/v1/auth/me') {
      meCalls += 1;
      const reply = await routes.me(meCalls);
      return jsonResponse(reply.status, reply.body);
    }
    return jsonResponse(404, { code: 'NOT_FOUND', message: 'not found' });
  };
  return { calls, meCalls: () => meCalls };
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.localStorage.clear();
  root = createRoot(document.createElement('div'));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  delete (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

async function renderProvider() {
  await act(async () => {
    root.render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
  });
  await act(async () => { await Promise.resolve(); });
}

describe('Z07 AuthProvider login recheck', () => {
  it('releases login first, then fills missing applications through one single-flight /auth/me', async () => {
    window.localStorage.setItem('opsweave-surface-owner', 'user-previous');
    window.localStorage.setItem('opsweave-surface-path:workspace', '/app/observability/nodes/old');
    let releaseMe!: (value: { status: number; body: unknown }) => void;
    const pendingMe = new Promise<{ status: number; body: unknown }>((resolve) => {
      releaseMe = resolve;
    });
    const { calls, meCalls } = installFetch({
      login: () => ({ user: USER_A, csrfToken: 'csrf-login', access: ACCESS }),
      me: (index) => index === 1
        ? { status: 401, body: { code: 'UNAUTHORIZED', message: 'no session' } }
        : pendingMe,
    });

    await renderProvider();
    expect(auth.loading).toBe(false);
    expect(auth.user).toBeNull();

    let access: AccessInfo | undefined;
    await act(async () => {
      access = await auth.login('a@example.invalid', 'correct horse');
    });

    expect(access).toEqual(ACCESS);
    // Sign-in lands immediately from the login body; the held /auth/me does not gate it.
    expect(auth.user?.id).toBe('user-a');
    expect(auth.applications.source).toBe('missing');
    expect(canOpenApplication(auth.applications)).toBe(false);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/v1/auth/me',
      'POST /api/v1/auth/login',
      'GET /api/v1/auth/me',
    ]);
    expect(meCalls()).toBe(2);

    await act(async () => {
      releaseMe({
        status: 200,
        body: { user: USER_A, csrfToken: 'csrf-me', access: ACCESS, applications: APPLICATIONS },
      });
      await pendingMe;
    });

    expect(auth.applications.source).toBe('declared');
    expect(canOpenApplication(auth.applications)).toBe(true);
    // The new user id on the same browser clears the previous owner's remembered path.
    expect(window.localStorage.getItem('opsweave-surface-owner')).toBe('user-a');
    expect(surfaceEntryPath('workspace')).toBe('/app/home');
  });

  it('does not recheck when the login body already declares applications (even empty)', async () => {
    const DENIED = { applications: [], denied: ['opsweave.ops'] };
    const { calls, meCalls } = installFetch({
      login: () => ({ user: USER_A, csrfToken: 'csrf-login', access: ACCESS, applications: DENIED }),
      me: (index) => index === 1
        ? { status: 401, body: { code: 'UNAUTHORIZED', message: 'no session' } }
        : { status: 200, body: { user: USER_A, csrfToken: 'csrf-me', access: ACCESS, applications: APPLICATIONS } },
    });

    await renderProvider();
    await act(async () => {
      await auth.login('a@example.invalid', 'correct horse');
    });

    expect(meCalls()).toBe(1); // only the mount probe
    expect(calls.filter((call) => call.path === '/api/v1/auth/login')).toHaveLength(1);
    expect(calls.filter((call) => call.path === '/api/v1/auth/me')).toHaveLength(1);
    expect(auth.applications.source).toBe('declared');
    expect(canOpenApplication(auth.applications)).toBe(false);
    expect(auth.applications.denied).toEqual(['opsweave.ops']);
  });
});
