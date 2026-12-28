import type { Extension } from '@opsweave/platform-client/contracts';

export interface RemoteHost {
  readonly pluginId: string;
  readonly version: string;
  readonly activationRevision: number;
  readonly renderer: 'zeus-v1';
  readonly signal: AbortSignal;
  readonly locale: 'en' | 'zh-CN';
  readonly api: {
    get(path: string): Promise<unknown>;
    post(path: string, body: unknown, idempotencyKey?: string): Promise<unknown>;
  };
}

const NATIVE_ENTRY = 'frontend/remoteEntry.zeus-v1.js';
const REGISTRY = '__OPSWEAVE_REMOTES__';
const TIMEOUT_MS = 10_000;
type Code = 'CANCELLED' | 'TIMEOUT' | 'INVALID_ASSET' | 'RELOAD_REQUIRED' | 'LOAD_FAILED'
  | 'INVALID_REGISTRATION' | 'NO_COMPONENT' | 'MOUNT_FAILED';
class RemoteError extends Error {
  constructor(readonly code: Code) { super(code); }
}

function safeKey(key: string): boolean {
  return typeof key === 'string' && !!key.trim() && key !== 'prototype' && !Object.hasOwn(Object.prototype, key);
}

/** A manifest path on the activated publisher's asset route, never resolved against document.baseURI. */
export function isRemoteAsset(extension: Extension): boolean {
  try {
    const { pluginId, version, publisher, activationRevision, remoteEntry, assetBase } = extension;
    if (!safeKey(pluginId) || !/^[a-z0-9][a-z0-9.-]{2,100}$/.test(pluginId)
      || typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)
      || !Number.isSafeInteger(activationRevision) || activationRevision <= 0) return false;
    if (typeof publisher !== 'string' || publisher.length < 3 || new TextEncoder().encode(publisher).length > 96
      || /[\\/\u0000-\u001f\u007f]/.test(publisher)) return false;
    // Kernel urlencoding::encode escapes these five additional characters.
    const encoded = encodeURIComponent(publisher).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    if (assetBase !== '/assets/' + encoded + '/' + pluginId + '/' + version) return false;
    return remoteEntry === NATIVE_ENTRY;
  } catch {
    return false;
  }
}

interface Attempt {
  fingerprint: string;
  loading?: Promise<void>;
  script?: HTMLScriptElement;
  module?: object;
  register?: (host: RemoteHost) => unknown;
}

// This memory belongs to a single document. Removing a script cannot undo its effects.
const attempts = new Map<string, Attempt>();
let invalidated = false;
let current: { pluginId: string; dispose(): void; fail(): void } | undefined;

function own(object: unknown, key: string): unknown {
  if (!object || typeof object !== 'object') return undefined;
  return Object.getOwnPropertyDescriptor(object, key)?.value;
}

function fingerprint(extension: Extension): string {
  const { publisher, pluginId, version, activationRevision, remoteEntry, assetBase, contributions, rejections } = extension;
  return JSON.stringify([publisher, pluginId, version, activationRevision, remoteEntry, assetBase, contributions, rejections]);
}

function invalidate() {
  invalidated = true;
  // Avoid re-entering a component or register() in the middle of its own call.
  queueMicrotask(() => current?.fail());
}

// Never accept an inherited, pre-seeded,
// repeated, wrong-id or late registration, including a write by another in-flight script.
const registry = new Proxy<Record<string, unknown>>(Object.create(null), {
  set(target, id, value) {
    const attempt = typeof id === 'string' ? attempts.get(id) : undefined;
    const register = own(value, 'register');
    if (!attempt?.script || document.currentScript !== attempt.script || attempt.module
      || typeof register !== 'function' || (Object.hasOwn(value, 'pluginId') && own(value, 'pluginId') !== id)) {
      invalidate();
      return true;
    }
    attempt.module = value;
    attempt.register = register as Attempt['register'];
    target[id as string] = value;
    return true;
  },
  defineProperty() { invalidate(); return false; },
  setPrototypeOf() { invalidate(); return false; },
  deleteProperty() { invalidate(); return false; },
});

function registryIntact(): boolean {
  return own(window, REGISTRY) === registry
    && [...attempts.values()].every(entry => !entry.module || entry.register === own(entry.module, 'register'));
}

