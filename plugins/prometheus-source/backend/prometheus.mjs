// Prometheus telemetry source semantics.
//
// The Kernel sends telemetry-source-query/v1: registered metricRefs, one trusted
// entityRef, a bounded window/resolution and limits. This module resolves each
// metricRef through an operator-registered template, builds the PromQL itself,
// and never accepts query text or label matchers from the caller.
//
// Data rules (docs/standards/05-data.md):
//   * a real zero is a finite 0;
//   * an empty successful range is EMPTY;
//   * an unavailable/timeout/invalid response keeps its own outcome;
//   * NaN and +/-Infinity become null points with an absenceReason, never 0.

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export const SOURCE_QUERY_SCHEMA_VERSION = 'telemetry-source-query/v1';
export const ATTESTATION_VERSION = 'opsweave-evidence-attestation-v2';
export const EVIDENCE_CONTENT_MAX_BYTES = 65536;

export const BUDGET_CEILING = Object.freeze({
  maxWindowSeconds: 3600,
  maxSeries: 32,
  maxPoints: 2000,
  maxBytes: 262144,
  requestTimeoutMs: 30000,
});

export const BUDGET_DEFAULT = Object.freeze({
  maxWindowSeconds: 3600,
  maxSeries: 8,
  maxPoints: 500,
  maxBytes: 131072,
  requestTimeoutMs: 10000,
});

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_TEMPLATES = 32;
const MAX_TEMPLATE_SERIES = 32;
const MAX_TEMPLATE_POINTS = 2000;
const METRIC_NAME_RE = /^[A-Za-z_:][A-Za-z0-9_:]*$/;
const METRIC_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const LABEL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ALLOW_LOOPBACK = process.env.OPSWEAVE_ALLOW_LOOPBACK_SOURCE === '1';
const ALLOWED_PRIVATE_HOSTS = new Set(
  (process.env.OPSWEAVE_ALLOW_PRIVATE_SOURCE_HOSTS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
);

function badRequest(code, message) {
  return Object.assign(new Error(message), { code, status: 400 });
}

function sourceFailure(code, message) {
  return Object.assign(new Error(message), { code, status: 422 });
}

/**
 * Return a copy whose code/status survive an upstream response boundary.
 *
 * A connector error is not the same thing as the provider's HTTP status. When a
 * transport seam throws a failure object, `httpGet` can otherwise hand it back
 * without a code; `failureOutcome` would then turn a known timeout into UNKNOWN.
 */
function preserveSourceFailure(error) {
  const failure = sourceFailure(
    error?.code || 'PROM_UNKNOWN',
    error?.message || 'Prometheus request failed',
  );
  if (Number.isInteger(error?.status)) failure.status = error.status;
  return failure;
}

export function resolveBudget(requested = {}) {
  const budget = { ...BUDGET_DEFAULT };
  const clamped = [];
  for (const key of Object.keys(BUDGET_CEILING)) {
    const raw = requested[key];
    if (raw === undefined || raw === null) continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
      throw badRequest('PROM_BUDGET_INVALID', `budget.${key} must be a positive number`);
    }
    if (value > BUDGET_CEILING[key]) {
      budget[key] = BUDGET_CEILING[key];
      clamped.push(key);
    } else {
      budget[key] = Math.floor(value);
    }
  }
  return { budget, clamped };
}

function normalizeTemplate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw badRequest('PROM_TEMPLATE_INVALID', 'each metric template must be an object');
  }
  const metricRef = typeof raw.metricRef === 'string' ? raw.metricRef.trim() : '';
  if (!METRIC_REF_RE.test(metricRef)) {
    throw badRequest('PROM_TEMPLATE_INVALID', 'metricRef must be 1-64 safe characters');
  }
  const expression = typeof raw.expression === 'string' ? raw.expression.trim() : '';
  if (!METRIC_NAME_RE.test(expression)) {
    throw badRequest(
      'PROM_TEMPLATE_INVALID',
      'expression must be a bare Prometheus metric name; arbitrary PromQL is not accepted',
    );
  }
  const entityLabel = typeof raw.entityLabel === 'string' ? raw.entityLabel.trim() : 'instance';
  if (!LABEL_NAME_RE.test(entityLabel)) {
    throw badRequest('PROM_TEMPLATE_INVALID', 'entityLabel must be a Prometheus label name');
  }
  const displayName =
    typeof raw.displayName === 'string' && raw.displayName.trim()
      ? raw.displayName.trim()
      : metricRef;
  if (displayName.length > 300) {
    throw badRequest('PROM_TEMPLATE_INVALID', 'displayName must be at most 300 characters');
  }
  const unit =
    raw.unit === undefined || raw.unit === null || raw.unit === ''
      ? null
      : String(raw.unit).slice(0, 40);
  const selectorLabels = {};
  if (raw.selectorLabels !== undefined) {
    if (!raw.selectorLabels || typeof raw.selectorLabels !== 'object' || Array.isArray(raw.selectorLabels)) {
      throw badRequest('PROM_TEMPLATE_INVALID', 'selectorLabels must be an object');
    }
    const entries = Object.entries(raw.selectorLabels);
    if (entries.length > 8) {
      throw badRequest('PROM_TEMPLATE_INVALID', 'selectorLabels may contain at most 8 labels');
    }
    for (const [name, value] of entries) {
      if (!LABEL_NAME_RE.test(name) || typeof value !== 'string' || value.length > 200) {
        throw badRequest('PROM_TEMPLATE_INVALID', 'selectorLabels names/values are invalid');
      }
      if (name === entityLabel) {
        throw badRequest(
          'PROM_TEMPLATE_INVALID',
          'selectorLabels must not contain the entity label; the trusted entity matcher is appended by the connector',
        );
      }
      selectorLabels[name] = value;
    }
  }
  const maxSeries =
    raw.maxSeries === undefined ? undefined : Number(raw.maxSeries);
  if (
    maxSeries !== undefined &&
    (!Number.isInteger(maxSeries) || maxSeries < 1 || maxSeries > MAX_TEMPLATE_SERIES)
  ) {
    throw badRequest(
      'PROM_TEMPLATE_INVALID',
      `maxSeries must be an integer between 1 and ${MAX_TEMPLATE_SERIES}`,
    );
  }
  const maxPoints =
    raw.maxPoints === undefined ? undefined : Number(raw.maxPoints);
  if (
    maxPoints !== undefined &&
    (!Number.isInteger(maxPoints) || maxPoints < 1 || maxPoints > MAX_TEMPLATE_POINTS)
  ) {
    throw badRequest(
      'PROM_TEMPLATE_INVALID',
      `maxPoints must be an integer between 1 and ${MAX_TEMPLATE_POINTS}`,
    );
  }
  return {
    metricRef,
    expression,
    entityLabel,
    displayName,
    unit,
    selectorLabels,
    maxSeries,
    maxPoints,
  };
}

