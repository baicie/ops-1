import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMemoryHistory, createRouter, RouterProvider } from '@zeus-js/router';
import { createSignal, provide, render } from '@zeus-js/zeus';
import { ADMIN_NAV_ITEMS, type AdminNavItem } from '../../src/AdminNavigation';
import { AdminBreadcrumb, AdminCommand } from '../src/header-navigation';
import { setLocale, t } from '../src/messages';
import { createSession, SessionContext } from '../src/session';

const byId = (id: string) => document.querySelector<HTMLElement>('[data-testid="' + id + '"]');
const command = () => byId('command-input') as HTMLInputElement;
const active = () => command().getAttribute('aria-activedescendant');
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
const paths = () => options().map(item => item.dataset.path);
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function key(element: EventTarget, key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
  element.dispatchEvent(event);
  return event.defaultPrevented;
}
function search(query: string) {
  command().value = query;
  command().dispatchEvent(new Event('input', { bubbles: true }));
}

let dispose: (() => void) | undefined;
const fetcher = vi.fn(async (path: string) => {
  if (path !== '/api/v1/auth/me') throw new Error('Unexpected request');
  return Response.json({
    user: { id: 'viewer', displayName: 'Viewer', role: 'viewer' },
    csrfToken: 'local-fixture', applications: { applications: [], denied: [] },
    access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
  });
});

async function mount(path = '/admin/overview', initial: AdminNavItem[] = ADMIN_NAV_ITEMS) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const [pages, setPages] = createSignal(initial);
  const session = createSession();
  await session.verify();
  function Header() {
    provide(SessionContext, session);
    return (
      <header class="console-head">
        <button type="button" data-testid="origin" />
        <AdminBreadcrumb />
        <AdminCommand pages={pages()} />
      </header>
    );
  }
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    routes: [{ path: '*', element: Header }],
  });
  const stop = render(() => <RouterProvider router={router} />, root);
  dispose = () => {
    stop();
    session.dispose();
    router.dispose();
    root.remove();
    dispose = undefined;
  };
  await tick();
  return { router, session, setPages };
}

beforeEach(() => {
  localStorage.clear();
  setLocale('en');
  fetcher.mockClear();
  vi.stubGlobal('fetch', fetcher);
  // jsdom has no native top layer. Browser coverage exercises Escape, inertness and focus.
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true, value(this: HTMLDialogElement) { this.open = true; },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true, value(this: HTMLDialogElement) { this.open = false; },
  });
});

afterEach(() => {
  dispose?.();
  vi.unstubAllGlobals();
});

