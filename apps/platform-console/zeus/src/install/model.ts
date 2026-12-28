import type { DeploymentView, PackageResult } from '@opsweave/platform-client/contracts';
import { validId } from '../nodes/model';
import type { Options } from '../plugins/write';

export const UPLOAD = '/api/v1/plugins/packages';
export const uploadable = (file: File) => file.size > 0 && file.size <= 64 * 1024 * 1024 && /\.zip$/i.test(file.name);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const digest = (s: unknown) => text(s) && /^sha256:[a-f0-9]{64}$/.test(s);
const optional = (v: unknown) => v == null || typeof v === 'string';

type Contribution = { id: string; kind: string; path: string };
type Review = {
  schemaVersion: string; id: string; version: string; publisher: string; artifactDigest: string;
  permissions: string[];
  compatibility: { kernelApiMajor: number; webSdkMajor: number };
  resources: { cpuMillis: number; memoryMiB: number };
  frontend: { contributions: Contribution[] } | null;
  backend: { runtime: string; protocol: { name: string; version: string }; apiPrefix: string; imageRef: string } | null;
};
export type Package = Pick<PackageResult, 'pluginId' | 'publisher' | 'version' | 'signatureState' | 'status'
  | 'bundleDigest' | 'artifactDigest' | 'imageRef'> & { manifest: Review };

// Validate fields the page actually uses. Signature and content validation stay in the Kernel.
export function packageReview(value: unknown): Package | null {
  if (!record(value) || !text(value.pluginId) || !/^[a-z0-9][a-z0-9.-]{2,100}$/.test(value.pluginId)
    || !text(value.version) || !text(value.publisher) || !record(value.manifest)
    || !digest(value.bundleDigest) || !digest(value.artifactDigest) || !text(value.status)
    || !['STAGED', 'INSTALLED'].includes(value.status)
    || value.signatureState !== 'VERIFIED' || value.rejectionReason != null || !optional(value.imageRef)) return null;
  const m = value.manifest;
  const { backend, frontend, compatibility, resources } = m;
  if (m.id !== value.pluginId || m.version !== value.version || m.publisher !== value.publisher
    || m.artifactDigest !== value.artifactDigest || !text(m.schemaVersion)
    || !record(compatibility) || !count(compatibility.kernelApiMajor) || !count(compatibility.webSdkMajor)
    || !record(resources) || !count(resources.cpuMillis) || !count(resources.memoryMiB)
    || !Array.isArray(m.permissions) || m.permissions.length > 64 || !m.permissions.every(text)) return null;
  if (!frontend && !backend) return null;
  if (frontend !== null && (!record(frontend) || !Array.isArray(frontend.contributions)
    || frontend.contributions.length > 32 || !frontend.contributions.every(c =>
      record(c) && text(c.kind) && text(c.id) && text(c.path)))) return null;
  if (backend !== null && (!record(backend) || !record(backend.protocol) || !text(backend.runtime)
    || !text(backend.protocol.name) || !text(backend.protocol.version) || !text(backend.apiPrefix)
    || !text(backend.imageRef) || value.imageRef !== backend.imageRef)) return null;
  return value as unknown as Package;
}

export function compatible(pkg: Package) {
  const { schemaVersion, compatibility, backend } = pkg.manifest;
  return schemaVersion === '1.1' && compatibility.kernelApiMajor === 1 && compatibility.webSdkMajor === 1
    && Boolean(backend && backend.runtime === 'oci' && backend.protocol.name === 'http-json'
      && backend.protocol.version === '1' && /@sha256:[a-f0-9]{64}$/.test(backend.imageRef));
}

export function matchesVersion(pkg: Package, rows: unknown) {
  if (!Array.isArray(rows)) return false;
  const matching = rows.filter(p => record(p) && p.version === pkg.version);
  const found = matching[0];
  return matching.length === 1 && found.signatureState === 'VERIFIED' && found.status === pkg.status
    && found.artifactDigest === pkg.artifactDigest && found.bundleDigest === pkg.bundleDigest
    && (found.imageRef ?? null) === (pkg.imageRef ?? null);
}

export type Observation = Pick<DeploymentView, 'id' | 'pluginId' | 'version' | 'generation' | 'status'
  | 'statusReason' | 'readyInstances' | 'totalInstances' | 'desiredReplicas' | 'instances' | 'placement' | 'updatedAt'>;

function observation(value: unknown, id: string): value is Observation {
  return record(value) && value.pluginId === id && validId(value.id) && text(value.version)
    && count(value.generation) && text(value.status) && optional(value.statusReason) && text(value.updatedAt)
    && count(value.desiredReplicas) && value.desiredReplicas <= 20 && count(value.totalInstances)
    && count(value.readyInstances) && value.readyInstances <= value.totalInstances && record(value.placement)
    && Array.isArray(value.instances) && value.instances.every(i => record(i) && i.deploymentId === value.id
      && validId(i.id) && validId(i.nodeId) && optional(i.nodeName) && text(i.desiredAction)
      && count(i.slot) && count(i.generation) && text(i.state) && count(i.restartCount) && optional(i.observedAt));
}

export function observations(rows: unknown, id: string): Observation[] | null {
  return Array.isArray(rows) && rows.every(row => observation(row, id))
    && rows.length === new Set(rows.map(row => row.id)).size ? rows : null;
}

export function samePlacement(d: Observation, config: Options) {
  const selector = d.placement.nodeSelector;
  return d.desiredReplicas === config.desiredReplicas && d.placement.maxInstancesPerNode === 1 && record(selector)
    && Object.keys(selector).length === Object.keys(config.nodeSelector).length
    && Object.entries(config.nodeSelector).every(([key, value]) => Object.hasOwn(selector, key) && selector[key] === value);
}

export function ready(d: Observation) {
  if (d.status !== 'READY' || d.desiredReplicas === 0 || d.readyInstances !== d.desiredReplicas
    || d.totalInstances !== d.desiredReplicas) return false;
  const slots = d.instances.filter(i => i.slot < d.desiredReplicas);
  return slots.length === d.desiredReplicas && new Set(slots.map(i => i.slot)).size === d.desiredReplicas
    && slots.every(i => i.generation === d.generation && i.desiredAction === 'START' && i.state === 'READY');
}