export function normalizeMetricTemplates(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TEMPLATES) {
    throw badRequest('PROM_TEMPLATE_INVALID', `metricTemplates must contain 1-${MAX_TEMPLATES} entries`);
  }
  const templates = raw.map(normalizeTemplate);
  const seen = new Set();
  for (const template of templates) {
    if (seen.has(template.metricRef)) {
      throw badRequest('PROM_TEMPLATE_INVALID', `duplicate metricRef ${template.metricRef}`);
    }
    seen.add(template.metricRef);
  }
  return templates;
}

function quotePromql(value) {
  return JSON.stringify(String(value));
}

function matcherExpression(template, entityNativeId) {
  const matchers = [
    ...Object.entries(template.selectorLabels),
    [template.entityLabel, entityNativeId],
  ].map(([name, value]) => `${name}=${quotePromql(value)}`);
  return `${template.expression}{${matchers.join(',')}}`;
}

/**
 * Build the only PromQL this connector can send for a metric template.
 *
 * `expression` is a bare metric name (validated at write time), selectors are
 * deployment-registered labels plus the trusted entity label, and the only
 * model-controlled numeric input is the bounded resolution. There is no path
 * that inserts a caller-provided label matcher, range selector or operator.
 */
export function buildPromql(template, entityNativeId, aggregation, resolutionSeconds) {
  if (!Number.isInteger(resolutionSeconds) || resolutionSeconds < 1 || resolutionSeconds > 3600) {
    throw badRequest('PROM_RESOLUTION_INVALID', 'resolutionSeconds must be between 1 and 3600');
  }
  if (typeof entityNativeId !== 'string' || !entityNativeId || entityNativeId.length > 300) {
    throw badRequest('PROM_ENTITY_INVALID', 'entity nativeId must be 1-300 characters');
  }
  const selector = matcherExpression(template, entityNativeId);
  switch (aggregation) {
    case 'RAW':
      return selector;
    case 'AVG':
      return `avg_over_time((${selector})[${resolutionSeconds}s])`;
    case 'MIN':
      return `min_over_time((${selector})[${resolutionSeconds}s])`;
    case 'MAX':
      return `max_over_time((${selector})[${resolutionSeconds}s])`;
    default:
      throw badRequest('PROM_AGGREGATION_UNSUPPORTED', `aggregation ${aggregation} is not supported`);
  }
}

function ipv4Bytes(ip) {
  if (!net.isIPv4(ip)) return null;
  return ip.split('.').map(Number);
}

function isNonPublicIPv4(ip) {
  const b = ipv4Bytes(ip);
  if (!b) return true;
  return (
    b[0] === 0 ||
    b[0] === 10 ||
    b[0] === 127 ||
    (b[0] === 100 && b[1] >= 64 && b[1] <= 127) ||
    (b[0] === 169 && b[1] === 254) ||
    (b[0] === 172 && b[1] >= 16 && b[1] <= 31) ||
    (b[0] === 192 && b[1] === 0 && b[2] === 0) ||
    (b[0] === 192 && b[1] === 0 && b[2] === 2) ||
    (b[0] === 192 && b[1] === 88 && b[2] === 99) ||
    (b[0] === 192 && b[1] === 168) ||
    (b[0] === 198 && (b[1] === 18 || b[1] === 19)) ||
    (b[0] === 198 && b[1] === 51 && b[2] === 100) ||
    (b[0] === 203 && b[1] === 0 && b[2] === 113) ||
    b[0] >= 224
  );
}

function parseIPv6(value) {
  try {
    const [head, tail] = value.split('::');
    const expand = (part) =>
      part ? part.split(':').filter(Boolean).map((group) => parseInt(group, 16)) : [];
    let groups;
    if (tail === undefined) {
      groups = expand(head);
    } else {
      const left = expand(head);
      const right = expand(tail);
      const fill = 8 - left.length - right.length;
      if (fill < 0) return null;
      groups = [...left, ...new Array(fill).fill(0), ...right];
    }
    if (groups.length !== 8 || groups.some((group) => !Number.isInteger(group))) return null;
    return groups.flatMap((group) => [group >> 8, group & 0xff]);
  } catch {
    return null;
  }
}

