import { expect, type Page } from '@playwright/test';

// Test-only activated metadata and classic scripts. These fixtures exercise the
// host's mounting boundary, not publisher trust, packaging or signature checks.

const publisher = 'fixture-team';
const version = '1.0.0';
const userId = '10000000-0000-4000-8000-000000000001';
const csrf = 'workspace-fixture';
const native = 'fixture.workspace';
const counter = 'fixture.counter';
const admin = 'fixture.admin';
export const nativePath = '/app/ext/' + native + '/overview';
export const detailPath = nativePath + '/detail';
export const deepLink = detailPath + '/sample-1';
export const counterPath = '/app/ext/' + counter + '/counter';
export const adminPath = '/app/ext/' + admin + '/overview';
export const gateway = '/api/v1/gateway/' + native + '/api/sample';

type Part = { id: string; kind: string; path: string; surface: string; requiredCapabilities?: string[] };
interface Entry {
  pluginId: string; publisher: string; version: string; activationRevision: number; remoteEntry: string;
  assetBase: string; contributions: Part[];
  rejections: { code: string; pluginId: string; contributionId: string; kind: string; detail: string }[];
}
function extension(pluginId: string, contributions: Part[]): Entry {
  return {
    pluginId, publisher, version, activationRevision: 1,
    assetBase: '/assets/' + publisher + '/' + pluginId + '/' + version,
    remoteEntry: 'frontend/remoteEntry.zeus-v1.js',
    contributions, rejections: [],
  };
}
function catalog() {
  const part = (id: string, path: string, kind = 'route.page.v2'): Part => ({
    id, kind, path, surface: 'workspace', requiredCapabilities: ['workspace:access'],
  });
  return [
    extension(native, [
      part('native-page', nativePath), part('native-detail', detailPath), part('native-nav', nativePath, 'navigation.item.v2'),
    ]),
    extension(counter, [part('counter-page', counterPath), part('counter-nav', counterPath, 'navigation.item.v2')]),
    extension(admin, [
      { kind: 'route.page.v1', id: 'admin-page', path: '/ext/' + admin + '/overview', surface: 'admin' },
      { kind: 'navigation.item.v1', id: 'admin-nav', path: '/ext/' + admin + '/overview', surface: 'admin' },
    ]),
  ];
}

// Compiled neither into the shell nor into a signed plugin. Each response runs
// synchronously as a classic script, with the loader's actual document.currentScript.
const nativeScript = `(() => {
  const script = document.currentScript;
  if (!script || script.type === 'module' || new URL(script.src).origin !== location.origin) throw Error('CLASSIC_SCRIPT_REQUIRED');
  const count = name => {
    const key = 'synthetic.' + name;
    sessionStorage.setItem(key, String(Number(sessionStorage.getItem(key) || '0') + 1));
  };
  const pluginId = 'fixture.workspace';
  window.__OPSWEAVE_REMOTES__[pluginId] = {
    pluginId,
    register(host) {
      if (host.pluginId !== pluginId || host.renderer !== 'zeus-v1' || host.signal.aborted ||
          !Object.isFrozen(host) || !Object.isFrozen(host.api) || 'csrfToken' in host) throw Error('INVALID_HOST');
      const mount = marker => container => {
        count('mounted');
        const section = document.createElement('section');
        section.dataset.testid = marker;
        section.lang = host.locale;
        const output = document.createElement('output');
        output.dataset.testid = 'sample-output';
        const refresh = document.createElement('button');
        refresh.type = 'button';
        refresh.dataset.testid = 'sample-refresh';
        refresh.textContent = '↻';
        const read = () => host.api.get('/api/sample').then(value => {
          count('delivered');
          output.textContent = value.reading;
        }, error => {
          count(error.code === 'CANCELLED' ? 'cancelled' : 'failed');
          if (!host.signal.aborted) output.textContent = error.code;
        });
        refresh.addEventListener('click', read);
        host.signal.addEventListener('abort', () => count('aborted'), { once: true });
        section.append(output, refresh);
        container.appendChild(section);
        read();
        return () => {
          count('disposed');
          refresh.removeEventListener('click', read);
          section.remove();
          // A method retained by an old activation must reject before sending.
          host.api.get('/api/retired').then(() => count('unexpected'), error => {
            if (error.code === 'CANCELLED') count('blocked');
          });
        };
      };
      return { components: { 'native-page': mount('sample-page'), 'native-detail': mount('sample-detail') } };
    }
  };
})();`;

