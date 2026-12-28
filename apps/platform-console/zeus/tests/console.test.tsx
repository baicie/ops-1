import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import { rememberedAdminPath } from '../src/chrome';
import { ConsoleRoot, routes } from '../src/router';
import { adminPath, createSession, entryTarget } from '../src/session';
import { verdict } from '../src/overview';

const ME = '/api/v1/auth/me';
const LOGIN = '/api/v1/auth/login';
const LOGOUT = '/api/v1/auth/logout';
const OVERVIEW = '/api/v1/overview';
const VERSION = '/api/v1/version';
const deployment = {
  environment: 'STAGING', version: '0.0.1', commitSha: 'a'.repeat(40),
  buildTime: '2026-12-23T14:35:00Z', startedAt: '2026-12-24T09:00:00Z',
};
const versionFetcher = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
const sessionBody = {
  user: { id: 'a', displayName: 'Test Operator', role: 'viewer' },
  csrfToken: 'local-test-nonce',
  access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
  applications: { applications: [], denied: [] },
};
const workspace = {
  allowedSurfaces: ['workspace'], capabilities: ['workspace:access'],
};
const counts = {
  health: 'READY', nodesTotal: 1, nodesReady: 1, instancesReady: 0, instancesTotal: 0,
  pluginsInstalled: 0, activeDeployments: 0, attention: [],
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const byId = (id: string) => document.querySelector<HTMLElement>('[data-testid="' + id + '"]');
const fetcher = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
const calls = () => fetcher.mock.calls.map(([path]) => path);
let dispose: (() => void) | undefined;

async function settle() {
  for (let n = 0; n < 6; ++n) {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise(resolve => setTimeout(resolve, 0));
  }
}

function visibility(value: 'hidden' | 'visible') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value });
  document.dispatchEvent(new Event('visibilitychange'));
}

async function mount(path: string) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const router = createRouter({ routes, history: createMemoryHistory({ initialEntries: [path] }) });
  const session = createSession();
  void session.verify();
  const stop = render(() => <ConsoleRoot session={session} router={router} />, root);
  dispose = () => {
    stop();
    router.dispose();
    root.remove();
    dispose = undefined;
  };
  await settle();
  return { router, session };
}

async function click(id: string) {
  const host = byId(id) as HTMLElementTagNameMap['zw-button'];
  expect(host, id).toBeTruthy();
  await host.componentOnReady();
  const control = host.querySelector('button')!;
  expect(control.disabled).toBe(false);
  control.click();
  await settle();
}

beforeEach(() => {
  visibility('visible');
  localStorage.clear();
  fetcher.mockReset();
  fetcher.mockImplementation(async path => {
    if (path === ME) return json(sessionBody);
    if (path === OVERVIEW) return json(counts);
    return json({}, 404);
  });
  versionFetcher.mockReset().mockImplementation(async () => json({}, 404));
  vi.stubGlobal('fetch', (path: string, init: RequestInit) =>
    path === VERSION ? versionFetcher(path, init) : fetcher(path, init));
});

