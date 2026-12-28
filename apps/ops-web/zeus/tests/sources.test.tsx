import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import { WorkspaceRoot } from '../src/app';
import { RequireOps, RequireSession } from '../src/pages/gate';
import { LoginPage } from '../src/pages/login';
import { SourcesPage } from '../src/pages/sources';
import { previewEndpoint } from '../src/pages/sources-config';
import { createSessionController } from '../src/session/session';
import { createObservabilitySource } from '../src/resources/observability';
import { ADMIN, authorizedBody, deniedBody, fakeHttp, flush, jsonResponse, makeFetch, pressZeusButton, visibleChange } from './support';

const access = { allowedSurfaces: ['workspace', 'admin'], capabilities: ['workspace:access', 'platform:access'] };
const plugin = {
  id: 'tools.metrics', name: 'Metrics', state: 'ACTIVE', activeVersion: '1.0', signatureState: 'VERIFIED',
  publisher: 'tools', readyInstances: 1, totalInstances: 1,
};
const capability = { pluginId: plugin.id, name: 'telemetry.metrics', major: 1, direction: 'PROVIDES' };
const replies: Record<string, unknown> = {
  plugins: [plugin, { ...plugin, id: 'other.logs', readyInstances: null, totalInstances: null, signatureState: 'UNSIGNED' }],
  capabilities: [capability, { ...capability, pluginId: 'other.logs', name: 'data.source.logs' },
    { ...capability, name: 'telemetry.traces', direction: 'REQUIRES' }, { ...capability, name: 'task.queue' }],
  'capability-grants': [{ name: capability.name, major: 1, state: 'ACTIVE' }],
  publishers: [{ publisherId: 'tools', trustState: 'TRUSTED' }],
  extensions: [],
};
type Intercept = (key: string, signal: AbortSignal) => Response | Promise<Response> | undefined;

