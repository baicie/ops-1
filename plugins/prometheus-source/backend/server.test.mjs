import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

process.env.OPSWEAVE_ALLOW_LOOPBACK_SOURCE = '1';

const { createPlugin, ROLE_SCOPES, AUTOMATION_SCOPES } = await import('./server.mjs');
const { MemoryStore } = await import('./storage.mjs');
const { createIdentityResolver, signContext } = await import('./identity.mjs');
const { attestationPayload } = await import('./prometheus.mjs');

const PLUGIN_ID = 'opsweave.prometheus-source';
const KEY_HEX = 'a1'.repeat(32);
const ADAPTER_ID = 'prom-main';
const ADAPTER_SECRET = 'fixture-adapter-secret';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WORKSPACE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const INCIDENT_ID = '33333333-3333-4333-8333-333333333333';

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function userContext({ role = 'operator', workspaces = [WORKSPACE_A], userId = USER_ID } = {}) {
  const now = nowSeconds();
  return signContext({
    keyHex: KEY_HEX,
    prefix: 'owu1',
    payload: {
      v: 1,
      userId,
      role,
      pluginId: PLUGIN_ID,
      workspaceIds: workspaces,
      issuedAt: now,
      expiresAt: now + 60,
      requestId: crypto.randomUUID(),
    },
  });
}

