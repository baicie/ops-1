// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Extension } from '@opsweave/platform-client/contracts';
import type { RemoteHost } from './remote-loader';

const id = 'fixture.remote';
const native = 'frontend/remoteEntry.zeus-v1.js';
const legacy = 'frontend/remoteEntry.js';
const registryName = '__OPSWEAVE_REMOTES__';
const original: Extension = {
  pluginId: id, publisher: 'test team', version: '1.0.0', activationRevision: 1,
  assetBase: '/assets/test%20team/fixture.remote/1.0.0', remoteEntry: native,
  contributions: [{ id: 'page', kind: 'route.page.v1', path: '/ext/fixture/page', surface: 'admin' }],
};
const scripts = () => document.querySelectorAll<HTMLScriptElement>('script[data-opsweave-remote]');
const registry = () => Reflect.get(window, registryName) as Record<string, unknown>;
const render = (component: unknown) => ({ register: () => ({ components: { page: component } }) });

let loader: typeof import('./remote-loader');
let container: HTMLElement;
let controller: AbortController;
let host: RemoteHost;
beforeEach(async () => {
  vi.resetModules();
  loader = await import('./remote-loader');
  controller = new AbortController();
  container = document.createElement('div');
  document.body.append(container);
  host = {
    pluginId: id, version: original.version, activationRevision: 1,
    renderer: 'zeus-v1', signal: controller.signal, locale: 'en',
    api: { get: vi.fn(async () => 1), post: vi.fn(async () => 2) },
  };
});
afterEach(() => {
  controller.abort();
  vi.restoreAllMocks();
  vi.useRealTimers();
  Reflect.deleteProperty(window, registryName);
  document.head.replaceChildren();
  document.body.replaceChildren();
});

function mount(extension: Extension = original, current = host) {
  return loader.mountRemote(extension, 'page', container, current);
}

// Simulate only the browser registration and load events. No script is fetched or evaluated.
function register(script: HTMLScriptElement, module: unknown, plugin = id) {
  const owner = vi.spyOn(document, 'currentScript', 'get').mockReturnValue(script);
  try { registry()[plugin] = module; } finally { owner.mockRestore(); }
}
function finish(script: HTMLScriptElement, module: unknown) {
  register(script, module);
  script.dispatchEvent(new Event('load'));
}
async function pendingScript() {
  await vi.waitFor(() => { expect(scripts()).toHaveLength(1); }, { timeout: 4_000, interval: 10 });
  return scripts()[0];
}