function isPrivate(ip) {
  const value = String(ip).replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIPv4(value)) return isNonPublicIPv4(value);
  if (!net.isIPv6(value)) return true;
  const bytes = parseIPv6(value);
  if (!bytes) return true;
  const mapped =
    bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  if (mapped) return isNonPublicIPv4(bytes.slice(12).join('.'));
  if (bytes.slice(0, 12).every((byte) => byte === 0)) return isNonPublicIPv4(bytes.slice(12).join('.'));
  if ((bytes[0] & 0xe0) !== 0x20) return true;
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true;
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return true;
  return false;
}

export async function assertEndpoint(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw sourceFailure('PROM_ENDPOINT_INVALID', 'endpoint is not a URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw sourceFailure('PROM_SSRF_BLOCKED', 'endpoint must be http or https');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw sourceFailure(
      'PROM_ENDPOINT_INVALID',
      'endpoint must not carry credentials, a query or a fragment',
    );
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw sourceFailure(
      'PROM_ENDPOINT_INVALID',
      'endpoint must be an origin; API paths are owned by the connector',
    );
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const literalFamily = net.isIP(host);
  let addresses;
  if (literalFamily) {
    addresses = [{ address: host, family: literalFamily }];
  } else {
    try {
      addresses = await dns.lookup(host, { all: true });
    } catch {
      throw sourceFailure('PROM_DNS_FAILED', 'endpoint host does not resolve');
    }
  }
  if (!addresses.length) {
    throw sourceFailure('PROM_DNS_FAILED', 'endpoint host does not resolve');
  }
  for (const { address } of addresses) {
    const loopbackAllowed = ALLOW_LOOPBACK && (address === '127.0.0.1' || address === '::1');
    if (isPrivate(address) && !loopbackAllowed && !ALLOWED_PRIVATE_HOSTS.has(host)) {
      throw sourceFailure('PROM_SSRF_BLOCKED', 'endpoint resolves to a non-public address');
    }
  }
  return { url, addresses };
}

async function httpGet({ endpoint, path, secret, credentialKind = 'api-token', timeoutMs, verifyTls = true, transport }) {
  const target = new URL(path, endpoint.endsWith('/') ? endpoint : `${endpoint}/`);
  if (transport) {
    const response = await transport({ url: target.toString(), timeoutMs, secret, credentialKind });
    if (response instanceof Error) throw preserveSourceFailure(response);
    if (response?.error instanceof Error) throw preserveSourceFailure(response.error);
    // The seam is deliberately the HTTP envelope. A stub that returns a bare
    // body would erase the distinction between a successful empty page and an
    // error response, which is the defect this connector is meant to expose.
    if (!response || typeof response !== 'object' || !('status' in response)) {
      throw sourceFailure('PROM_TRANSPORT_CONTRACT', 'transport must return {status, body}');
    }
    return response;
  }
  const { addresses } = await assertEndpoint(endpoint);
  const headers = { accept: 'application/json' };
  if (secret) {
    headers.authorization =
      credentialKind === 'basic'
        ? `Basic ${Buffer.from(secret, 'utf8').toString('base64')}`
        : `Bearer ${secret}`;
  }
  const client = target.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };
    const request = client.request(
      target,
      {
        method: 'GET',
        headers,
        timeout: timeoutMs,
        rejectUnauthorized: verifyTls,
        lookup: (_hostname, options, callback) => {
          if (options && options.all) {
            callback(
              null,
              addresses.map((entry) => ({
                address: entry.address,
                family: entry.family === 6 ? 6 : 4,
              })),
            );
            return;
          }
          callback(null, addresses[0].address, addresses[0].family === 6 ? 6 : 4);
        },
      },
      (response) => {
        const status = response.statusCode || 0;
        if (status >= 300 && status < 400) {
          response.resume();
          return finish(sourceFailure('PROM_REDIRECT_BLOCKED', 'endpoint answered with a redirect'));
        }
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            request.destroy();
            finish(sourceFailure('PROM_RESPONSE_TOO_LARGE', 'response exceeded the byte ceiling'));
          } else {
            chunks.push(chunk);
          }
        });
        response.on('end', () => {
          let parsed;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            return finish(
              sourceFailure('PROM_RESPONSE_UNPARSEABLE', 'response was not JSON'),
            );
          }
          finish(null, { status, body: parsed });
        });
      },
    );
    request.on('timeout', () => {
      request.destroy();
      finish(sourceFailure('PROM_TIMEOUT', 'endpoint did not answer within the timeout'));
    });
    request.on('error', (error) => {
      if (error && error.code === 'PROM_TIMEOUT') {
        return finish(sourceFailure('PROM_TIMEOUT', 'endpoint did not answer within the timeout'));
      }
      finish(sourceFailure('PROM_UNREACHABLE', 'endpoint could not be reached'));
    });
    request.end();
  });
}

function probeOutcome(code) {
  if (code === 'PROM_TIMEOUT') return 'TIMEOUT';
  if (
    [
      'PROM_UNREACHABLE',
      'PROM_DNS_FAILED',
      'PROM_SSRF_BLOCKED',
      'PROM_ENDPOINT_INVALID',
      'PROM_REDIRECT_BLOCKED',
      'PROM_HTTP_ERROR',
    ].includes(code)
  ) {
    return 'UNAVAILABLE';
  }
  return 'UNKNOWN';
}

