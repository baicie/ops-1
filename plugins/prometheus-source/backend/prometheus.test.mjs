import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  attestationPayload,
  buildPromql,
  buildEvidence,
  canonical,
  normalizeMetricTemplates,
  queryMetrics,
  redact,
  signAttestation,
} from './prometheus.mjs';

const SOURCE_ID = '9f1c1f6e-4d2b-4f7a-9b54-1d6a2f0c7e31';
const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
const INCIDENT_ID = 'b17265e7-3ac8-4877-bad4-40c4d2df4a87';
const SOURCE = Object.freeze({
  sourceId: SOURCE_ID,
  endpoint: 'http://127.0.0.1:19090',
  verifyTls: false,
  secret: 'prom-token',
  metric_templates: [
    {
      metricRef: 'cpu_utilization',
      expression: 'node_cpu_seconds_total',
      entityLabel: 'instance',
      displayName: 'CPU utilization',
      unit: '%',
      selectorLabels: { mode: 'idle' },
    },
    {
      metricRef: 'request_rate',
      expression: 'http_requests_total',
      entityLabel: 'instance',
      displayName: 'Request rate',
      unit: 'req/s',
      selectorLabels: {},
    },
  ],
});

const REQUEST = Object.freeze({
  schemaVersion: 'telemetry-source-query/v1',
  queryId: '4f2b8c3d-7f24-4a6b-8f1c-6b8e0b6f0a11',
  queryFingerprint: 'sha256:' + 'a'.repeat(64),
  metricRefs: ['cpu_utilization'],
  entityRefs: [{ entityType: 'HOST', nativeId: 'web-01:9100' }],
  window: { from: '2026-12-05T00:00:00Z', to: '2026-12-05T00:05:00Z' },
  aggregation: 'RAW',
  resolutionSeconds: 60,
  limits: { maxSeries: 4, maxPoints: 100, maxBytes: 65536 },
  deadlineMs: 5000,
});

function response(values) {
  return {
    status: 200,
    body: {
      status: 'success',
      data: {
        resultType: 'matrix',
        result: values.map((points, index) => ({
          metric: {
            __name__: 'node_cpu_seconds_total',
            instance: 'web-01:9100',
            job: `job-${index}`,
            mode: 'idle',
          },
          values: points,
        })),
      },
    },
  };
}

test('PromQL is generated only from a registered template, trusted entity and bounded step', () => {
  const [template] = normalizeMetricTemplates(SOURCE.metric_templates);
  assert.equal(
    buildPromql(template, 'web-01:9100', 'RAW', 60),
    'node_cpu_seconds_total{mode="idle",instance="web-01:9100"}',
  );
  assert.equal(
    buildPromql(template, 'web-01:9100', 'MAX', 60),
    'max_over_time((node_cpu_seconds_total{mode="idle",instance="web-01:9100"})[60s])',
  );
  assert.throws(
    () =>
      normalizeMetricTemplates([
        {
          metricRef: 'injected',
          expression: 'node_cpu_seconds_total{mode="idle"}',
        },
      ]),
    (error) => error.code === 'PROM_TEMPLATE_INVALID',
  );
});

test('a genuine zero is preserved and NaN/Infinity stay absent, never zero', async () => {
  const result = await queryMetrics({
    source: { ...SOURCE, metric_templates: normalizeMetricTemplates(SOURCE.metric_templates) },
    request: { ...REQUEST, resolutionSeconds: 60 },
    transport: async () => ({
      status: 200,
      body: {
        status: 'success',
        data: {
          resultType: 'matrix',
          result: [
            {
              metric: { instance: 'web-01:9100' },
              values: [
                [1764892800, '0'],
                [1764892860, 'NaN'],
                [1764892920, '+Inf'],
                [1764892980, '-Inf'],
              ],
            },
          ],
        },
      },
    }),
  });
  assert.equal(result.series[0].points[0].value, 0);
  assert.equal(result.series[0].points[0].absenceReason, null);
  assert.equal(result.series[0].points[1].value, null);
  assert.equal(result.series[0].points[1].absenceReason, 'NOT_A_NUMBER');
  assert.equal(result.series[0].points[2].absenceReason, 'POSITIVE_INFINITY');
  assert.equal(result.series[0].points[3].absenceReason, 'NEGATIVE_INFINITY');
  assert.equal(result.series[0].points.filter((point) => point.value === 0).length, 1);
  assert.notEqual(result.outcome, 'OK');
});

