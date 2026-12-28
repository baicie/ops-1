import { api, ApiError } from '@opsweave/platform-client';
import type { MessageKey } from '@opsweave/platform-client/core/messages';

/**
 * TASK-79: the Ops-domain view of an investigation entity.
 *
 * The service layer is source-native: entity ids are UUIDs, source refs identify
 * a plugin-owned source, and a relation's validity interval is independent of
 * when it was observed. This module keeps those distinctions instead of
 * flattening them into a host name.
 */

export type EntityType = 'HOST' | 'SERVICE' | 'APPLICATION' | 'INSTANCE';
export type RelationKind = 'RUNS_ON' | 'CALLS' | 'DEPENDS_ON' | 'BELONGS_TO';
export type AssertionKind = 'OBSERVED' | 'DECLARED' | 'INFERRED';

export interface EntityView {
  entityId: string;
  workspaceId: string;
  entityType: EntityType;
  displayName: string;
  sourceRef: string;
  nativeId: string;
  attributes: Record<string, unknown>;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface RelationView {
  relationId: string;
  workspaceId: string;
  sourceEntityId: string;
  targetEntityId: string;
  relationKind: RelationKind;
  assertionKind: AssertionKind;
  validFrom: string;
  validTo: string | null;
  observedAt: string;
  evidenceRef: string | null;
  sourceRef: string;
}

export interface MetricBindingView {
  bindingId: string;
  workspaceId: string;
  entityId: string;
  sourceRef: string;
  nativeHostId: string;
  metricNativeId: string;
  metricKey: string;
  displayName: string;
  unit: string | null;
  valueType: 'FLOAT' | 'INTEGER' | 'TEXT' | 'UNSUPPORTED';
  queryable: boolean;
  firstSeenAt: string;
  lastSeenAt: string;
  observedAt: string;
}

export interface EntitySourceView {
  sourceRef: string;
  pluginId: string | null;
  state: 'READY' | 'DISABLED' | 'INVALID' | null;
}

export type EntityLinkState = 'linked' | 'no-metadata' | 'unlinked';

export interface EntityDetailView {
  asOf: string;
  linkState: EntityLinkState;
  entity: EntityView;
  source: EntitySourceView;
  metrics: MetricBindingView[];
  relations: RelationView[];
  relationsTruncated: boolean;
  relatedEntities: EntityView[];
}

export interface EntityPage {
  items: EntityView[];
  nextCursor: string | null;
  scope: {
    workspaceId: string;
    incidentId: string | null;
    workspaceCount: number;
  };
}

export interface EntityRelationsView {
  asOf: string;
  items: RelationView[];
  truncated: boolean;
}

/**
 * The entity context is about one incident. Ask for it with an incident scope so
 * the Kernel derives the workspace and applies the incident read predicate; never
 * send a caller-chosen workspaceId beside an entity id.
 */
export async function loadIncidentEntityContext(
  incidentId: string,
  asOf: string,
  relatedEntity: string | null,
): Promise<EntityDetailView> {
  const page = await api.get<EntityPage>(
    '/api/v1/entities?incidentId=' + encodeURIComponent(incidentId) + '&entityType=HOST&limit=50',
  );
  const host = selectIncidentHost(page.items, relatedEntity);
  if (!host) {
    return {
      asOf,
      entity: {
        entityId: '',
        workspaceId: page.scope.workspaceId,
        entityType: 'HOST',
        displayName: '',
        sourceRef: '',
        nativeId: '',
        attributes: {},
        firstSeenAt: '',
        lastSeenAt: '',
      },
      source: { sourceRef: '', pluginId: null, state: null },
      metrics: [],
      relations: [],
      relationsTruncated: false,
      relatedEntities: [],
      linkState: page.items.length === 0 ? 'no-metadata' : 'unlinked',
    };
  }
  const query = new URLSearchParams({
    incidentId,
    asOf,
  });
  const detail = await api.get<EntityDetailView>(
    '/api/v1/entities/' + encodeURIComponent(host.entityId) + '?' + query.toString(),
  );
  return { ...detail, linkState: 'linked' };
}

/**
 * Match the incident's locator to a source-native host. An incident without a
 * locator only has an unambiguous affected host when the authorized workspace
 * contains exactly one HOST; otherwise the panel must say it is not linked rather
 * than presenting an arbitrary host as the cause.
 */
export function selectIncidentHost(
  hosts: EntityView[],
  relatedEntity: string | null,
): EntityView | null {
  const locator = relatedEntity?.trim().toLowerCase();
  if (!locator) return hosts.length === 1 ? hosts[0] : null;
  const bare = locator.includes(':') ? locator.slice(locator.lastIndexOf(':') + 1) : locator;
  const matches = hosts.filter((host) =>
    host.entityId.toLowerCase() === locator
    || host.nativeId.toLowerCase() === locator
    || host.nativeId.toLowerCase() === bare
    || host.displayName.toLowerCase() === locator
    || host.displayName.toLowerCase() === bare
    || `${host.entityType.toLowerCase()}:${host.nativeId}`.toLowerCase() === locator
    || `${host.entityType.toLowerCase()}:${host.displayName}`.toLowerCase() === locator,
  );
  if (matches.length !== 1) return null;
  return matches[0];
}

export function entityTypeKey(type: string): MessageKey {
  switch (type) {
    case 'HOST': return 'investigations.entity.host';
    case 'SERVICE': return 'investigations.entity.service';
    default: return 'investigations.entity.title';
  }
}

export function relationKindKey(kind: string): MessageKey {
  switch (kind) {
    case 'RUNS_ON': return 'investigations.entity.runsOn';
    case 'CALLS': return 'investigations.entity.calls';
    case 'DEPENDS_ON': return 'investigations.entity.dependsOn';
    case 'BELONGS_TO': return 'investigations.entity.belongsTo';
    default: return 'investigations.entity.relation';
  }
}

export function assertionKindKey(kind: string): MessageKey {
  switch (kind) {
    case 'OBSERVED': return 'investigations.entity.observed';
    case 'DECLARED': return 'investigations.entity.declared';
    case 'INFERRED': return 'investigations.entity.inferred';
    default: return 'investigations.entity.assertion';
  }
}

export function sourceKindKey(sourceRef: string): MessageKey {
  return sourceRef.startsWith('zabbix:')
    ? 'investigations.entity.sourceZabbix'
    : 'investigations.entity.sourceOther';
}

/**
 * A stable code is the only failure a user is shown. The Kernel's English
 * sentence is diagnostic and never reaches the visible copy.
 */
export function entityContextErrorKey(error: unknown): MessageKey {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'ENTITY_SCOPE_REQUIRED':
      case 'ENTITY_SCOPE_AMBIGUOUS':
        return 'investigations.entity.errorScope';
      case 'INCIDENT_NOT_FOUND':
      case 'ENTITY_NOT_FOUND':
      case 'BUSINESS_WORKSPACE_NOT_FOUND':
        return 'investigations.entity.errorNotFound';
      case 'FORBIDDEN':
        return 'investigations.entity.errorForbidden';
      default:
        return 'investigations.entity.error';
    }
  }
  return 'investigations.entity.errorNetwork';
}
