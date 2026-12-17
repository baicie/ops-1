import { createEffect, createMemo, onCleanup } from '@zeus-js/zeus';
import type { JSXValue } from '@zeus-js/zeus';
import { Link, Outlet, useLocation, useRouter } from '@zeus-js/router';
import { rememberPath, rememberSurface } from '@opsweave/platform-client/core/access';
import { useSession } from '../context';
import { locale, setLocale, t } from '../i18n';
import { Button } from '../ui/button';
import { visible } from './visibility';

/** Idle foreground re-check cadence (host contract H2: at most one single-flight per 60s). */
const IDLE_RECHECK_MS = 60_000;

/**
 * The authenticated frame: brand, primary navigation, language switch, sign-out.
 * It also keeps the validated page memory (`opsweave-surface*`) and runs the
 * 60s single-flight foreground re-check while the tab is visible.
 */
export function Shell(): JSXValue {
  const session = useSession();
  const router = useRouter();
  const location = useLocation();
  let leaving = false;
  const displayName = createMemo(() => session.state().user?.displayName ?? session.state().user?.email ?? '');
  const reverifyFailed = createMemo(() => session.state().reverifyFailed);

  createEffect(() => {
    const current = location();
    rememberSurface('workspace');
    rememberPath('workspace', '/app' + current.pathname + current.search);
  });

  createEffect(() => {
    const timer = setInterval(() => {
      const snapshot = session.state();
      if (snapshot.phase === 'authenticated' && visible()) void session.reverify(false);
    }, IDLE_RECHECK_MS);
    onCleanup(() => clearInterval(timer));
  });

  async function signOut(): Promise<void> {
    if (leaving) return;
    leaving = true;
    await session.logout();
    leaving = false;
    queueMicrotask(() => { void router.navigate('/login', { replace: true }); });
  }

  function switchLocale(): void {
    setLocale(locale() === 'en' ? 'zh-CN' : 'en');
  }

  return (
    <div class="flex min-h-screen flex-col" data-testid="zeus-shell">
      <a class="sr-only" href="#main">{t('nav.skipToContent')}</a>
      <header class="flex flex-wrap items-center gap-3 px-6 py-3" data-testid="app-header">
        <span class="brand">
          <span class="brand-mark" aria-hidden="true"><span /><span /><span /></span>
          <span class="brand-word">{t('app.brand')}</span>
        </span>
        <nav aria-label={t('nav.aria.main')} class="flex items-center gap-3">
          <Link to="/observability" data-testid="nav-observability">{t('workspace.nav.observability')}</Link>
        </nav>
        <span class="ow-cell-meta" data-testid="signed-in-as">
          {t('web.shell.signedInAs', { name: displayName() })}
        </span>
        <span class="ml-auto flex items-center gap-2">
          <Button
            label={t('nav.language') + ': ' + (locale() === 'en' ? t('nav.language.en') : t('nav.language.zhCN'))}
            variant="ghost"
            size="sm"
            testId="locale-switch"
            onPress={switchLocale}
          />
          <Button
            label={t('forbidden.action.signOut')}
            variant="secondary"
            size="sm"
            testId="sign-out"
            onPress={() => void signOut()}
          />
        </span>
      </header>
      {reverifyFailed() ? (
        <p role="status" class="stat-note" data-testid="session-reverify-failed">{t('web.session.reverifyFailed')}</p>
      ) : null}
      <main id="main" tabindex={-1} class="px-6 py-4">
        <Outlet />
      </main>
    </div>
  );
}
