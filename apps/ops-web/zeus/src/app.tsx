import { ErrorBoundary, provide } from '@zeus-js/zeus';
import type { JSXValue } from '@zeus-js/zeus';
import { RouterProvider } from '@zeus-js/router';
import type { ZeusRouter } from '@zeus-js/router';
import { SessionContext, SourceContext } from './context';
import { MountErrorPage } from './pages/gate';
import type { SessionController } from './session/session';
import type { ObservabilitySource } from './resources/observability';

export interface CandidateRootProps {
  router: ZeusRouter;
  session: SessionController;
  source: ObservabilitySource;
}

/**
 * Root of the candidate document: the host services (session controller and
 * read source) are provided to every route, then the router renders inside one
 * render error boundary. Data errors keep their route `errorElement`; a
 * synchronous render failure lands in `MountErrorPage` with a retry action.
 */
export function CandidateRoot(props: CandidateRootProps): JSXValue {
  provide(SessionContext, props.session);
  provide(SourceContext, props.source);
  return (
    <ErrorBoundary fallback={(error, reset) => <MountErrorPage error={error} onReset={reset} />}>
      <RouterProvider router={props.router} />
    </ErrorBoundary>
  );
}