function startFakePrometheus() {
  const state = {
    calls: [],
    matrix: [
      {
        metric: { instance: 'web-01:9100', job: 'node', mode: 'idle' },
        values: [
          [1796428800, '0'],
          [1796428860, '12'],
        ],
      },
    ],
    empty: false,
  };
  const server = http.createServer(async (req, res) => {
    state.calls.push({ url: req.url, authorization: req.headers.authorization || null });
    const url = new URL(req.url, 'http://prom.invalid');
    if (url.pathname === '/-/ready') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ready');
      return;
    }
    if (url.pathname === '/api/v1/status/buildinfo') {
      const payload = JSON.stringify({ status: 'success', data: { version: '2.55.0' } });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(payload);
      return;
    }
    if (url.pathname === '/api/v1/query') {
      const payload = JSON.stringify({
        status: 'success',
        data: {
          resultType: 'vector',
          result: [{ metric: { instance: 'web-01:9100' }, value: [1796428800, '1'] }],
        },
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(payload);
      return;
    }
    if (url.pathname === '/api/v1/query_range') {
      const payload = JSON.stringify({
        status: 'success',
        data: state.override || {
          resultType: 'matrix',
          result: state.empty ? [] : state.matrix,
        },
        ...(state.empty
          ? {}
          : { warnings: ['label cardinality is bounded by the connector'] }),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(payload);
      return;
    }
    res.writeHead(404).end('{}');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        state,
        entityLabel: 'instance',
        metricName: 'node_cpu_seconds_total',
        url: `http://127.0.0.1:${server.address().port}`,
        close: () =>
          new Promise((done) => {
            server.close(done);
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

async function startPlugin({ adapter = true, workspaceSecretMap = null } = {}) {
  const plugin = createPlugin({
    store: new MemoryStore(),
    verifyIdentity: createIdentityResolver({
      contextKeyHex: KEY_HEX,
      pluginId: PLUGIN_ID,
      roleScopes: ROLE_SCOPES,
      scopePrefix: 'telemetry.source.',
      automationScopes: AUTOMATION_SCOPES,
    }),
    adapterId: adapter ? ADAPTER_ID : '',
    adapterSecret: adapter ? ADAPTER_SECRET : '',
    secretMap: workspaceSecretMap ? {} : { 'secretref:prom/main': 'prom-token' },
    workspaceSecretMap,
    allowUnboundCredentials: Boolean(workspaceSecretMap) === false,
  });
  await new Promise((resolve) => plugin.server.listen(0, '127.0.0.1', resolve));
  return { plugin, base: `http://127.0.0.1:${plugin.server.address().port}` };
}

async function call(base, path, { method = 'GET', headers = {}, body } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed, text };
}

const TEMPLATE = {
  metricRef: 'cpu_utilization',
  expression: 'node_cpu_seconds_total',
  entityLabel: 'instance',
  displayName: 'CPU utilisation',
  unit: '%',
  selectorLabels: { mode: 'idle' },
};

async function createSource(base, upstream, overrides = {}) {
  return call(base, '/api/prometheus-source/sources', {
    method: 'POST',
    headers: { 'x-opsweave-user-context': userContext() },
    body: {
      workspaceId: WORKSPACE_A,
      name: 'prometheus-main',
      endpoint: upstream.url,
      credential: { kind: 'api-token', ref: 'secretref:prom/main' },
      metricTemplates: [TEMPLATE],
      budget: { maxWindowSeconds: 3600, maxSeries: 4, maxPoints: 100, maxBytes: 65536 },
      ...overrides,
    },
  });
}

function queryBody(overrides = {}) {
  return {
    schemaVersion: 'telemetry-source-query/v1',
    queryId: '00000000-0000-4000-8000-000000000085',
    queryFingerprint: `sha256:${'a'.repeat(64)}`,
    signalKind: 'METRIC',
    entityRefs: [{ entityType: 'HOST', nativeId: 'web-01:9100' }],
    metricRefs: ['cpu_utilization'],
    window: { from: '2026-12-05T00:00:00Z', to: '2026-12-05T00:05:00Z' },
    aggregation: 'RAW',
    resolutionSeconds: 60,
    limits: { maxSeries: 4, maxPoints: 100, maxBytes: 65536 },
    deadlineMs: 5000,
    ...overrides,
  };
}

test('the plugin starts, answers health and never exposes data without signed identity', async () => {
  const upstream = await startFakePrometheus();
  const { plugin, base } = await startPlugin();
  try {
    assert.equal((await call(base, '/_opsweave/health/live')).status, 200);
    assert.equal((await call(base, '/_opsweave/runtime/v1/info')).status, 200);
    assert.equal((await call(base, '/api/prometheus-source/sources')).status, 401);
    assert.equal(
      (
        await call(base, '/api/prometheus-source/sources', {
          headers: { 'x-opsweave-user-role': 'admin' },
        })
      ).status,
      401,
    );
  } finally {
    await plugin.close();
    await upstream.close();
  }
});

test('a registered template produces a real query, canonical series and unforgeable digest', async () => {
  const upstream = await startFakePrometheus();
  const { plugin, base } = await startPlugin();
  try {
    const created = await createSource(base, upstream);
    assert.equal(created.status, 201, created.text);
    const headers = { 'x-opsweave-user-context': userContext() };
    const probed = await call(
      base,
      `/api/prometheus-source/sources/${created.body.sourceId}/probe`,
      { method: 'POST', headers },
    );
    assert.equal(probed.status, 200);
    assert.equal(probed.body.outcome, 'OK');
    const entities = await call(
      base,
      `/api/prometheus-source/sources/${created.body.sourceId}/entities`,
      { headers },
    );
    assert.equal(entities.status, 200);
    assert.equal(entities.body.items[0].entityRef.nativeId, 'web-01:9100');
    const metrics = await call(
      base,
      `/api/prometheus-source/sources/${created.body.sourceId}/metrics`,
      { headers },
    );
    assert.equal(metrics.status, 200);
    assert.equal(metrics.body.items[0].metricRef, 'cpu_utilization');

    const queried = await call(
      base,
      `/api/prometheus-source/sources/${created.body.sourceId}/query`,
      { method: 'POST', headers, body: queryBody() },
    );
    assert.equal(queried.status, 200, queried.text);
    assert.equal(queried.body.outcome, 'PARTIAL');
    assert.ok(queried.body.warnings.includes('label cardinality is bounded by the connector'));
    assert.equal(queried.body.series[0].metricRef, 'cpu_utilization');
    assert.equal(queried.body.series[0].points[0].value, 0);
    assert.equal(queried.body.series[0].points[1].value, 12);
    assert.match(queried.body.contentRef, /^sha256:[0-9a-f]{64}$/);
    assert.equal(queried.text.includes('evidenceBody'), false);
    assert.ok(
      upstream.state.calls.some((entry) =>
        decodeURIComponent(entry.url).includes(
          'node_cpu_seconds_total{mode="idle",instance="web-01:9100"}',
        ),
      ),
      'the outbound request must name only the registered template and trusted entity',
    );

    const attested = await call(
      base,
      `/api/prometheus-source/collections/${queried.body.collectionId}/attestation`,
      {
        method: 'POST',
        headers,
        body: { incidentId: INCIDENT_ID, kind: 'METRIC_SNAPSHOT', workspaceId: WORKSPACE_B },
      },
    );
    assert.equal(attested.status, 200, attested.text);
    assert.equal(attested.body.evidence.attestation.workspaceId, WORKSPACE_A);
    assert.equal(attested.body.evidence.contentRef, queried.body.contentRef);
    assert.equal(
      attested.body.evidence.contentRef,
      'sha256:' +
        crypto
          .createHash('sha256')
          .update(attested.body.evidence.content.body)
          .digest('hex'),
    );
    const payload = attestationPayload({
      adapterId: ADAPTER_ID,
      workspaceId: WORKSPACE_A,
      incidentId: INCIDENT_ID,
      kind: 'METRIC_SNAPSHOT',
      source: `prometheus:${created.body.sourceId}`,
      collectedAt: attested.body.evidence.collectedAt,
      contentRef: attested.body.evidence.contentRef,
      issuedAt: attested.body.evidence.attestation.issuedAt,
    });
    assert.equal(
      crypto.createHmac('sha256', ADAPTER_SECRET).update(payload).digest('base64url'),
      attested.body.evidence.attestation.signature,
    );
  } finally {
    await plugin.close();
    await upstream.close();
  }
});

test('a viewer reads templates but cannot query or attest; another workspace sees nothing', async () => {
  const upstream = await startFakePrometheus();
  const { plugin, base } = await startPlugin();
  try {
    const created = await createSource(base, upstream);
    const sourceId = created.body.sourceId;
    const viewer = { 'x-opsweave-user-context': userContext({ role: 'viewer' }) };
    assert.equal(
      (await call(base, `/api/prometheus-source/sources/${sourceId}/metrics`, { headers: viewer }))
        .status,
      200,
    );
    assert.equal(
      (
        await call(base, `/api/prometheus-source/sources/${sourceId}/query`, {
          method: 'POST',
          headers: viewer,
          body: queryBody(),
        })
      ).status,
      403,
    );
    const other = { 'x-opsweave-user-context': userContext({ workspaces: [WORKSPACE_B] }) };
    assert.deepEqual(
      (await call(base, '/api/prometheus-source/sources', { headers: other })).body.items,
      [],
    );
    assert.equal(
      (
        await call(base, `/api/prometheus-source/sources/${sourceId}/query`, {
          method: 'POST',
          headers: other,
          body: queryBody(),
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await call(base, `/api/prometheus-source/collections/${crypto.randomUUID()}/attestation`, {
          method: 'POST',
          headers: other,
          body: { incidentId: INCIDENT_ID },
        })
      ).status,
      404,
    );
  } finally {
    await plugin.close();
    await upstream.close();
  }
});

test('an unauthorized entity is not silently widened and no caller label matcher is accepted', async () => {
  const upstream = await startFakePrometheus();
  const { plugin, base } = await startPlugin();
  try {
    const created = await createSource(base, upstream);
    const headers = { 'x-opsweave-user-context': userContext() };
    for (const entityRefs of [
      [{ entityType: 'SERVICE', nativeId: 'web-01:9100' }],
      [{ entityType: 'HOST', nativeId: '' }],
    ]) {
      const response = await call(
        base,
        `/api/prometheus-source/sources/${created.body.sourceId}/query`,
        { method: 'POST', headers, body: queryBody({ entityRefs }) },
      );
      assert.notEqual(response.status, 200);
    }
    const injected = await call(
      base,
      `/api/prometheus-source/sources/${created.body.sourceId}/query`,
      {
        method: 'POST',
        headers,
        body: queryBody({ query: 'up{job="*"}' , selectorLabels: { job: 'anything' } }),
      },
    );
    assert.equal(injected.status, 200);
    const sent = upstream.state.calls.at(-1).url;
    assert.equal(decodeURIComponent(sent).includes('job="anything"'), false);
    assert.equal(decodeURIComponent(sent).includes('up{'), false);
  } finally {
    await plugin.close();
    await upstream.close();
  }
});

test('empty, source failure, series budget and point budget remain distinct through HTTP', async () => {
  const upstream = await startFakePrometheus();
  const { plugin, base } = await startPlugin();
  try {
    const created = await createSource(base, upstream);
    const sourceId = created.body.sourceId;
    const headers = { 'x-opsweave-user-context': userContext() };
    upstream.state.empty = true;
    const empty = await call(base, `/api/prometheus-source/sources/${sourceId}/query`, {
      method: 'POST',
      headers,
      body: queryBody(),
    });
    assert.equal(empty.status, 200);
    assert.equal(empty.body.outcome, 'EMPTY');

    upstream.state.empty = false;
    const tooMany = await call(base, `/api/prometheus-source/sources/${sourceId}/query`, {
      method: 'POST',
      headers,
      body: queryBody({ limits: { maxSeries: 1, maxPoints: 100, maxBytes: 65536 } }),
    });
    assert.equal(tooMany.status, 200);
    assert.equal(tooMany.body.series.length, 1);

    const points = await call(base, `/api/prometheus-source/sources/${sourceId}/query`, {
      method: 'POST',
      headers,
      body: queryBody({ limits: { maxSeries: 4, maxPoints: 1, maxBytes: 65536 } }),
    });
    assert.equal(points.status, 200);
    assert.ok(points.body.effectiveResolutionSeconds >= 300);
    assert.ok(points.body.warnings.some((warning) => warning.includes('resolution increased')));

    const unavailable = await createSource(base, upstream, {
      name: 'unreachable',
      endpoint: 'http://127.0.0.1:1',
    });
    const failed = await call(
      base,
      `/api/prometheus-source/sources/${unavailable.body.sourceId}/query`,
      { method: 'POST', headers, body: queryBody() },
    );
    assert.equal(failed.status, 200);
    assert.equal(failed.body.outcome, 'UNAVAILABLE');
    assert.equal(failed.body.series[0].points.length, 0);
  } finally {
    await plugin.close();
    await upstream.close();
  }
});

test('invalid input is refused before a Prometheus query is made', async () => {
  const upstream = await startFakePrometheus();
  const { plugin, base } = await startPlugin();
  try {
    const created = await createSource(base, upstream);
    const sourceId = created.body.sourceId;
    const headers = { 'x-opsweave-user-context': userContext() };
    const before = upstream.state.calls.length;
    for (const [body, code] of [
      [queryBody({ schemaVersion: 'v9' }), 'PROM_QUERY_SCHEMA_UNSUPPORTED'],
      [queryBody({ resolutionSeconds: 0 }), 'PROM_RESOLUTION_INVALID'],
      [queryBody({ deadlineMs: 1 }), 'PROM_QUERY_INVALID'],
      [queryBody({ limits: { maxSeries: 999, maxPoints: 100, maxBytes: 65536 } }), 'PROM_QUERY_INVALID'],
      [queryBody({ window: { from: 'nope', to: 'still-nope' } }), 'PROM_WINDOW_INVALID'],
    ]) {
      const response = await call(base, `/api/prometheus-source/sources/${sourceId}/query`, {
        method: 'POST',
        headers,
        body,
      });
      assert.equal(response.status, 400, response.text);
      assert.equal(response.body.code, code);
    }
    assert.equal(upstream.state.calls.length, before, 'invalid input made no outbound request');
  } finally {
    await plugin.close();
    await upstream.close();
  }
});

test('a malformed point is reported without discarding the valid points in its series', async () => {
  const upstream = await startFakePrometheus();
  const { plugin, base } = await startPlugin();
  try {
    const created = await createSource(base, upstream);
    upstream.state.override = {
      resultType: 'matrix',
      result: [
        {
          metric: { instance: 'web-01:9100' },
          values: [[1764892800, '9'], ['not-a-timestamp', '1'], [1764892920, '11']],
        },
      ],
    };
    const queried = await call(
      base,
      `/api/prometheus-source/sources/${created.body.sourceId}/query`,
      { method: 'POST', headers: { 'x-opsweave-user-context': userContext() }, body: queryBody() },
    );
    assert.equal(queried.status, 200, queried.text);
    assert.equal(queried.body.series[0].outcome, 'PARTIAL');
    assert.deepEqual(queried.body.series[0].points.map((point) => point.value), [9, 11]);
    assert.equal(queried.body.series[0].detail, 'PROM_POINT_SHAPE');
  } finally {
    await plugin.close();
    await upstream.close();
  }
});

test('the one-point budget evaluates inside the window instead of returning a false UNKNOWN', async () => {
  const upstream = await startFakePrometheus();
  const { plugin, base } = await startPlugin();
  try {
    const created = await createSource(base, upstream);
    upstream.state.override = {
      resultType: 'matrix',
      result: [{ metric: { instance: 'web-01:9100' }, values: [[1764893100, '4']] }],
    };
    const queried = await call(
      base,
      `/api/prometheus-source/sources/${created.body.sourceId}/query`,
      {
        method: 'POST',
        headers: { 'x-opsweave-user-context': userContext() },
        body: queryBody({ limits: { maxSeries: 4, maxPoints: 1, maxBytes: 65536 } }),
      },
    );
    assert.equal(queried.status, 200, queried.text);
    assert.equal(queried.body.effectiveResolutionSeconds, 300);
    assert.equal(queried.body.series[0].points[0].value, 4);
    assert.notEqual(queried.body.series[0].outcome, 'UNKNOWN');
  } finally {
    await plugin.close();
    await upstream.close();
  }
});

test('an unconfigured adapter cannot attest', async () => {
  const upstream = await startFakePrometheus();
  const { plugin, base } = await startPlugin({ adapter: false });
  try {
    const created = await createSource(base, upstream);
    const headers = { 'x-opsweave-user-context': userContext() };
    const queried = await call(
      base,
      `/api/prometheus-source/sources/${created.body.sourceId}/query`,
      { method: 'POST', headers, body: queryBody() },
    );
    const attested = await call(
      base,
      `/api/prometheus-source/collections/${queried.body.collectionId}/attestation`,
      { method: 'POST', headers, body: { incidentId: INCIDENT_ID } },
    );
    assert.equal(attested.status, 503);
    assert.equal(attested.body.code, 'EVIDENCE_ADAPTER_NOT_CONFIGURED');
  } finally {
    await plugin.close();
    await upstream.close();
  }
});

test('workspace-scoped credentials cannot be borrowed and templates reject arbitrary PromQL', async () => {
  const upstream = await startFakePrometheus();
  const { plugin, base } = await startPlugin({
    workspaceSecretMap: {
      [WORKSPACE_A]: { 'secretref:prom/a': 'token-a' },
      [WORKSPACE_B]: { 'secretref:prom/b': 'token-b' },
    },
  });
  try {
    const borrowed = await createSource(base, upstream, {
      credential: { kind: 'api-token', ref: 'secretref:prom/b' },
    });
    assert.equal(borrowed.status, 422);
    assert.equal(borrowed.body.code, 'CREDENTIAL_UNRESOLVED');
    const arbitrary = await createSource(base, upstream, {
      metricTemplates: [
        {
          metricRef: 'x',
          expression: 'rate(node_cpu_seconds_total[5m])',
          entityLabel: 'instance',
        },
      ],
    });
    assert.equal(arbitrary.status, 400);
    assert.equal(arbitrary.body.code, 'PROM_TEMPLATE_INVALID');
    const pathEndpoint = await createSource(base, upstream, {
      name: 'path-endpoint',
      endpoint: `${upstream.url}/api/v1`,
    });
    assert.equal(pathEndpoint.status, 400);
    assert.equal(pathEndpoint.body.code, 'PROM_ENDPOINT_PATH_FORBIDDEN');
  } finally {
    await plugin.close();
    await upstream.close();
  }
});
