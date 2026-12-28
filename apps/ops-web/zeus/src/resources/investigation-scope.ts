import { createContext } from '@zeus-js/zeus';
import type { ReadFailure } from './read-port';

type MissingIncident = { kind: 'http'; status: 404; code: 'INCIDENT_NOT_FOUND' };

// Only an incident-scoped answer can invalidate both the record and its children.
// A missing evidence item or a refused directory closes just that reader.
export function missingIncident(error: ReadFailure): error is MissingIncident {
  return error.kind === 'http' && error.status === 404 && error.code === 'INCIDENT_NOT_FOUND';
}

export const IncidentScopeLost = createContext<((id: string, error: MissingIncident) => void) | null>(null);