afterEach(() => {
  dispose?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('console entry', () => {
  it('retains canonical plugin tabs but excludes foreign IDs, duplicate tabs, raw credentials and log cursors', () => {
    const plugin = '/admin/plugins/local.one';
    const logs = '/admin/instances/11111111-2222-4444-8555-123456789012/logs';
    expect(rememberedAdminPath(plugin, '?tab=events&token=x')).toBe(plugin + '?tab=events');
    expect(rememberedAdminPath(plugin, '?tab=events&tab=versions')).toBe(plugin);
    expect(rememberedAdminPath(plugin, '?tab=unknown')).toBe(plugin);
    const editor = '/admin/pipelines/local-pipeline/editor';
    const draft = '9fc4e498-009a-4169-a298-844577908d84';
    expect(rememberedAdminPath(editor, '?token=x&node=start&draft=' + draft)).toBe(editor + '?draft=' + draft + '&node=start');
    expect(rememberedAdminPath(editor, '?node=one&node=two&draft=../x')).toBe(editor);
    expect(rememberedAdminPath(editor + '/extra', '')).toBeNull();
    expect(rememberedAdminPath(logs, '?cursor=raw')).toBe(logs);
    expect(rememberedAdminPath('/admin/settings/diagnostics', '?raw=true')).toBe('/admin/settings/diagnostics');
    for (const path of [plugin + '/other', '/admin/plugins/%2e%2e', '/admin/instances/bad/logs', '/admin/settings/secret']) {
      expect(rememberedAdminPath(path, '')).toBeNull();
    }
  });

  it.each(['/', '/admin', '/admin/', '/admin/overview'])('opens %s with one probe and one real route read', async path => {
    const { router } = await mount(path);
    expect(router.pathname()).toBe('/admin/overview');
    expect(byId('overview-observed')?.dataset.observedAt).toMatch(/Z$/);
    expect(byId('surface-switch-workspace')).toBeNull();
    expect(calls()).toEqual([ME, OVERVIEW]);
    for (const [, init] of fetcher.mock.calls) {
      expect(init).toMatchObject({ credentials: 'same-origin', cache: 'no-store', redirect: 'error', mode: 'same-origin' });
    }
  });

  it.each([
    { allowedSurfaces: ['admin'], capabilities: [] },
    { allowedSurfaces: ['workspace'], capabilities: ['platform:access'] },
    undefined,
  ])('does not treat role or half a grant as admin', async access => {
    fetcher.mockResolvedValueOnce(json({ ...sessionBody, user: { ...sessionBody.user, role: 'admin' }, access }));
    const { router } = await mount('/admin/overview');
    expect(router.pathname()).toBe('/admin/403');
    expect(byId('forbidden-panel')).toBeTruthy();
    expect(byId('admin-shell')).toBeNull();
    expect(Boolean(byId('forbidden-access-missing'))).toBe(!access);
    expect(calls()).toEqual([ME]);
    await click('forbidden-retry');
    expect(calls()).toEqual([ME, ME, OVERVIEW]);
    expect(router.pathname()).toBe('/admin/overview');
  });

  it('preserves only allowlisted legacy parameters, rejects an invalid node ID locally and retains the outer 404', async () => {
    const { router } = await mount('/nodes/_invalid?tab=events&next=%2Fadmin%2Foverview&extra=1');
    expect(router.location()).toMatchObject({ pathname: '/admin/nodes/_invalid', search: '?tab=events' });
    expect(byId('node-detail-page')?.querySelector('[role="alert"]')).toBeTruthy();
    await router.navigate('/unrelated');
    await settle();
    expect(byId('not-found')).toBeTruthy();
    expect(router.pathname()).toBe('/unrelated');
    expect(calls()).toEqual([ME]);
  });

  it('checks the session before rendering a protected route and before accepting a legacy login', async () => {
    fetcher.mockResolvedValueOnce(json({}, 401))
      .mockResolvedValueOnce(json({ ...sessionBody, applications: undefined }));
    const { router } = await mount('/admin/overview');
    expect(router.pathname()).toBe('/admin/login');
    expect(calls()).toEqual([ME]);
    const email = byId('login-email') as HTMLInputElement;
    const password = byId('login-password') as HTMLInputElement;
    email.value = 'test@example.invalid';
    password.value = 'fixture';
    await click('login-submit');
    expect(calls()).toEqual([ME, LOGIN, ME, OVERVIEW]);
    expect(fetcher.mock.calls[1][1].method).toBe('POST');
    expect(password.value).toBe('');
    expect(byId('admin-shell')).toBeTruthy();
  });

  it('renders the localized login error and keeps server text out of the page', async () => {
    fetcher.mockResolvedValueOnce(json({}, 401)).mockResolvedValueOnce(json({ message: 'private-field' }, 401));
    await mount('/admin/login');
    (byId('login-email') as HTMLInputElement).value = 'test@example.invalid';
    (byId('login-password') as HTMLInputElement).value = 'fixture';
    await click('login-submit');
    expect(byId('login-error')).toBeTruthy();
    expect(document.body.textContent).not.toContain('private-field');
    expect(calls()).toEqual([ME, LOGIN]);
  });

  it('discards cross-origin, escaped, recursive and cross-surface returns', () => {
    for (const candidate of ['//outside.example', 'https://outside.example', '/admin/%252e%252e/app',
      '/admin/login?next=x', '/admin/%256cogin', '/admin/403', '/app/home', '/admin/\\a', '/admin/%00', '/admin/%']) {
      expect(adminPath(candidate)).toBeNull();
    }
    expect(adminPath('/admin/nodes?filter=active')).toBe('/admin/nodes?filter=active');
  });

  it('uses the stored workspace preference only for a declared application grant', async () => {
    const session = createSession();
    localStorage.setItem('opsweave-surface', 'workspace');
    const access = { allowedSurfaces: ['admin', 'workspace'], capabilities: ['platform:access', 'workspace:access'] };
    fetcher.mockResolvedValueOnce(json({ ...sessionBody, access }));
    await session.verify();
    expect(entryTarget(session.state())).toBe('/admin/overview');
    fetcher.mockResolvedValueOnce(json({ ...sessionBody, access, applications: {
      applications: [{ applicationId: 'opsweave.ops', permissions: [] }], denied: [],
    } }));
    await session.verify();
    expect(entryTarget(session.state())).toBe('/app/home');
    expect(entryTarget(session.state(), '/admin/overview')).toBe('/admin/overview');
    session.dispose();
  });
});

describe('view lifecycle', () => {
  it('uses the active CSRF once and remains signed out if logout is unconfirmed', async () => {
    const { router } = await mount('/admin/overview');
    fetcher.mockRejectedValueOnce(new TypeError('offline'));
    await click('sign-out');
    expect(calls()).toEqual([ME, OVERVIEW, LOGOUT]);
    expect(fetcher.mock.calls[2][1].method).toBe('POST');
    expect(new Headers(fetcher.mock.calls[2][1].headers).get('x-csrf-token')).toBe(sessionBody.csrfToken);
    expect(byId('login-logout-unconfirmed')).toBeTruthy();
    expect(byId('admin-shell')).toBeNull();
    await router.navigate('/admin/overview');
    await settle();
    expect(router.pathname()).toBe('/admin/login');
    expect(calls()).toHaveLength(3);
  });

  it.each([401, 403])('closes protected content on %s and cancels polling', async status => {
    vi.useFakeTimers();
    fetcher.mockResolvedValueOnce(json(sessionBody)).mockResolvedValueOnce(json({}, status));
    const { router } = await mount('/admin/overview');
    expect(router.pathname()).toBe(status === 401 ? '/admin/login' : '/admin/403');
    expect(byId('admin-shell')).toBeNull();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls()).toEqual([ME, OVERVIEW]);
  });

  it('aborts on revocation and rejects a late 401 from the old read', async () => {
    let complete!: (reply: Response) => void;
    fetcher.mockResolvedValueOnce(json(sessionBody)).mockImplementationOnce(async () => new Promise(r => { complete = r; }))
      .mockResolvedValueOnce(json({ ...sessionBody, access: workspace }));
    const { session } = await mount('/admin/overview');
    expect(byId('overview-loading')).toBeTruthy();
    const old = fetcher.mock.calls[1][1].signal;
    await session.verify();
    await settle();
    expect(old?.aborted).toBe(true);
    complete(json({}, 401));
    await settle();
    expect(byId('admin-shell')).toBeNull();
    expect(byId('forbidden-panel')).toBeTruthy();
    expect(session.state().phase).toBe('authenticated');
  });

  it('cancels a hidden read, reverifies before resuming, and releases timers on unmount', async () => {
    vi.useFakeTimers();
    fetcher.mockResolvedValueOnce(json(sessionBody)).mockImplementationOnce(async () => new Promise(() => {}));
    await mount('/admin/overview');
    const signal = fetcher.mock.calls[1][1].signal;
    visibility('hidden');
    await vi.advanceTimersByTimeAsync(70_000);
    expect(signal?.aborted).toBe(true);
    expect(calls()).toEqual([ME, OVERVIEW]);
    visibility('visible');
    await settle();
    expect(calls()).toEqual([ME, OVERVIEW, ME, OVERVIEW]);
    dispose?.();
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(65_000);
    expect(calls()).toHaveLength(4);
  });

  it('distinguishes timeout from no data and recovers on a single manual refresh', async () => {
    vi.useFakeTimers();
    fetcher.mockResolvedValueOnce(json(sessionBody)).mockImplementationOnce(async (_, init) =>
      new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted')))));
    await mount('/admin/overview');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(byId('overview-error')).toBeTruthy();
    expect(byId('overview-observed')).toBeNull();
    vi.useRealTimers();
    await click('overview-refresh');
    expect(byId('overview-observed')).toBeTruthy();
    expect(calls()).toEqual([ME, OVERVIEW, OVERVIEW]);
  });

  it('blocks empty bodies and invalid counts and backs off on failures', async () => {
    vi.useFakeTimers();
    fetcher.mockResolvedValueOnce(json(sessionBody)).mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json({ ...counts, nodesReady: 'a' }));
    await mount('/admin/overview');
    expect(byId('overview-error')).toBeTruthy();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(byId('overview-error')).toBeTruthy();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(byId('overview-observed')).toBeTruthy();
  });

  it('does not imply health from an empty platform or contradicting counts', () => {
    expect(verdict({ ...counts, nodesReady: 0, nodesTotal: 0 })).toBe('NOT_CONFIGURED');
    expect(verdict({ ...counts, nodesReady: 0 })).toBe('DEGRADED');
    expect(verdict({ ...counts, health: 'UNRECOGNIZED' })).toBe('UNKNOWN');
    expect(verdict({ ...counts, health: 'PARTIAL' })).toBe('PARTIAL');
    expect(verdict({ ...counts, health: 'NO_DATA' })).toBe('NO_DATA');
  });
});

describe('recovery and preferences', () => {
  it('preserves the legacy allowlist through login and refuses malformed node IDs without a read', async () => {
    fetcher.mockResolvedValueOnce(json({}, 401)).mockResolvedValueOnce(json(sessionBody));
    const { router } = await mount('/nodes/_invalid?tab=events&redirect=outside');
    expect(router.pathname()).toBe('/admin/login');
    expect(new URLSearchParams(router.location().search).get('next')).toBe('/admin/nodes/_invalid?tab=events');
    (byId('login-email') as HTMLInputElement).value = 'test@example.invalid';
    (byId('login-password') as HTMLInputElement).value = 'fixture';
    await click('login-submit');
    expect(router.location()).toMatchObject({ pathname: '/admin/nodes/_invalid', search: '?tab=events' });
    expect(byId('node-detail-page')?.querySelector('[role="alert"]')).toBeTruthy();
    expect(calls()).toEqual([ME, LOGIN]);
  });

  it('recovers an ambiguous login by reading the session once without resending credentials', async () => {
    fetcher.mockResolvedValueOnce(json({}, 401)).mockRejectedValueOnce(new TypeError('lost response'));
    await mount('/admin/login?next=https%3A%2F%2Foutside.example');
    (byId('login-email') as HTMLInputElement).value = 'test@example.invalid';
    (byId('login-password') as HTMLInputElement).value = 'fixture';
    await click('login-submit');
    expect(calls()).toEqual([ME, LOGIN, ME, OVERVIEW]);
    expect(byId('overview-observed')).toBeTruthy();
  });

  it('clears the page when re-verification fails and retries the session before showing counts', async () => {
    await mount('/admin/overview');
    fetcher.mockRejectedValueOnce(new TypeError('offline'));
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(byId('session-error')).toBeTruthy();
    expect(byId('admin-shell')).toBeNull();
    await click('session-retry');
    expect(calls()).toEqual([ME, OVERVIEW, ME, ME, OVERVIEW]);
  });

  it('switches language and theme without remounting the session or reading again', async () => {
    await mount('/admin/overview');
    const language = byId('language-switcher') as HTMLSelectElement;
    language.value = 'en';
    language.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem('opsweave-locale')).toBe('en');
    await click('theme-toggle');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(localStorage.getItem('opsweave-theme')).toBe('dark');
    expect(calls()).toEqual([ME, OVERVIEW]);
  });

  it('prevents overlapping manual or scheduled refreshes and cancels old route results', async () => {
    let finish!: (value: Response) => void;
    const { router } = await mount('/admin/overview');
    fetcher.mockImplementationOnce(async () => new Promise(r => { finish = r; }));
    await click('overview-refresh');
    const signal = fetcher.mock.calls[2][1].signal;
    await router.navigate('/admin/missing');
    await settle();
    expect(signal?.aborted).toBe(true);
    finish(json({}, 401));
    await settle();
    expect(router.pathname()).toBe('/admin/missing');
    expect(byId('admin-shell')).toBeTruthy();
    expect(byId('not-found')).toBeTruthy();
    expect(calls()).toEqual([ME, OVERVIEW, OVERVIEW]);
  });

  it('keeps the 429 retry-after period and never exposes raw failure text', async () => {
    vi.useFakeTimers();
    fetcher.mockResolvedValueOnce(json(sessionBody)).mockResolvedValueOnce(
      new Response('private-field', { status: 429, headers: { 'Retry-After': '45' } }),
    );
    await mount('/admin/overview');
    expect(byId('overview-error')).toBeTruthy();
    expect(document.body.textContent).not.toContain('private-field');
    await vi.advanceTimersByTimeAsync(44_999);
    expect(calls()).toEqual([ME, OVERVIEW]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls()).toEqual([ME, OVERVIEW, OVERVIEW]);
    expect(byId('overview-observed')).toBeTruthy();
  });
});

