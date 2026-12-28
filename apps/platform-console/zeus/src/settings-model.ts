import type { Diagnostics } from '@opsweave/platform-client/contracts';
import { legacyRedirect } from '@opsweave/platform-client/core/access';
import { parseAudit } from './activity-model';

export type Policies = Record<string, string | number>;
type Section = { pluginId: string; path: string; href: string };
type Snapshot = {
  kernel: Partial<Diagnostics['kernel']>;
  counts?: Partial<Diagnostics['counts']>;
  nodes?: Diagnostics['nodes'];
  recentEvents?: Diagnostics['recentEvents'];
  policies?: Policies;
  bootstrap?: Partial<Diagnostics['bootstrap']>;
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Raw view and clipboard use the same payload. Reject misplaced credential
// fields before retaining either, including inside audit details or extra jobs.
function sensitive(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object') return false;
  return depth > 32 || Object.entries(value).some(([key, item]) =>
    /^(?:x?csrfToken|token|accessToken|refreshToken|sessionToken|password|secret|apiKey|authorization|cookie|privateKey)$/i
      .test(key.replace(/[._-]/g, '')) || sensitive(item, depth + 1));
}

export function parsePolicies(value: unknown): Policies | null {
  if (!record(value) || sensitive(value) || 'message' in value || 'error' in value) return null;
  for (const [key, item] of Object.entries(value)) {
    if (!key.trim() || !(typeof item === 'string' || Number.isFinite(item))) return null;
  }
  return value as Policies;
}

export function parseDiagnostics(value: unknown): Snapshot | null {
  if (!record(value) || !record(value.kernel) || sensitive(value)) return null;
  const { kernel, counts, nodes, recentEvents, policies, bootstrap } = value;
  const count = (n: unknown) => n == null || (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0);
  if (!count(kernel.apiMajor) || !count(kernel.uptimeSeconds)
    || [kernel.version, kernel.database, kernel.runtimeProtocol, kernel.dataDir, kernel.webDist]
      .some(field => field != null && typeof field !== 'string')) return null;
  if (counts != null && (!record(counts) || !Object.values(counts).every(count))) return null;
  if (policies != null && !parsePolicies(policies)) return null;
  if (bootstrap != null && (!record(bootstrap) || (bootstrap.note != null && typeof bootstrap.note !== 'string'))) return null;
  if (recentEvents != null && (!Array.isArray(recentEvents) || recentEvents.length > 20 || !parseAudit(recentEvents, ''))) return null;
  if (nodes != null) {
    if (!Array.isArray(nodes) || nodes.some(node => !record(node) || typeof node.id !== 'string' || !node.id
      || typeof node.name !== 'string' || typeof node.status !== 'string'
      || (node.lastSeenAt != null && (typeof node.lastSeenAt !== 'string' || !Number.isFinite(Date.parse(node.lastSeenAt)))))) return null;
    if (new Set(nodes.map(node => node.id)).size !== nodes.length) return null;
  }
  // Preserve additional non-secret facts (including job metrics) for Raw JSON.
  return value as Snapshot;
}

// Only the server's already-filtered v1 admin links belong here. There is no
// remote load, script injection or independent trust decision on this page.
export function settingsSections(value: unknown): Section[] | null {
  if (!Array.isArray(value)) return null;
  const result: Section[] = [];
  const seen = new Set<string>();
  for (const extension of value) {
    if (!record(extension) || !Array.isArray(extension.contributions)) return null;
    const { pluginId, rejections = [] } = extension;
    if (typeof pluginId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(pluginId) || !Array.isArray(rejections)
      || rejections.some(entry => !record(entry) || typeof entry.contributionId !== 'string')) return null;
    const refused = new Set(rejections.map(entry => entry.contributionId));
    for (const item of extension.contributions) {
      if (!record(item) || item.kind !== 'settings.section.v1') continue;
      const { id, path, surface, requiredCapabilities } = item;
      if (typeof id !== 'string' || !id || refused.has(id) || (surface !== undefined && surface !== 'admin')
        || item.titleKey !== undefined || (requiredCapabilities !== undefined
          && (!Array.isArray(requiredCapabilities) || requiredCapabilities.length))) continue;
      if (typeof path !== 'string' || !/^\/ext\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\/?$/.test(path)
        || path.split('/').includes('.')) continue;
      const href = legacyRedirect(path);
      if (!href || seen.has(href)) continue;
      seen.add(href);
      result.push({ pluginId, path, href });
    }
  }
  return result;
}
