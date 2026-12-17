import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DENY_ACCESS,
  EMPTY_APPLICATIONS,
  adoptSurfaceOwner,
  canEnterSurface,
  canOpenApplication,
  canOpenWorkspace,
  clearSurfaceMemory,
  createApplicationRecheck,
  findApplication,
  hasApplicationPermission,
  lastSurface,
  lastSurfacePath,
  needsApplicationsRecheck,
  readAccess,
  readApplications,
  releaseLoginSession,
  rememberPath,
  rememberSurface,
  safeReturnPath,
  safeSurfaceReturnPath,
  surfaceEntryPath,
  type ApplicationsInfo,
} from '@opsweave/platform-client/core/access';

const OPS_GRANT: ApplicationsInfo = {
  applications: [{ applicationId: 'opsweave.ops', permissions: ['incident.read', 'incident.write'] }],
  denied: [],
  source: 'declared',
};

describe('Z07 applications normalization', () => {
  it('matches the ops grant by applicationId and keeps only string permissions', () => {
    const info = readApplications({
      applications: [
        { applicationId: 'opsweave.ops', displayName: 'Ops', permissions: ['incident.read', 7, null, 'incident.write'] },
        { applicationId: 'opsweave.console', permissions: ['platform:access'] },
        { applicationId: 42, permissions: ['incident.read'] },
        null,
      ],
      denied: ['opsweave.test', 9],
    });
    expect(info.source).toBe('declared');
    expect(info.applications.map((app) => app.applicationId)).toEqual(['opsweave.ops', 'opsweave.console']);
    expect(findApplication(info)).toEqual({
      applicationId: 'opsweave.ops',
      displayName: 'Ops',
      permissions: ['incident.read', 'incident.write'],
    });
    expect(canOpenApplication(info)).toBe(true);
    expect(hasApplicationPermission(info, 'incident.write')).toBe(true);
    expect(hasApplicationPermission(info, 'incident.delete')).toBe(false);
    expect(info.denied).toEqual(['opsweave.test']);
    expect(canOpenApplication(info, 'opsweave.test')).toBe(false);
  });

  it('treats missing or malformed blocks as undeclared (recheck required)', () => {
    for (const raw of [undefined, null, {}, [], 'ops', 42, { applications: 'yes' }, { denied: 'opsweave.ops' }]) {
      const info = readApplications(raw);
      expect(info.source, JSON.stringify(raw)).toBe('missing');
      expect(canOpenApplication(info), JSON.stringify(raw)).toBe(false);
      expect(hasApplicationPermission(info, 'incident.read'), JSON.stringify(raw)).toBe(false);
      expect(needsApplicationsRecheck(raw), JSON.stringify(raw)).toBe(true);
    }
    expect(EMPTY_APPLICATIONS.source).toBe('missing');
    expect(canOpenApplication(EMPTY_APPLICATIONS)).toBe(false);
  });

  it('a declared empty list is a denial, not a missing declaration', () => {
    const info = readApplications({ applications: [], denied: [] });
    expect(info.source).toBe('declared');
    expect(needsApplicationsRecheck(info)).toBe(false);
    expect(canOpenApplication(info)).toBe(false);
  });

  it('denied[] is an explicit denial that wins over a listed grant', () => {
    const info = readApplications({
      applications: [{ applicationId: 'opsweave.ops', permissions: ['incident.read'] }],
      denied: ['opsweave.ops'],
    });
    expect(info.source).toBe('declared');
    expect(findApplication(info)).toBeNull();
    expect(canOpenApplication(info)).toBe(false);
    expect(hasApplicationPermission(info, 'incident.read')).toBe(false);
  });

  it('a grant without permissions opens the application but authorizes no verb', () => {
    const info = readApplications({ applications: [{ applicationId: 'opsweave.ops' }] });
    expect(canOpenApplication(info)).toBe(true);
    expect(hasApplicationPermission(info, 'incident.read')).toBe(false);
  });

  it('another application grant does not open opsweave.ops', () => {
    const info = readApplications({ applications: [{ applicationId: 'opsweave.console', permissions: ['platform:access'] }] });
    expect(canOpenApplication(info)).toBe(false);
    expect(canOpenApplication(info, 'opsweave.console')).toBe(true);
  });
});