describe('activated asset and ownership checks', () => {
  it('validates the complete asset tuple and recognizes only the canonical native entry', () => {
    expect(loader.isRemoteAsset(original)).toBe(true);
    for (const remoteEntry of [
      legacy, 'frontend/dist/main-1.js',
      'remoteEntry.js', '/frontend/main.js', 'frontend/../x.js', 'frontend/./x.js', 'frontend/%2e/x.js',
      'frontend/x.js?a=.js', 'frontend/x.js#x.js', 'frontend//x.js', 'frontend/x\\y.js',
      'frontend/remoteEntry.zeus-v2.js', 'frontend/dist/remoteEntry.zeus-v1.js', 'frontend/remoteEntry.zeus-v1.min.js',
    ]) expect(loader.isRemoteAsset({ ...original, remoteEntry }), remoteEntry).toBe(false);

    for (const changed of [
      { publisher: 'other' }, { pluginId: 'constructor' }, { version: '1.0.0+dev' }, { activationRevision: 0 },
      { activationRevision: 1.5 }, { assetBase: '//' + original.assetBase }, { assetBase: original.assetBase + '/' },
      { publisher: '../escaped', assetBase: '/assets/..%2Fescaped/fixture.remote/1.0.0' },
    ]) expect(loader.isRemoteAsset({ ...original, ...changed })).toBe(false);
  });

  it.each([legacy, 'frontend/dist/main-1.js', 'frontend/remoteEntry.zeus-v2.js'])(
    'refuses %s before registration or script download', async remoteEntry => {
      const append = vi.spyOn(document.head, 'appendChild');
      await expect(mount({ ...original, remoteEntry })).rejects.toMatchObject({ code: 'INVALID_ASSET' });
      expect(loader.hasRemoteCode()).toBe(false);
      expect(Reflect.has(window, registryName)).toBe(false);
      expect(append).not.toHaveBeenCalled();
    },
  );

  it('rejects stale hosts, undeclared or refused pages, unsafe ids and revoked sessions before touching globals', async () => {
    await expect(mount(original, { ...host, activationRevision: 2 })).rejects.toMatchObject({ code: 'INVALID_ASSET' });
    await expect(mount({ ...original, contributions: [] })).rejects.toMatchObject({ code: 'INVALID_ASSET' });
    const refusal = { code: 'INVALID_PATH', contributionId: 'page', pluginId: id, kind: 'route.page.v1', detail: '' };
    await expect(mount({ ...original, rejections: [refusal] })).rejects.toMatchObject({ code: 'INVALID_ASSET' });
    await expect(loader.mountRemote(original, '__proto__', container, host)).rejects.toMatchObject({ code: 'INVALID_ASSET' });
    controller.abort();
    await expect(mount()).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(loader.hasRemoteCode()).toBe(false);
    expect(registry()).toBeUndefined();
    expect(scripts()).toHaveLength(0);
  });

  it('rejects a pre-existing registry before script insertion', async () => {
    Reflect.set(window, registryName, { [id]: render(vi.fn()) });
    await expect(mount()).rejects.toMatchObject({ code: 'RELOAD_REQUIRED' });
    expect(loader.requiresRemoteReload([original])).toBe(true);
    expect(scripts()).toHaveLength(0);
  });

  it.each(['inherited', 'wrong id', 'foreign script', 'repeated'])('rejects %s registration', async (scenario) => {
    const pending = mount();
    const script = await pendingScript();
    const component = vi.fn();
    if (scenario === 'inherited') register(script, Object.create(render(component)));
    if (scenario === 'wrong id') register(script, render(component), 'different.id');
    if (scenario === 'foreign script') register(document.createElement('script'), render(component));
    if (scenario === 'repeated') {
      register(script, render(component));
      register(script, render(component));
    }
    script.dispatchEvent(new Event('load'));
    await expect(pending).rejects.toMatchObject({ code: 'INVALID_REGISTRATION' });
    expect(component).not.toHaveBeenCalled();
    expect(loader.requiresRemoteReload([original])).toBe(true);
  });

  it('does not invoke inherited or getter component entries', async () => {
    const inherited = vi.fn();
    const getter = vi.fn();
    const pending = mount();
    const table = Object.create({ page: inherited });
    finish(await pendingScript(), { register: () => ({ components: table }) });
    await expect(pending).rejects.toMatchObject({ code: 'NO_COMPONENT' });
    Object.defineProperty(table, 'page', { get: getter });
    await expect(mount()).rejects.toMatchObject({ code: 'NO_COMPONENT' });
    expect(inherited).not.toHaveBeenCalled();
    expect(getter).not.toHaveBeenCalled();
  });
});

