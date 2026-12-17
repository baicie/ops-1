#!/usr/bin/env node
/**
 * Trusted staging business acceptance evaluator.
 *
 * A release receipt cannot validate staging business success by checking that
 * two self-authored strings happen to match. The expected status code, match
 * mode, and required business fields come from a trusted acceptance case
 * (default: `contracts/examples/staging-business-acceptance.json`), and both
 * the receipt's own expectation/observation and the host's independent readback
 * must satisfy it.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DEFAULT_BUSINESS_CASE_PATH = fileURLToPath(
  new URL('../../contracts/examples/staging-business-acceptance.json', import.meta.url),
);

export const MATCH_MODES = Object.freeze(['JSON_SUBSET', 'EXACT_JSON']);
const CASE_ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function deepEqual(actual, expected) {
  if (Object.is(actual, expected)) return true;
  if (Array.isArray(actual) && Array.isArray(expected)) {
    return actual.length === expected.length
      && actual.every((item, index) => deepEqual(item, expected[index]));
  }
  if (isPlainObject(actual) && isPlainObject(expected)) {
    const actualKeys = Object.keys(actual);
    const expectedKeys = Object.keys(expected);
    if (actualKeys.length !== expectedKeys.length) return false;
    return expectedKeys.every(
      (key) => Object.prototype.hasOwnProperty.call(actual, key) && deepEqual(actual[key], expected[key]),
    );
  }
  return false;
}

export function matchesAssertionFields(actual, required, matchMode) {
  if (!isPlainObject(actual) || !isPlainObject(required)) return false;
  if (matchMode === 'EXACT_JSON') {
    return deepEqual(actual, required);
  }
  if (matchMode === 'JSON_SUBSET') {
    for (const [key, expectedVal] of Object.entries(required)) {
      if (!Object.prototype.hasOwnProperty.call(actual, key)) return false;
      const actualVal = actual[key];
      if (isPlainObject(expectedVal)) {
        if (!matchesAssertionFields(actualVal, expectedVal, 'JSON_SUBSET')) return false;
      } else if (!deepEqual(actualVal, expectedVal)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

export function validateBusinessCase(businessCase) {
  const problems = [];
  if (!isPlainObject(businessCase)) return ['BUSINESS_CASE_INVALID: business case is not an object'];
  if (businessCase.schemaVersion !== '1') {
    problems.push(`BUSINESS_CASE_INVALID: schemaVersion is ${JSON.stringify(businessCase.schemaVersion)}, expected "1"`);
  }
  if (typeof businessCase.caseId !== 'string' || !CASE_ID_RE.test(businessCase.caseId)) {
    problems.push('BUSINESS_CASE_INVALID: caseId must match ^[a-z0-9][a-z0-9-]{2,63}$');
  }
  if (!isPlainObject(businessCase.request)
    || !['GET', 'POST'].includes(businessCase.request.method)
    || typeof businessCase.request.path !== 'string'
    || !businessCase.request.path.startsWith('/')) {
    problems.push('BUSINESS_CASE_INVALID: request must specify method (GET|POST) and /path');
  }
  const assertion = businessCase.assertion;
  if (!isPlainObject(assertion)) {
    problems.push('BUSINESS_CASE_INVALID: missing assertion block');
  } else {
    if (!Number.isInteger(assertion.expectedStatusCode)
      || assertion.expectedStatusCode < 200
      || assertion.expectedStatusCode > 299) {
      problems.push('BUSINESS_CASE_INVALID: assertion.expectedStatusCode must be a 2xx integer');
    }
    if (!MATCH_MODES.includes(assertion.matchMode)) {
      problems.push(`BUSINESS_CASE_INVALID: assertion.matchMode must be one of ${MATCH_MODES.join(', ')}`);
    }
    if (!isPlainObject(assertion.requiredFields) || Object.keys(assertion.requiredFields).length === 0) {
      problems.push('BUSINESS_CASE_INVALID: assertion.requiredFields must be a non-empty object');
    }
  }
  return problems;
}

export function loadTrustedBusinessCase(casePath = DEFAULT_BUSINESS_CASE_PATH) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(casePath, 'utf8'));
  } catch (error) {
    throw new Error(`BUSINESS_CASE_INVALID: cannot load ${casePath}: ${error.message}`);
  }
  const problems = validateBusinessCase(parsed);
  if (problems.length) {
    throw new Error(problems.join('; '));
  }
  return parsed;
}

export function parseBusinessPayload(raw, unavailableCode) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: false, code: unavailableCode, why: `${unavailableCode}: business result is missing or empty` };
  }
  let parsed = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { ok: false, code: unavailableCode, why: `${unavailableCode}: business result is blank` };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, code: unavailableCode, why: `${unavailableCode}: business result is not valid JSON` };
    }
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, code: unavailableCode, why: `${unavailableCode}: business result must be a JSON object` };
  }
  return { ok: true, value: parsed };
}

function evaluateResponseAgainstCase(parsed, trustedCase, prefixCode) {
  if (parsed.caseId !== undefined && parsed.caseId !== trustedCase.caseId) {
    return {
      ok: false,
      why: `BUSINESS_CASE_MISMATCH: result caseId ${JSON.stringify(parsed.caseId)} != ${JSON.stringify(trustedCase.caseId)}`,
    };
  }
  if (!Number.isInteger(parsed.statusCode)) {
    return {
      ok: false,
      why: `${prefixCode}: business result must carry integer HTTP statusCode`,
    };
  }
  if (!isPlainObject(parsed.body)) {
    return {
      ok: false,
      why: `${prefixCode}: business result must carry a JSON body object`,
    };
  }
  const { expectedStatusCode, matchMode, requiredFields } = trustedCase.assertion;
  if (parsed.statusCode !== expectedStatusCode) {
    return {
      ok: false,
      why: `${prefixCode}: statusCode ${parsed.statusCode} != expected ${expectedStatusCode}`,
    };
  }
  if (!matchesAssertionFields(parsed.body, requiredFields, matchMode)) {
    return {
      ok: false,
      why: `${prefixCode}: body does not satisfy ${matchMode} assertion for ${trustedCase.caseId}`,
    };
  }
  return { ok: true, statusCode: parsed.statusCode, body: parsed.body };
}

function validateExpectationAgainstCase(expectedParsed, trustedCase) {
  const { expectedStatusCode, matchMode, requiredFields } = trustedCase.assertion;
  if (expectedParsed.caseId !== undefined && expectedParsed.caseId !== trustedCase.caseId) {
    return {
      ok: false,
      why: `BUSINESS_EXPECTATION_INVALID: expectedResult caseId ${JSON.stringify(expectedParsed.caseId)} != ${JSON.stringify(trustedCase.caseId)}`,
    };
  }
  // An expectation may declare either the trusted assertion shape
  // ({ expectedStatusCode, matchMode, requiredFields }) or the expected response
  // ({ statusCode, body }). Both must agree with the trusted case so a receipt
  // cannot encode a failing expectation and claim a consistent failure passed.
  if ('expectedStatusCode' in expectedParsed || 'requiredFields' in expectedParsed || 'matchMode' in expectedParsed) {
    if (expectedParsed.expectedStatusCode !== expectedStatusCode) {
      return {
        ok: false,
        why: `BUSINESS_EXPECTATION_INVALID: expectedStatusCode ${JSON.stringify(expectedParsed.expectedStatusCode)} != ${expectedStatusCode}`,
      };
    }
    if (expectedParsed.matchMode !== matchMode) {
      return {
        ok: false,
        why: `BUSINESS_EXPECTATION_INVALID: matchMode ${JSON.stringify(expectedParsed.matchMode)} != ${JSON.stringify(matchMode)}`,
      };
    }
    if (!matchesAssertionFields(expectedParsed.requiredFields, requiredFields, matchMode)) {
      return {
        ok: false,
        why: `BUSINESS_EXPECTATION_INVALID: requiredFields contradict trusted case ${trustedCase.caseId}`,
      };
    }
    return { ok: true };
  }
  return evaluateResponseAgainstCase(expectedParsed, trustedCase, 'BUSINESS_EXPECTATION_INVALID');
}

/**
 * Evaluate receipt `businessEvidence` and independent host `readbackResult`
 * against a trusted business acceptance case.
 */
