import { createContext, createEffect, createMemo, createSignal, For, inject, onCleanup, provide, type JSXValue } from '@zeus-js/zeus';
import type { Extension } from '@opsweave/platform-client/contracts';
import type { AccessInfo, Surface } from '@opsweave/platform-client/core/access';
import { translate, type Locale, type MessageKey } from '@opsweave/platform-client/core/messages';
import { api } from '@opsweave/platform-client/core/transport';
import { collectContributions, resolveExtensionRoute, visibleContributions } from '../extension-core';
import { hasRemoteCode, isRemoteAsset, mountRemote, requiresRemoteReload, type RemoteHost } from './remote-loader';
import './extension-host.css';

// A script cannot be unloaded by removing its tag. When the shell unmounts
// for logout, wait for the server attempt before replacing the document.
let leaving = false;
const login = (surface: Surface) => surface === 'admin' ? '/admin/login' : '/app/login';
const uncertain = '#logout-unconfirmed';
export function consumeLogoutNotice(surface: Surface) {
  if (location.pathname !== login(surface) || location.hash !== uncertain) return false;
  history.replaceState(history.state, '', login(surface));
  return true;
}

export async function signOutExtensions(surface: Surface, end: () => Promise<void>, failed: () => boolean) {
  if (leaving) return true;
  if (!hasRemoteCode()) { await end(); return false; }
  leaving = true;
  document.body.inert = true;
  let confirmed = false;
  try {
    await end();
    confirmed = !failed();
  } finally {
    location.replace(login(surface) + (confirmed ? '' : uncertain));
  }
  return true;
}

interface Authority {
  key: string;
  access: AccessInfo;
  verifying: boolean;
  allowed: boolean;
}

interface HostOptions {
  surface: Surface;
  scope(): Authority;
  locale(): Locale;
  path(): string;
  navigate(path: string): void;
  unauthorized(): void;
  gateway(pluginId: string, signal: AbortSignal, reviewing: () => Promise<void> | undefined): RemoteHost['api'];
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_.-]+$/.test(v)
  && !['__proto__', 'constructor', 'prototype'].includes(v);

export function validCatalog(data: unknown): data is Extension[] {
  if (!Array.isArray(data)) return false;
  const plugins = new Set<string>();
  for (const row of data) {
    if (!object(row) || !id(row.pluginId) || plugins.has(row.pluginId) || !Array.isArray(row.contributions)) return false;
    if (typeof row.publisher !== 'string' || typeof row.assetBase !== 'string' || typeof row.version !== 'string'
      || typeof row.remoteEntry !== 'string' || !isRemoteAsset(row as unknown as Extension)) return false;
    plugins.add(row.pluginId);
    const ids = new Set<string>();
    for (const part of row.contributions) {
      if (!object(part) || !id(part.id) || ids.has(part.id) || typeof part.kind !== 'string' || typeof part.path !== 'string') return false;
      ids.add(part.id);
    }
    if (row.rejections !== undefined && (!Array.isArray(row.rejections) || !row.rejections.every(entry => object(entry)
      && entry.pluginId === row.pluginId && typeof entry.code === 'string' && typeof entry.contributionId === 'string'))) return false;
  }
  return true;
}

// Only metadata belongs to a response. Never retain route decisions, visible
// links or an authority in the index. The host owns this private copy until
// the next accepted response or invalidation, even if the caller reuses its array.
function snapshot(owner: string, source: Extension[]) {
  try {
    const entries = structuredClone(source);
    return Object.freeze({ owner, entries, catalog: collectContributions(entries) });
  } catch {
    // A malformed or uncopyable response must invalidate the previous view.
    return null;
  }
}

type Snapshot = NonNullable<ReturnType<typeof snapshot>>;

function resolve(index: Snapshot, auth: Authority, surface: Surface, path: string) {
  if (!auth.allowed || index.owner !== auth.key) return null;
  const result = resolveExtensionRoute(index.catalog, auth.access, surface, path);
  if (result.kind !== 'match') return null;
  const contribution = result.contribution;
  const extension = index.entries.find(item => item.pluginId === contribution.pluginId)!;
  // An exact admin settings section may refine a visible v1 page. Never let
  // another plugin or a withheld section claim the matched page.
  const sections = surface === 'admin' && contribution.version === 1
    ? extension.contributions.filter(row => row.kind === 'settings.section.v1' && '/admin' + row.path === path) : [];
  if (sections.length) {
    const [section] = sections;
    if (sections.length !== 1 || (section.surface !== undefined && section.surface !== 'admin')
      || section.titleKey !== undefined || (section.requiredCapabilities !== undefined
        && (!Array.isArray(section.requiredCapabilities) || section.requiredCapabilities.length))
      || extension.rejections?.some(r => r.contributionId === section.id)) return null;
    return { extension, component: section.id, parent: contribution.id };
  }
  return { extension, component: contribution.id };
}

