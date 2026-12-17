#!/usr/bin/env node
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BUSINESS_CASE_PATH,
  evaluateBusinessEvidence,
  loadTrustedBusinessCase,
  validateBusinessCase,
} from './business-acceptance.mjs';

const passingResult = (over = {}) => JSON.stringify({
  caseId: 'staging-platform-readyz-v1',
  statusCode: 200,
  body: { status: 'ready', database: 'connected' },
  ...over,
});

test('loads and validates the repository default trusted staging business case', () => {
  const loaded = loadTrustedBusinessCase(DEFAULT_BUSINESS_CASE_PATH);
  assert.equal(loaded.caseId, 'staging-platform-readyz-v1');
  assert.equal(loaded.request.method, 'GET');
  assert.equal(loaded.request.path, '/readyz');
  assert.equal(loaded.assertion.expectedStatusCode, 200);
  assert.equal(loaded.assertion.matchMode, 'JSON_SUBSET');
  assert.deepEqual(loaded.assertion.requiredFields, { status: 'ready', database: 'connected' });
  assert.deepEqual(validateBusinessCase(loaded), []);
});

test('accepts matching expectation, observation, and independent readback that satisfy the trusted case', () => {
  const out = evaluateBusinessEvidence({
    businessEvidence: {
      caseId: 'staging-platform-readyz-v1',
      expectedResult: passingResult(),
      observedResult: passingResult(),
    },
    readbackResult: passingResult(),
  });
  assert.equal(out.ok, true);
  assert.equal(out.caseId, 'staging-platform-readyz-v1');
});

test('counterfactual 1: forged failing expectation matching observation and readback is refused', () => {
  const failing = JSON.stringify({
    caseId: 'staging-platform-readyz-v1',
    statusCode: 503,
    body: { status: 'not_ready', database: 'unavailable' },
  });
  const out = evaluateBusinessEvidence({
    businessEvidence: {
      expectedResult: failing,
      observedResult: failing,
    },
    readbackResult: failing,
  });
  assert.equal(out.ok, false);
  assert.match(out.why, /BUSINESS_EXPECTATION_INVALID/);
});

test('counterfactual 2: consistent failure on observation and host readback is refused', () => {
  const failing = JSON.stringify({
    caseId: 'staging-platform-readyz-v1',
    statusCode: 200,
    body: { status: 'not_ready', database: 'connected' },
  });
  const out = evaluateBusinessEvidence({
    businessEvidence: {
      expectedResult: passingResult(),
      observedResult: failing,
    },
    readbackResult: failing,
  });
  assert.equal(out.ok, false);
  assert.match(out.why, /BUSINESS_ASSERTION_FAILED/);
});

test('counterfactual 3: host readback disagreeing with recorded observation is refused', () => {
  const out = evaluateBusinessEvidence({
    businessEvidence: {
      expectedResult: passingResult(),
      observedResult: passingResult(),
    },
    readbackResult: passingResult({ body: { status: 'ready', database: 'connected', region: 'other' } }),
  });
  assert.equal(out.ok, false);
  assert.match(out.why, /BUSINESS_READBACK_MISMATCH/);
});

test('counterfactual 4: missing or unparseable observed/readback result is refused', () => {
  const missingObs = evaluateBusinessEvidence({
    businessEvidence: { expectedResult: passingResult(), observedResult: '' },
    readbackResult: passingResult(),
  });
  assert.equal(missingObs.ok, false);
  assert.match(missingObs.why, /BUSINESS_RESULT_UNAVAILABLE/);

  const missingReadback = evaluateBusinessEvidence({
    businessEvidence: { expectedResult: passingResult(), observedResult: passingResult() },
    readbackResult: null,
  });
  assert.equal(missingReadback.ok, false);
  assert.match(missingReadback.why, /BUSINESS_READBACK_UNAVAILABLE/);

  const bareOk = evaluateBusinessEvidence({
    businessEvidence: { expectedResult: '{"ok":true}', observedResult: '{"ok":true}' },
    readbackResult: '{"ok":true}',
  });
  assert.equal(bareOk.ok, false);
  assert.match(bareOk.why, /BUSINESS_EXPECTATION_INVALID/);
});

test('EXACT_JSON match mode rejects extra unapproved fields', () => {
  const exactCase = {
    schemaVersion: '1',
    caseId: 'exact-health-v1',
    description: 'exact mode check',
    request: { method: 'GET', path: '/readyz' },
    assertion: {
      expectedStatusCode: 200,
      matchMode: 'EXACT_JSON',
      requiredFields: { status: 'ready' },
    },
  };
  const extra = JSON.stringify({ statusCode: 200, body: { status: 'ready', extra: true } });
  const out = evaluateBusinessEvidence({
    businessCase: exactCase,
    businessEvidence: {
      expectedResult: JSON.stringify({ expectedStatusCode: 200, matchMode: 'EXACT_JSON', requiredFields: { status: 'ready' } }),
      observedResult: extra,
    },
    readbackResult: extra,
  });
  assert.equal(out.ok, false);
  assert.match(out.why, /BUSINESS_ASSERTION_FAILED/);
});