describe('session isolation', () => {
  it('does not automatically retry a 403 from the initial session probe', async () => {
    fetcher.mockImplementation(async () => json({}, 403));
    await mount('/admin/overview');
    expect(byId('forbidden-panel')).toBeTruthy();
    expect(calls()).toEqual([ME]);
  });

  it('closes access immediately on sign-out and ignores a stale successful recheck', async () => {
    let complete!: (reply: Response) => void;
    let confirm!: (reply: Response) => void;
    const { session } = await mount('/admin/overview');
    fetcher.mockImplementationOnce(async () => new Promise(r => { complete = r; }))
      .mockImplementationOnce(async () => new Promise(r => { confirm = r; }));
    void session.verify();
    void session.verify();
    void session.logout();
    void session.logout();
    expect(session.state()).toMatchObject({ admin: false, phase: 'leaving', name: '' });
    expect(calls()).toEqual([ME, OVERVIEW, ME, LOGOUT]);
    complete(json(sessionBody));
    confirm(new Response(null, { status: 204 }));
    await settle();
    expect(byId('login-page')).toBeTruthy();
    expect(byId('login-logout-unconfirmed')).toBeNull();
    expect(session.state().phase).toBe('anonymous');
  });

  it('uses the new counts on refresh and discards stale health on failure', async () => {
    await mount('/admin/overview');
    expect(document.querySelector('[data-health="READY"]')).toBeTruthy();
    fetcher.mockResolvedValueOnce(json({ ...counts, nodesTotal: 0, nodesReady: 0 }));
    await click('overview-refresh');
    expect(byId('overview-setup')).toBeTruthy();
    expect(document.querySelector('[data-health="READY"]')).toBeNull();
    fetcher.mockRejectedValueOnce(new TypeError('offline'));
    await click('overview-refresh');
    expect(byId('overview-error')).toBeTruthy();
    expect(document.querySelector('[data-health]')).toBeNull();
  });

  it('does not infer workspace access from compatibility defaults', async () => {
    const session = createSession();
    for (const access of [undefined, { allowedSurfaces: ['workspace'] }, { capabilities: ['workspace:access'] }]) {
      fetcher.mockResolvedValueOnce(json({ ...sessionBody, access, applications: {
        applications: [{ applicationId: 'opsweave.ops', permissions: [] }], denied: [],
      } }));
      await session.verify();
      expect(entryTarget(session.state())).toBe('/admin/403');
    }
    session.dispose();
  });
});