export function hasRemoteCode(): boolean {
  return invalidated || attempts.size > 0;
}

export function requiresRemoteReload(extensions: readonly Extension[]): boolean {
  if (invalidated) return true;
  if (!attempts.size) return false;
  for (const [id, attempt] of attempts) {
    const active = extensions.filter(item => item.pluginId === id);
    if (active.length !== 1 || !isRemoteAsset(active[0]) || fingerprint(active[0]) !== attempt.fingerprint) return true;
  }
  return !registryIntact();
}

function load(extension: Extension, attempt: Attempt): Promise<void> {
  const { pluginId, assetBase, remoteEntry } = extension;
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => finish('TIMEOUT'), TIMEOUT_MS);

    function finish(error?: Code) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const script = attempt.script;
      if (script) {
        script.onload = script.onerror = null;
        script.remove();
        attempt.script = undefined;
      }
      if (!error) return resolve();
      if (error === 'TIMEOUT' || error === 'INVALID_REGISTRATION' || error === 'RELOAD_REQUIRED') invalidate();
      // A confirmed network failure before registration may retry the exact same activation.
      if (error === 'LOAD_FAILED' || error === 'CANCELLED') attempt.loading = undefined;
      reject(new RemoteError(error));
    }

    function append() {
      if (done) return;
      if (current?.pluginId !== pluginId) return finish('CANCELLED');
      const src = window.location.origin + assetBase + '/' + remoteEntry;
      if (invalidated || !registryIntact() || [...document.scripts].some(script => script.src === src)) {
        return finish('RELOAD_REQUIRED');
      }
      const script = document.createElement('script');
      attempt.script = script;
      script.async = true;
      script.dataset.opsweaveRemote = assetBase + '/' + remoteEntry;
      script.src = src;
      script.onload = () => {
        if (invalidated || !registryIntact() || !attempt.register || script.src !== src) finish('INVALID_REGISTRATION');
        else finish();
      };
      script.onerror = () => finish(attempt.module ? 'INVALID_REGISTRATION' : 'LOAD_FAILED');
      document.head.appendChild(script);
    }

    // Set attempt.loading before even a synchronous append failure can settle this operation.
    void Promise.resolve().then(append).catch(() => finish('RELOAD_REQUIRED'));
  });
}

function activation(extension: Extension) {
  if (invalidated) throw new RemoteError('RELOAD_REQUIRED');
  if (attempts.size === 0) {
    if (REGISTRY in window) {
      invalidate();
      throw new RemoteError('RELOAD_REQUIRED');
    }
    Object.defineProperty(window, REGISTRY, { value: registry, configurable: true, writable: true });
  }
  const key = fingerprint(extension);
  const attempt = attempts.get(extension.pluginId) ?? { fingerprint: key };
  if (!registryIntact() || attempt.fingerprint !== key) {
    invalidate();
    throw new RemoteError('RELOAD_REQUIRED');
  }
  attempts.set(extension.pluginId, attempt);
  attempt.loading ??= load(extension, attempt);
  return { attempt, loading: attempt.loading };
}

// A settings section is never an independent entry point. Its owner must be
// the same approved v1 page selected by the host, in this exact activation.
function declared(extension: Extension, component: string, parent?: string) {
  const entries = extension.contributions;
  if (!Array.isArray(entries)) return false;
  const matches = entries.filter(item => item?.id === component);
  if (matches.length !== 1) return false;
  const [entry] = matches;
  if (parent === undefined) return /^route\.page\.v[12]$/.test(entry.kind);
  const pages = entries.filter(item => item?.id === parent && item.kind === 'route.page.v1');
  const admin = (part: typeof entry) => (part.surface === undefined || part.surface === 'admin')
    && part.titleKey === undefined && (part.requiredCapabilities === undefined
      || (Array.isArray(part.requiredCapabilities) && !part.requiredCapabilities.length));
  return pages.length === 1 && safeKey(parent) && admin(pages[0]) && admin(entry)
    && entry.kind === 'settings.section.v1' && typeof entry.path === 'string'
    && typeof pages[0].path === 'string' && pages[0].path.startsWith('/ext/')
    && entry.path.startsWith(pages[0].path + '/') && entry.path.length > pages[0].path.length + 1;
}