const counterScript = `(() => {
  const pluginId = 'fixture.counter';
  window.__OPSWEAVE_REMOTES__[pluginId] = {
    register(host) {
      if (host.pluginId !== pluginId || host.renderer !== 'zeus-v1' || host.signal.aborted || 'csrfToken' in host) {
        throw Error('INVALID_HOST');
      }
      return { components: { 'counter-page': container => {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.testid = 'sample-counter';
        button.textContent = '0';
        const increment = () => { button.textContent = String(Number(button.textContent) + 1); };
        button.addEventListener('click', increment);
        container.appendChild(button);
        return () => {
          button.removeEventListener('click', increment);
          button.remove();
          sessionStorage.setItem('synthetic.unmounted', '1');
        };
      } } };
    }
  };
})();`;

export function deferred() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

export async function setupExtensions(page: Page, baseURL?: string) {
  const port = Number(process.env.OPS_ZEUS_VISUAL_PORT || '4174');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid preview port');
  const origin = 'http://127.0.0.1:' + port;
  expect(baseURL).toBe(origin);
  const state = {
    extensions: catalog(), authenticated: true, platform: true, granted: true, userId,
    lists: 0, sessions: 0, logins: 0, logouts: 0, documents: 0, reads: 0,
    logoutLost: false, pendingLogout: undefined as Promise<void> | undefined,
    scripts: [] as string[], failures: [] as string[], paused: undefined as Promise<void> | undefined,
  };
  const session = () => ({
    user: { id: state.userId, email: 'reader@example.invalid', displayName: 'Local reader', role: state.platform ? 'admin' : 'viewer' },
    csrfToken: csrf,
    access: {
      allowedSurfaces: state.platform ? ['admin', 'workspace'] : ['workspace'],
      capabilities: state.platform ? ['platform:access', 'workspace:access'] : ['workspace:access'],
    },
    applications: state.granted ? { applications: [{
      applicationId: 'opsweave.ops', displayName: 'OpsWeave Operations', surfacePrefix: '/app', permissions: ['observability.read'],
    }], denied: [] } : { applications: [], denied: ['opsweave.ops'] },
  });
  page.on('pageerror', error => state.failures.push(error.name));
  await page.context().routeWebSocket('**/*', socket => {
    state.failures.push('unexpected WebSocket');
    return socket.close();
  });
  await page.context().route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const block = (why: string) => {
      state.failures.push(why);
      return route.abort('blockedbyclient');
    };
    const send = (json: unknown, status = 200) => route.fulfill({ json, status, headers: { 'cache-control': 'no-store' } });
    if (url.origin !== origin) return block('unexpected origin');
    if (method === 'GET' && path.startsWith('/app/') && ['document', 'stylesheet', 'script', 'font', 'image'].includes(request.resourceType())) {
      if (request.isNavigationRequest()) state.documents++;
      return route.continue();
    }
    if (method === 'POST' && path === '/api/v1/auth/login' && !state.authenticated) {
      state.authenticated = true;
      state.logins++;
      return send(session());
    }
    if (method === 'GET' && path === '/api/v1/auth/me') {
      state.sessions++;
      return state.authenticated ? send(session()) : send({ code: 'UNAUTHENTICATED' }, 401);
    }
    if (!state.authenticated) return block('request after logout');
    if (method === 'POST' && path === '/api/v1/auth/logout' && request.headers()['x-csrf-token'] === csrf) {
      state.logouts++;
      if (state.pendingLogout) await state.pendingLogout;
      if (state.logoutLost) return route.abort('failed');
      state.authenticated = false;
      return route.fulfill({ status: 204, body: '' });
    }
    if (method !== 'GET' || !state.granted) return block('outside workspace grant');
    if (path === '/api/v1/version' && new URL(page.url()).pathname === '/app/home') return send({ version });
    if (path === '/api/v1/extensions') {
      state.lists++;
      return send(state.extensions);
    }
    if (path.startsWith('/assets/')) {
      const entry = state.extensions.find(item => path === item.assetBase + '/' + item.remoteEntry);
      if (!entry || entry.pluginId === admin || request.resourceType() !== 'script') return block('invalid script request');
      state.scripts.push(entry.pluginId);
      return route.fulfill({ contentType: 'text/javascript', body: entry.pluginId === native ? nativeScript : counterScript });
    }
    if (path === gateway && state.extensions.some(item => item.pluginId === native)) {
      const reading = ++state.reads;
      if (state.paused) await state.paused;
      return send({ reading: 'sample-' + reading });
    }
    return block('unexpected gateway or service path');
  });
  return state;
}

export const nativeId = native;
export const counterId = counter;