describe('console mutations', () => {
  const create = '/api/v1/nodes/enrollment-tokens';
  const revoke = '/api/v1/nodes/00000000-0000-4000-8000-000000000007';
  const options = { method: 'POST', body: JSON.stringify({ ttlMinutes: 10 }) };
  const upload = '/api/v1/plugins/packages';
  const owner = () => new AbortController().signal;
  async function ready(role: unknown = 'admin', allowed = true, id = sessionBody.user.id) {
    fetcher.mockResolvedValueOnce(json({ ...sessionBody, user: { ...sessionBody.user, id, role },
      access: allowed ? sessionBody.access : workspace }));
    const session = createSession();
    await session.verify();
    return session;
  }

  it.each(['viewer', 'operator', 'ADMIN', null, {}, 1])('denies unexpected or insufficient role %j', async role => {
    const session = await ready(role);
    expect(await session.write(create, owner(), options)).toEqual({ kind: 'not-sent' });
    expect(calls()).toEqual([ME]);
  });

  it('requires the platform grant as well as role and refuses unrelated paths, callers and methods', async () => {
    const denied = await ready('admin', false);
    expect((await denied.write(create, owner(), options)).kind).toBe('not-sent');
    const session = await ready();
    expect((await session.write(revoke, AbortSignal.abort(), { method: 'DELETE' })).kind).toBe('not-sent');
    for (const path of [create + '?x', '/api/v1/users', 'https://example.invalid' + create, revoke, '//' + create]) {
      expect((await session.write(path, owner(), options)).kind).toBe('not-sent');
    }
    for (const path of [create, revoke + '/instances', revoke + '#', revoke + '/..', '/api/v1/nodes/%2f']) {
      expect((await session.write(path, owner(), { method: 'DELETE' })).kind).toBe('not-sent');
    }
    expect(calls()).toEqual([ME, ME]);
  });

  it('limits package bytes, roles and destinations before sending anything', async () => {
    const file = new File(['example'], 'package.zip');
    const over = new File(['boundary'], 'large.zip');
    Object.defineProperty(over, 'size', { value: 64 * 1024 * 1024 + 1 });
    const session = await ready();
    for (const body of [over, new File([], 'empty.zip'), new Blob(['blob']), 'plain']) {
      expect((await session.write(upload, owner(), { method: 'POST', body })).kind).toBe('not-sent');
    }
    const init = { method: 'POST', body: file };
    for (const path of [upload + '?next=x', upload + '/', create, '/api/v1/plugins/dev.one/activations']) {
      expect((await session.write(path, owner(), init)).kind).toBe('not-sent');
    }
    expect((await session.write(upload, owner(), { ...init, method: 'PUT' })).kind).toBe('not-sent');
    for (const denied of [await ready('viewer'), await ready('admin', false)]) {
      expect((await denied.write(upload, owner(), init)).kind).toBe('not-sent');
    }
    expect(calls()).toEqual([ME, ME, ME]);
  });

  const self = 'aaaaaaaa-1234-4321-8765-000000000000';
  const other = 'bbbbbbbb-1234-4321-8765-000000000001';
  const accounts = '/api/v1/users';
  const publishers = '/api/v1/publishers';
  const account = { email: 'test@example.invalid', displayName: 'Local', password: 'x'.repeat(12), role: 'viewer' };
  const publisher = { publisherId: 'local one', publicKeyHex: 'ab'.repeat(32), note: '' };
  const post = (value: unknown) => ({ method: 'POST', body: JSON.stringify(value) });
  const patch = { method: 'PATCH', body: JSON.stringify({ disabled: true }) };
  const remove = { method: 'DELETE' };

  it('only requests cancellation for a single job with verified operator access and an empty object', async () => {
    const path = '/api/v1/jobs/' + other + '/cancel';
    const init = post({});
    const operator = await ready('operator');
    for (const denied of [await ready('viewer'), await ready('operator', false)]) {
      expect((await denied.write(path, owner(), init)).kind).toBe('not-sent');
    }
    for (const bad of [path + '?x', path + '/', path.replace(other, 'invalid'), path.replace('/cancel', '/result')]) {
      expect((await operator.write(bad, owner(), init)).kind).toBe('not-sent');
    }
    expect((await operator.write(path, owner(), post({ userId: self }))).kind).toBe('not-sent');
    fetcher.mockResolvedValueOnce(json({ code: 'JOB_NOT_FOUND' }, 404));
    const sent = operator.write(path, owner(), init);
    expect((await operator.write(path, owner(), init)).kind).toBe('not-sent');
    expect(await sent).toMatchObject({ kind: 'http', status: 404 });
    expect(new Headers(fetcher.mock.calls.at(-1)![1].headers).has('idempotency-key')).toBe(true);
    expect(calls()).toEqual([ME, ME, ME, path]);
  });

  it('rejects untrusted roles and additional access fields, self changes and non-canonical identifiers', async () => {
    for (const denied of [await ready('viewer'), await ready('operator'), await ready('admin', false)]) {
      expect((await denied.write(accounts, owner(), post(account))).kind).toBe('not-sent');
      expect((await denied.write(publishers + '/local', owner(), remove)).kind).toBe('not-sent');
    }
    const session = await ready('admin', true, self);
    expect(session.isSelf(self.toUpperCase())).toBe(true);
    expect(session.isSelf(other)).toBe(false);
    for (const [path, init] of [
      [accounts, post({ ...account, role: 'ADMIN' })], [accounts, post({ ...account, permissions: [] })],
      [accounts + '/' + self.toUpperCase(), patch], [accounts + '/x', patch],
      [accounts + '/' + other, { ...patch, body: '{"disabled":true,"role":"admin"}' }],
      [accounts + '/' + other, { ...patch, body: '{"disabled":1}' }],
      [publishers, post({ ...publisher, publisherId: '一'.repeat(33) })],
      [publishers, post({ ...publisher, publicKeyHex: 'bad' })],
      [publishers + '/local', { method: 'DELETE', body: '{}' }],
    ] as const) expect((await session.write(path, owner(), init)).kind).toBe('not-sent');
    for (const segment of ['..', 'bad%2Fone', 'bad%252Fone', 'local?id=1', 'x/%', 'a%5Cb', '%E0%A4']) {
      expect((await session.write(publishers + '/' + segment, owner(), remove)).kind).toBe('not-sent');
    }
    expect(calls()).toEqual([ME, ME, ME, ME]);
    session.deny(403);
    expect(session.isSelf(self)).toBe(false);
  });

  it('serializes each access group and uses independent keys on POST only', async () => {
    const session = await ready('admin', true, self);
    const keys = new Set<string>();
    for (const [path, init, sameGroup] of [
      [accounts, post(account), accounts], [accounts + '/' + other, patch, accounts],
      [publishers, post(publisher), publishers], [publishers + '/local%20one', remove, publishers],
    ] as const) {
      fetcher.mockResolvedValueOnce(json({ ok: true }));
      const result = session.write(path, owner(), init);
      const duplicate = session.write(sameGroup, owner(), post(sameGroup === accounts ? account : publisher));
      expect((await duplicate).kind).toBe('not-sent');
      expect((await result).kind).toBe('value');
      const headers = new Headers(fetcher.mock.calls.at(-1)![1].headers);
      expect(headers.get('x-csrf-token')).toBe(sessionBody.csrfToken);
      expect(headers.has('idempotency-key')).toBe(init.method === 'POST');
      if (init.method === 'POST') keys.add(headers.get('idempotency-key')!);
    }
    expect(keys.size).toBe(2);
    expect(calls()).toHaveLength(5);
  });

  it('uploads once with host-owned headers, then assigns a fresh key to the next user action', async () => {
    const keys = new Set<string>();
    for (const role of ['operator', 'admin']) {
      const session = await ready(role);
      const body = new File(['example'], 'package.zip', { type: 'application/zip' });
      const init = { method: 'POST', body, headers: { authorization: 'ignored', 'content-type': 'ignored' } };
      fetcher.mockResolvedValueOnce(json({ ok: true }, 201));
      const sent = session.write(upload, owner(), init);
      expect((await session.write(upload, owner(), init)).kind).toBe('not-sent');
      expect((await sent).kind).toBe('value');
      const [url, request] = fetcher.mock.calls.at(-1)!;
      expect(url).toBe(upload);
      expect(request.body).toBe(body);
      expect(request).toMatchObject({ method: 'POST', mode: 'same-origin', redirect: 'error', credentials: 'same-origin' });
      const headers = new Headers(request.headers);
      expect(headers.get('content-type')).toBe('application/octet-stream');
      expect(headers.get('x-csrf-token')).toBe(sessionBody.csrfToken);
      expect(headers.has('authorization')).toBe(false);
      expect(headers.get('idempotency-key')).toBeTruthy();
      keys.add(headers.get('idempotency-key')!);
    }
    expect(keys.size).toBe(2);
    expect(calls()).toEqual([ME, upload, ME, upload]);
  });

  it('bounds uploads separately from reads and never replays a timed out or offline upload', async () => {
    const session = await ready();
    vi.useFakeTimers();
    const init = { method: 'POST', body: new File(['test'], 'package.zip') };
    fetcher.mockImplementationOnce((_, request) => new Promise((_, reject) => {
      request.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const result = session.write(upload, owner(), init);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(fetcher.mock.calls.at(-1)![1].signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).kind).toBe('timeout');
    fetcher.mockRejectedValueOnce(new Error('disconnected'));
    expect((await session.write(upload, owner(), init)).kind).toBe('offline');
    expect(calls()).toEqual([ME, upload, upload]);
  });

  it('sends the current CSRF only, refuses a duplicate and leaves no credentials in state', async () => {
    const session = await ready();
    fetcher.mockResolvedValueOnce(json({ ok: true }));
    const result = session.write(create, owner(), { ...options, headers: { 'x-csrf-token': 'ignored' } });
    expect((await session.write(create, owner(), options)).kind).toBe('not-sent');
    expect(await result).toMatchObject({ kind: 'value', value: { ok: true } });
    expect(calls()).toEqual([ME, create]);
    const init = fetcher.mock.calls[1][1];
    expect(init).toMatchObject({ mode: 'same-origin', redirect: 'error', credentials: 'same-origin', method: 'POST' });
    expect(new Headers(init.headers).get('x-csrf-token')).toBe(sessionBody.csrfToken);
    expect(JSON.stringify(session.state())).not.toContain(sessionBody.csrfToken);
  });

  it('separates operator actions from uninstall and locks simultaneous actions on one plugin', async () => {
    const base = '/api/v1/plugins/dev.example-1/';
    const operator = await ready('operator');
    for (const path of [base + 'uninstall', base + 'retire', base + 'enable?x', base + 'enable/disable',
      '/api/v1/plugins/%2E%2E/enable', '/api/v1/plugins/../activate', base + 'packages']) {
      expect((await operator.write(path, owner(), options)).kind).toBe('not-sent');
    }
    const keys = new Set<string>();
    for (const action of ['deployments', 'activations', 'disable', 'enable', 'rollback', 'uninstall']) {
      const session = action === 'uninstall' ? await ready() : operator;
      fetcher.mockResolvedValueOnce(json({ ok: true }));
      const result = session.write(base + action, owner(), {
        ...options, headers: { 'idempotency-key': 'ignored', authorization: 'ignored' },
      });
      expect((await session.write(base + 'disable', owner(), options)).kind).toBe('not-sent');
      expect((await result).kind).toBe('value');
      const headers = new Headers(fetcher.mock.calls.at(-1)![1].headers);
      const key = headers.get('idempotency-key')!;
      expect(key.length).toBeGreaterThanOrEqual(8);
      expect(key.length).toBeLessThanOrEqual(128);
      expect(headers.has('authorization')).toBe(false);
      expect(headers.get('x-csrf-token')).toBe(sessionBody.csrfToken);
      keys.add(key);
    }
    expect(keys.size).toBe(6);
    const viewer = await ready('viewer');
    expect((await viewer.write(base + 'enable', owner(), options)).kind).toBe('not-sent');
    expect(calls().filter(path => path !== ME)).toHaveLength(6);
  });

  it('cancels on a role-only change, and a late 401 cannot clear the new generation', async () => {
    const session = await ready();
    const epoch = session.state().epoch;
    let finish!: (value: Response) => void;
    fetcher.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const result = session.write(revoke, owner(), { method: 'DELETE' });
    await session.verify();
    expect(session.state().epoch).toBeGreaterThan(epoch);
    expect(session.state().role).toBe('viewer');
    expect(fetcher.mock.calls[1][1].signal?.aborted).toBe(true);
    finish(json({}, 401));
    expect((await result).kind).toBe('cancelled');
    expect(session.state().phase).toBe('authenticated');
    expect((await session.write(revoke, owner(), { method: 'DELETE' })).kind).toBe('not-sent');
  });

  it('distinguishes timeouts and lost connections without replaying a mutation', async () => {
    vi.useFakeTimers();
    const session = await ready();
    fetcher.mockImplementationOnce((_path, init) => new Promise((_resolve, reject) =>
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason))));
    const result = session.write(create, owner(), options);
    await vi.advanceTimersByTimeAsync(5001);
    expect((await result).kind).toBe('timeout');
    fetcher.mockRejectedValueOnce(new TypeError());
    expect((await session.write(revoke, owner(), { method: 'DELETE' })).kind).toBe('offline');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls()).toEqual([ME, create, revoke]);
  });

  it.each([401, 403])('closes a stale session or rechecks it after HTTP %d', async status => {
    const session = await ready();
    fetcher.mockResolvedValueOnce(json({}, status));
    expect(await session.write(create, owner(), options)).toMatchObject({ kind: 'http', status });
    await settle();
    expect(calls()).toEqual(status === 401 ? [ME, create] : [ME, create, ME]);
    expect(session.state().role).toBe(status === 401 ? '' : 'viewer');
    expect((await session.write(create, owner(), options)).kind).toBe('not-sent');
  });
});