const Context = createContext<ReturnType<typeof createHost> | null>(null);
function hostContext() {
  const host = inject(Context, null);
  if (!host) throw new Error('MISSING_EXTENSION_HOST');
  return host;
}

export function provideExtensions(options: HostOptions) {
  provide(Context, createHost(options));
}

function createHost(options: HostOptions) {
  const { surface, scope, path, locale } = options;
  const t = (key: MessageKey) => translate(locale(), key);
  const outlet = createMemo(() => path().startsWith((surface === 'admin' ? '/admin' : '/app') + '/ext/'));
  const [expanded, setExpanded] = createSignal(false);
  const [items, setItems] = createSignal<Snapshot | null>(null);
  const [error, setError] = createSignal<MessageKey | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [revision, refresh] = createSignal(0);
  const [visible, setVisible] = createSignal(document.visibilityState !== 'hidden');
  const visibility = () => setVisible(document.visibilityState !== 'hidden');
  document.addEventListener('visibilitychange', visibility);
  let disposed = false;
  let root: (() => void) | null = null;
  let reloading = false;
  let owner = scope().key;
  let review: { promise: Promise<void>; release(): void } | undefined;
  function reviewing() {
    if (!scope().verifying && !loading()) return undefined;
    if (!review) {
      let release!: () => void;
      const promise = new Promise<void>(done => { release = done; });
      review = { promise, release };
    }
    return review.promise;
  }
  function settle() {
    review?.release();
    review = undefined;
  }
  function stop() {
    const close = root;
    root = null;
    close?.();
  }
  function reload() {
    if (reloading || leaving) return;
    reloading = true;
    stop();
    setItems(null);
    window.location.reload();
  }
  onCleanup(() => {
    disposed = true;
    settle();
    document.removeEventListener('visibilitychange', visibility);
    stop();
    if (hasRemoteCode()) reload();
  });

  // No remote script on shell startup. A menu fetches only metadata. For a
  // mounted route, re-read on foreground verification even if grants did not change.
  createEffect(() => {
    const auth = scope();
    const wanted = outlet() || expanded() || hasRemoteCode();
    revision();
    if (disposed || reloading || leaving) return;
    if (auth.key !== owner || !auth.allowed) {
      owner = auth.key;
      stop();
      setItems(null);
      if (hasRemoteCode()) return reload();
    }
    if (!wanted || !auth.allowed || !visible()) {
      setLoading(false);
      setItems(null);
      return;
    }
    if (auth.verifying) return;
    const current = new AbortController();
    const timeout = setTimeout(() => current.abort(), 5_000);
    let expired = false;
    onCleanup(() => { expired = true; clearTimeout(timeout); current.abort(); });
    setLoading(true);
    setError(null);
    void api.outcome<unknown>('/api/v1/extensions', { signal: current.signal, mode: 'same-origin', redirect: 'error', cache: 'no-store' })
      .catch(() => null).then(reply => {
        clearTimeout(timeout);
        if (expired || disposed || reloading || scope().key !== auth.key) return;
        if (reply?.kind === 'http' && reply.status === 401) return options.unauthorized();
        if (reply?.kind === 'value' && validCatalog(reply.value)) {
          if (requiresRemoteReload(reply.value)) return reload();
          const index = snapshot(auth.key, reply.value);
          if (index) {
            setItems(index);
            setLoading(false);
            return;
          }
        }
        stop();
        setItems(null);
        setError(current.signal.aborted ? 'web.error.timeout' : reply?.kind === 'http' && reply.status === 403
          ? 'state.forbidden' : reply?.kind === 'offline' ? 'state.unreachable' : 'web.error.invalid');
        setLoading(false);
      });
  });

  // Check once the reactive effects have handed verification over to the
  // catalog read. Releasing between those steps could deliver a stale reply.
  createEffect(() => {
    if (!scope().verifying && !loading()) queueMicrotask(() => {
      if (!disposed && !scope().verifying && !loading()) settle();
    });
  });

  const links = createMemo(() => {
    const index = items();
    const auth = scope();
    if (!index || !auth.allowed || index.owner !== auth.key) return [];
    const seen = new Set<string>();
    return visibleContributions(index.catalog.accepted, auth.access, surface).filter(row => {
      if (row.kind !== 'navigation.item' || seen.has(row.href)) return false;
      const matched = resolve(index, auth, surface, row.href);
      if (matched?.extension.pluginId !== row.pluginId) return false;
      seen.add(row.href);
      return true;
    });
  });

  function observe(element: () => HTMLElement | null) {
    // The view owns the effect. Clearing the DOM and revoking the signal
    // precede all asynchronous resolutions, including a slow script download.
    let mounted = '';
    createEffect(() => {
      const container = element();
      if (!container) return;
      const auth = scope();
      const index = items();
      const current = path();
      const language = locale();
      const match = index && resolve(index, auth, surface, current);
      if (!match || reloading || disposed || leaving) {
        mounted = '';
        stop();
        return;
      }
      const { extension, component } = match;
      const key = JSON.stringify([auth.key, current, component, language, extension.pluginId, extension.activationRevision]);
      if (mounted === key || auth.verifying) return;
      mounted = key;
      stop();
      const controller = new AbortController();
      const { signal } = controller;
      const host: RemoteHost = Object.freeze({
        pluginId: extension.pluginId, version: extension.version, activationRevision: extension.activationRevision,
        renderer: 'zeus-v1', locale: language, signal, api: options.gateway(extension.pluginId, signal, reviewing),
      });
      let dispose: (() => void) | undefined;
      root = () => {
        controller.abort();
        try { dispose?.(); } finally { container.replaceChildren(); }
      };
      function fail() {
        if (signal.aborted) return;
        stop();
        setError('extensions.rejected.title');
      }
      container.addEventListener('opsweave:remote-error', fail, { signal, once: true });
      // On a menu click the ref may still belong to an inert template.
      // Wait for insertion, then recheck ownership before downloading a script.
      queueMicrotask(() => {
        if (signal.aborted) return;
        if (!container.isConnected || container.ownerDocument !== document) return fail();
        void mountRemote(extension, component, container, host, match.parent).then(fn => {
          if (signal.aborted) fn();
          else dispose = fn;
        }, fail);
      });
    });
  }

  const allowed = createMemo(() => {
    const index = items();
    return !!(index && resolve(index, scope(), surface, path()));
  });
  function retry() {
    if (requiresRemoteReload(items()?.entries ?? [])) return reload();
    stop();
    setItems(null);
    refresh(n => n + 1);
  }
  return { t, outlet, path, links, setExpanded, loading, error, allowed, observe, retry, navigate: options.navigate, stop };
}

