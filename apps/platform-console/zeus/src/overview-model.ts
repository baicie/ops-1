import type { Overview } from '@opsweave/platform-client/contracts';

export type Counts = Pick<Overview, 'nodesTotal' | 'nodesReady' | 'instancesReady' | 'instancesTotal'
  | 'pluginsInstalled' | 'activeDeployments' | 'health' | 'attention'>;
export type Snapshot = Counts & Partial<Pick<Overview, 'recentEvents' | 'scope'>>;
export function validCounts(body: unknown): body is Snapshot {
  const raw = body as Counts | null;
  return typeof raw?.health === 'string' && Array.isArray(raw.attention)
    && raw.attention.every(item => item && ['critical', 'warning', 'info'].includes(item.severity)
      && typeof item.title === 'string' && typeof item.detail === 'string' && typeof item.link === 'string')
    && [raw.nodesTotal, raw.nodesReady, raw.instancesReady, raw.instancesTotal,
      raw.pluginsInstalled, raw.activeDeployments].every(n => Number.isSafeInteger(n) && n >= 0)
    && raw.nodesReady <= raw.nodesTotal && raw.instancesReady <= raw.instancesTotal;
}

export function verdict(data: Counts) {
  if (data.health === 'READY') {
    if (data.attention.length > 0) return 'ATTENTION';
    if (data.nodesReady !== data.nodesTotal || data.instancesReady !== data.instancesTotal) return 'DEGRADED';
    if (data.nodesTotal === 0 && data.pluginsInstalled === 0) return 'NOT_CONFIGURED';
    return 'READY';
  }
  if (data.health === 'DEGRADED' || data.health === 'ATTENTION' || data.health === 'PARTIAL'
    || data.health === 'NO_DATA') return data.health;
  return 'UNKNOWN';
}

export interface Deployment {
  environment: 'STAGING' | 'DEVELOPMENT';
  version: string;
  commitSha: string | null;
  buildTime: string | null;
  startedAt: string;
}

function utc(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00)$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
}

export function validDeployment(body: unknown): body is Deployment {
  const raw = body as Deployment | null;
  return (raw?.environment === 'STAGING' || raw?.environment === 'DEVELOPMENT')
    && typeof raw.version === 'string' && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(raw.version)
    && (raw.commitSha === null || (typeof raw.commitSha === 'string' && /^[0-9a-f]{40}$/.test(raw.commitSha)))
    && utc(raw.startedAt) && (raw.buildTime === null || utc(raw.buildTime));
}
