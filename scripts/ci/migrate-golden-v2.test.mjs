import test from 'node:test';
import assert from 'node:assert/strict';
import { migrate } from './migrate-golden-v2.mjs';

function corpus() {
  const cases = Array.from({ length: 12 }, (_, index) => ({
    caseId: `gc1:case-${index + 1}`,
    title: `case ${index + 1}`,
    category: 'CPU_SATURATION',
    groundTruth: { rootCause: 'cpu', confirmation: { reference: `review:${index + 1}` } },
    incidentFixture: { title: 'incident', severity: 'MAJOR', startedAt: '2026-12-01T00:00:00Z', relatedEntity: 'host:a' },
    entityTopology: [],
    telemetryFixtures: [],
    expectedEvidence: ['cpu high'],
    contradictingEvidence: [],
    acceptableHypotheses: ['CPU saturation on host a'],
    unacceptableClaims: ['network partition'],
    expectedAbstention: false,
    limits: { maxToolCalls: 12, maxTokens: 20000, deadlineSeconds: 30 },
    provenance: { author: 'phase11-corpus', createdAt: '2026-12-01T00:00:00Z', reviewStatus: 'DRAFT' },
  }));
  return { schemaVersion: '1', cases };
}

function inventory() {
  const items = [];
  for (let index = 1; index <= 12; index += 1) {
    items.push({
      caseId: `gc1:case-${index}`,
      evidenceKey: 'cpu.high',
      sourceRef: 'zabbix:staging',
      signalKind: 'METRIC',
      outcome: 'VERIFIED',
      summary: 'cpu high',
      contentDigest: `sha256:${String(index).padStart(64, '0')}`,
      verifiedTrust: 'SOURCE_ATTESTED',
      contentStatus: 'STORED',
      detectedAt: '2026-12-01T00:00:00Z',
    });
  }
  return { items };
}

test('a migration without a reviewer remains DRAFT and never assumes approval', () => {
  const output = migrate(corpus(), inventory());
  assert.equal(output.cases.length, 12);
  assert.equal(output.cases[0].reviewerState.status, 'DRAFT');
  assert.equal(output.cases[0].reviewerState.reviewedAt, null);
  assert.match(output.cases[0].private.evidence[0].contentDigest, /^sha256:[0-9a-f]{64}$/);
});

test('a missing digest is refused instead of invented', () => {
  const inv = inventory();
  delete inv.items[0].contentDigest;
  assert.throws(() => migrate(corpus(), inv), /contentDigest/);
});

test('an ambiguous summary needs an explicit key mapping', () => {
  const inv = inventory();
  inv.items.push({ ...inv.items[0], evidenceKey: 'cpu.high.second' });
  assert.throws(() => migrate(corpus(), inv), /matches 2 inventory rows/);
  inv.expectedEvidenceKeys = { 'gc1:case-1': { 'cpu high': 'cpu.high' } };
  const output = migrate(corpus(), inv);
  assert.equal(output.cases[0].private.causes[0].requiredEvidenceKeys[0], 'cpu.high');
});

test('a reviewer record cannot mark a case reviewed without a digest', () => {
  const reviewed = {
    cases: {
      'gc1:case-1': { status: 'REVIEWED', reviewers: ['human'], reviewedAt: '2026-12-01T01:00:00Z' },
    },
  };
  assert.throws(() => migrate(corpus(), inventory(), reviewed), /reviewDigest/);
});
