import { createRouter } from '@zeus-js/router';
import type { ZeusRouteObject, ZeusRouter } from '@zeus-js/router';
import { Shell } from './shell/shell';
import {
  AccessDeniedPage,
  LandingRedirect,
  NotFoundPage,
  RequireOps,
  RequireSession,
  RouteErrorPage,
} from './pages/gate';
import { LoginPage } from './pages/login';
import { FleetPage } from './pages/fleet';
import { NodePage } from './pages/node';

/**
 * Candidate route table. Paths are relative to the `/app` basename (the Kernel
 * serves one static directory at a time under /app), so a deep link is
 * `/app/observability/nodes/:nodeId` and never `/app/app/...`.
 *
 * Public routes: /login and /403. Everything under RequireSession needs a
 * session; every Ops page additionally checks the Ops application grant.
 */
export const routes: ZeusRouteObject[] = [
  {
    // Transparent error boundary: a failing route renders RouteErrorPage while
    // the shell and the rest of the navigation stay usable.
    errorElement: RouteErrorPage,
    children: [
      { path: 'login', element: LoginPage },
      { path: '403', element: AccessDeniedPage },
      {
        element: RequireSession,
        children: [
          {
            element: RequireOps,
            children: [
              {
                element: Shell,
                children: [
                  { index: true, element: LandingRedirect },
                  { path: 'observability', element: FleetPage },
                  { path: 'observability/nodes/:nodeId', element: NodePage },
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

export function createAppRouter(): ZeusRouter {
  return createRouter({ routes, basename: appBasename() });
}
