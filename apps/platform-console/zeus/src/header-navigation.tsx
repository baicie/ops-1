import { Link, useLocation, useRouter } from '@zeus-js/router';
import { createEffect, createMemo, createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { ADMIN_NAV_ITEMS, breadcrumbTrail, type AdminBreadcrumbNode, type AdminNavItem } from '../../src/AdminNavigation';
import { t } from './messages';
import { validPipelineId } from './pipelines-model';
import { useSession } from './session';
import './header-navigation.css';

// Only the catalog and real parents belong in the trail. Never echo an unmatched path,
// extension parameters, log cursor or query into the header.
type Crumb = Required<Pick<AdminBreadcrumbNode, 'labelKey' | 'to'>>;
function trail(path: string): Crumb[] {
  const home: Crumb = { labelKey: 'nav.section.platform', to: '/admin/overview' };
  if (path.startsWith('/admin/ext/')) return [home, { labelKey: 'page.extension', to: '' }];
  if (/^\/admin(?:\/[a-zA-Z0-9_.-]+){0,3}\/?$/.test(path) && !/\/\.{1,2}(?:\/|$)/.test(path)) {
    const nodes = breadcrumbTrail(path);
    if (nodes.at(-1)?.labelKey) return nodes.filter((node, i): node is Crumb => {
      if (!node.labelKey) return false;
      if (i === nodes.length - 1 || ADMIN_NAV_ITEMS.some(page => page.to === node.to)) return true;
      return node.labelKey === 'page.pipelineDetail' && validPipelineId(node.to.split('/').at(-1));
    });
  }
  return [home, { labelKey: 'notFound.empty.title', to: '' }];
}

export function AdminBreadcrumb(): JSXValue {
  const location = useLocation();
  const nodes = createMemo(() => trail(location().pathname));
  return (
    <nav class="breadcrumbs admin-breadcrumb" aria-label={t('topbar.aria.breadcrumb')}>
      <ol class="breadcrumb-list">
        {nodes().map((node, i) => (
          <li class="breadcrumb-item">
            {i > 0 ? <span class="crumb-sep" aria-hidden="true">/</span> : null}
            {i === nodes().length - 1
              ? <span aria-current="page" title={t(node.labelKey)}>{t(node.labelKey)}</span>
              : <Link to={node.to} title={t(node.labelKey)}>{t(node.labelKey)}</Link>}
          </li>
        ))}
      </ol>
    </nav>
  );
}

type Pages = readonly AdminNavItem[];

function Palette(props: { pages: Pages; close(): void; select(item: AdminNavItem): void }): JSXValue {
  const [query, setQuery] = createSignal('');
  const [active, setActive] = createSignal(0);
  const media = window.matchMedia?.('(max-width: 1024px)');
  const [compact, setCompact] = createSignal(!!media?.matches);
  const resize = () => setCompact(media.matches);
  media?.addEventListener('change', resize);
  let dialog: HTMLDialogElement | null = null;
  let live = true;
  onCleanup(() => {
    live = false;
    media?.removeEventListener('change', resize);
    if (dialog?.open) dialog.close();
  });

  const results = createMemo(() => {
    const term = query().trim().toLowerCase();
    return props.pages.filter(item =>
      [t(item.labelKey), item.to, item.id, item.group].join(' ').toLowerCase().includes(term));
  });
  const activeId = () => results()[active()] ? 'command-option-' + results()[active()].id : undefined;
  createEffect(() => {
    const id = activeId();
    if (id) queueMicrotask(() => {
      if (live && dialog?.open) dialog.querySelector('#' + id)?.scrollIntoView?.({ block: 'nearest' });
    });
  });

  function keydown(event: KeyboardEvent) {
    if (event.isComposing || event.defaultPrevented) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const count = results().length;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      if (count) setActive((active() + delta + count) % count);
    } else if (event.key === 'Enter' && results()[active()]) {
      event.preventDefault();
      if (live) props.select(results()[active()]);
    }
  }

  return (
    <dialog class={compact() ? 'console-command ow-command-sheet' : 'console-command ow-command-dialog'}
      role="dialog" aria-modal="true" aria-labelledby="command-title" aria-describedby={compact() ? undefined : 'command-hint'}
      onCancel={(event: Event) => { event.preventDefault(); props.close(); }}
      onClick={(event: MouseEvent) => { if (event.target === dialog) props.close(); }}
      ref={(node: HTMLDialogElement | null) => {
        dialog = node;
        if (node) queueMicrotask(() => {
          if (!live || !node.isConnected) return;
          node.showModal();
          node.querySelector('input')?.focus();
        });
      }}>
      <div class="ow-command" data-testid="command-palette">
        <div class="ow-dialog-head">
          <h2 id="command-title" class="ow-dialog-title">{t('command.title')}</h2>
          <button type="button" class="icon-btn" onClick={props.close} aria-label={t('common.close')}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" stroke-width="1.5" />
            </svg>
          </button>
        </div>
        <input type="text" role="combobox" aria-expanded="true" aria-controls="command-results" aria-autocomplete="list"
          aria-activedescendant={activeId()} aria-label={t('command.placeholder')} placeholder={t('command.placeholder')}
          class="ow-command-input" autocomplete="off" data-testid="command-input" onKeyDown={keydown}
          onInput={(event: Event) => { setActive(0); setQuery((event.currentTarget as HTMLInputElement).value); }} />
        <ul id="command-results" role="listbox" class="ow-command-list" aria-label={t('command.results')}>
          {results().map((item, index) => (
            <li role="option" id={'command-option-' + item.id} aria-selected={active() === index ? 'true' : 'false'}
              class={active() === index ? 'ow-command-item is-active' : 'ow-command-item'}
              onPointerMove={() => setActive(index)} onClick={() => { if (live) props.select(item); }}
              data-testid="command-option" data-path={item.to}>
              <span class="ow-command-label">{t(item.labelKey)}</span>
              <span class="ow-command-path" aria-hidden="true">{item.to}</span>
            </li>
          ))}
        </ul>
        {results().length === 0 ? <p class="ow-command-empty" role="status">{t('command.empty')}</p> : null}
        <p id="command-hint" class="ow-command-hint">{t('command.hint')}</p>
      </div>
    </dialog>
  );
}