test('an empty matrix is EMPTY, not a success over zero points', async () => {
  const result = await queryMetrics({
    source: { ...SOURCE, metric_templates: normalizeMetricTemplates(SOURCE.metric_templates) },
    request: REQUEST,
    transport: async () => ({
      status: 200,
      body: { status: 'success', data: { resultType: 'matrix', result: [] } },
    }),
  });
  assert.equal(result.outcome, 'EMPTY');
  assert.equal(result.series[0].outcome, 'EMPTY');
  assert.equal(result.series[0].points.length, 0);
});

test('multiple series are bounded by maxSeries and marked PARTIAL', async () => {
  const result = await queryMetrics({
    source: { ...SOURCE, metric_templates: normalizeMetricTemplates(SOURCE.metric_templates) },
    request: { ...REQUEST, limits: { ...REQUEST.limits, maxSeries: 1 } },
    transport: async () => ({
      status: 200,
      body: {
        status: 'success',
        data: {
          resultType: 'matrix',
          result: [
            { metric: { instance: 'web-01:9100', job: 'one' }, values: [[1764892800, '1']] },
            { metric: { instance: 'web-01:9100', job: 'two' }, values: [[1764892800, '2']] },
          ],
        },
      },
    }),
  });
  assert.equal(result.series.length, 1);
  assert.equal(result.outcome, 'PARTIAL');
  assert.equal(result.truncation.truncated, true);
  assert.match(result.truncation.reason, /maxSeries/);
});

test('maxSeries counts emitted series, not metric refs', async () => {
  const templates = normalizeMetricTemplates([
    SOURCE.metric_templates[0],
    {
      metricRef: 'second_metric',
      expression: 'node_time_seconds',
      entityLabel: 'instance',
      displayName: 'second',
    },
  ]);
  const result = await queryMetrics({
    source: { ...SOURCE, metric_templates: templates },
    request: {
      ...REQUEST,
      metricRefs: ['cpu_utilization', 'second_metric'],
      limits: { ...REQUEST.limits, maxSeries: 2 },
    },
    transport: async ({ url }) => {
      if (url.includes('node_time_seconds')) {
        return {
          status: 200,
          body: {
            status: 'success',
            data: {
              resultType: 'matrix',
              result: [
                { metric: { instance: 'web-01:9100', shard: 'a' }, values: [[1764892800, '3']] },
              ],
            },
          },
        };
      }
      return {
        status: 200,
        body: {
          status: 'success',
          data: {
            resultType: 'matrix',
            result: [
              { metric: { instance: 'web-01:9100', shard: 'a' }, values: [[1764892800, '1']] },
              { metric: { instance: 'web-01:9100', shard: 'b' }, values: [[1764892800, '2']] },
            ],
          },
        },
      };
    },
  });
  assert.equal(
    result.series.filter((row) => row.points.length > 0).length,
    2,
    'two emitted series are allowed by maxSeries=2',
  );
  assert.equal(result.truncation.truncated, true);
  assert.match(result.truncation.reason, /maxSeries/);
});

test('point budget raises the resolution and records that fact', async () => {
  let query;
  const result = await queryMetrics({
    source: { ...SOURCE, metric_templates: normalizeMetricTemplates(SOURCE.metric_templates) },
    request: {
      ...REQUEST,
      window: { from: '2026-12-05T00:00:00Z', to: '2026-12-05T00:05:00Z' },
      limits: { ...REQUEST.limits, maxPoints: 2 },
    },
    transport: async ({ url }) => {
      query = new URL(url).searchParams.get('query');
      return {
        status: 200,
        body: { status: 'success', data: { resultType: 'matrix', result: [] } },
      };
    },
  });
  assert.match(query, /node_cpu_seconds_total/);
  assert.equal(result.effectiveResolutionSeconds, 300);
  assert.equal(result.outcome, 'PARTIAL');
  assert.equal(result.series[0].outcome, 'EMPTY');
  assert.ok(result.warnings.some((warning) => warning.includes('resolution increased')));
});