/** Only call after matching the current session's visible page. A later view supersedes this one. */
export async function mountRemote(
  extension: Extension, contributionId: string, container: HTMLElement, host: RemoteHost, parent?: string,
): Promise<() => void> {
  const { pluginId, version, activationRevision, signal, locale } = host;
  if (signal.aborted) throw new RemoteError('CANCELLED');
  if (!isRemoteAsset(extension) || !/^https?:$/.test(window.location.protocol)
    || pluginId !== extension.pluginId || version !== extension.version || activationRevision !== extension.activationRevision
    || host.renderer !== 'zeus-v1' || (locale !== 'en' && locale !== 'zh-CN')
    || container.ownerDocument !== document || !safeKey(contributionId)
    || !declared(extension, contributionId, parent)
    || (extension.rejections !== undefined && (!Array.isArray(extension.rejections)
      || extension.rejections.some(item => !item || item.contributionId === contributionId || item.contributionId === parent)))) {
    throw new RemoteError('INVALID_ASSET');
  }

  current?.dispose();
  if (signal.aborted) throw new RemoteError('CANCELLED');
  const controller = new AbortController();
  let cleanup: (() => void) | undefined;
  let cancel: (() => void) | undefined;
  function dispose() {
    if (controller.signal.aborted) return;
    current = undefined;
    signal.removeEventListener('abort', dispose);
    controller.abort();
    cancel?.();
    try { cleanup?.(); } catch { invalidate(); }
    container.replaceChildren();
  }
  function fail() {
    if (controller.signal.aborted || !cleanup) return;
    dispose();
    container.dispatchEvent(new Event('opsweave:remote-error'));
  }
  function check() {
    if (signal.aborted || controller.signal.aborted) throw new RemoteError('CANCELLED');
    if (invalidated || !registryIntact()) throw new RemoteError('RELOAD_REQUIRED');
  }
  // Revoke even a captured method. A result settling after disposal no longer belongs to this view.
  async function invoke(call: () => Promise<unknown>) {
    check();
    try { return await call(); } finally { check(); }
  }
  const api = Object.freeze({
    get: (path: string) => invoke(() => host.api.get(path)),
    post: (path: string, body: unknown, key?: string) => invoke(() => host.api.post(path, body, key)),
  });
  current = { pluginId, dispose, fail };
  signal.addEventListener('abort', dispose, { once: true });

  let stage: Code = 'LOAD_FAILED';
  try {
    const { attempt, loading } = activation(extension);
    const cancelled = new Promise<never>((_, reject) => { cancel = () => reject(new RemoteError('CANCELLED')); });
    await Promise.race([loading, cancelled]);
    check();
    if (attempt.fingerprint !== fingerprint(extension)) {
      invalidate();
      throw new RemoteError('RELOAD_REQUIRED');
    }
    stage = 'INVALID_REGISTRATION';
    const scoped: RemoteHost = Object.freeze({
      pluginId, version, activationRevision, api, locale, renderer: 'zeus-v1', signal: controller.signal,
    });
    if (!attempt.register) throw new RemoteError(stage);
    const registration = Reflect.apply(attempt.register, attempt.module, [scoped]);
    if (registration instanceof Promise) {
      void registration.catch(() => {});
      invalidate();
      throw new RemoteError(stage);
    }
    check();
    if (!registration || typeof registration !== 'object' ||
      (Object.hasOwn(registration, 'pluginId') && own(registration, 'pluginId') !== pluginId)) {
      throw new RemoteError(stage);
    }
    const component = own(own(registration, 'components'), contributionId);
    if (typeof component !== 'function') {
      throw new RemoteError('NO_COMPONENT');
    }
    stage = 'MOUNT_FAILED';
    const teardown: unknown = component(container);
    if (typeof teardown !== 'function') {
      if (teardown instanceof Promise) void teardown.catch(() => {});
      invalidate();
      throw new RemoteError('MOUNT_FAILED');
    }
    // A plugin can synchronously cause navigation during render.
    if (controller.signal.aborted) teardown();
    cleanup = () => teardown();
    check();
    return dispose;
  } catch (cause) {
    // A failed native render may have installed listeners without returning a way to remove them.
    if (stage === 'MOUNT_FAILED' && !cleanup) invalidate();
    dispose();
    if (cause instanceof RemoteError) throw cause;
    throw new RemoteError(stage);
  }
}
