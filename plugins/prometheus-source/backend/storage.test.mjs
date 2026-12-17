import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import {
  openStorage,
  SourceConflictError,
} from './storage.mjs';

const { Client } = pg;
const DATABASE_URL = process.env.OPSWEAVE_TEST_PLUGIN_DATABASE_URL || '';
const REQUIRE_DATABASE = process.env.OPSWEAVE_REQUIRE_PLUGIN_DATABASE === '1';

if (!DATABASE_URL && REQUIRE_DATABASE) {
  throw new Error(
    'OPSWEAVE_REQUIRE_PLUGIN_DATABASE=1 but OPSWEAVE_TEST_PLUGIN_DATABASE_URL is unset',
  );
}

const skip = DATABASE_URL
  ? false
  : 'OPSWEAVE_TEST_PLUGIN_DATABASE_URL is unset; persistence tests need a disposable PostgreSQL database';
const WORKSPACE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACTOR = '11111111-1111-4111-8111-111111111111';

async function raw(sql, values) {
  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    return await client.query(sql, values);
  } finally {
    await client.end();
  }
}

async function reset() {
  if (!DATABASE_URL) return;
  await raw(
    'DROP TABLE IF EXISTS prometheus_collections, prometheus_source_audit, prometheus_sources, prometheus_schema_migrations CASCADE',
  );
}

beforeEach(reset);
after(reset);

function source(overrides = {}) {
  return {
    sourceId: crypto.randomUUID(),
    workspaceId: WORKSPACE,
    createdBy: ACTOR,
    name: 'prometheus-main',
    endpoint: 'https://prometheus.example.invalid',
    credential: { kind: 'api-token', ref: 'secretref:prom/main' },
    verifyTls: true,
    budget: {
      maxWindowSeconds: 3600,
      maxSeries: 8,
      maxPoints: 500,
      maxBytes: 65536,
      requestTimeoutMs: 10000,
    },
    metricTemplates: [
      {
        metricRef: 'cpu_utilization',
        expression: 'node_cpu_seconds_total',
        entityLabel: 'instance',
        displayName: 'CPU',
        unit: '%',
        selectorLabels: { mode: 'idle' },
      },
    ],
    ...overrides,
  };
}

test('a Prometheus source survives restart without storing a credential value', { skip }, async () => {
  const first = await openStorage({ databaseUrl: DATABASE_URL });
  const created = await first.createSource(source());
  await first.close();
  const second = await openStorage({ databaseUrl: DATABASE_URL });
  try {
    const listed = await second.listSources([WORKSPACE]);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].sourceId, created.source_id);
    assert.equal(listed[0].credential.ref, 'secretref:prom/main');
    assert.equal(listed[0].metricTemplates[0].metricRef, 'cpu_utilization');
    const rows = await raw('SELECT * FROM prometheus_sources');
    assert.equal(JSON.stringify(rows.rows).includes('prom-token'), false);
  } finally {
    await second.close();
  }
});

test('the same workspace and endpoint is a conflict even under concurrency', { skip }, async () => {
  const store = await openStorage({ databaseUrl: DATABASE_URL });
  try {
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        store.createSource(source({ sourceId: crypto.randomUUID() })),
      ),
    );
    assert.equal(results.filter((row) => row.status === 'fulfilled').length, 1);
    assert.equal(results.filter((row) => row.status === 'rejected').length, 4);
    for (const row of results.filter((entry) => entry.status === 'rejected')) {
      assert.ok(row.reason instanceof SourceConflictError);
    }
  } finally {
    await store.close();
  }
});

test('collections are workspace-scoped and expire rather than leak', { skip }, async () => {
  const store = await openStorage({ databaseUrl: DATABASE_URL });
  try {
    const collectionId = crypto.randomUUID();
    await store.saveCollection({
      collectionId,
      sourceId: crypto.randomUUID(),
      workspaceId: WORKSPACE,
      createdBy: ACTOR,
      outcome: 'OK',
      contentRef: 'sha256:' + 'a'.repeat(64),
      body: '{"schemaVersion":"telemetry-source-query/v1"}',
      observedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });
    assert.ok(await store.getCollection(collectionId, [WORKSPACE]));
    assert.equal(
      await store.getCollection(collectionId, ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']),
      null,
    );
    await raw('UPDATE prometheus_collections SET expires_at=now() - interval \'1 second\'');
    assert.equal(await store.getCollection(collectionId, [WORKSPACE]), null);
  } finally {
    await store.close();
  }
});
