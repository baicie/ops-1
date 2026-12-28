import crypto from 'node:crypto';
import type { Page, Route } from '@playwright/test';

export const INCIDENT_ID = '11111111-1111-4111-8111-111111111111';
export const SOURCE_ID = '22222222-2222-4222-8222-222222222222';
export const WORKSPACE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const COLLECTED_AT = '2026-11-06T09:59:00Z';
export const CONTENT_BODY = '{"clamped":[],"outcome":"OK","requestedItems":1,"series":[{"itemId":"10401","samples":[{"occurredAt":"2026-11-06T09:30:00Z","value":17.5}],"unit":"%"}],"sourceId":"22222222-2222-4222-8222-222222222222"}';
export const CONTENT_REF = 'sha256:' + crypto.createHash('sha256').update(CONTENT_BODY, 'utf8').digest('hex');

export const incident = {
  id: INCIDENT_ID,
  title: 'db-1 connection failures',
  severity: 'HIGH',
  status: 'OPEN',
  source: 'zabbix:db-1',
  nativeId: 'INC-1',
  relatedEntity: 'db-1',
  startedAt: '2026-11-06T09:00:00Z',
  updatedAt: '2026-11-06T09:30:00Z',
  owner: '11111111-1111-4111-8111-111111111111',
  ownerAssignedAt: '2026-11-06T09:00:00Z',
  revision: 1,
  closedAt: null,
  closedBy: null,
  closureNote: null,
  evidenceRefs: [],
  humanVerdict: null,
};

const savedRow = {
  id: '99999999-9999-4999-8999-999999999999',
  incidentId: INCIDENT_ID,
  kind: 'METRIC_SNAPSHOT',
  source: `zabbix:${SOURCE_ID}`,
  collectedAt: COLLECTED_AT,
  contentRef: CONTENT_REF,
  claimedTrust: 'OPERATOR_ASSERTED',
  verifiedTrust: 'SOURCE_ATTESTED',
  verificationMethod: 'SOURCE_ADAPTER',
  verifierIdentity: 'zabbix-main',
  contentStatus: 'STORED',
  afterVerdict: false,
};

function collection(outcome = 'OK') {
  return {
    collectionId: '3c7b1a90-5d42-4e18-8f6a-1d9e0b2c4f55',
    sourceId: SOURCE_ID,
    outcome,
    requestedItems: 1,
    answeredItems: outcome === 'OK' ? 1 : 0,
    clamped: [],
    series: outcome === 'OK'
      ? [{ itemId: '10401', outcome: 'OK', samples: [{ occurredAt: '2026-11-06T09:30:00Z', value: 17.5 }] }]
      : [],
    observedAt: COLLECTED_AT,
    contentRef: CONTENT_REF,
  };
}

export async function stubWorld(page: Page, options: { collectOutcome?: string; sourcesStatus?: number; delaySaveMs?: number } = {}) {
  let saved = false;
  let postedEvidence: unknown = null;
  let postedAttestation: unknown = null;
  await page.route(`**/api/v1/incidents/${INCIDENT_ID}`, (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(incident),
  }));
  await page.route(`**/api/v1/incidents/${INCIDENT_ID}/evidence`, async (route) => {
    if (route.request().method() === 'POST') {
      postedEvidence = route.request().postDataJSON();
      saved = true;
      if (options.delaySaveMs) await new Promise((resolve) => setTimeout(resolve, options.delaySaveMs));
      return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(savedRow) });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        items: saved
          ? [savedRow]
          : [],
      }),
    });
  });
  await page.route('**/api/v1/gateway/opsweave.zabbix-source/api/zabbix-source/sources', (route: Route) => {
    if (options.sourcesStatus && options.sourcesStatus !== 200) {
      return route.fulfill({ status: options.sourcesStatus, contentType: 'application/json', body: JSON.stringify({ code: 'FORBIDDEN', message: 'no' }) });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        items: [{ sourceId: SOURCE_ID, workspaceId: WORKSPACE_ID, name: 'zabbix-main', endpoint: 'https://zabbix.invalid', status: 'READY' }],
      }),
    });
  });
  await page.route(`**/api/v1/gateway/opsweave.zabbix-source/api/zabbix-source/sources/${SOURCE_ID}/hosts`, (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      outcome: 'OK',
      items: [
        { hostId: '10084', name: 'web-01', available: 'AVAILABLE' },
        { hostId: '10085', name: 'db-01', available: 'UNKNOWN' },
      ],
      clamped: false,
      truncated: 0,
    }),
  }));
  await page.route(`**/api/v1/gateway/opsweave.zabbix-source/api/zabbix-source/sources/${SOURCE_ID}/items?hostId=*`, (route) => {
    const hostId = new URL(route.request().url()).searchParams.get('hostId');
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        outcome: 'OK',
        items: [{ itemId: hostId === '10085' ? '10402' : '10401', key: 'system.cpu.util', name: 'CPU utilization', unit: '%', valueType: 'FLOAT' }],
        clamped: false,
        truncated: 0,
      }),
    });
  });
  await page.route(`**/api/v1/gateway/opsweave.zabbix-source/api/zabbix-source/sources/${SOURCE_ID}/collect`, (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(collection(options.collectOutcome ?? 'OK')),
  }));
  await page.route('**/api/v1/gateway/opsweave.zabbix-source/api/zabbix-source/collections/*/attestation', (route) => {
    postedAttestation = route.request().postDataJSON();
    return route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      evidence: {
        kind: 'METRIC_SNAPSHOT',
        source: `zabbix:${SOURCE_ID}`,
        collectedAt: COLLECTED_AT,
        contentRef: CONTENT_REF,
        content: { contentType: 'application/json', body: CONTENT_BODY },
        attestation: { adapterId: 'zabbix-main', issuedAt: '2026-11-06T10:00:00Z', signature: 'f'.repeat(43) },
      },
      outcome: 'OK',
    }),
  });
  });
  return { posted: () => postedEvidence, attested: () => postedAttestation };
}