describe('overview scope and operator destinations', () => {
  const diag = '/api/v1/diagnostics';
  const connected = { kernel: { version: '3.2.1', database: 'connected' } };
  const id = '00000000-0000-4000-8000-000000000012';
  const node = { title: 'Node local was revoked', detail: 'UNTRUSTED_DETAIL', link: '/nodes/' + id, severity: 'critical' };
  const event = { eventType: 'pipeline.draft_created', subjectType: 'pipeline_draft', subjectId: id,
    id: 'event-0', actorId: 'a', actorType: 'user', action: 'create', result: 'ACCEPTED',
    occurredAt: '2026-12-24T03:14:08Z', details: { pipelineId: 'local-flow' } };
  const scope = { seesAll: false, readableSubjectTypes: ['job'], requested: null };
  const item = (query: string) => document.querySelector<HTMLElement>(query);
  const kernel = '[data-module="kernel"]';
  function fixture(role: string, sample: unknown, diagnostics = async () => json(connected)) {
    fetcher.mockImplementation(async path => {
      if (path === ME) return json({ ...sessionBody, user: { ...sessionBody.user, role } });
      if (path === OVERVIEW) return json(sample);
      if (path === diag) return diagnostics();
      return json({}, 404);
    });
  }

  it('tracks two independent observation times, rechecks both on refresh and discards a failed diagnostic', async () => {
    vi.useFakeTimers();
    let status = 200;
    fixture('admin', counts, async () => json(connected, status));
    await mount('/admin/overview');
    expect(item(kernel)?.getAttribute('href')).toBe('/admin/settings/diagnostics');
    expect(item(kernel)?.textContent).toContain('3.2.1');
    expect(item('[data-source="diagnostics"]')?.dataset.sourceState).toBe('answered');
    expect(item('[data-module="catalog"]')?.dataset.indicator).toBe('unknown');
    status = 503;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls().filter(path => path === OVERVIEW)).toHaveLength(4);
    expect(calls().filter(path => path === diag)).toHaveLength(2);
    expect(item('[data-notice="partial"]')).toBeTruthy();
    expect(item('[data-health]')?.dataset.health).toBe('PARTIAL');
    expect(item(kernel)?.textContent).not.toContain('3.2.1');
    status = 200;
    await click('overview-refresh');
    expect(item('[data-notice="partial"]')).toBeNull();
    expect(item('[data-health]')?.dataset.health).toBe('READY');
    expect(item(kernel)?.textContent).toContain('3.2.1');
    expect(calls().filter(path => path === diag)).toHaveLength(3);
    dispose?.();
    const before = calls().length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls()).toHaveLength(before);
  });

  it('shows pending, unavailable and forbidden diagnostics without retaining older versions', async () => {
    let complete!: (response: Response) => void;
    fixture('admin', counts, () => new Promise(resolve => { complete = resolve; }));
    await mount('/admin/overview');
    expect(item('[data-source="diagnostics"]')?.dataset.sourceState).toBe('pending');
    expect(item('[data-notice="partial"]')).toBeNull();
    complete(json({ kernel: { version: 'old-value', database: 'unavailable' } }));
    await settle();
    expect(item('[data-health]')?.dataset.health).toBe('DEGRADED');
    fixture('admin', counts, async () => json({ message: 'RAW_TEST' }, 403));
    await click('overview-refresh');
    expect(item(kernel)?.textContent).not.toContain('old-value');
    expect(item(kernel)?.dataset.indicator).toBe('unknown');
    expect(item('[data-notice="partial"]')).toBeTruthy();
    expect(document.body.textContent).not.toContain('RAW_TEST');
  });

  it('aborts in-flight diagnostics on a role change and ignores late responses', async () => {
    let complete!: (response: Response) => void;
    fixture('admin', counts, () => new Promise(resolve => { complete = resolve; }));
    const { session } = await mount('/admin/overview');
    const request = fetcher.mock.calls.find(([path]) => path === diag)![1];
    fixture('operator', counts);
    await session.verify();
    await settle();
    expect(request.signal?.aborted).toBe(true);
    complete(json(connected));
    await settle();
    expect(item('[data-source="diagnostics"]')).toBeNull();
    expect(item(kernel)?.getAttribute('href')).toBeNull();
    expect(document.body.textContent).not.toContain('3.2.1');
    expect(calls().filter(path => path === diag)).toHaveLength(1);
  });

  it('keeps a separate partial result when diagnostics time out or the connection drops', async () => {
    vi.useFakeTimers();
    fixture('admin', counts);
    const normal = fetcher.getMockImplementation()!;
    fetcher.mockImplementation((path, init) => path !== diag ? normal(path, init)
      : new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted')))));
    await mount('/admin/overview');
    await vi.advanceTimersByTimeAsync(5_001);
    expect(item('[data-health]')?.dataset.health).toBe('PARTIAL');
    expect(byId('overview-observed')).toBeTruthy();
    fixture('admin', counts, async () => { throw new TypeError('RAW_TEST'); });
    await click('overview-refresh');
    expect(item(kernel)?.dataset.indicator).toBe('unknown');
    expect(document.body.textContent).not.toContain('RAW_TEST');
    expect(byId('overview-observed')).toBeTruthy();
  });

  it.each(['admin', 'operator', 'viewer'])('provides only a link to the node list for an empty %s platform', async role => {
    const info = { ...node, severity: 'info', title: 'No nodes enrolled', link: '/nodes' };
    fixture(role, { ...counts, health: 'ATTENTION', nodesTotal: 0, nodesReady: 0, attention: [info] });
    await mount('/admin/overview');
    expect(byId('overview-primary-join')?.getAttribute('href')).toBe('/admin/nodes');
    expect(item('[data-health]')?.dataset.health).toBe('ATTENTION');
    expect(byId('overview-setup')).toBeTruthy();
    expect(byId('overview-fix-first')).toBeNull();
    expect(calls().includes(diag)).toBe(role === 'admin');
    expect(calls().some(path => path.includes('enrollment-tokens'))).toBe(false);
  });

  it('uses only canonical node and plugin destinations, never a supplied external URL or server error', async () => {
    const invalid = ['//site.invalid', '/plugins/install', '/app/home', '/nodes/..', '/nodes/a?tab=x',
      '/plugins/a%2Fother', '/admin/settings', '/plugins/../nodes', '/plugins/local#token', '/plugins/a\\b'];
    fixture('viewer', { ...counts, health: 'DEGRADED', attention: [
      node, { ...node, link: '/admin/plugins/local.one' }, ...invalid.map(link => ({ ...node, link, title: 'RAW_TEST' })),
    ] });
    await mount('/admin/overview');
    expect(byId('overview-fix-first')?.getAttribute('href')).toBe('/admin/nodes/' + id);
    expect([...document.querySelectorAll('#attention li a')].map(a => a.getAttribute('href')))
      .toEqual(['/admin/nodes/' + id, '/admin/plugins/local.one']);
    expect(document.body.textContent).not.toMatch(/UNTRUSTED_DETAIL|RAW_TEST/);
    expect(item('a[href="/admin/plugins/install"]')).toBeNull();
    fixture('viewer', { ...counts, attention: [{ ...node, link: invalid[0] }] });
    await click('overview-refresh');
    expect(byId('overview-fix-first')).toBeNull();
    expect(item('#attention li a')).toBeNull();
  });

  it('shares the number and timestamp formatters across the overview and refreshes', async () => {
    const dates = vi.spyOn(Intl, 'DateTimeFormat');
    const numbers = vi.spyOn(Intl, 'NumberFormat');
    try {
      fixture('viewer', { ...counts, recentEvents: [event, { ...event, id: 'failure', result: 'FAILED' }] });
      await mount('/admin/overview');
      const calls = () => ({
        timestamps: dates.mock.calls.filter(([, opts]) => opts?.timeStyle === 'long' && opts.timeZone === 'UTC').length,
        numbers: numbers.mock.calls.filter(([, opts]) => !opts).length,
      });
      const initial = calls();
      expect.soft(initial.timestamps).toBeLessThanOrEqual(1);
      expect.soft(initial.numbers).toBeLessThanOrEqual(1);
      await click('overview-refresh');
      expect(calls()).toEqual(initial);
    } finally {
      numbers.mockRestore();
      dates.mockRestore();
    }
  });

  it('shares UTC event clocks and day formatters across rows, preserving locale changes', async () => {
    const format = vi.spyOn(Intl, 'DateTimeFormat');
    try {
      const constructors = () => format.mock.calls.filter(([, options]) =>
        options?.hourCycle === 'h23' || (options?.dateStyle === 'medium' && !options.timeStyle)).length;
      fixture('viewer', { ...counts, recentEvents: [
        event, { ...event, id: 'failure', result: 'FAILED' },
        { ...event, id: 'previous', occurredAt: '2026-12-23T12:34:56Z' },
      ] });
      await mount('/admin/overview');
      const audit = () => byId('overview-audit')!;
      const times = () => [...audit().querySelectorAll('time')].map(el => el.textContent);
      expect(times()).toEqual(['03:14', '03:14', '12:34']);
      expect(constructors()).toBeLessThanOrEqual(2);
      const day = audit().querySelector('.event-day')!.textContent;
      const language = byId('language-switcher') as HTMLSelectElement;
      language.value = language.value === 'en' ? 'zh-CN' : 'en';
      language.dispatchEvent(new Event('change', { bubbles: true }));
      await settle();
      expect(audit().querySelector('.event-day')!.textContent).not.toBe(day);
      expect(times()).toEqual(['03:14', '03:14', '12:34']);
      expect(constructors()).toBeLessThanOrEqual(4);
    } finally {
      format.mockRestore();
    }
  });

  it('resolves jobs and drafts, folds only repeated outcomes, and keeps unsupported subjects unlinked', async () => {
    fixture('viewer', { ...counts, recentEvents: [
      event, { ...event, id: 'repeat' }, { ...event, id: 'failure', result: 'FAILED' },
      { ...event, id: 'job', subjectType: 'job', eventType: 'pipeline.job_completed' },
      { ...event, id: 'foreign', details: { pipelineId: '../nodes' } },
      { ...event, id: 'unknown', eventType: 'future.event', subjectType: 'future' },
    ] });
    await mount('/admin/overview');
    const audit = byId('overview-audit')!;
    expect(audit.querySelectorAll('li[data-event]')).toHaveLength(5);
    expect(audit.querySelector('.event-count')?.textContent).toContain('2');
    expect([...audit.querySelectorAll('a.event-row')].map(row => row.getAttribute('href')))
      .toEqual(['/admin/pipelines/local-flow', '/admin/pipelines/local-flow', '/admin/jobs/' + id]);
    expect(audit.querySelector('[data-event-known="false"]')?.textContent).toContain('future.event');
    expect(byId('overview-events-all')?.getAttribute('href')).toBe('/admin/activity');
  });

  it('distinguishes withheld, absent and scope-contradicting feeds from a verified empty list', async () => {
    fixture('viewer', { ...counts, recentEvents: [], scope });
    await mount('/admin/overview');
    expect(byId('overview-events-empty')?.dataset.emptyState).toBe('restricted');
    fixture('viewer', { ...counts, recentEvents: [event], scope });
    await click('overview-refresh');
    expect(byId('overview-events-missing')).toBeTruthy();
    expect(byId('overview-audit')?.textContent).not.toContain('local-flow');
    fixture('viewer', { ...counts, recentEvents: [] });
    await click('overview-refresh');
    expect(byId('overview-events-empty')?.dataset.emptyState).toBe('none');
  });
});