it('searches authorized navigation in original order by group, path, id and localized label', async () => {
  const { router } = await mount();
  byId('command-trigger')!.click();
  await tick();
  expect(document.activeElement).toBe(command());
  expect(paths()).toEqual(ADMIN_NAV_ITEMS.map(page => page.to));
  search('  RUNTIME ');
  expect(paths()).toEqual(['/admin/pipelines', '/admin/jobs', '/admin/governance']);
  search('opsCENTER');
  expect(paths()).toEqual(['/admin/ops-center']);
  search('/ADMIN/jobs');
  expect(paths()).toEqual(['/admin/jobs']);
  setLocale('zh-CN');
  search(t('nav.nodes'));
  expect(paths()).toEqual(['/admin/nodes']);
  expect(active()).toBe('command-option-nodes');
  expect(command().getAttribute('placeholder')).toBe(t('command.placeholder'));
  expect(key(command(), 'Enter', { isComposing: true })).toBe(false);
  expect(router.location().pathname).toBe('/admin/overview');
  key(command(), 'Enter');
  await tick();
  expect(router.location().pathname).toBe('/admin/nodes');
  expect(byId('command-palette')).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('wraps selection, resets on search, ignores empty Enter and restores the original focus on cancel', async () => {
  const { router } = await mount();
  const origin = byId('origin')!;
  origin.focus();
  expect(key(origin, 'K', { ctrlKey: true })).toBe(true);
  await tick();
  expect(active()).toBe('command-option-overview');
  key(command(), 'ArrowUp');
  expect(active()).toBe('command-option-opsCenter');
  expect(options().at(-1)?.getAttribute('aria-selected')).toBe('true');
  key(command(), 'ArrowDown');
  expect(active()).toBe('command-option-overview');
  key(command(), 'ArrowDown');
  search('security');
  expect(active()).toBe('command-option-access');
  search('NO DESTINATION');
  expect(active()).toBeNull();
  expect(document.querySelector('[role="status"]')?.textContent).toBe(t('command.empty'));
  key(command(), 'ArrowUp');
  key(command(), 'Enter');
  expect(router.location().pathname).toBe('/admin/overview');
  command().closest('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }));
  await tick();
  expect(document.activeElement).toBe(origin);
  expect(byId('command-palette')).toBeNull();
  expect(key(document, 'k', { metaKey: true })).toBe(true);
  await tick();
  expect(command().value).toBe('');
  expect(active()).toBe('command-option-overview');
  options()[1].dispatchEvent(new Event('pointermove', { bubbles: true }));
  expect(active()).toBe('command-option-plugins');
  options()[1].click();
  await tick();
  expect(router.location().pathname).toBe('/admin/plugins');
});

it('rejects forged, duplicate and withdrawn entries, including stale clicks during revalidation', async () => {
  const [overview, plugins, nodes] = ADMIN_NAV_ITEMS;
  const { router, session, setPages } = await mount('/admin/nodes', [
    { ...nodes, to: '/app/home' }, { ...overview, id: 'custom' }, plugins, plugins,
  ]);
  byId('command-trigger')!.click();
  await tick();
  expect(paths()).toEqual(['/admin/plugins']);
  const previous = options()[0];
  setPages([]);
  expect(byId('command-palette')).toBeNull();
  expect(key(document, 'k', { ctrlKey: true })).toBe(false);
  setPages([overview]);
  byId('command-trigger')!.click();
  await tick();
  previous.click();
  expect(paths()).toEqual(['/admin/overview']);
  const pending = session.verify();
  expect(byId('command-palette')).toBeNull();
  expect(key(document, 'k', { ctrlKey: true })).toBe(false);
  await pending;
  expect(key(document, 'k', { ctrlKey: true })).toBe(true);
  await tick();
  const option = options()[0];
  session.deny(403);
  option.click();
  await tick();
  expect(router.location().pathname).toBe('/admin/nodes');
  expect(byId('command-palette')).toBeNull();
  expect(key(document, 'k', { ctrlKey: true })).toBe(false);
});

it('does not interrupt an existing confirmation and removes shortcut bindings on disposal', async () => {
  const { router } = await mount();
  const other = document.createElement('dialog');
  document.body.appendChild(other);
  other.showModal();
  expect(key(document, 'k', { ctrlKey: true })).toBe(false);
  expect(byId('command-palette')).toBeNull();
  other.remove();
  expect(key(document, 'k', { ctrlKey: true, isComposing: true })).toBe(false);
  byId('command-trigger')!.click();
  await tick();
  await router.navigate('/admin/access');
  expect(byId('command-palette')).toBeNull();
  byId('command-trigger')!.click();
  dispose!();
  await tick();
  expect(document.querySelector('dialog')).toBeNull();
  expect(key(document, 'k', { ctrlKey: true })).toBe(false);
});

it('keeps the query and input focus across the drawer breakpoint and releases the media listener', async () => {
  const media = Object.assign(new EventTarget(), { matches: true });
  const removed = vi.spyOn(media, 'removeEventListener');
  vi.stubGlobal('matchMedia', () => media);
  await mount();
  const trigger = byId('command-trigger')!;
  trigger.focus();
  trigger.click();
  await tick();
  search('jobs');
  const dialog = command().closest('dialog')!;
  expect(dialog.matches('.ow-command-sheet')).toBe(true);
  expect(dialog.hasAttribute('aria-describedby')).toBe(false);
  media.matches = false;
  media.dispatchEvent(new Event('change'));
  expect(dialog.matches('.ow-command-dialog')).toBe(true);
  expect(dialog.getAttribute('aria-describedby')).toBe('command-hint');
  expect(document.activeElement).toBe(command());
  expect(command().value).toBe('jobs');
  dialog.querySelector('button')!.click();
  expect(removed).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(trigger);
});

it('drops active results on lost authentication and reopens empty after recovery', async () => {
  const { session } = await mount();
  byId('command-trigger')!.click();
  await tick();
  search('plugins');
  fetcher.mockRejectedValueOnce(new TypeError('offline'));
  await session.verify();
  expect(byId('command-palette')).toBeNull();
  expect(key(document, 'k', { metaKey: true })).toBe(false);
  await session.verify();
  expect(key(document, 'k', { metaKey: true })).toBe(true);
  await tick();
  expect(command().value).toBe('');
  expect(active()).toBe('command-option-overview');
});

it('links live ancestors only, with one localized current leaf and no query parameters', async () => {
  const { router } = await mount('/admin/pipelines/test-flow/editor?drop=hidden');
  const leaf = () => document.querySelector('.admin-breadcrumb [aria-current="page"]');
  const links = () => [...document.querySelectorAll('.admin-breadcrumb a')].map(a => a.getAttribute('href'));
  expect(links()).toEqual(['/admin/overview', '/admin/pipelines', '/admin/pipelines/test-flow']);
  expect(leaf()?.textContent).toBe(t('page.pipelineStudio'));
  expect(leaf()?.tagName).toBe('SPAN');
  setLocale('zh-CN');
  expect(leaf()?.getAttribute('title')).toBe(t('page.pipelineStudio'));
  await router.navigate('/admin/settings/diagnostics');
  expect(links()).toEqual(['/admin/overview', '/admin/settings']);
  expect(leaf()?.textContent).toBe(t('page.diagnostics'));
  await router.navigate('/admin/instances/hidden/logs?cursor=hidden');
  expect(links()).toEqual(['/admin/overview']);
  expect(leaf()?.textContent).toBe(t('page.instanceLogs'));
  await router.navigate('/admin/ext/hidden/nested');
  expect(links()).toEqual(['/admin/overview']);
  expect(leaf()?.textContent).toBe(t('page.extension'));
  await router.navigate('/admin/unknown/%ZZ');
  expect(leaf()?.textContent).toBe(t('notFound.empty.title'));
  expect(document.body.textContent).not.toContain('hidden');
});