test('source failure stays UNAVAILABLE and never becomes an empty success', async () => {
  const result = await queryMetrics({
    source: { ...SOURCE, metric_templates: normalizeMetricTemplates(SOURCE.metric_templates) },
    request: REQUEST,
    transport: async () => {
      throw Object.assign(new Error('injected'), { code: 'PROM_UNREACHABLE' });
    },
  });
  assert.equal(result.outcome, 'UNAVAILABLE');
  assert.equal(result.series[0].outcome, 'UNAVAILABLE');
  assert.equal(result.series[0].points.length, 0);
});

test('an altered or omitted query identity is refused before a result is signed', async () => {
  for (const request of [
    { ...REQUEST, queryId: undefined },
    { ...REQUEST, queryFingerprint: undefined },
  ]) {
    await assert.rejects(
      queryMetrics({
        source: { ...SOURCE, metric_templates: normalizeMetricTemplates(SOURCE.metric_templates) },
        request,
        transport: async () => {
          throw new Error('identity validation must happen before any upstream call');
        },
      }),
      (error) => error.code === 'PROM_QUERY_IDENTITY_REQUIRED',
    );
  }
  const result = await queryMetrics({
    source: { ...SOURCE, metric_templates: normalizeMetricTemplates(SOURCE.metric_templates) },
    request: REQUEST,
    transport: async () => ({
      status: 200,
      body: { status: 'success', data: { resultType: 'matrix', result: [] } },
    }),
  });
  assert.equal(result.queryId, REQUEST.queryId);
  assert.equal(result.queryFingerprint, REQUEST.queryFingerprint);
});

test('a source timeout stays TIMEOUT and emits no fabricated points', async () => {
  const result = await queryMetrics({
    source: { ...SOURCE, metric_templates: normalizeMetricTemplates(SOURCE.metric_templates) },
    request: REQUEST,
    transport: async () => {
      throw Object.assign(new Error('injected'), { code: 'PROM_TIMEOUT' });
    },
  });
  assert.equal(result.outcome, 'TIMEOUT');
  assert.equal(result.series[0].outcome, 'TIMEOUT');
  assert.equal(result.series[0].points.length, 0);
});

test('an unknown entity-native series comes from the connector scope rather than a caller matcher', async () => {
  const result = await queryMetrics({
    source: { ...SOURCE, metric_templates: normalizeMetricTemplates(SOURCE.metric_templates) },
    request: { ...REQUEST, entityRefs: [{ entityType: 'HOST', nativeId: 'other-host' }] },
    transport: async ({ url }) => {
      const query = new URL(url).searchParams.get('query');
      assert.match(query, /instance="other-host"/);
      return {
        status: 200,
        body: {
          status: 'success',
          data: {
            resultType: 'matrix',
            result: [
              { metric: { instance: 'other-host' }, values: [[1764892800, '7']] },
            ],
          },
        },
      };
    },
  });
  assert.equal(result.series[0].entityRef.nativeId, 'other-host');
  assert.equal(result.series[0].points[0].value, 7);
});

test('invalid PromQL is a source failure, not a fabricated empty result', async () => {
  const result = await queryMetrics({
    source: { ...SOURCE, metric_templates: normalizeMetricTemplates(SOURCE.metric_templates) },
    request: REQUEST,
    transport: async () => ({
      status: 400,
      body: { status: 'error', errorType: 'bad_data', error: 'parse error' },
    }),
  });
  assert.equal(result.outcome, 'INVALID');
  assert.equal(result.series[0].outcome, 'INVALID');
  assert.equal(result.series[0].detail, 'PROM_BAD_DATA');
  assert.equal(result.series[0].points.length, 0);
});