export function evaluateBusinessEvidence({
  businessEvidence,
  readbackResult,
  businessCase = null,
} = {}) {
  let trustedCase = businessCase;
  if (!trustedCase) {
    try {
      trustedCase = loadTrustedBusinessCase();
    } catch (error) {
      return { ok: false, why: String(error.message || error) };
    }
  } else {
    const caseProblems = validateBusinessCase(trustedCase);
    if (caseProblems.length) {
      return { ok: false, why: caseProblems.join('; ') };
    }
  }

  if (!isPlainObject(businessEvidence)) {
    return { ok: false, why: 'BUSINESS_RESULT_UNAVAILABLE: missing businessEvidence block' };
  }
  if (businessEvidence.caseId !== undefined && businessEvidence.caseId !== trustedCase.caseId) {
    return {
      ok: false,
      why: `BUSINESS_CASE_MISMATCH: receipt businessEvidence.caseId ${JSON.stringify(businessEvidence.caseId)} != ${JSON.stringify(trustedCase.caseId)}`,
    };
  }

  const parsedExpected = parseBusinessPayload(businessEvidence.expectedResult, 'BUSINESS_EXPECTATION_INVALID');
  if (!parsedExpected.ok) {
    return { ok: false, why: parsedExpected.why };
  }
  const expectedCheck = validateExpectationAgainstCase(parsedExpected.value, trustedCase);
  if (!expectedCheck.ok) {
    return expectedCheck;
  }

  const parsedObserved = parseBusinessPayload(businessEvidence.observedResult, 'BUSINESS_RESULT_UNAVAILABLE');
  if (!parsedObserved.ok) {
    return { ok: false, why: parsedObserved.why };
  }
  const observedCheck = evaluateResponseAgainstCase(parsedObserved.value, trustedCase, 'BUSINESS_ASSERTION_FAILED');
  if (!observedCheck.ok) {
    return observedCheck;
  }

  const parsedReadback = parseBusinessPayload(readbackResult, 'BUSINESS_READBACK_UNAVAILABLE');
  if (!parsedReadback.ok) {
    return { ok: false, why: parsedReadback.why };
  }
  const readbackCheck = evaluateResponseAgainstCase(parsedReadback.value, trustedCase, 'BUSINESS_ASSERTION_FAILED');
  if (!readbackCheck.ok) {
    return readbackCheck;
  }

  if (readbackCheck.statusCode !== observedCheck.statusCode || !deepEqual(readbackCheck.body, observedCheck.body)) {
    return {
      ok: false,
      why: 'BUSINESS_READBACK_MISMATCH: host readback business response differs from the recorded observation',
    };
  }

  return { ok: true, caseId: trustedCase.caseId };
}
