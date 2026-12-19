import { createContext, inject } from '@zeus-js/zeus';
import type { SessionController } from './session/session';
import type { ObservabilitySource } from './resources/observability';

/** The two host services every candidate page binds to; provided by CandidateRoot. */
export const SessionContext = createContext<SessionController | null>(null);
export const SourceContext = createContext<ObservabilitySource | null>(null);

export function useSession(): SessionController {
  const session = inject(SessionContext, null);
  if (!session) throw new Error('Session controller is not provided');
  return session;
}

export function useSource(): ObservabilitySource {
  const source = inject(SourceContext, null);
  if (!source) throw new Error('Observability source is not provided');
  return source;
}