describe('Z07 surface/capability decision', () => {
  it('keeps the legacy canEnterSurface semantics for existing shells', () => {
    expect(canEnterSurface({ allowedSurfaces: ['workspace'], capabilities: [] }, 'workspace')).toBe(true);
    expect(canEnterSurface({ allowedSurfaces: ['admin'], capabilities: ['platform:access'] }, 'admin')).toBe(true);
    expect(canEnterSurface({ allowedSurfaces: ['admin'], capabilities: [] }, 'admin')).toBe(false);
    expect(readAccess({ allowedSurfaces: ['workspace'], capabilities: ['workspace:access'] }).source).toBe('declared');
    expect(readAccess({}).source).toBe('missing');
    expect(DENY_ACCESS.allowedSurfaces).toEqual(['workspace']);
  });

  it('canOpenWorkspace requires the surface, the capability and a real application grant', () => {
    const access = { allowedSurfaces: ['workspace' as const], capabilities: ['workspace:access'] };
    expect(canOpenWorkspace(access, OPS_GRANT)).toBe(true);
    expect(canOpenWorkspace({ ...access, capabilities: [] }, OPS_GRANT)).toBe(false);
    expect(canOpenWorkspace({ allowedSurfaces: ['admin'], capabilities: ['platform:access'] }, OPS_GRANT)).toBe(false);
    expect(canOpenWorkspace(access, EMPTY_APPLICATIONS)).toBe(false);
    const denied = readApplications({
      applications: [{ applicationId: 'opsweave.ops', permissions: [] }],
      denied: ['opsweave.ops'],
    });
    expect(canOpenWorkspace(access, denied)).toBe(false);
  });
});

describe('Z07 whitelisted same-origin return address', () => {
  it('accepts only whitelisted same-origin paths', () => {
    for (const path of [
      '/app/home',
      '/app/observability?state=attention',
      '/app/observability/nodes/node-1?window=6h',
      '/admin/overview',
      '/admin/plugins/install',
      '/app/observability?state=attention%20now',
      '/app/search?q=100%25',
    ]) {
      expect(safeReturnPath(path), path).toBe(path);
    }
    expect(safeSurfaceReturnPath('/app/observability/nodes/n1', 'workspace')).toBe('/app/observability/nodes/n1');
    expect(safeSurfaceReturnPath('/admin/overview', 'admin')).toBe('/admin/overview');
  });

  it('rejects external, protocol-relative, backslash, control and out-of-whitelist values', () => {
    for (const path of [
      'https://evil.example/app/home',
      'http://evil.example',
      'javascript:alert(1)',
      'data:text/html,x',
      '//evil.example/app/home',
      '/\\evil.example',
      '/app/\\evil',
      '/app/home\u0000',
      '/app/home\n',
      '/app/%00home',
      '/app/%0d%0a',
      '/app/home extra',
      '/login',
      '/api/v1/auth/me',
      'app/home',
      '',
      null,
      undefined,
      42,
    ]) {
      expect(safeReturnPath(path), String(path)).toBeNull();
    }
  });

  it('rejects path escapes and percent-encoded / double-encoded traversal', () => {
    for (const path of [
      '/app/../admin',
      '/app/./home',
      '/app/x/../../admin/overview',
      '/app/%2e%2e/admin',
      '/app/%2E%2E/admin',
      '/app/%2e%2e%2fadmin',
      '/app/%252e%252e%252fadmin',
      '/app/%252e%252e/admin',
      '/app/%5c..%5cadmin',
      '/app/%255c..%255cadmin',
      '/app/%2f..%2fadmin',
      '/app/%252f..%252fadmin',
      '/app/%zz',
      '/app/%2',
    ]) {
      expect(safeReturnPath(path), path).toBeNull();
    }
    // Whitelist is surface-scoped where the caller asks for one surface.
    expect(safeSurfaceReturnPath('/admin/overview', 'workspace')).toBeNull();
    expect(safeSurfaceReturnPath('/app/home', 'admin')).toBeNull();
    expect(safeReturnPath('//app/home')).toBeNull();
  });
});