export function AdminCommand(props: { pages: Pages }): JSXValue {
  const session = useSession();
  const router = useRouter();
  const location = useLocation();
  const scope = createMemo(() => {
    const { phase, pending, admin, epoch } = session.state();
    if (phase !== 'authenticated' || pending || !admin) return null;
    const pages = ADMIN_NAV_ITEMS.filter(item => props.pages.some(candidate =>
      candidate.surface === 'admin' && candidate.id === item.id && candidate.to === item.to));
    return pages.length ? { pages, epoch, route: location() } : null;
  });
  const [opened, setOpened] = createSignal<ReturnType<typeof scope>>(null);
  let trigger: HTMLButtonElement | null = null;
  let opener: HTMLElement | null = null;

  function open() {
    if (!scope() || opened() || document.visibilityState === 'hidden'
      || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
    opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement : trigger;
    setOpened(scope());
  }
  function close() {
    setOpened(null);
    const target = opener?.isConnected ? opener : trigger;
    opener = null;
    target?.focus({ preventScroll: true });
  }
  function select(item: AdminNavItem) {
    if (!opened() || opened() !== scope() || !scope()?.pages.includes(item)) return;
    close();
    // A command is not an anchor click. Give the active editor the same
    // opportunity to protect a pending change before navigating.
    if (!document.dispatchEvent(new Event('opsweave:command-navigation', { cancelable: true }))) return;
    void router.navigate(item.to);
  }
  function shortcut(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || !(event.ctrlKey || event.metaKey)
      || event.key.toLowerCase() !== 'k' || !scope()) return;
    open();
    if (opened()) event.preventDefault();
  }
  const hide = () => { if (document.visibilityState === 'hidden' && opened()) close(); };
  // Subscribe to route and grant changes only. Closing writes the dialog signal.
  createEffect(() => {
    scope();
    if (opener) close();
  });
  document.addEventListener('keydown', shortcut);
  document.addEventListener('visibilitychange', hide);
  onCleanup(() => {
    document.removeEventListener('keydown', shortcut);
    document.removeEventListener('visibilitychange', hide);
  });

  return (
    <>
      <button type="button" class="topbar-command" data-testid="command-trigger" disabled={!scope()}
        aria-label={t('topbar.command.hint') + ' ⌘K · ' + t('topbar.command.open')} aria-haspopup="dialog" aria-keyshortcuts="Control+k Meta+k"
        ref={(node: HTMLButtonElement | null) => { trigger = node; }} onClick={open}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
          <circle cx="7" cy="7" r="4.75" /><path d="m10.5 10.5 3.5 3.5" />
        </svg>
        <span class="topbar-command-text">{t('topbar.command.hint')}</span>
        <kbd class="kbd" aria-hidden="true">⌘K</kbd>
      </button>
      {opened() ? <Palette pages={opened()?.pages ?? []} close={close} select={select} /> : null}
    </>
  );
}
