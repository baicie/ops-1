import { provideExtensions, signOutExtensions } from '@opsweave/ui/zeus/extension-host';
import { createEffect, createMemo, createSignal, onCleanup } from '@zeus-js/zeus';
import type { JSXValue } from '@zeus-js/zeus';
import { Outlet, useLocation, useRouter } from '@zeus-js/router';
import { rememberPath, rememberSurface, surfacePrefix } from '@opsweave/platform-client/core/access';
import { useSession } from '../context';
import { locale, setLocale, t } from '../i18n';
import { Button } from '../ui/button';
import { visible } from './visibility';
import { workspaceDestination } from './destinations';
import { THEME_STORAGE_KEY, applyDocumentTheme, resolveInitialTheme } from './document-prefs';
import { Navigation } from './navigation';

function WorkspaceMenu(): JSXValue {
  const location = useLocation();
  const compact = window.matchMedia?.('(max-width: 1024px)');
  const [narrow, setNarrow] = createSignal(compact?.matches ?? false);
  const [collapsed, setCollapsed] = createSignal(false);
  let drawer: HTMLDialogElement | null = null;
  const resize = () => {
    if (drawer?.open) drawer.close();
    setNarrow(compact.matches);
  };
  compact?.addEventListener('change', resize);
  onCleanup(() => compact?.removeEventListener('change', resize));

  let previous = location().pathname;
  createEffect(() => {
    const path = location().pathname;
    if (path === previous) return;
    previous = path;
    if (drawer?.open) drawer.close();
    document.getElementById('main')?.focus();
  });

  return (
    <div class="ops-menu">
      {narrow() ? (
        <>
          <Button label={t('nav.aria.open')} testId="sidebar-trigger" size="sm" variant="secondary"
            onPress={() => drawer?.showModal()} />
          <dialog class="ops-drawer" aria-label={t('nav.aria.main')} ref={(node) => { drawer = node; }}>
            <Button label={t('nav.aria.close')} testId="sidebar-close" size="sm" variant="secondary"
              onPress={() => drawer?.close()} />
            <div onClick={(event: MouseEvent) => {
              if (event.target instanceof Element && event.target.closest('a')) drawer?.close();
            }}>
              <Navigation />
            </div>
          </dialog>
        </>
      ) : (
        <>
          <Button label={collapsed() ? t('nav.expand') : t('nav.collapse')} testId="sidebar-collapse"
            size="sm" variant="ghost" onPress={() => setCollapsed(!collapsed())} />
          {collapsed() ? null : <aside class="ops-rail"><Navigation /></aside>}
        </>
      )}
    </div>
  );
}

export function Shell(): JSXValue {
  const session = useSession();
  const router = useRouter();
  const location = useLocation();
  provideExtensions({
    surface: 'workspace', locale, path: () => '/app' + location().pathname,
    scope: () => {
      const state = session.state();
      return {
        key: state.sessionEpoch + '/' + state.grantEpoch, access: state.access, verifying: state.rechecking,
        allowed: state.phase === 'authenticated' && !state.reverifyFailed && state.accessSource === 'declared' && session.canOpenOps(),
      };
    },
    navigate: path => { void router.navigate(path.slice('/app'.length)); },
    gateway: session.gateway,
    unauthorized: () => session.onUnauthorized(session.ticket()),
  });
  // The router Link's reactive prop spread reads its children on every route.
  // Keep this long-lived, localized brand subtree mounted exactly once.
  function home(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void router.navigate('/home');
  }
  let leaving = false;
  const displayName = createMemo(() => session.state().user?.displayName ?? session.state().user?.email ?? '');
  const reverifyFailed = createMemo(() => session.state().reverifyFailed);
  const [theme, setTheme] = createSignal(resolveInitialTheme());

  createEffect(() => {
    const current = location();
    const path = workspaceDestination(current.pathname + current.search);
    if (!path || !session.canOpenOps()) return;
    rememberSurface('workspace');
    rememberPath('workspace', surfacePrefix('workspace') + path);
  });

  const timer = setInterval(() => {
    if (session.state().phase === 'authenticated' && visible()) void session.reverify(false);
  }, 60_000);
  onCleanup(() => clearInterval(timer));

  async function signOut(): Promise<void> {
    if (leaving) return;
    leaving = true;
    if (await signOutExtensions('workspace', session.logout, () => session.state().logoutUnconfirmed)) return;
    leaving = false;
    queueMicrotask(() => { void router.navigate('/login', { replace: true }); });
  }

  function switchTheme(): void {
    const next = theme() === 'light' ? 'dark' : 'light';
    applyDocumentTheme(next);
    setTheme(next);
    try { localStorage.setItem(THEME_STORAGE_KEY, next); } catch { /* Per-tab preference only. */ }
  }

  return (
    <div class="ops-frame" data-testid="zeus-shell">
      <a class="ops-skip" href="#main">{t('nav.skipToContent')}</a>
      <header class="ops-header" data-testid="app-header">
        <a class="brand" href="/app/home" onClick={home}
          aria-current={location().pathname === '/home' ? 'page' : undefined} aria-label={t('nav.aria.brandHome')}>
          <span class="brand-mark" aria-hidden="true"><span /><span /><span /></span>
          <span class="brand-word">{t('app.brand')}</span>
        </a>
        <WorkspaceMenu />
        <span class="ow-cell-meta ops-user" data-testid="signed-in-as">
          {t('web.shell.signedInAs', { name: displayName() })}
        </span>
        <div class="ops-actions">
          <Button
            label={locale() === 'en' ? t('nav.language.zhCN') : t('nav.language.en')}
            variant="ghost" size="sm" testId="locale-switch"
            onPress={() => setLocale(locale() === 'en' ? 'zh-CN' : 'en')}
          />
          <Button
            label={theme() === 'dark' ? t('theme.switchToLight') : t('theme.switchToDark')}
            variant="ghost" size="sm" testId="theme-switch" onPress={switchTheme}
          />
          <Button label={t('forbidden.action.signOut')} variant="secondary" size="sm" testId="sign-out"
            onPress={() => void signOut()} />
        </div>
      </header>
      <main id="main" tabindex={-1}>
        {reverifyFailed() ? (
          <p role="status" class="stat-note" data-testid="session-reverify-failed">{t('web.session.reverifyFailed')}</p>
        ) : null}
        <Outlet />
      </main>
    </div>
  );
}