describe('Z07 surface preference memory', () => {
  const previousWindow = (globalThis as unknown as { window?: unknown }).window;

  function installStorage(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null) {
    (globalThis as unknown as { window?: unknown }).window = { localStorage: storage };
  }

  function memoryStorage() {
    const values = new Map<string, string>();
    return {
      values,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
  }

  beforeEach(() => {
    installStorage(memoryStorage());
  });
  afterEach(() => {
    (globalThis as unknown as { window?: unknown }).window = previousWindow;
  });

  it('remembers only validated paths inside the surface', () => {
    rememberSurface('workspace');
    rememberPath('workspace', '/app/observability?state=attention');
    expect(lastSurface()).toBe('workspace');
    expect(lastSurfacePath('workspace')).toBe('/app/observability?state=attention');
    expect(surfaceEntryPath('workspace')).toBe('/app/observability?state=attention');

    rememberPath('workspace', '/admin/overview');
    rememberPath('workspace', '/app/%2e%2e/admin');
    rememberPath('workspace', 'https://evil.example/app/x');
    expect(lastSurfacePath('workspace')).toBe('/app/observability?state=attention');
  });

  it('an account switch clears the previous owner remembered path', () => {
    adoptSurfaceOwner('user-a');
    rememberSurface('workspace');
    rememberPath('workspace', '/app/observability/nodes/n1?window=6h');
    adoptSurfaceOwner('user-a');
    expect(surfaceEntryPath('workspace')).toBe('/app/observability/nodes/n1?window=6h');

    adoptSurfaceOwner('user-b');
    expect(lastSurface()).toBeNull();
    expect(lastSurfacePath('workspace')).toBeNull();
    expect(surfaceEntryPath('workspace')).toBe('/app/home');
  });

  it('tolerates blocked storage on read, write and clear', () => {
    installStorage({
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('denied'); },
      removeItem: () => { throw new Error('denied'); },
    });
    expect(lastSurface()).toBeNull();
    expect(surfaceEntryPath('workspace')).toBe('/app/home');
    expect(() => adoptSurfaceOwner('user-a')).not.toThrow();
    expect(() => rememberSurface('workspace')).not.toThrow();
    expect(() => rememberPath('workspace', '/app/home')).not.toThrow();
    expect(() => clearSurfaceMemory()).not.toThrow();

    (globalThis as unknown as { window?: unknown }).window = {};
    expect(lastSurface()).toBeNull();
    expect(() => adoptSurfaceOwner('user-a')).not.toThrow();
    (globalThis as unknown as { window?: unknown }).window = undefined;
    expect(surfaceEntryPath('workspace')).toBe('/app/home');
    expect(() => clearSurfaceMemory()).not.toThrow();
  });
});

describe('Z07 login application recheck', () => {
  const checked = {
    applications: { applications: [{ applicationId: 'opsweave.ops', permissions: ['incident.read'] }], denied: [] },
  };

  it('does not fetch /auth/me when the login body already declares applications', async () => {
    let calls = 0;
    const recheck = createApplicationRecheck();
    const result = await releaseLoginSession<{ applications?: unknown }>(checked, 1, () => true, recheck, async () => {
      calls += 1;
      return checked;
    });
    expect(calls).toBe(0);
    expect(result).toEqual({ body: checked, rechecked: false });
  });

  it('fetches /auth/me once when the login body omits grants, and releases with the rechecked body', async () => {
    const recheck = createApplicationRecheck();
    let calls = 0;
    const fetchMe = async () => {
      calls += 1;
      await Promise.resolve();
      return checked;
    };
    const loginBody = { user: 'u-1', applications: undefined };
    const [first, second] = await Promise.all([
      releaseLoginSession<{ applications?: unknown }>(loginBody, 4, () => true, recheck, fetchMe),
      releaseLoginSession<{ applications?: unknown }>(loginBody, 4, () => true, recheck, fetchMe),
    ]);
    expect(calls).toBe(1);
    expect(first).toEqual({ body: checked, rechecked: true });
    expect(second).toEqual({ body: checked, rechecked: true });
    expect(canOpenApplication(readApplications(first.body.applications))).toBe(true);
  });

  it('a newer ticket does not reuse an older flight, and a stale recheck is discarded', async () => {
    const recheck = createApplicationRecheck();
    let calls = 0;
    const fetchMe = async () => {
      calls += 1;
      return calls === 1 ? checked : { applications: { applications: [], denied: ['opsweave.ops'] } };
    };
    const first = recheck(1, fetchMe);
    const second = recheck(2, fetchMe);
    expect(calls).toBe(2);
    await expect(first).resolves.toEqual(checked);

    const loginBody = { user: 'u-2', applications: undefined };
    let current = true;
    const stale = await releaseLoginSession<{ applications?: unknown }>(loginBody, 1, () => current, recheck, async () => {
      current = false;
      return checked;
    });
    expect(stale.rechecked).toBe(false);
    expect(stale.body).toBe(loginBody);

    // After a flight settles the gate is free again for the same ticket.
    await recheck(3, fetchMe);
    const before = calls;
    await recheck(3, fetchMe);
    expect(calls).toBe(before + 1);
  });

  it('a failed recheck releases the error to the caller and allows a retry', async () => {
    const recheck = createApplicationRecheck();
    let calls = 0;
    const fetchMe = async () => {
      calls += 1;
      throw new Error('network down');
    };
    await expect(recheck(7, fetchMe)).rejects.toThrow('network down');
    await expect(recheck(7, fetchMe)).rejects.toThrow('network down');
    expect(calls).toBe(2);
  });
});
