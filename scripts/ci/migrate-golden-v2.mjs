#!/usr/bin/env node
/**
 * TASK-87 corpus migration, fail-closed.
 *
 * It converts the twelve v1 cases into the v2 public/private split ONLY when the
 * caller supplies a real evidence inventory and a real reviewer record. It never
 * invents a digest, reviewer, review time, cause identity or evidence trust.
 *
 * Usage:
 *   node scripts/ci/migrate-golden-v2.mjs \
 *     --corpus tests/acceptance/golden-corpus/cases.json \
 *     --inventory /path/to/evidence-inventory.json \
 *     --review-ref <review-record-id> \
 *     --out /tmp/golden-v2.json
 *
 * `--inventory` entries must carry:
 *   {caseId, evidenceKey, sourceRef, signalKind, outcome, summary,
 *    contentDigest, verifiedTrust, contentStatus, detectedAt}
 *
 * The output remains DRAFT unless the caller also passes `--reviewed-json` with
 * a separate, complete review record for every case. This script is a converter,
 * not an approval authority.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { isEntryPoint } from '../../tests/ci/lib/is-entry-point.mjs';

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const KEY = /^[a-z][a-z0-9]*(?:[._:-][a-z0-9]+)*$/;
const CAUSE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const TRUST = new Set(['VERIFIED', 'EMPTY', 'NO_DATA', 'PARTIAL', 'UNKNOWN', 'UNAVAILABLE', 'TIMEOUT', 'UNSUPPORTED']);
const VERIFIED_TRUST = new Set(['UNVERIFIED', 'OPERATOR_ASSERTED', 'SOURCE_ATTESTED']);
const CONTENT_STATUS = new Set(['STORED', 'LEGACY_REFERENCE']);

function fail(message) {
  throw new Error(message);
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`cannot read ${path}: ${error.message}`);
  }
}

function slug(text) {
  const value = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  if (!CAUSE.test(value)) fail(`cannot derive a stable cause id from ${JSON.stringify(text)}`);
  return value;
}

function evidenceFor(inventory, caseId) {
  const rows = (inventory.items ?? []).filter((item) => item.caseId === caseId);
  if (rows.length === 0) fail(`${caseId}: no evidence inventory rows; refusing to invent digests`);
  const seen = new Set();
  return rows.map((item) => {
    if (!KEY.test(item.evidenceKey ?? '')) fail(`${caseId}: invalid evidenceKey ${item.evidenceKey}`);
    if (seen.has(item.evidenceKey)) fail(`${caseId}: duplicate evidenceKey ${item.evidenceKey}`);
    seen.add(item.evidenceKey);
    if (!DIGEST.test(item.contentDigest ?? '')) fail(`${caseId}: ${item.evidenceKey} has no sha256 contentDigest`);
    if (!VERIFIED_TRUST.has(item.verifiedTrust)) fail(`${caseId}: ${item.evidenceKey} has invalid verifiedTrust`);
    if (!CONTENT_STATUS.has(item.contentStatus)) fail(`${caseId}: ${item.evidenceKey} has invalid contentStatus`);
    if (!TRUST.has(item.outcome)) fail(`${caseId}: ${item.evidenceKey} has invalid outcome`);
    if (!Number.isFinite(Date.parse(item.detectedAt ?? ''))) fail(`${caseId}: ${item.evidenceKey} has invalid detectedAt`);
    return {
      evidenceKey: item.evidenceKey,
      sourceRef: item.sourceRef,
      signalKind: item.signalKind,
      outcome: item.outcome,
      summary: item.summary,
      collectedAt: item.detectedAt,
      contentDigest: item.contentDigest,
      verifiedTrust: item.verifiedTrust,
      contentStatus: item.contentStatus,
    };
  });
}

function reviewState(caseId, reviewed) {
  if (!reviewed) {
    return {
      status: 'DRAFT',
      reviewers: ['phase11-corpus'],
      reviewedAt: null,
      note: 'Converted from v1; no independent human review recorded.',
    };
  }
  const state = reviewed.cases?.[caseId];
  if (!state) fail(`${caseId}: --reviewed-json does not contain this case`);
  if (!['REVIEWED', 'REJECTED'].includes(state.status)) fail(`${caseId}: invalid review status`);
  if (!Array.isArray(state.reviewers) || state.reviewers.length === 0) fail(`${caseId}: reviewers are required`);
  if (Number.isNaN(Date.parse(state.reviewedAt ?? ''))) fail(`${caseId}: reviewedAt is required`);
  if (!DIGEST.test(state.reviewDigest ?? '')) fail(`${caseId}: reviewDigest is required`);
  return {
    status: state.status,
    reviewers: state.reviewers,
    reviewedAt: state.reviewedAt,
    note: state.note ?? null,
    reviewDigest: state.reviewDigest,
  };
}

export function migrate(corpus, inventory, reviewed = null, { datasetId = 'phase11-task87' } = {}) {
  const cases = corpus.cases ?? corpus;
  if (!Array.isArray(cases) || cases.length !== 12) fail('the migration requires the twelve v1 cases');
  const out = [];
  for (const item of cases) {
    const caseId = item.caseId;
    const evidence = evidenceFor(inventory, caseId);
    const expected = new Set(item.expectedEvidence ?? []);
    const inventoryKeys = new Set(evidence.map((row) => row.evidenceKey));
    const aliases = inventory.expectedEvidenceKeys?.[caseId] ?? {};
    const publicKeys = [...expected].map((summary) => {
      const explicit = aliases[summary];
      if (explicit) {
        if (!inventoryKeys.has(explicit)) fail(`${caseId}: explicit evidenceKey ${explicit} is absent from the inventory`);
        return explicit;
      }
      const matches = evidence.filter((row) => row.summary === summary);
      if (matches.length !== 1) {
        fail(`${caseId}: expected evidence ${JSON.stringify(summary)} matches ${matches.length} inventory rows; provide an explicit expectedEvidenceKeys mapping`);
      }
      return matches[0].evidenceKey;
    });
    if (publicKeys.length === 0) {
      fail(`${caseId}: an empty expectedEvidence set cannot be safely migrated without an explicit reviewed abstention record`);
    }
    for (const key of publicKeys) {
      if (!inventoryKeys.has(key)) fail(`${caseId}: inventory key ${key} disappeared`);
    }
    const causes = (item.acceptableHypotheses ?? []).map((statement, index) => ({
      causeId: slug(statement),
      statement,
      rank: index + 1,
      alternatives: [],
      requiredEvidenceKeys: index === 0 ? publicKeys : [],
    }));
    if (causes.length === 0) fail(`${caseId}: a case requires at least one acceptable cause`);
    const rejections = (item.unacceptableClaims ?? []).map((statement) => ({
      causeId: slug(statement),
      statement,
      reason: 'The v1 corpus marks this claim unacceptable; reviewer must confirm the reason.',
      requiredEvidenceKeys: [],
    }));
    out.push({
      schemaVersion: '2',
      caseId: caseId.replace(/^gc1:/, 'gc2:'),
      datasetId,
      public: {
        title: item.title,
        category: item.category,
        incidentFixture: item.incidentFixture,
        entityTopology: item.entityTopology ?? [],
        evidenceCatalog: evidence.map(({ contentDigest: _digest, verifiedTrust: _trust, contentStatus: _status, ...row }) => row),
        limits: { ...item.limits, topK: 2 },
      },
      private: {
        causes,
        rejections,
        evidence: evidence.map((row) => ({
          evidenceKey: row.evidenceKey,
          role: 'SUPPORTING',
          contentDigest: row.contentDigest,
          verificationState: row.outcome,
          verifiedTrust: row.verifiedTrust,
          contentStatus: row.contentStatus,
          source: row.sourceRef,
          collectedAt: row.collectedAt,
        })),
        expectedAbstention: item.expectedAbstention,
        expectedRefusals: [],
      },
      reviewerState: reviewState(item.caseId, reviewed),
      provenance: {
        author: item.provenance?.author ?? 'phase11-corpus',
        createdAt: item.provenance?.createdAt ?? new Date().toISOString(),
        source: 'INCIDENT_REPLAY',
        sourceRef: item.groundTruth?.confirmation?.reference ?? `v1:${item.caseId}`,
        note: 'Converted from the v1 corpus with an explicit evidence inventory; no model output was used.',
      },
    });
  }
  return { datasetId, cases: out };
}

function argValue(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : null;
}

if (isEntryPoint(import.meta.url)) {
  try {
    const corpusPath = argValue('--corpus');
    const inventoryPath = argValue('--inventory');
    const reviewedPath = argValue('--reviewed-json');
    const outPath = argValue('--out');
    if (!corpusPath || !inventoryPath || !outPath) {
      fail('usage: migrate-golden-v2.mjs --corpus <v1.json> --inventory <evidence.json> --out <v2.json> [--reviewed-json <review.json>]');
    }
    const output = migrate(
      readJson(corpusPath),
      readJson(inventoryPath),
      reviewedPath ? readJson(reviewedPath) : null,
      { datasetId: argValue('--dataset-id') ?? 'phase11-task87' },
    );
    writeFileSync(outPath, JSON.stringify(output, null, 2) + '\n');
    process.stdout.write(`wrote ${output.cases.length} v2 case(s) to ${outPath}; review status is preserved, never assumed\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
}