function Links(): JSXValue {
  const h = hostContext();
  function go(event: MouseEvent, href: string) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    h.navigate(href);
  }
  return (
    <div class="zeus-ext-links">
      <For each={h.links()} by={item => item.href}>{item =>
        <a class="text-link" href={item.href} aria-current={item.href === h.path() ? 'page' : undefined}
          onClick={(event: MouseEvent) => go(event, item.href)}>{item.pluginId}</a>}
      </For>
    </div>
  );
}

export function ExtensionMenu(): JSXValue {
  const h = hostContext();
  const toggle = (event: Event) => h.setExpanded((event.currentTarget as HTMLDetailsElement).open);
  return <div class="zeus-ext-menu">{!h.outlet() ? <details onToggle={toggle}>
    <summary data-testid="extensions-menu">{h.t('nav.section.extensions')}</summary>
    {h.loading() ? <p role="status">{h.t('state.loading')}</p> : null}
    {!h.loading() && !h.links().length ? <p>{h.t(h.error() ?? 'state.noData')}</p> : null}
    <Links />
  </details> : null}</div>;
}

export function ExtensionPage(): JSXValue {
  const h = hostContext();
  const [container, setContainer] = createSignal<HTMLElement | null>(null);
  h.observe(container);
  onCleanup(() => { h.setExpanded(false); h.stop(); });
  return <div class="page-stack zeus-ext-page">
    <nav aria-label={h.t('nav.section.extensions')}><Links /></nav>
    {h.loading() && !h.allowed() ? <p role="status">{h.t('state.loading')}</p> : null}
    {h.error() || (!h.loading() && !h.allowed()) ? <div class="panel panel-pad" data-testid="extension-denied">
      <h1>{h.t(h.error() ?? 'extensions.empty.routeNotFound.title')}</h1>
      <button type="button" class="text-link" data-testid="extension-retry" onClick={h.retry}>{h.t('action.retry')}</button>
    </div> : null}
    <div data-testid="extension-root" ref={(node: HTMLElement | null) => { setContainer(node); }} />
  </div>;
}