describe('single document and view lifetimes', () => {
  it('loads a native script once and remounts per locale with only the scoped host fields', async () => {
    const base = document.createElement('base');
    base.href = 'https://example.invalid/';
    document.head.append(base);
    const cleanup = vi.fn();
    const views: RemoteHost[] = [];
    const pending = mount(original, { ...host, internal: 'private' } as RemoteHost);
    const script = await pendingScript();
    expect(script.src).toBe(location.origin + '/' + [original.assetBase.slice(1), native].join('/'));
    expect(loader.hasRemoteCode()).toBe(true);
    expect(loader.requiresRemoteReload([structuredClone(original)])).toBe(false);
    finish(script, { register(value: RemoteHost) {
      views.push(value);
      return { components: { page(el: HTMLElement) { el.textContent = value.locale; return cleanup; } } };
    } });
    const dispose = await pending;
    expect(container.textContent).toBe('en');
    expect(Object.isFrozen(views[0])).toBe(true);
    expect(views[0]).not.toHaveProperty('internal');
    expect(await views[0].api.post('/write', { value: 1 }, 'one-key')).toBe(2);
    expect(host.api.post).toHaveBeenCalledWith('/write', { value: 1 }, 'one-key');

    const next = await mount(original, { ...host, locale: 'zh-CN' });
    dispose();
    expect(views[0].signal.aborted).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('zh-CN');
    expect(scripts()).toHaveLength(0);
    controller.abort();
    next();
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(container.childNodes).toHaveLength(0);
  });

  it('shares an in-flight script and lets only the newest view register', async () => {
    const old = expect(mount()).rejects.toMatchObject({ code: 'CANCELLED' });
    const next = mount();
    await old;
    const module = { register: vi.fn(() => ({ components: { page: () => vi.fn() } })) };
    finish(await pendingScript(), module);
    (await next)();
    expect(module.register).toHaveBeenCalledTimes(1);
  });

  it('never mounts a script after cancellation, and invalidates removed or changed activations', async () => {
    const pending = mount();
    const script = await pendingScript();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    const register = vi.fn();
    finish(script, { register });
    expect(register).not.toHaveBeenCalled();
    expect(loader.requiresRemoteReload([original])).toBe(false);
    for (const list of [
      [], [original, original], [{ ...original, activationRevision: 2 }],
      [{ ...original, remoteEntry: legacy }], [{ ...original, contributions: [] }],
      [{ ...original, publisher: 'changed' }], [{ ...original, assetBase: '/assets/other' }],
    ]) expect(loader.requiresRemoteReload(list)).toBe(true);
  });

  it('revokes captured methods and discards late API results on manual disposal', async () => {
    let complete!: () => void;
    let view!: RemoteHost;
    const api = { ...host.api, get: vi.fn(() => new Promise<void>(resolve => { complete = resolve; })) };
    const pending = mount(original, { ...host, api });
    finish(await pendingScript(), { register(value: RemoteHost) { view = value; return { components: { page: () => vi.fn() } }; } });
    const dispose = await pending;
    const late = view.api.get('/read');
    dispose();
    complete();
    await expect(late).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(view.api.get('/read')).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it('revokes an active view on a late registry overwrite', async () => {
    const pending = mount();
    const cleanup = vi.fn();
    finish(await pendingScript(), render(() => cleanup));
    const dispose = await pending;
    registry()[id] = render(vi.fn());
    await Promise.resolve();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(loader.requiresRemoteReload([original])).toBe(true);
    dispose();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('rejects an asynchronous native registration even if it would return a usable page', async () => {
    const pending = mount();
    const component = vi.fn();
    finish(await pendingScript(), { register: async () => ({ components: { page: component } }) });
    await expect(pending).rejects.toMatchObject({ code: 'INVALID_REGISTRATION' });
    expect(component).not.toHaveBeenCalled();
    expect(loader.requiresRemoteReload([original])).toBe(true);
  });

  it('blocks stale registration reuse despite a matching plugin id after a revision change', async () => {
    const pending = mount();
    finish(await pendingScript(), render(() => vi.fn()));
    await pending;
    await expect(mount({ ...original, activationRevision: 2 }, { ...host, activationRevision: 2 }))
      .rejects.toMatchObject({ code: 'RELOAD_REQUIRED' });
    expect(scripts()).toHaveLength(0);
  });

  it('times out at 10 seconds, rejects any late registration and requires a fresh document', async () => {
    vi.useFakeTimers();
    const pending = expect(mount()).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(9_999);
    const script = scripts()[0];
    expect(script).toBeTruthy();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(scripts()).toHaveLength(0);
    finish(script, render(vi.fn()));
    expect(loader.requiresRemoteReload([original])).toBe(true);
    await expect(mount()).rejects.toMatchObject({ code: 'RELOAD_REQUIRED' });
  });

  it('allows an explicit retry on confirmed network failure without a renderer fallback', async () => {
    const pending = mount();
    (await pendingScript()).dispatchEvent(new Event('error'));
    await expect(pending).rejects.toMatchObject({ code: 'LOAD_FAILED' });
    expect(loader.requiresRemoteReload([original])).toBe(false);
    const retry = mount();
    finish(await pendingScript(), render(() => vi.fn()));
    (await retry)();
  });

  it('clears a partially rendered view with a missing disposer and forbids unsafe reuse', async () => {
    const pending = mount();
    finish(await pendingScript(), render((el: HTMLElement) => { el.textContent = 'partial'; }));
    await expect(pending).rejects.toMatchObject({ code: 'MOUNT_FAILED' });
    expect(container.childNodes).toHaveLength(0);
    expect(loader.requiresRemoteReload([original])).toBe(true);
  });

  it('never exposes exceptions thrown by a remote', async () => {
    const pending = mount();
    finish(await pendingScript(), { register() { throw new Error('private fixture message'); } });
    await expect(pending).rejects.toMatchObject({ code: 'INVALID_REGISTRATION', message: 'INVALID_REGISTRATION' });
    expect(container.childNodes).toHaveLength(0);
  });
});