export async function probe(source, { transport } = {}) {
  const started = Date.now();
  const observedAt = new Date().toISOString();
  const timeoutMs = source.budget?.requestTimeoutMs ?? BUDGET_DEFAULT.requestTimeoutMs;
  try {
    const build = await httpGet({
      endpoint: source.endpoint,
      path: '/api/v1/status/buildinfo',
      secret: source.secret,
      credentialKind: source.credentialKind || 'api-token',
      timeoutMs,
      verifyTls: source.verifyTls !== false,
      transport: transport
        ? async (args) => transport({ ...args, kind: 'BUILDINFO' })
        : undefined,
    });
    if (build.status === 401 || build.status === 403) {
      return {
        outcome: 'UNAUTHORIZED',
        latencyMs: Date.now() - started,
        observedAt,
        errorCode: 'PROM_UNAUTHORIZED',
      };
    }
    if (build.status < 200 || build.status >= 300 || build.body?.status !== 'success') {
      throw sourceFailure('PROM_HTTP_ERROR', `buildinfo answered HTTP ${build.status}`);
    }
    const apiVersion = build.body?.data?.version;
    return {
      outcome: 'OK',
      apiVersion: typeof apiVersion === 'string' ? apiVersion.slice(0, 40) : undefined,
      latencyMs: Date.now() - started,
      observedAt,
    };
  } catch (error) {
    return {
      outcome: probeOutcome(error.code),
      latencyMs: Date.now() - started,
      observedAt,
      errorCode: error.code || 'PROM_UNKNOWN',
    };
  }
}

export function statusFromProbe(probeResult, { verifyTls = true, endpoint = '' } = {}) {
  if (!probeResult) return 'UNVERIFIED';
  switch (probeResult.outcome) {
    case 'OK': {
      const secure = (endpoint === '' || endpoint.startsWith('https://')) && verifyTls;
      return secure ? 'READY' : 'DEGRADED';
    }
    case 'UNAVAILABLE':
      return 'UNAVAILABLE';
    case 'TIMEOUT':
    case 'UNAUTHORIZED':
    case 'UNKNOWN':
      return 'DEGRADED';
    default:
      return 'UNVERIFIED';
  }
}

function nonFiniteReason(raw) {
  const text = String(raw).trim();
  if (text === 'NaN') return 'NOT_A_NUMBER';
  if (text === '+Inf' || text === 'Inf' || text === 'Infinity') return 'POSITIVE_INFINITY';
  if (text === '-Inf' || text === '-Infinity') return 'NEGATIVE_INFINITY';
  return null;
}

function parsePrometheusValue(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return { value: null, absenceReason: 'NOT_RECORDED' };
  }
  const reason = nonFiniteReason(raw);
  if (reason) return { value: null, absenceReason: reason };
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    return { value: null, absenceReason: 'NOT_RECORDED' };
  }
  return { value, absenceReason: null };
}

function instantFromPrometheus(timestamp) {
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds)) return null;
  const instant = new Date(seconds * 1000);
  return Number.isNaN(instant.getTime()) ? null : instant.toISOString();
}

function labelsFor(rawLabels) {
  const labels = {};
  if (!rawLabels || typeof rawLabels !== 'object' || Array.isArray(rawLabels)) return labels;
  for (const [name, value] of Object.entries(rawLabels)) {
    if (name === '__name__') continue;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    labels[name.slice(0, 100)] = text.slice(0, 300);
  }
  return labels;
}

function seriesShape(resultType) {
  return resultType === 'vector' ? 'VECTOR' : 'MATRIX';
}

function toCollectionSeries(template, entityRef, raw, resultType, window, maxPoints) {
  const points = [];
  let sawNonFinite = false;
  let numericPoints = 0;
  const rawPoints =
    resultType === 'vector'
      ? [raw.value]
      : resultType === 'matrix'
        ? raw.values
        : null;
  if (!Array.isArray(rawPoints)) {
    return {
      series: {
        metricRef: template.metricRef,
        entityRef,
        displayName: template.displayName,
        unit: template.unit,
        labels: labelsFor(raw.metric),
        outcome: 'UNKNOWN',
        points: [],
        detail: 'PROM_RESULT_SHAPE',
        sourceShape: seriesShape(resultType),
      },
      sawNonFinite,
      numericPoints,
      limited: false,
    };
  }
  const seen = new Set();
  let outOfWindow = false;
  let invalidPoints = 0;
  let limited = false;
  for (const entry of rawPoints) {
    if (points.length >= maxPoints) {
      limited = true;
      break;
    }
    if (!Array.isArray(entry) || entry.length < 2) {
      invalidPoints += 1;
      continue;
    }
    const observedAt = instantFromPrometheus(entry[0]);
    if (!observedAt) {
      invalidPoints += 1;
      continue;
    }
    if (observedAt < window.from || observedAt > window.to) outOfWindow = true;
    if (seen.has(observedAt)) continue;
    seen.add(observedAt);
    const parsed = parsePrometheusValue(entry[1]);
    if (parsed.absenceReason) sawNonFinite = true;
    else numericPoints += 1;
    points.push({
      observedAt,
      value: parsed.value,
      absenceReason: parsed.absenceReason,
    });
  }
  let outcome = 'OK';
  let detail = null;
  if (invalidPoints > 0) {
    outcome = numericPoints > 0 ? 'PARTIAL' : 'UNKNOWN';
    detail = 'PROM_POINT_SHAPE';
  } else if (outOfWindow) {
    outcome = 'PARTIAL';
    detail = 'PROM_POINT_OUTSIDE_WINDOW';
  } else if (numericPoints === 0 && points.length > 0) {
    outcome = 'NO_DATA';
    detail = 'PROM_NON_NUMERIC_VALUES';
  } else if (sawNonFinite) {
    outcome = 'PARTIAL';
    detail = 'PROM_NON_NUMERIC_VALUES';
  }
  return {
    series: {
      metricRef: template.metricRef,
      entityRef,
      displayName: template.displayName,
      unit: template.unit,
      labels: labelsFor(raw.metric),
      outcome,
      points,
      detail,
      sourceShape: seriesShape(resultType),
    },
    sawNonFinite,
    numericPoints,
    limited,
  };
}