test('the attestation payload is the Kernel v2 golden byte order', () => {
  const payload = attestationPayload({
    adapterId: 'prom-main',
    workspaceId: WORKSPACE_ID,
    incidentId: INCIDENT_ID,
    kind: 'METRIC_SNAPSHOT',
    source: `prometheus:${SOURCE_ID}`,
    collectedAt: '2026-12-05T00:05:00Z',
    contentRef: 'sha256:abc',
    issuedAt: '2026-12-05T00:05:00Z',
  });
  assert.equal(
    payload,
    '{"v":"opsweave-evidence-attestation-v2","adapterId":"prom-main",' +
      '"workspaceId":"00000000-0000-4000-8000-000000000001",' +
      '"incidentId":"b17265e7-3ac8-4877-bad4-40c4d2df4a87",' +
      '"kind":"METRIC_SNAPSHOT","source":"prometheus:9f1c1f6e-4d2b-4f7a-9b54-1d6a2f0c7e31",' +
      '"collectedAtUnix":1796429100,"contentRef":"sha256:abc","issuedAtUnix":1796429100}',
  );
  const signed = signAttestation({
    adapterId: 'prom-main',
    workspaceId: WORKSPACE_ID,
    secret: 'secret',
    incidentId: INCIDENT_ID,
    kind: 'METRIC_SNAPSHOT',
    source: `prometheus:${SOURCE_ID}`,
    collectedAt: '2026-12-05T00:05:00Z',
    contentRef: 'sha256:abc',
    issuedAt: '2026-12-05T00:05:00Z',
  });
  const expected = crypto
    .createHmac('sha256', 'secret')
    .update(payload)
    .digest('base64url');
  assert.equal(signed.signature, expected);
});

test('the evidence body is canonical, bounded and digest-stable', () => {
  const result = {
    schemaVersion: 'telemetry-source-query/v1',
    sourceId: SOURCE_ID,
    outcome: 'OK',
    series: [
      {
        metricRef: 'cpu_utilization',
        entityRef: { entityType: 'HOST', nativeId: 'web-01' },
        displayName: 'CPU',
        unit: '%',
        labels: { b: '2', a: '1' },
        outcome: 'OK',
        points: [{ observedAt: '2026-12-05T00:00:00Z', value: 0, absenceReason: null }],
        detail: null,
      },
    ],
    requestedMetricRefs: ['cpu_utilization'],
    answeredMetricRefs: ['cpu_utilization'],
    limits: { maxSeries: 4, maxPoints: 100, maxBytes: 65536 },
    effectiveResolutionSeconds: 60,
    truncation: { truncated: false, reason: null },
    warnings: [],
    observedAt: '2026-12-05T00:05:00Z',
    provenance: {
      connectorId: 'opsweave.prometheus-source',
      queryTemplateVersion: 'prometheus-template/v1',
      sourceQueryDigest: `sha256:${'a'.repeat(64)}`,
    },
  };
  const first = buildEvidence(result);
  const reordered = { ...result, series: [{ ...result.series[0], labels: { a: '1', b: '2' } }] };
  const second = buildEvidence(reordered);
  assert.equal(first.contentRef, second.contentRef);
  assert.equal(first.contentRef, `sha256:${crypto.createHash('sha256').update(first.body).digest('hex')}`);
  assert.ok(canonical(JSON.parse(first.body)).length > 0);
  assert.deepEqual(
    JSON.parse(first.body).provenance.sourceQueries,
    result.provenance.sourceQueries,
  );
});

test('secrets never appear and redaction catches credential-shaped text', () => {
  assert.equal(redact('token=super-secret', ['super-secret']), 'token=[redacted]');
  assert.ok(!redact('Authorization: Bearer abc123').includes('abc123'));
});

test('comparison helpers keep real zero and absent distinct in JSON', () => {
  assert.equal(canonical({ value: 0 }), '{"value":0}');
  assert.equal(canonical({ value: null }), '{"value":null}');
  assert.throws(
    () => canonical({ value: Number.NaN }),
    (error) => error.code === 'PROM_NON_FINITE_JSON',
  );
});