describe('one current status in the header', () => {
  it('shares the visible overview read, forgets it on failure and recovers', async () => {
    await mount('/admin/overview');
    const health = () => byId('health-pill')?.dataset.verdict;
    expect(health()).toBe('ready');
    expect(calls()).toEqual([ME, OVERVIEW]);
    fetcher.mockResolvedValueOnce(json({}, 503));
    await click('overview-refresh');
    expect(health()).toBe('unavailable');
    expect(byId('overview-observed')).toBeNull();
    fetcher.mockResolvedValueOnce(json({ ...counts, health: 'NO_DATA' }));
    await click('overview-refresh');
    expect(health()).toBe('no-data');
    expect(calls()).toEqual([ME, OVERVIEW, OVERVIEW, OVERVIEW]);
  });

  it('discontinues an independent header read on an unrecognized route', async () => {
    vi.useFakeTimers();
    const { router } = await mount('/admin/nodes');
    const overviewCount = () => calls().filter(path => path === OVERVIEW).length;
    expect(overviewCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(15_100);
    expect(overviewCount()).toBe(2);
    await router.navigate('/admin/unrecognized');
    await settle();
    expect(byId('health-pill')?.dataset.verdict).toBe('unknown');
    await vi.advanceTimersByTimeAsync(16_000);
    expect(overviewCount()).toBe(2);
  });
});

describe('overview deployment identity', () => {
  it('shows validated build metadata and follows the same health verdict without polling version', async () => {
    versionFetcher.mockResolvedValueOnce(json(deployment));
    const { session } = await mount('/admin/overview');
    const badge = () => byId('deployment-version');
    expect(badge()?.textContent).toContain('STAGING');
    expect(badge()?.textContent).toContain('aaaaaaa');
    expect(badge()?.querySelector('time')?.getAttribute('datetime')).toBe(deployment.buildTime);
    fetcher.mockResolvedValueOnce(json({ ...counts, health: 'NO_DATA' }));
    await click('overview-refresh');
    expect(document.querySelector('[data-health]')?.getAttribute('data-health')).toBe('NO_DATA');
    expect(badge()?.querySelector('[data-version-field="status"] strong')?.textContent)
      .toBe(document.querySelector('[data-health] h2')?.textContent);
    expect(versionFetcher).toHaveBeenCalledTimes(1);
    session.deny(403);
    await settle();
    expect(badge()).toBeNull();
  });

  it('uses actual startup time when development build time is missing', async () => {
    versionFetcher.mockResolvedValueOnce(json({ ...deployment, environment: 'DEVELOPMENT', buildTime: null, commitSha: null }));
    await mount('/admin/overview');
    expect(byId('deployment-version')?.querySelector('time')?.getAttribute('datetime')).toBe(deployment.startedAt);
  });

  it.each([{ environment: 'PRODUCTION' }, { environment: 'UNKNOWN' }, { commitSha: 'bad' }, { buildTime: '2026-02-30T00:00:00Z' }])(
    'withholds unconfirmed or malformed identity %j', async patch => {
      versionFetcher.mockResolvedValueOnce(json({ ...deployment, ...patch }));
      await mount('/admin/overview');
      expect(byId('overview-observed')).toBeTruthy();
      expect(byId('deployment-version')).toBeNull();
    });

  it('keeps the overview usable after a version timeout and retries on a new grant', async () => {
    vi.useFakeTimers();
    versionFetcher.mockImplementationOnce(async (_, init) => new Promise((_, reject) => {
      init.signal!.addEventListener('abort', () => reject(new Error('aborted')));
    })).mockResolvedValueOnce(json(deployment));
    const { session } = await mount('/admin/overview');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(versionFetcher.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(byId('overview-observed')).toBeTruthy();
    expect(byId('deployment-version')).toBeNull();
    await session.verify();
    await settle();
    expect(byId('deployment-version')).toBeTruthy();
  });

  it('ignores a late deployment response after grant revocation', async () => {
    let complete!: (reply: Response) => void;
    versionFetcher.mockImplementationOnce(async () => new Promise(resolve => { complete = resolve; }));
    const { session } = await mount('/admin/overview');
    session.deny(403);
    await settle();
    expect(versionFetcher.mock.calls[0][1].signal?.aborted).toBe(true);
    complete(json(deployment));
    await settle();
    expect(byId('deployment-version')).toBeNull();
  });

  it('never reads deployment on denied entry', async () => {
    fetcher.mockResolvedValueOnce(json({}, 401));
    await mount('/admin/overview');
    expect(versionFetcher).not.toHaveBeenCalled();
  });
});
