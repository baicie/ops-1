import { describe, expect, it } from 'vitest';
import en from '@opsweave/platform-client/i18n/catalogs/en.json';
import { ApiError } from '@opsweave/platform-client';
import {
  assertionKindKey,
  entityContextErrorKey,
  relationKindKey,
  selectIncidentHost,
  sourceKindKey,
  type EntityView,
} from './entity-model';

describe('entity context vocabulary', () => {
  it('maps every closed relation kind to catalog copy', () => {
    for (const kind of ['RUNS_ON', 'CALLS', 'DEPENDS_ON', 'BELONGS_TO']) {
      expect(en[relationKindKey(kind)]).toBeTruthy();
    }
  });

  it('keeps assertion provenance distinguishable', () => {
    const keys = ['OBSERVED', 'DECLARED', 'INFERRED'].map(assertionKindKey);
    expect(new Set(keys).size).toBe(3);
    for (const key of keys) expect(en[key]).toBeTruthy();
  });

  it('names a source rather than printing its opaque ref as the primary label', () => {
    expect(en[sourceKindKey('zabbix:00000000-0000-4000-8000-000000000001')]).toBe('Zabbix');
    expect(sourceKindKey('manual:test')).toBe('investigations.entity.sourceOther');
  });

  it('maps API failures to localizable keys, never to the server sentence', () => {
    expect(entityContextErrorKey(new Error('raw transport sentence'))).toBe('investigations.entity.errorNetwork');
    expect(entityContextErrorKey(new ApiError(404, 'ENTITY_NOT_FOUND', 'server sentence'))).toBe('investigations.entity.errorNotFound');
    expect(entityContextErrorKey(new ApiError(403, 'FORBIDDEN', 'server sentence'))).toBe('investigations.entity.errorForbidden');
  });

  it('selects the host the incident names, and refuses to guess from a name collision', () => {
    const host = (id: string, nativeId: string, displayName: string): EntityView => ({
      entityId: id,
      workspaceId: '00000000-0000-4000-8000-000000000001',
      entityType: 'HOST',
      displayName,
      sourceRef: 'zabbix:00000000-0000-4000-8000-000000000002',
      nativeId,
      attributes: {},
      firstSeenAt: '2026-12-04T00:00:00Z',
      lastSeenAt: '2026-12-04T00:00:00Z',
    });
    const web = host('00000000-0000-4000-8000-000000000010', '10084', 'web-01');
    const db = host('00000000-0000-4000-8000-000000000011', '10085', 'db-01');
    expect(selectIncidentHost([web, db], 'host:10084')).toBe(web);
    expect(selectIncidentHost([web, db], 'host:web-01')).toBe(web);
    expect(selectIncidentHost([web, db], null)).toBeNull();
    expect(selectIncidentHost([web], null)).toBe(web);
    expect(selectIncidentHost([web, db], 'host:unknown')).toBeNull();
  });

  it('treats a matching host native id as the incident target, not a display-name collision', () => {
    const base = {
      workspaceId: '00000000-0000-4000-8000-000000000001',
      entityType: 'HOST' as const,
      sourceRef: 'zabbix:00000000-0000-4000-8000-000000000002',
      attributes: {},
      firstSeenAt: '2026-12-04T00:00:00Z',
      lastSeenAt: '2026-12-04T00:00:00Z',
    };
    const first = {
      ...base,
      entityId: '00000000-0000-4000-8000-000000000010',
      displayName: 'same-name',
      nativeId: '10084',
    };
    const second = {
      ...base,
      entityId: '00000000-0000-4000-8000-000000000011',
      displayName: 'same-name',
      nativeId: '10085',
    };
    expect(selectIncidentHost([first, second], 'host:10085')).toBe(second);
  });

  it('returns no host when two sources both match the locator', () => {
    const base = {
      workspaceId: '00000000-0000-4000-8000-000000000001',
      entityType: 'HOST' as const,
      displayName: 'same-name',
      nativeId: '10084',
      attributes: {},
      firstSeenAt: '2026-12-04T00:00:00Z',
      lastSeenAt: '2026-12-04T00:00:00Z',
    };
    const sourceA = {
      ...base,
      entityId: '00000000-0000-4000-8000-000000000010',
      sourceRef: 'zabbix:00000000-0000-4000-8000-000000000030',
    };
    const sourceB = {
      ...base,
      entityId: '00000000-0000-4000-8000-000000000011',
      sourceRef: 'zabbix:00000000-0000-4000-8000-000000000031',
    };
    expect(selectIncidentHost([sourceA, sourceB], 'host:10084')).toBeNull();
    expect(selectIncidentHost([sourceA, sourceB], 'host:same-name')).toBeNull();
  });
});