async function mount(intercept?: Intercept, user = authorizedBody({ access })) {
  const backend = makeFetch((url, init) => {
    expect(init?.method ?? 'GET').toBe('GET');
    const key = url.pathname.slice('/api/v1/'.length);
    return intercept?.(key, init!.signal!) ?? jsonResponse(replies[key]);
  });
  vi.stubGlobal('fetch', backend.fetchImpl);
  const { http, me } = fakeHttp({ me: vi.fn(async () => user) });
  const session = createSessionController({ http });
  await session.bootstrap();
  const source = createObservabilitySource();
  const router = createRouter({
    basename: '/app',
    history: createMemoryHistory({ initialEntries: ['/app/sources'] }),
    routes: [
      { path: 'login', element: LoginPage },
      { element: RequireSession, children: [{ element: RequireOps, children: [{ path: 'sources', element: SourcesPage }] }] },
    ],
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const dispose = render(() => <WorkspaceRoot router={router} session={session} source={source} />, container);
  await flush();
  return {
    ...backend, container, me, session, router,
    dispose: () => { dispose(); router.dispose(); container.remove(); },
  };
}

describe('Sources deep link', () => {
  let app: Awaited<ReturnType<typeof mount>> | undefined;
  const find = (selector: string) => app!.container.querySelector<HTMLElement>(selector);
  const by = (id: string) => find('[data-testid="' + id + '"]');
  async function open(action: 'detail' | 'configure') {
    find('[data-connector="tools.metrics"] [data-testid="row-actions"]')!.click();
    await flush();
    find('[data-action=' + action + ']')!.click();
    await flush();
  }
  function type(id: string, value: string) {
    const input = by('sources-' + id) as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new FocusEvent('blur'));
  }
  async function refresh() {
    await pressZeusButton(by('sources-refresh'));
    await flush();
  }
  beforeEach(() => {
    vi.useFakeTimers();
    visibleChange('visible');
    localStorage.clear();
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true, value(this: HTMLDialogElement) { this.open = true; },
    });
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true, value(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event('close')); },
    });
  });
  afterEach(() => {
    app?.dispose();
    app = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    localStorage.clear();
  });

  it('reads nothing without application access, then recovers after recheck', async () => {
    app = await mount(undefined, deniedBody());
    expect(app.calls).toEqual([]);
    expect(by('access-denied-page')).not.toBeNull();
    app.me.mockResolvedValue(authorizedBody());
    await app.session.reverify(true);
    await flush();
    expect(app.calls).toHaveLength(5);
    expect(by('sources-table-panel')).not.toBeNull();
    expect(by('sources-install')).toBeNull();
  });

  it('uses model counts, distinguishes names, filters locally and preserves nulls and missing requirements', async () => {
    app = await mount();
    expect(by('sources-install')?.getAttribute('href')).toBe('/admin/plugins/install');
    expect(by('sources-unsatisfied')).not.toBeNull();
    expect(by('sources-scope')).not.toBeNull();
    const identities = [...app.container.querySelectorAll('[data-identity-key]')].map(item => item.getAttribute('data-identity-key'));
    expect(new Set(identities).size).toBe(2);
    expect(find('[data-connector="tools.metrics"]')?.dataset.trust).toBe('SOURCE_ATTESTED');
    expect(find('[data-connector="other.logs"] [data-value="NO_DATA"]')).not.toBeNull();
    const filter = by('sources-filter') as HTMLSelectElement;
    filter.value = 'UNATTESTED';
    filter.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(find('[data-connector="tools.metrics"]')).toBeNull();
    expect(find('[data-connector="other.logs"]')).not.toBeNull();
    type('search', 'no-match');
    await flush();
    expect(by('sources-clear')).not.toBeNull();
    await pressZeusButton(by('sources-clear'));
    await flush();
    expect(find('[data-connector="tools.metrics"]')).not.toBeNull();
    expect(app.calls).toHaveLength(5);
  });

  it('exposes detail, rejects invalid inputs without echo, previews only references and never saves', async () => {
    app = await mount();
    await open('detail');
    expect(by('sources-detail')).not.toBeNull();
    expect(by('sources-collection-absent')).not.toBeNull();
    await pressZeusButton(by('sources-detail-configure'));
    await flush();
    expect(by('sources-detail')).toBeNull();
    expect(by('sources-config-form')).not.toBeNull();
    type('config-endpoint', 'https://example.invalid/metrics');
    type('config-credential', 'invalid input');
    await flush();
    expect(find('[role=alert]')).not.toBeNull();
    expect((by('sources-config-credential') as HTMLInputElement).value).toBe('');
    expect(by('sources-config')?.textContent).not.toContain('invalid input');
    expect(by('sources-config-preview')).toBeNull();
    type('config-credential', 'secret://local/test');
    await flush();
    expect(by('sources-config-preview')?.textContent).toContain('secret://local/test');
    const mode = by('sources-config-mode') as HTMLSelectElement;
    mode.value = 'envVar';
    mode.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(by('sources-config-preview')).toBeNull();
    type('config-credential', 'LOCAL_METRICS');
    await flush();
    expect(by('sources-config-preview')?.textContent).toContain('LOCAL_METRICS');
    expect(by('sources-config-save')?.hasAttribute('disabled')).toBe(true);
    expect(find('form')?.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }))).toBe(false);
    await pressZeusButton(by('sources-config-close'));
    await flush();
    expect(by('sources-config')).toBeNull();
    expect(document.activeElement).toBe(find('[data-connector="tools.metrics"] [data-testid="row-actions"]'));
    expect(app.calls).toHaveLength(5);
    for (const endpoint of ['file:///x', 'https://a:b@example.invalid', 'https://example.invalid?p=q', 'https://example.invalid#x']) {
      expect(previewEndpoint(endpoint)).toBeNull();
    }
  });

  it('copies only the public ID and retires a preview when the active version changes', async () => {
    let upgraded = false;
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    app = await mount(key => upgraded && key === 'plugins'
      ? jsonResponse([{ ...plugin, activeVersion: '2.0', state: 'FAILED', readyInstances: 0 }]) : undefined);
    await open('detail');
    await pressZeusButton(by('sources-copy-id'));
    expect(writeText).toHaveBeenCalledWith(plugin.id);
    await pressZeusButton(by('sources-detail-configure'));
    await flush();
    expect(by('sources-config')).not.toBeNull();
    upgraded = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(by('sources-config')).toBeNull();
    expect(find('[data-connector="tools.metrics"] [data-indicator=error]')).not.toBeNull();
    expect(app.calls).toHaveLength(10);
  });

  it('keeps a viewer read-only even with platform access', async () => {
    app = await mount(undefined, authorizedBody({ access, user: { ...ADMIN, role: 'viewer' } }));
    expect(by('sources-install')).toBeNull();
    await open('configure');
    expect((by('sources-config-endpoint') as HTMLInputElement).readOnly).toBe(true);
    expect((by('sources-config-credential') as HTMLInputElement).readOnly).toBe(true);
    expect((by('sources-config-mode') as HTMLSelectElement).disabled).toBe(true);
  });

  it('distinguishes withheld permissions, registry failure, confirmed empty and recovered rows', async () => {
    let stage = 0;
    app = await mount(key => {
      if (!stage && key === 'capability-grants') return jsonResponse({}, 403);
      if (stage === 1 && key === 'capabilities') return jsonResponse({}, 503);
      if (stage === 2 && key === 'capabilities') return jsonResponse([]);
    });
    expect(find('[data-reach=unknown]')).not.toBeNull();
    expect(find('[data-notice=forbidden]')).not.toBeNull();
    await open('detail');
    stage++;
    await refresh();
    expect(by('sources-detail')).toBeNull();
    expect(find('[data-notice=noData]')).not.toBeNull();
    expect(find('[data-async-state=empty]')).toBeNull();
    stage++;
    await refresh();
    expect(find('[data-async-state=empty]')).not.toBeNull();
    stage++;
    await refresh();
    expect(find('[data-reach=granted]')).not.toBeNull();
  });

  it('marks the previous snapshot stale on network loss and clears it on a 403 without a management fallback', async () => {
    let attempt = 0;
    app = await mount(key => {
      if (key !== 'plugins') return;
      if (attempt === 1) throw new TypeError('network');
      if (attempt === 2) return jsonResponse({ message: 'private-detail' }, 403);
    });
    attempt++;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(find('[data-notice=stale]')).not.toBeNull();
    attempt++;
    await refresh();
    expect(find('[data-async-state=forbidden]')).not.toBeNull();
    expect(by('sources-table-panel')).toBeNull();
    expect(app.container.textContent).not.toContain('private-detail');
    expect(app.calls).toHaveLength(7);
  });

  it('drops old grants while another read hangs, without restoring a forbidden snapshot after timeout', async () => {
    let restricted = false;
    app = await mount((key, signal) => {
      if (!restricted) return;
      if (key === 'capability-grants') return jsonResponse({}, 403);
      if (key === 'publishers') return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(new DOMException('abort', 'AbortError'))));
    });
    await open('detail');
    restricted = true;
    await refresh();
    expect(by('sources-detail')).toBeNull();
    expect(find('[data-reach=granted]')).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(find('[data-reach=granted]')).toBeNull();
    expect(find('[data-async-state=error]')).not.toBeNull();
    restricted = false;
    await refresh();
    expect(find('[data-reach=granted]')).not.toBeNull();
  });

  it('closes the preview if the role changes within the same session', async () => {
    app = await mount();
    await open('configure');
    type('config-endpoint', 'https://example.invalid');
    type('config-credential', 'secret://local/test');
    app.me.mockResolvedValue(authorizedBody({ access, user: { ...ADMIN, role: 'viewer' } }));
    await app.session.reverify(true);
    await flush();
    expect(by('sources-config')).toBeNull();
    expect(by('sources-install')).toBeNull();
    expect(app.container.textContent).not.toContain('secret://local/test');
  });

  it('retains the search on repeated denial of an already hidden grant list', async () => {
    app = await mount(key => key === 'capability-grants' ? jsonResponse({}, 403) : undefined);
    type('search', 'tools.metrics');
    await vi.advanceTimersByTimeAsync(30_000);
    expect((by('sources-search') as HTMLInputElement).value).toBe('tools.metrics');
    expect(find('[data-connector="other.logs"]')).toBeNull();
    expect(find('[data-reach=unknown]')).not.toBeNull();
  });

  it('ends the active session on a secondary 401 without waiting for other endpoints', async () => {
    app = await mount(key => {
      if (key === 'publishers') return jsonResponse({}, 401);
      if (key === 'extensions') return new Promise(() => {});
    });
    expect(app.router.pathname()).toBe('/login');
    expect(app.session.state().user).toBeNull();
    expect(by('sources-page')).toBeNull();
  });

  it('shows timeout, stops while hidden, rechecks before recovery, and disposes timers', async () => {
    let first = true;
    app = await mount((key, signal) => {
      if (key !== 'plugins' || !first) return;
      first = false;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('abort', 'AbortError'))));
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(find('[data-async-state=error]')).not.toBeNull();
    visibleChange('hidden');
    await vi.advanceTimersByTimeAsync(90_000);
    expect(app.calls).toHaveLength(1);
    visibleChange('visible');
    await flush();
    expect(app.me).toHaveBeenCalledTimes(2);
    expect(by('sources-table-panel')).not.toBeNull();
    const calls = app.calls;
    app.dispose();
    app = undefined;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(calls).toHaveLength(6);
  });

  it('aborts late responses and purges the preview when the grant changes', async () => {
    let release!: (response: Response) => void;
    let pending: AbortSignal | undefined;
    let delay = false;
    app = await mount((key, signal) => {
      if (delay && key === 'capability-grants') {
        pending = signal;
        return new Promise(resolve => { release = resolve; });
      }
    });
    await open('configure');
    type('config-endpoint', 'https://example.invalid');
    type('config-credential', 'secret://local/test');
    delay = true;
    await vi.advanceTimersByTimeAsync(30_000);
    app.me.mockResolvedValue(deniedBody());
    await app.session.reverify(true);
    await flush();
    expect(pending?.aborted).toBe(true);
    release(jsonResponse(replies['capability-grants']));
    await flush();
    expect(by('sources-config')).toBeNull();
    expect(app.container.textContent).not.toContain('secret://local/test');
    expect(by('access-denied-page')).not.toBeNull();
  });
});
