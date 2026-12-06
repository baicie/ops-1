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
      evidenceId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      incidentId: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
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

test('an abstention case may have no expected evidence and still stays DRAFT', () => {
  const input = corpus();
  input.cases[0].expectedEvidence = [];
  input.cases[0].expectedAbstention = true;
  const inv = inventory();
  const output = migrate(input, inv);
  assert.deepEqual(output.cases[0].private.causes[0].requiredEvidenceKeys, []);
  assert.equal(output.cases[0].reviewerState.status, 'DRAFT');
});

test('the public catalog keeps only its contracted fields', () => {
  const output = migrate(corpus(), inventory());
  assert.deepEqual(
    Object.keys(output.cases[0].public.evidenceCatalog[0]).sort(),
    ['collectedAt', 'evidenceKey', 'outcome', 'signalKind', 'sourceRef', 'summary'],
  );
});

test('v1 acceptable labels become alternatives of one cause, not competitors', () => {
  const input = corpus();
  input.cases[0].acceptableHypotheses = ['CPU saturation on host a', 'cpu exhaustion'];
  const output = migrate(input, inventory());
  assert.equal(output.cases[0].private.causes.length, 1);
  assert.deepEqual(
    output.cases[0].private.causes[0].alternatives.map((row) => row.statement),
    ['cpu exhaustion'],
  );
});

test('an empty evidence inventory is not turned into an invented row', () => {
  const input = corpus();
  input.cases[0].expectedEvidence = [];
  const inv = inventory();
  inv.items = inv.items.filter((item) => item.caseId !== 'gc1:case-1');
  // A case with no evidence needs an explicit case-id alias map rather than a
  // made-up digest; the migrator currently requires at least one real inventory
  // row per case, so it must refuse instead of silently creating one.
  assert.throws(() => migrate(input, inv), /no evidence inventory rows/);
});
