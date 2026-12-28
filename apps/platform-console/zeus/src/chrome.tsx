import { PlatformHealth, provideHealth } from './health';
import { AdminBreadcrumb, AdminCommand } from './header-navigation';
import { ExtensionMenu, provideExtensions, signOutExtensions } from '@opsweave/ui/zeus/extension-host';
import { LoginBrand } from '@opsweave/ui/zeus/login';
import { Link, Outlet, useLocation, useRouter } from '@zeus-js/router';
import { createEffect, createMemo, createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { rememberPath, rememberSurface, surfaceEntryPath } from '@opsweave/platform-client/core/access';
import { isLocale } from '@opsweave/platform-client/core/messages';
import { locale, t, theme, toggleTheme, updateLocale } from './messages';
import { useSession, type ConsoleSession } from './session';
import { Button } from './ui/button';
import { activityPath, subjectFromSearch } from './activity-model';
import { ADMIN_NAV_ITEMS, titleKeyFor, type AdminNavItem } from '../../src/AdminNavigation';
import { validPipelineId } from './pipelines-model';
import { identifier } from './studio/scope';
import { pluginId } from './plugins/model';

function Brand(): JSXValue {
  return (
    <span class="brand">
      <span class="brand-mark" aria-hidden="true"><span /><span /><span /></span>
      <span class="brand-word">{t('app.brand')}</span>
    </span>
  );
}

function Preferences(): JSXValue {
  return (
    <div class="console-actions">
      <select
        class="lang-select" aria-label={t('nav.language')} data-testid="language-switcher"
        onChange={(event: Event) => {
          const value = (event.currentTarget as HTMLSelectElement).value;
          if (isLocale(value)) updateLocale(value);
        }}
      >
        <option value="en" selected={locale() === 'en'}>{t('nav.language.en')}</option>
        <option value="zh-CN" selected={locale() === 'zh-CN'}>{t('nav.language.zhCN')}</option>
      </select>
      <Button
        testId="theme-toggle" size="sm" variant="ghost" onPress={toggleTheme}
        label={theme() === 'light' ? t('theme.switchToDark') : t('theme.switchToLight')}
      />
    </div>
  );
}

export function SignInForm({ session }: { session: ConsoleSession }): JSXValue {
  const error = createMemo(() => session.state().error);

  function submit(event: Event) {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    if (session.state().pending || !form.reportValidity()) return;
    const fields = new FormData(form);
    const email = String(fields.get('email')).trim();
    const password = String(fields.get('password'));
    (form.elements.namedItem('password') as HTMLInputElement).value = '';
    void session.verify({ email, password });
  }

  return (
    <main class="login-page" data-testid="login-page">
      <LoginBrand name={t('app.brand')} eyebrow={t('login.eyebrow')} headline={t('login.headline')}
        lead={t('login.lead')} footnote={t('login.footnote')} />
      <section class="login-panel">
        <form class="login-form" data-testid="login-form" onSubmit={submit}>
          <div class="login-form-head">
            <p class="eyebrow">{t('surface.admin.name')}</p>
            <h2>{t('login.form.title')}</h2>
          </div>
          {error() ? (
            <p role="alert" class="inline-error" data-testid={error() === 'web.session.logoutUnconfirmed'
              ? 'login-logout-unconfirmed' : 'login-error'}>{t(error()!)}</p>
          ) : null}
          <label class="field">
            <span class="field-label">{t('login.field.email')}</span>
            <input name="email" type="email" autocomplete="username" required data-testid="login-email" />
          </label>
          <label class="field">
            <span class="field-label">{t('login.field.password')}</span>
            <input name="password" type="password" autocomplete="current-password" required data-testid="login-password" />
          </label>
          <Button type="submit" testId="login-submit" disabled={session.state().pending}
            label={session.state().pending ? t('login.submitPending') : t('login.submit')} />
          <Preferences />
        </form>
      </section>
    </main>
  );
}

const available = new Set(['overview', 'nodes', 'activity', 'plugins', 'governance', 'settings', 'opsCenter', 'access', 'jobs', 'pipelines']);
const pages = ADMIN_NAV_ITEMS.filter(item => available.has(item.id));
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

// Keep only canonical route state. Never persist credentials, raw searches or log cursors.
export function rememberedAdminPath(route: string, search: string) {
  if (route === '/admin/activity') return activityPath(subjectFromSearch(search));
  if (pages.some(page => page.to === route) || route === '/admin/settings/diagnostics') return route;
  const [, base, page, id, child, ...rest] = route.split('/');
  if (base !== 'admin' || !id) return null;
  if (page === 'ext' && route.split('/').slice(3).every(segment =>
    /^[a-zA-Z0-9_.-]+$/.test(segment) && segment !== '.' && segment !== '..')) {
    const tabs = new URLSearchParams(search).getAll('tab');
    return tabs.length === 1 && /^[a-zA-Z0-9_-]{1,64}$/.test(tabs[0]) ? route + '?tab=' + tabs[0] : route;
  }
  if (rest.length) return null;
  if (page === 'instances') return child === 'logs' && uuid.test(id) ? route : null;
  if (page === 'pipelines' && validPipelineId(id)) {
    if (!child || child === 'run') return route;
    if (child !== 'editor') return null;
    const input = new URLSearchParams(search);
    const kept = new URLSearchParams();
    for (const field of ['draft', 'node']) {
      const values = input.getAll(field);
      if (values.length === 1 && (field === 'draft' ? uuid.test(values[0]) : identifier(values[0]))) kept.set(field, values[0]);
    }
    return route + (kept.size ? '?' + kept : '');
  }
  if (child !== undefined) return null;
  if ((page === 'nodes' || page === 'jobs') && uuid.test(id)) return route;
  if (page !== 'plugins' || !pluginId(id)) return null;
  const tabs = new URLSearchParams(search).getAll('tab');
  return id !== 'install' && tabs.length === 1 && /^(versions|deployments|capabilities|permissions|events)$/.test(tabs[0])
    ? route + '?tab=' + tabs[0] : route;
}

function AdminLink({ page }: { page: AdminNavItem }): JSXValue {
  const location = useLocation();
  const path = page.to;
  const label = () => t(page.labelKey);
  // Link captures aria-current on mount. Remount just the affected anchor.
  const active = () => location().pathname === path || location().pathname.startsWith(path + '/');
  return <span>{active()
    ? <Link to={path} data-testid={'nav-' + page.id} aria-current="page">{label()}</Link>
    : <Link to={path} data-testid={'nav-' + page.id}>{label()}</Link>
  }</span>;
}

export function Shell(): JSXValue {
  const session = useSession();
  const location = useLocation();
  const workspace = createMemo(() => session.state().workspace);
  const router = useRouter();
  const [expanded, setExpanded] = createSignal(false);
  let toggle: HTMLButtonElement | null = null;
  createEffect(() => {
    location();
    setExpanded(false);
  });
  function closeNavigation(event: KeyboardEvent) {
    if (event.defaultPrevented || event.key !== 'Escape' || !expanded()) return;
    setExpanded(false);
    event.preventDefault();
    toggle?.focus();
  }
  provideHealth();
  provideExtensions({
    surface: 'admin', locale, path: () => location().pathname,
    scope: () => {
      const { admin, phase, pending, epoch, access } = session.state();
      return { key: String(epoch), access, verifying: pending, allowed: admin && phase === 'authenticated' };
    },
    navigate: path => { void router.navigate(path); },
    gateway: session.gateway,
    unauthorized: () => session.deny(401),
  });

  createEffect(() => {
    const { pathname, search } = location();
    if (!session.state().admin) return;
    const route = pathname.replace(/\/$/, '');
    const path = rememberedAdminPath(route, search);
    const title = titleKeyFor(route);
    document.title = [t(route === '/admin/overview' || route === '/admin' ? 'page.overview'
      : title === 'app.brand' ? 'surface.admin.name' : title), t('app.brand')].join(' · ');
    if (!path) return;
    rememberSurface('admin');
    rememberPath('admin', path);
  });

  return (
    <div class="console-root" data-testid="admin-shell">
      <a class="console-skip" href="#main-content">{t('nav.skipToContent')}</a>
      <header class="console-head" onKeyDown={closeNavigation}>
        <div class="console-actions">
          <button type="button" class="console-toggle" data-testid="admin-navigation-toggle"
            ref={(element: HTMLButtonElement | null) => { toggle = element; }}
            aria-controls="console-menu" aria-expanded={expanded() ? 'true' : 'false'}
            aria-label={expanded() ? t('nav.aria.close') : t('nav.aria.open')}
            onClick={() => setExpanded(value => !value)}>
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor"
              stroke-linecap="round" stroke-width="2">
              <path d={expanded() ? 'M6 6l12 12M18 6 6 18' : 'M3 6h18M3 12h18M3 18h18'} />
            </svg>
          </button>
          <Brand />
          <span class="muted" data-testid="current-surface">{t('surface.admin.name')}</span>
          <AdminBreadcrumb />
        </div>
        <div class="console-actions">
          <AdminCommand pages={pages} />
          <PlatformHealth known={(route: string) => rememberedAdminPath(route, '') !== null} />
        </div>
        <div id="console-menu" data-expanded={expanded() ? 'yes' : 'no'}>
          <div class="console-actions"><Preferences /></div>
          <div class="console-actions">
            {workspace() ? (
              <a href={surfaceEntryPath('workspace')} data-testid="surface-switch-workspace">{t('surface.workspace.name')}</a>
            ) : null}
            <span class="muted" data-testid="signed-in-as">{session.state().name}</span>
            <Button label={t('topbar.menu.signOut')} size="sm" variant="secondary" testId="sign-out"
              onPress={() => void signOutExtensions('admin', session.logout,
                () => session.state().error === 'web.session.logoutUnconfirmed')} />
          </div>
          <nav class="console-actions" aria-label={t('nav.aria.main')}>
            {pages.map(page => <AdminLink page={page} />)}
            <ExtensionMenu />
          </nav>
        </div>
      </header>
      <main id="main-content" class="console-content" tabindex={-1}><Outlet /></main>
    </div>
  );
}

export function AccessDeniedPage(): JSXValue {
  const session = useSession();
  const router = useRouter();
  const [retried, setRetried] = createSignal(false);
  const step = (value: number) => new Intl.NumberFormat(locale()).format(value);
  let live = true;
  onCleanup(() => { live = false; });
  async function recheck() {
    setRetried(false);
    await session.verify();
    if (!live) return;
    if (session.state().admin) await router.navigate('/admin/overview', { replace: true });
    else if (session.state().phase === 'authenticated') setRetried(true);
  }
  const workspace = createMemo(() => session.state().workspace);
  return (
    <main class="console-content">
      <div class="console-actions"><Brand /><Preferences /></div>
      <section class="panel panel-pad page-stack" data-testid="forbidden-panel">
        <div>
          <p class="eyebrow">{t('forbidden.eyebrow')}</p>
          <h1>{t('forbidden.title')}</h1>
        </div>
        {session.state().missing
          ? <p data-testid="forbidden-access-missing">{t('forbidden.hint.unavailable')}</p>
          : <p>{t('forbidden.description')}</p>}
        <ol class="forbidden-steps" data-testid="forbidden-recovery">
          <li data-step="ask">
            <span class="forbidden-step-num" aria-hidden="true">{step(1)}</span>
            <div>
              <strong>{t('forbidden.step.ask.title')}</strong>
              <p>{t('forbidden.step.ask.detail')} <code>platform:access</code></p>
            </div>
          </li>
          <li data-step="retry">
            <span class="forbidden-step-num" aria-hidden="true">{step(2)}</span>
            <div>
              <strong>{t('forbidden.step.retry.title')}</strong>
              <p>{t('forbidden.step.retry.detail')}</p>
            </div>
          </li>
          <li data-step="session">
            <span class="forbidden-step-num" aria-hidden="true">{step(3)}</span>
            <div>
              <strong>{t('forbidden.step.session.title')}</strong>
              <p>{t('forbidden.step.session.detail')}</p>
            </div>
          </li>
        </ol>
        {retried() ? <p role="status" data-testid="forbidden-retry-result" data-still-denied="true">
          {t('forbidden.retry.denied')}
        </p> : null}
        <div class="console-actions">
          {session.state().admin ? (
            <Link to="/admin/overview">{t('notFound.action.backToOverview')}</Link>
          ) : (
            <Button testId="forbidden-retry" disabled={session.state().pending}
              label={session.state().pending ? t('forbidden.retry.working') : t('action.retry')}
              onPress={() => void recheck()} />
          )}
          {workspace() ? <a href={surfaceEntryPath('workspace')} data-testid="forbidden-to-workspace">
            {t('forbidden.action.workspace')}
          </a> : null}
          <Button testId="forbidden-sign-out" variant="secondary" label={t('forbidden.action.signOut')}
            onPress={() => void session.logout()} />
        </div>
      </section>
    </main>
  );
}
