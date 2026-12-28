import { ExtensionPage } from '@opsweave/ui/zeus/extension-host';
import { createEffect, createMemo, onCleanup, provide, type JSXValue } from '@zeus-js/zeus';
import {
  createRouter, Link, Outlet, RouterProvider, useLocation, useRouter,
  type ZeusRouteObject, type ZeusRouter,
} from '@zeus-js/router';
import { legacyRedirect } from '@opsweave/platform-client/core/access';
import { AccessDeniedPage, Shell, SignInForm } from './chrome';
import { t } from './messages';
import { OverviewPage } from './overview';
import { ActivityPage } from './activity';
import { NodeDetailPage, NodesPage } from './nodes';
import { PluginDetailPage, PluginsPage } from './plugins';
import { InstallWizardPage } from './install';
import { AccessPage } from './access';
import { PipelineEditorPage } from './studio/page';
import { PipelinesPage, PipelineDetailPage } from './pipelines';
import { JobSubmitPage } from './job-submit';
import { JobsPage, JobDetailPage } from './jobs';
import { OpsCenterPage } from './ops-center';
import { GovernancePage } from './governance';
import { InstanceLogsPage } from './instance-logs';
import { DiagnosticsPage, SettingsPage } from './settings';
import { adminPath, entryTarget, SessionContext, useSession, type ConsoleSession } from './session';
import { Button } from './ui/button';

function Splash(): JSXValue {
  return <p role="status" class="splash" data-testid="session-splash">{t('app.splash.establishing')}</p>;
}

function Redirect(props: { to: string }): JSXValue {
  const router = useRouter();
  createEffect(() => {
    const target = props.to;
    let live = true;
    onCleanup(() => { live = false; });
    queueMicrotask(() => {
      if (!live) return;
      if (target.startsWith('/app/')) window.location.replace(target);
      else void router.navigate(target, { replace: true });
    });
  });
  return <Splash />;
}

function PendingSession({ session }: { session: ConsoleSession }): JSXValue {
  return (
    <div>
      {session.state().phase === 'failed' ? (
        <div class="splash" role="alert" data-testid="session-error">
          <p>{t(session.state().error ?? 'error.loadTitle')}</p>
          <Button label={t('action.retry')} testId="session-retry" disabled={session.state().pending}
            onPress={() => void session.verify()} />
        </div>
      ) : <Splash />}
    </div>
  );
}

function RequireSession(): JSXValue {
  const session = useSession();
  const location = useLocation();
  const phase = createMemo(() => session.state().phase);
  const login = () => {
    const { pathname, search } = location();
    const next = /^\/admin\/?$/.test(pathname) ? '/admin/overview' : adminPath(pathname + search);
    return next ? '/admin/login?next=' + encodeURIComponent(next) : '/admin/login';
  };
  createEffect(() => {
    if (phase() === 'authenticated') {
      location();
      session.checkDue();
    }
  });
  return (
    <div data-testid="session-gate">
      {phase() === 'authenticated' ? <Outlet />
        : phase() === 'anonymous' ? <Redirect to={login()} /> : <PendingSession session={session} />}
    </div>
  );
}

function LoginPage(): JSXValue {
  const session = useSession();
  const location = useLocation();
  const phase = createMemo(() => session.state().phase);
  const target = () => entryTarget(session.state(), new URLSearchParams(location().search).get('next'));
  return (
    <div>
      {phase() === 'authenticated' ? <Redirect to={target()} />
        : phase() === 'anonymous' ? <SignInForm session={session} /> : <PendingSession session={session} />}
    </div>
  );
}

function SurfaceEntry(): JSXValue {
  const session = useSession();
  return <Redirect to={entryTarget(session.state())} />;
}

function RequirePlatformAccess(): JSXValue {
  const session = useSession();
  const allowed = createMemo(() => session.state().admin);
  return <div>{allowed() ? <Outlet /> : <Redirect to="/admin/403" />}</div>;
}

function LandingRedirect(): JSXValue {
  return <Redirect to="/admin/overview" />;
}

function NotFoundPage(): JSXValue {
  return (
    <section class="console-message" data-testid="not-found">
      <h1>{t('notFound.empty.title')}</h1>
      <Link to="/admin/overview">{t('notFound.action.backToOverview')}</Link>
    </section>
  );
}

function LegacyOrNotFound(): JSXValue {
  const location = useLocation();
  const target = createMemo(() => adminPath(legacyRedirect(location().pathname, location().search)));
  return <div>{target() ? <Redirect to={target()!} /> : <NotFoundPage />}</div>;
}

function RouteErrorPage(): JSXValue {
  return (
    <section class="console-message" role="alert">
      <h1>{t('error.loadTitle')}</h1>
      <Button label={t('action.retry')} onPress={() => window.location.reload()} />
    </section>
  );
}

export const routes: ZeusRouteObject[] = [
  {
    errorElement: RouteErrorPage,
    children: [
      { path: '/admin/login', element: LoginPage },
      {
        element: RequireSession,
        children: [
          { path: '/', element: SurfaceEntry },
          { path: '/admin/403', element: AccessDeniedPage },
          {
            element: RequirePlatformAccess,
            children: [
              {
                path: '/admin', element: Shell,
                children: [
                  { index: true, element: LandingRedirect },
                  { path: 'overview', element: OverviewPage },
                  { path: 'plugins', element: PluginsPage },
                  { path: 'plugins/install', element: InstallWizardPage },
                  { path: 'plugins/:id', element: PluginDetailPage },
                  { path: 'access', element: AccessPage },
                  { path: 'pipelines', element: PipelinesPage },
                  { path: 'pipelines/:pipelineId', element: PipelineDetailPage },
                  { path: 'pipelines/:pipelineId/run', element: JobSubmitPage },
                  { path: 'pipelines/:pipelineId/editor', element: PipelineEditorPage },
                  { path: 'jobs', element: JobsPage },
                  { path: 'jobs/:jobId', element: JobDetailPage },
                  { path: 'ops-center', element: OpsCenterPage },
                  { path: 'governance', element: GovernancePage },
                  { path: 'instances/:id/logs', element: InstanceLogsPage },
                  { path: 'settings', element: SettingsPage },
                  { path: 'settings/diagnostics', element: DiagnosticsPage },
                  { path: 'activity', element: ActivityPage },
                  { path: 'nodes', element: NodesPage },
                  { path: 'nodes/:id', element: NodeDetailPage },
                  { path: 'ext/*', element: ExtensionPage },
                  { path: '*', element: NotFoundPage },
                ],
              },
            ],
          },
        ],
      },
      { path: '*', element: LegacyOrNotFound },
    ],
  },
];

// The console also owns / and the pre-G04 bookmarks, so only the asset base is /admin/.
export function createConsoleRouter(): ZeusRouter {
  return createRouter({ routes });
}

export function ConsoleRoot(props: { router: ZeusRouter; session: ConsoleSession }): JSXValue {
  provide(SessionContext, props.session);
  const check = () => props.session.checkDue(true);
  const restore = (event: PageTransitionEvent) => { if (event.persisted) check(); };
  const timer = setInterval(() => props.session.checkDue(), 60_000);
  window.addEventListener('focus', check);
  window.addEventListener('pageshow', restore);
  document.addEventListener('visibilitychange', check);
  onCleanup(() => {
    window.removeEventListener('focus', check);
    window.removeEventListener('pageshow', restore);
    document.removeEventListener('visibilitychange', check);
    clearInterval(timer);
    props.session.dispose();
  });
  return <RouterProvider router={props.router} />;
}
