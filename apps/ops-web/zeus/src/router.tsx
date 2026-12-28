import { ExtensionPage } from '@opsweave/ui/zeus/extension-host';
import { createRouter } from '@zeus-js/router';
import type { ZeusRouteObject, ZeusRouter } from '@zeus-js/router';
import { Shell } from './shell/shell';
import {
  AccessDeniedPage,
  LandingRedirect,
  NotFoundPage,
  OutsidePage,
  RequireOps,
  RequireSession,
  RouteErrorPage,
} from './pages/gate';
import { HomePage, ResourcesPage, ReportsPage } from './pages/home';
import { LoginPage } from './pages/login';
import { FleetPage } from './pages/fleet';
import { ClustersPage } from './pages/clusters';
import { SourcesPage } from './pages/sources';
import { IncidentDetailPage, IncidentsPage } from './pages/incidents';
import { InvestigationsPage } from './pages/investigations';
import { NodePage } from './pages/node';

/**
 * Candidate route table. Paths are relative to the `/app` basename (the Kernel
 * serves one static directory at a time under /app), so a deep link is
 * `/app/observability/nodes/:nodeId` and never `/app/app/...`.
 *
 * Only /login is public. Everything under RequireSession needs a
 * session; every Ops page additionally checks the Ops application grant.
 */
export const routes: ZeusRouteObject[] = [
  {
    // Transparent error boundary: a failing route renders RouteErrorPage while
    // the shell and the rest of the navigation stay usable.
    errorElement: RouteErrorPage,
    children: [
      { path: 'login', element: LoginPage },
      {
        element: RequireSession,
        children: [
          { path: '403', element: AccessDeniedPage },
          {
            element: RequireOps,
            children: [
              {
                element: Shell,
                children: [
                  { index: true, element: LandingRedirect },
                  { path: 'home', element: HomePage },
                  { path: 'incidents', element: IncidentsPage },
                  { path: 'incidents/:incidentId', element: IncidentDetailPage },
                  { path: 'investigations', element: InvestigationsPage },
                  { path: 'investigations/:incidentId', element: InvestigationsPage },
                  { path: 'observability', element: FleetPage },
                  { path: 'observability/clusters', element: ClustersPage },
                  { path: 'observability/clusters/:clusterId', element: ClustersPage },
                  { path: 'observability/nodes/:nodeId', element: NodePage },
                  { path: 'resources', element: ResourcesPage },
                  { path: 'sources', element: SourcesPage },
                  { path: 'reports', element: ReportsPage },
                  { path: 'ext/*', element: ExtensionPage },
                  { path: '*', element: NotFoundPage },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
];

/** `/app/` -> `/app`: a trailing slash would double every href to `/app/app/...`. */
export function appBasename(baseUrl: string = import.meta.env.BASE_URL): string {
  return baseUrl.replace(/\/+$/, '');
}

const outerRoutes: ZeusRouteObject[] = [{ path: '*', element: OutsidePage }];

export function createAppRouter(): ZeusRouter {
  const basename = appBasename();
  const path = window.location.pathname;
  if (path !== basename && !path.startsWith(basename + '/')) return createRouter({ routes: outerRoutes });
  return createRouter({ routes, basename });
}
