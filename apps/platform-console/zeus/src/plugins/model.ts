import type { PluginSummary, PluginDetail, DeploymentView } from '@opsweave/platform-client/contracts';
import { parseAudit } from '../activity-model';
import { validId } from '../nodes/model';

export const PLUGINS = '/api/v1/plugins';
export const pluginId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
export const pathFor = (id: string) => PLUGINS + '/' + encodeURIComponent(id);
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const optional = (value: unknown) => value == null || typeof value === 'string';
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const unique = (rows: unknown[]) => rows.length === new Set(rows).size;
const basic = (v: unknown): v is Record<string, unknown> => record(v) && pluginId(v.id) && text(v.name)
  && text(v.state) && optional(v.activeVersion) && optional(v.publisher) && typeof v.isSystem === 'boolean';
const replicas = (v: Record<string, unknown>) => count(v.desiredReplicas) && count(v.readyInstances)
  && count(v.totalInstances) && v.readyInstances <= v.totalInstances;

export function summaries(value: unknown): PluginSummary[] | null {
  return Array.isArray(value) && value.every(v => basic(v) && replicas(v) && optional(v.updatedAt)
    && optional(v.latestVersion) && optional(v.signatureState) && optional(v.imageRef)
    && typeof v.hasBackend === 'boolean' && typeof v.hasFrontend === 'boolean')
    && unique(value.map(v => v.id)) ? value : null;
}

function validDeployment(v: unknown, id: string): v is DeploymentView {
  return record(v) && validId(v.id) && v.pluginId === id && text(v.version) && text(v.status)
    && optional(v.statusReason) && text(v.createdAt) && text(v.updatedAt) && count(v.generation)
    && replicas(v) && record(v.placement) && record(v.resources)
    && count(v.resources.cpuMillis) && count(v.resources.memoryMiB)
    && Array.isArray(v.instances) && v.instances.every(i => record(i) && validId(i.id)
      && i.deploymentId === v.id && validId(i.nodeId) && optional(i.nodeName) && count(i.slot)
      && text(i.state) && count(i.restartCount) && optional(i.containerId) && optional(i.observedAt));
}

export function detail(v: unknown, path: string): PluginDetail | null {
  if (!basic(v) || !pluginId(v.id) || path !== pathFor(v.id)) return null;
  const id = v.id;
  const rev = v.activeRevision;
  if (rev != null && (!record(rev) || !validId(rev.id) || !count(rev.generation) || !text(rev.version)
    || rev.version !== v.activeVersion || !text(rev.status) || !optional(rev.activatedAt))) return null;
  const capabilities = (rows: unknown, direction: string) => Array.isArray(rows)
    && rows.every(r => record(r) && r.pluginId === id && text(r.name) && text(r.version)
      && count(r.major) && r.direction === direction);
  if (!capabilities(v.provides, 'PROVIDES') || !capabilities(v.requires, 'REQUIRES')
    || !Array.isArray(v.permissions) || !v.permissions.every(text)
    || !Array.isArray(v.packageVersions) || !v.packageVersions.every(p => record(p) && text(p.version)
      && text(p.status) && text(p.signatureState) && text(p.createdAt) && optional(p.imageRef)
      && typeof p.bundleDigest === 'string' && typeof p.artifactDigest === 'string')
    || !unique(v.packageVersions.map(p => p.version))
    || !Array.isArray(v.deployments) || !v.deployments.every(d => validDeployment(d, id))
    || !unique(v.deployments.map(d => d.id))) return null;
  return v as unknown as PluginDetail;
}

// The Kernel attaches the newest package's manifest, even if an older version is active.
export function manifestFields(data: PluginDetail) {
  const m: unknown = data.manifest;
  if (!record(m) || m.id !== data.id || !text(m.version) || m.version !== data.packageVersions[0]?.version) return null;
  const api = m.compatibility;
  return {
    version: m.version,
    schema: text(m.schemaVersion) ? m.schemaVersion : null,
    kernel: record(api) && count(api.kernelApiMajor) && api.kernelApiMajor > 0 ? api.kernelApiMajor : null,
    web: record(api) && count(api.webSdkMajor) && api.webSdkMajor > 0 ? api.webSdkMajor : null,
  };
}

export function pluginAudit(value: unknown, id: string) {
  const list = parseAudit(value, 'plugin');
  return list && list.events.length <= 50 && list.events.every(e => e.subjectId === id) ? list : null;
}

export const readyTarget = (data: PluginDetail, version: string) => version !== data.activeVersion
  && data.packageVersions.some(p => p.version === version && p.signatureState === 'VERIFIED')
  && data.deployments.some(d => d.version === version && d.status === 'READY');

export function canDeploy(data: PluginDetail, version: string) {
  const existing = data.deployments.find(d => d.version === version);
  return version !== data.activeVersion && data.packageVersions.some(p =>
    p.version === version && p.signatureState === 'VERIFIED' && Boolean(p.imageRef))
    && (!existing || ['DISABLED', 'DEGRADED', 'FAILED', 'DRAINING'].includes(existing.status));
}