function failureOutcome(code) {
  switch (code) {
    case 'PROM_TIMEOUT':
      return 'TIMEOUT';
    case 'PROM_UNREACHABLE':
    case 'PROM_QUERY_FAILED':
    case 'PROM_DNS_FAILED':
    case 'PROM_SSRF_BLOCKED':
    case 'PROM_REDIRECT_BLOCKED':
    case 'PROM_HTTP_ERROR':
    case 'PROM_UNAUTHORIZED':
      return 'UNAVAILABLE';
    case 'PROM_BAD_DATA':
      return 'INVALID';
    default:
      return 'UNKNOWN';
  }
}

function apiFailure(response) {
  const errorType = response.body?.errorType;
  const status = response.status;
  if (status === 400 || errorType === 'bad_data') {
    return sourceFailure('PROM_BAD_DATA', 'Prometheus rejected the generated query');
  }
  if (status === 401 || status === 403) {
    return sourceFailure('PROM_UNAUTHORIZED', 'Prometheus rejected the credential');
  }
  if (status >= 500) {
    return sourceFailure('PROM_HTTP_ERROR', `Prometheus answered HTTP ${status}`);
  }
  if (errorType === 'timeout') {
    return sourceFailure('PROM_TIMEOUT', 'Prometheus reported a query timeout');
  }
  return sourceFailure('PROM_QUERY_FAILED', 'Prometheus reported a query failure');
}

function moreSevere(left, right) {
  const rank = {
    OK: 0,
    EMPTY: 1,
    NO_DATA: 2,
    PARTIAL: 3,
    UNKNOWN: 4,
    INVALID: 5,
    UNSUPPORTED: 6,
    TIMEOUT: 7,
    UNAVAILABLE: 8,
  };
  return (rank[right] ?? 4) > (rank[left] ?? 4) ? right : left;
}

function collectionOutcome({ series, requested, truncation, warnings, responseOutcome }) {
  if (responseOutcome) return responseOutcome;
  if (series.length === 0) return 'EMPTY';
  const failed = series.filter((row) =>
    ['UNAVAILABLE', 'TIMEOUT', 'UNKNOWN', 'INVALID', 'UNSUPPORTED'].includes(row.outcome),
  );
  if (failed.length === series.length) {
    if (failed.every((row) => row.outcome === 'UNAVAILABLE')) return 'UNAVAILABLE';
    if (failed.every((row) => row.outcome === 'TIMEOUT')) return 'TIMEOUT';
    if (failed.every((row) => row.outcome === 'INVALID')) return 'INVALID';
    if (failed.every((row) => row.outcome === 'UNSUPPORTED')) return 'UNSUPPORTED';
    return 'UNKNOWN';
  }
  if (failed.length > 0) return 'PARTIAL';
  const answered = new Set(series.map((row) => row.metricRef));
  if (requested.some((metric) => !answered.has(metric))) return 'PARTIAL';
  if (truncation.truncated || warnings.length > 0) return 'PARTIAL';
  if (series.some((row) => ['PARTIAL', 'INVALID', 'UNSUPPORTED'].includes(row.outcome))) {
    return 'PARTIAL';
  }
  const withData = series.filter((row) => row.outcome === 'OK').length;
  const empty = series.filter((row) => row.outcome === 'EMPTY').length;
  const noData = series.filter((row) => row.outcome === 'NO_DATA').length;
  if (withData > 0) return empty > 0 || noData > 0 ? 'PARTIAL' : 'OK';
  if (noData > 0) return empty > 0 ? 'PARTIAL' : 'NO_DATA';
  return 'EMPTY';
}

function chooseStep(from, to, requestedStep, maxPoints) {
  const windowSeconds = Math.max(1, Math.floor((to - from) / 1000));
  // Prometheus evaluates at start + n*step and keeps points <= end. A step
  // larger than the window yields no evaluation inside it, so a one-point
  // budget uses the window length rather than window length + 1.
  const minimumStep = Math.max(
    1,
    Math.ceil(windowSeconds / Math.max(1, maxPoints - 1)),
  );
  return minimumStep > requestedStep ? minimumStep : requestedStep;
}

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return (
      `{${Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
        .join(',')}}`
    );
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw badRequest(
      'PROM_NON_FINITE_JSON',
      'NaN and Infinity cannot be encoded as JSON measurements',
    );
  }
  return JSON.stringify(value === undefined ? null : value);
}

function digestOf(body) {
  return `sha256:${crypto.createHash('sha256').update(body, 'utf8').digest('hex')}`;
}

function coveredOf(result) {
  return {
    schemaVersion: SOURCE_QUERY_SCHEMA_VERSION,
    sourceId: result.sourceId,
    queryId: result.queryId,
    queryFingerprint: result.queryFingerprint,
    outcome: result.outcome,
    series: result.series,
    requestedMetricRefs: result.requestedMetricRefs,
    answeredMetricRefs: result.answeredMetricRefs,
    effectiveTimeRange: result.effectiveTimeRange,
    limits: result.limits,
    effectiveResolutionSeconds: result.effectiveResolutionSeconds,
    effectiveAggregation: result.effectiveAggregation,
    truncation: result.truncation,
    warnings: result.warnings,
    observedAt: result.observedAt,
    provenance: {
      connectorId: result.provenance.connectorId,
      queryTemplateVersion: result.provenance.queryTemplateVersion,
      sourceQueryDigest: result.provenance.sourceQueryDigest,
      sourceQueries: result.provenance.sourceQueries,
    },
  };
}

