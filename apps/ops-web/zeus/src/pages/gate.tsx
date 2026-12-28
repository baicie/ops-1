import { createEffect, createMemo, onCleanup } from '@zeus-js/zeus';
import type { JSXValue } from '@zeus-js/zeus';
import { Link, Outlet, useLocation, useRouter } from '@zeus-js/router';
import { useSession } from '../context';
import { t } from '../i18n';
import { gateReason } from '../session/session';
import { workspaceDestination } from '../shell/destinations';
import { visible } from '../shell/visibility';
import { Button } from '../ui/button';

export function LandingRedirect(): JSXValue {
  const router = useRouter();
  const session = useSession();
  let active = true;
  onCleanup(() => { active = false; });
  queueMicrotask(() => {
    if (active && session.canOpenOps()) void router.navigate(session.returnTarget(), { replace: true });
  });
  return <p data-testid="landing-redirect">{t('aria.loading')}</p>;
}

/** First paint while the session is being established. */
export function Splash(): JSXValue {
  return (
    <div class="splash" role="status" aria-busy="true" data-testid="session-splash">
      <span class="brand brand-large">
        <span class="brand-mark" aria-hidden="true"><span /><span /><span /></span>
        <span class="brand-word">{t('app.brand')}</span>
      </span>
      <p>{t('app.splash.establishing')}</p>
    </div>
  );
}

/**
 * Protected-route guard: loading → splash; anonymous → one replace navigation
 * to `/login` carrying the basename-relative return path as `next`; authenticated
 * → the route's Outlet. The guard never steals the login page's final navigation.
 */
export function RequireSession(): JSXValue {
  const session = useSession();
  const router = useRouter();
  const location = useLocation();
  // Only a phase change may re-mount <Outlet/>: keying the branch on the whole session
  // snapshot would rebuild the page subtree on every unrelated session patch.
  const phase = createMemo(() => session.state().phase);
  let redirecting = false;

  createEffect(() => {
    if (phase() !== 'anonymous' || redirecting) return;
    const current = location();
    const nextPath = workspaceDestination(current.pathname + current.search);
    redirecting = true;
    const target = nextPath ? '/login?next=' + encodeURIComponent(nextPath) : '/login';
    queueMicrotask(() => {
      redirecting = false;
      if (session.state().phase === 'anonymous') void router.navigate(target, { replace: true });
    });
  });

  // Entering a protected route re-checks the session through the 60s single-flight gate:
  // the first entry is covered by the startup probe, later route entries refresh the grant
  // without ever stacking a second in-flight `/auth/me`.
  createEffect(() => {
    if (phase() !== 'authenticated') return;
    location();
    queueMicrotask(() => {
      if (session.state().phase === 'authenticated' && visible()) void session.reverify(false);
    });
  });

  return (
    <div data-testid="session-gate">
      {phase() === 'authenticated' ? <Outlet /> : <Splash />}
    </div>
  );
}

/**
 * Ops data gate: a signed-in session without the workspace surface,
 * `workspace:access` capability and an `opsweave.ops` grant renders the gate
 * page instead of any Ops page — and issues no Ops API request at all.
 */
export function RequireOps(): JSXValue {
  const session = useSession();
  // Memoized boolean: a session patch that does not change the grant must not re-mount <Outlet/>.
  const allowed = createMemo(() => session.canOpenOps());
  return (
    <div data-testid="ops-gate">
      {allowed() ? <Outlet /> : <AccessDeniedPage />}
    </div>
  );
}

/**
 * The Ops application gate: the session is signed in, but Ops data is closed.
 * Nothing here calls an Ops API — the page states the declared reason and offers
 * a re-verify (single-flight `/auth/me`) and sign-out.
 */
export function AccessDeniedPage(): JSXValue {
  const session = useSession();
  const router = useRouter();
  const location = useLocation();
  let leaving = false;

  createEffect(() => {
    if (!session.canOpenOps() || leaving) return;
    if (location().pathname !== '/403') return;
    leaving = true;
    queueMicrotask(() => {
      leaving = false;
      if (location().pathname === '/403' && session.canOpenOps()) {
        void router.navigate(session.returnTarget(), { replace: true });
      }
    });
  });

  async function reverify(): Promise<void> {
    await session.reverify(true);
  }

  async function signOut(): Promise<void> {
    await session.logout();
    queueMicrotask(() => { void router.navigate('/login', { replace: true }); });
  }

  const reason = () => {
    const snapshot = session.state();
    if (gateReason(snapshot.applications) === 'denied') return t('web.gate.denied');
    if (gateReason(snapshot.applications) === 'missing') return t('web.gate.missingDeclaration');
    return t('web.gate.noGrant');
  };

  return (
    <section class="forbidden-page" role="alert" data-testid="access-denied-page">
      <div class="page-stack">
        <p class="eyebrow">{t('forbidden.eyebrow')}</p>
        <h1>{t('web.gate.title')}</h1>
        <p>{t('web.gate.description')}</p>
        <p data-testid="access-denied-reason">{reason()}</p>
        <p class="flex items-center gap-2">
          <Button
            label={session.state().rechecking ? t('web.gate.rechecking') : t('web.gate.reverify')}
            variant="primary"
            testId="gate-reverify"
            onPress={() => void reverify()}
          />
          <Button
            label={t('forbidden.action.signOut')}
            variant="secondary"
            testId="gate-sign-out"
            onPress={() => void signOut()}
          />
        </p>
      </div>
    </section>
  );
}

// Only used when an Ops document is served outside its asset basename.
// Never claim another app's route or remember it as an Ops return target.
export function OutsidePage(): JSXValue {
  const session = useSession();
  createEffect(() => {
    if (session.state().phase === 'anonymous') window.location.replace('/app/login');
  });
  return (
    <div class="splash">
      {session.state().phase === 'authenticated' ? (
        <section aria-labelledby="outer-not-found-title" data-testid="outer-not-found">
          <h1 id="outer-not-found-title">{t('notFound.title')}</h1>
          <p>{t('web.notFound.description')}</p>
          <a href="/app/observability">{t('web.notFound.back')}</a>
        </section>
      ) : <Splash />}
    </div>
  );
}

export function NotFoundPage(): JSXValue {
  return (
    <section aria-labelledby="not-found-title" data-testid="not-found-page">
      <h1 id="not-found-title">{t('notFound.title')}</h1>
      <p>{t('web.notFound.description')}</p>
      <p>
        <Link to="/observability">{t('web.notFound.back')}</Link>
      </p>
    </section>
  );
}

/** Route-level error boundary (`errorElement`), without serializing untrusted errors. */
export function RouteErrorPage(): JSXValue {
  return (
    <section role="alert" aria-labelledby="route-error-title" data-testid="route-error-page">
      <h1 id="route-error-title">{t('error.loadTitle')}</h1>
      <p>
        <Link to="/observability">{t('web.notFound.back')}</Link>
      </p>
    </section>
  );
}

export interface MountErrorPageProps {
  error: unknown;
  onReset: () => void;
}

/** Top-level render fallback used by `<ErrorBoundary>` in app.tsx. */
export function MountErrorPage(props: MountErrorPageProps): JSXValue {
  return (
    <section role="alert" aria-labelledby="mount-error-title" data-testid="mount-error-page">
      <h1 id="mount-error-title">{t('error.loadTitle')}</h1>
      <Button label={t('action.retry')} testId="mount-error-reset" onPress={() => props.onReset()} />
    </section>
  );
}