export function buildEvidence(result, maxBytes = EVIDENCE_CONTENT_MAX_BYTES) {
  const base = coveredOf(result);
  const originalBody = canonical(base);
  if (Buffer.byteLength(originalBody, 'utf8') <= maxBytes) {
    return {
      body: originalBody,
      contentRef: digestOf(originalBody),
      truncation: result.truncation,
      outcome: result.outcome,
    };
  }
  const requestedPoints = base.series.reduce((sum, entry) => sum + (entry.points?.length || 0), 0);
  const buildSnapshot = (keepSeries, pointCap) => {
    const kept = base.series.slice(0, keepSeries);
    const reduced = {
      ...base,
      outcome: 'PARTIAL',
      series: kept.map((entry) => ({
        ...entry,
        points: (entry.points || []).slice(0, pointCap),
      })),
      truncation: {
        truncated: true,
        reason: 'CONTENT_LIMIT',
      },
    };
    const returnedPoints = reduced.series.reduce(
      (sum, entry) => sum + entry.points.length,
      0,
    );
    const body = canonical({
      ...reduced,
      snapshot: {
        maxBytes,
        originalBytes: Buffer.byteLength(originalBody, 'utf8'),
        requestedPoints,
        returnedPoints,
        droppedSeries: base.series.length - kept.length,
      },
    });
    return { body, bytes: Buffer.byteLength(body, 'utf8') };
  };
  let chosen = null;
  const maxCap = Math.max(1, ...base.series.map((entry) => entry.points?.length || 0));
  let low = 1;
  let high = maxCap;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const attempt = buildSnapshot(base.series.length, mid);
    if (attempt.bytes <= maxBytes) {
      chosen = attempt;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (!chosen) {
    low = 0;
    high = base.series.length;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const attempt = buildSnapshot(mid, 1);
      if (attempt.bytes <= maxBytes) {
        chosen = attempt;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
  }
  if (!chosen) chosen = buildSnapshot(0, 1);
  return {
    body: chosen.body,
    contentRef: digestOf(chosen.body),
    truncation: { truncated: true, reason: 'CONTENT_LIMIT' },
    outcome: 'PARTIAL',
  };
}

export function attestationPayload({
  adapterId,
  workspaceId,
  incidentId,
  kind,
  source,
  collectedAt,
  contentRef: ref,
  issuedAt,
}) {
  return JSON.stringify({
    v: ATTESTATION_VERSION,
    adapterId,
    workspaceId,
    incidentId,
    kind,
    source,
    collectedAtUnix: Math.floor(new Date(collectedAt).getTime() / 1000),
    contentRef: ref,
    issuedAtUnix: Math.floor(new Date(issuedAt).getTime() / 1000),
  });
}

export function signAttestation({
  adapterId,
  workspaceId,
  secret,
  incidentId,
  kind,
  source,
  collectedAt,
  contentRef: ref,
  issuedAt,
}) {
  if (!adapterId || !secret) {
    throw badRequest(
      'PROM_ADAPTER_UNCONFIGURED',
      'no adapter identity is configured, so this collection cannot be attested',
    );
  }
  if (typeof workspaceId !== 'string' || !workspaceId) {
    throw badRequest('PROM_WORKSPACE_REQUIRED', 'a collection without a workspace cannot be signed');
  }
  const payload = attestationPayload({
    adapterId,
    workspaceId,
    incidentId,
    kind,
    source,
    collectedAt,
    contentRef: ref,
    issuedAt,
  });
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return { adapterId, workspaceId, issuedAt: new Date(issuedAt).toISOString(), signature };
}

export function redact(text, secrets = []) {
  let output = String(text);
  for (const secret of secrets) {
    if (secret && secret.length >= 4) output = output.split(secret).join('[redacted]');
  }
  return output
    .replace(
      /(authorization|token|password|secret)(["']?\s*[:=]\s*["']?)(?:(bearer|basic|token)\s+)?[^\s,"'}&\n]+/gi,
      (_match, key, delimiter, scheme) =>
        `${key}${delimiter}${scheme ? `${scheme} ` : ''}[redacted]`,
    )
    .replace(/\/\/[^/@\s]+:[^/@\s]+@/g, '//[redacted]@');
}

async function prometheusRequest({
  source,
  path,
  timeoutMs,
  transport,
}) {
  const response = await httpGet({
    endpoint: source.endpoint,
    path,
    secret: source.secret,
    credentialKind: source.credentialKind || 'api-token',
    timeoutMs,
    verifyTls: source.verifyTls !== false,
    transport,
  });
  if (response.status === 401 || response.status === 403) {
    throw sourceFailure('PROM_UNAUTHORIZED', 'Prometheus rejected the credential');
  }
  if (response.status < 200 || response.status >= 300) {
    throw apiFailure(response);
  }
  if (response.body?.status !== 'success') {
    throw apiFailure(response);
  }
  return response.body;
}

async function queryRange({
  source,
  query,
  from,
  to,
  step,
  timeoutMs,
  transport,
}) {
  const params = new URLSearchParams({
    query,
    start: (from / 1000).toString(),
    end: (to / 1000).toString(),
    step: String(step),
  });
  return prometheusRequest({
    source,
    path: `/api/v1/query_range?${params.toString()}`,
    timeoutMs,
    transport,
  });
}

export async function listEntities(source, { budget = source.budget, transport } = {}) {
  const { budget: effective } = resolveBudget(budget);
  try {
    const body = await prometheusRequest({
      source,
      path: '/api/v1/query?query=up',
      timeoutMs: effective.requestTimeoutMs,
      transport,
    });
    const result = body?.data?.result;
    if (!Array.isArray(result)) {
      return { outcome: 'NO_DATA', items: [], clamped: false, truncated: null };
    }
    const clamped = result.length > effective.maxSeries;
    const items = result.slice(0, effective.maxSeries).map((row) => {
      const labels = labelsFor(row.metric);
      const nativeId = String(row.metric?.instance || '').slice(0, 300);
      return {
        entityRef: { entityType: 'HOST', nativeId },
        displayName: nativeId,
        labels,
        available: row.value?.[1] === '1' ? 'AVAILABLE' : 'UNAVAILABLE',
      };
    });
    return {
      outcome: result.length === 0 ? 'EMPTY' : clamped ? 'PARTIAL' : 'OK',
      items,
      clamped,
      truncated: clamped ? null : 0,
    };
  } catch (error) {
    return {
      outcome: failureOutcome(error.code),
      items: [],
      clamped: false,
      truncated: null,
      errorCode: error.code || 'PROM_UNKNOWN',
    };
  }
}

export function listMetrics(source) {
  return {
    outcome: 'OK',
    items: source.metric_templates.map((template) => ({
      metricRef: template.metricRef,
      displayName: template.displayName,
      unit: template.unit,
      entityLabel: template.entityLabel,
      valueType: 'FLOAT',
      queryable: true,
    })),
    clamped: false,
    truncated: 0,
  };
}

export async function queryMetrics({
  source,
  request,
  transport,
  now = () => Date.now(),
}) {
  const started = now();
  const observedAt = new Date(started).toISOString();
  if (request.schemaVersion !== SOURCE_QUERY_SCHEMA_VERSION) {
    throw badRequest('PROM_QUERY_SCHEMA_UNSUPPORTED', 'unsupported telemetry-source-query schema');
  }
  if (typeof request.queryId !== 'string' || !request.queryId) {
    throw badRequest('PROM_QUERY_IDENTITY_REQUIRED', 'queryId is required');
  }
  if (typeof request.queryFingerprint !== 'string' || !request.queryFingerprint) {
    throw badRequest('PROM_QUERY_IDENTITY_REQUIRED', 'queryFingerprint is required');
  }
  const from = new Date(request.window.from).getTime();
  const to = new Date(request.window.to).getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
    throw badRequest('PROM_WINDOW_INVALID', 'window.from/to must be a valid ordered window');
  }
  if (request.entityRefs.length !== 1) {
    throw badRequest('PROM_ENTITY_REQUIRED', 'exactly one entityRef is required');
  }
  const entity = request.entityRefs[0];
  if (entity.entityType !== 'HOST' || !entity.nativeId) {
    throw badRequest('PROM_ENTITY_INVALID', 'Prometheus maps one HOST instance per query');
  }
  if (!['RAW', 'AVG', 'MIN', 'MAX'].includes(request.aggregation)) {
    throw badRequest('PROM_AGGREGATION_UNSUPPORTED', 'aggregation is not supported');
  }
  const templates = new Map(source.metric_templates.map((template) => [template.metricRef, template]));
  const unknown = request.metricRefs.filter((metricRef) => !templates.has(metricRef));
  if (unknown.length > 0) {
    return finalizeCollection({
      source,
      request,
      observedAt,
      series: unknown.map((metricRef) => ({
        metricRef,
        entityRef: { entityType: 'HOST', nativeId: entity.nativeId },
        displayName: null,
        unit: null,
        labels: {},
        outcome: 'UNSUPPORTED',
        points: [],
        detail: 'PROM_METRIC_TEMPLATE_UNKNOWN',
        sourceShape: 'MATRIX',
      })),
      effectiveResolutionSeconds: request.resolutionSeconds,
      truncation: { truncated: false, reason: null },
      warnings: ['the connector has no registered template for one or more metricRefs'],
      responseOutcome: 'UNSUPPORTED',
      provenanceQueries: [],
    });
  }

  const requestedStep = request.resolutionSeconds;
  const effectiveStep = chooseStep(from, to, requestedStep, request.limits.maxPoints);
  const stepAdjusted = effectiveStep !== requestedStep;
  const warnings = [];
  const truncationReasons = [];
  if (stepAdjusted) {
    warnings.push(
      `resolution increased from ${requestedStep}s to ${effectiveStep}s to stay within maxPoints ${request.limits.maxPoints}`,
    );
    truncationReasons.push('POINT_BUDGET');
  }
  const series = [];
  const queries = [];
  let emittedSeries = 0;
  let seriesTruncated = false;
  const deadline = started + request.deadlineMs;

  for (const metricRef of request.metricRefs) {
    const template = templates.get(metricRef);
    const query = buildPromql(template, entity.nativeId, request.aggregation, effectiveStep);
    queries.push(query);
    const remaining = deadline - now();
    if (remaining <= 0) {
      series.push({
        metricRef,
        entityRef: { entityType: 'HOST', nativeId: entity.nativeId },
        displayName: template.displayName,
        unit: template.unit,
        labels: {},
        outcome: 'TIMEOUT',
        points: [],
        detail: 'DEADLINE_EXHAUSTED',
        sourceShape: 'MATRIX',
      });
      continue;
    }
    try {
      const body = await queryRange({
        source,
        query,
        from,
        to,
        step: effectiveStep,
        timeoutMs: Math.min(source.budget?.requestTimeoutMs ?? request.deadlineMs, remaining),
        transport,
      });
      if (Array.isArray(body.warnings)) {
        for (const warning of body.warnings.slice(0, 8)) {
          warnings.push(String(warning).slice(0, 300));
        }
      }
      const resultType = body?.data?.resultType;
      if (!['matrix', 'vector'].includes(resultType)) {
        series.push({
          metricRef,
          entityRef: { entityType: 'HOST', nativeId: entity.nativeId },
          displayName: template.displayName,
          unit: template.unit,
          labels: {},
          outcome: 'UNSUPPORTED',
          points: [],
          detail: 'PROM_RESULT_TYPE_UNSUPPORTED',
          sourceShape: 'MATRIX',
        });
        continue;
      }
      const rows = Array.isArray(body?.data?.result) ? body.data.result : [];
      if (rows.length === 0) {
        series.push({
          metricRef,
          entityRef: { entityType: 'HOST', nativeId: entity.nativeId },
          displayName: template.displayName,
          unit: template.unit,
          labels: {},
          outcome: 'EMPTY',
          points: [],
          detail: null,
          sourceShape: seriesShape(resultType),
        });
        continue;
      }
      let emitted = false;
      for (const raw of rows) {
        if (emittedSeries >= request.limits.maxSeries) {
          seriesTruncated = true;
          break;
        }
        const templateSeriesLimit = Math.min(
          request.limits.maxSeries,
          template.maxSeries ?? request.limits.maxSeries,
        );
        if (emittedSeries >= templateSeriesLimit) {
          seriesTruncated = true;
          break;
        }
        const converted = toCollectionSeries(
          template,
          { entityType: 'HOST', nativeId: entity.nativeId },
          raw,
          resultType,
          { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
          Math.min(
            request.limits.maxPoints,
            template.maxPoints ?? request.limits.maxPoints,
          ),
        );
        if (converted.limited) {
          truncationReasons.push('POINT_BUDGET');
          converted.series.outcome =
            converted.series.outcome === 'OK' ? 'PARTIAL' : converted.series.outcome;
          converted.series.detail =
            converted.series.detail || 'PROM_POINT_BUDGET';
        }
        if (converted.series.outcome === 'UNKNOWN' && converted.series.detail === 'PROM_POINT_SHAPE') {
          // A malformed point is a source-shape defect. Record it, but do not
          // turn valid points in the same series into an empty UNKNOWN series.
          series.push({ ...converted.series, outcome: 'PARTIAL' });
        } else {
          series.push(converted.series);
        }
        if (converted.numericPoints > 0 || converted.series.points.length > 0) {
          emittedSeries += 1;
          emitted = true;
        }
      }
      if (!emitted) {
        series.push({
          metricRef,
          entityRef: { entityType: 'HOST', nativeId: entity.nativeId },
          displayName: template.displayName,
          unit: template.unit,
          labels: {},
          outcome: 'PARTIAL',
          points: [],
          detail: 'PROM_MAX_SERIES',
          sourceShape: seriesShape(resultType),
        });
      }
    } catch (error) {
      const outcome = failureOutcome(error.code);
      series.push({
        metricRef,
        entityRef: { entityType: 'HOST', nativeId: entity.nativeId },
        displayName: template.displayName,
        unit: template.unit,
        labels: {},
        outcome,
        points: [],
        detail: error.code || 'PROM_UNKNOWN',
        sourceShape: 'MATRIX',
      });
      if (outcome === 'TIMEOUT') warnings.push(`${metricRef} timed out`);
      else if (outcome === 'UNAVAILABLE') warnings.push(`${metricRef} was unavailable`);
      else if (outcome === 'INVALID') warnings.push(`${metricRef} was rejected by Prometheus`);
      else warnings.push(`${metricRef} had an unknown outcome`);
    }
  }

  if (seriesTruncated) {
    truncationReasons.push('maxSeries');
  }
  return finalizeCollection({
    source,
    request,
    observedAt,
    series,
    effectiveResolutionSeconds: effectiveStep,
    truncation: {
      truncated: truncationReasons.length > 0,
      reason: truncationReasons.length > 0 ? truncationReasons.join('; ') : null,
    },
    warnings,
    provenanceQueries: queries,
  });
}

function finalizeCollection({
  source,
  request,
  observedAt,
  series,
  effectiveResolutionSeconds,
  truncation,
  warnings,
  responseOutcome,
  provenanceQueries,
}) {
  const outcome = collectionOutcome({
    series,
    requested: request.metricRefs,
    truncation,
    warnings,
    responseOutcome,
  });
  const answered = new Set(
    series
      .filter((row) => !['UNAVAILABLE', 'TIMEOUT', 'UNKNOWN', 'UNSUPPORTED'].includes(row.outcome))
      .filter((row) => row.outcome !== 'INVALID')
      .map((row) => row.metricRef),
  );
  const result = {
    schemaVersion: SOURCE_QUERY_SCHEMA_VERSION,
    collectionId: crypto.randomUUID(),
    sourceId: source.sourceId,
    queryId: request.queryId,
    queryFingerprint: request.queryFingerprint,
    outcome,
    series,
    requestedMetricRefs: request.metricRefs,
    answeredMetricRefs: [...answered],
    effectiveTimeRange: request.window,
    limits: request.limits,
    effectiveResolutionSeconds,
    truncation,
    warnings: [...new Set(warnings)],
    observedAt,
    effectiveAggregation:
      outcome === 'UNSUPPORTED' ? 'UNSUPPORTED' : request.aggregation,
    provenance: {
      connectorId: 'opsweave.prometheus-source',
      queryTemplateVersion: 'prometheus-template/v1',
      sourceQueryDigest: digestOf(canonical(provenanceQueries)),
      sourceQueries: provenanceQueries,
    },
  };
  const evidence = buildEvidence(
    result,
    Math.min(request.limits.maxBytes, EVIDENCE_CONTENT_MAX_BYTES),
  );
  result.outcome = evidence.outcome;
  result.truncation = evidence.truncation;
  result.contentRef = evidence.contentRef;
  Object.defineProperty(result, 'evidenceBody', {
    value: evidence.body,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return result;
}
