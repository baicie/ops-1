// Plugin-owned persistence for Prometheus sources.
//
// The Kernel provisions a PostgreSQL schema and role. A deployment that does
// not provision storage may run the memory store only with the explicit test
// flag; otherwise the plugin refuses to start rather than forget its sources.

import crypto from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;

const LOCK_TIMEOUT_MS = Number(process.env.OPSWEAVE_DB_LOCK_TIMEOUT_MS || 2000);
const STATEMENT_TIMEOUT_MS = Number(process.env.OPSWEAVE_DB_STATEMENT_TIMEOUT_MS || 30000);
const IDLE_TX_TIMEOUT_MS = Number(process.env.OPSWEAVE_DB_IDLE_TX_TIMEOUT_MS || 30000);

export const MAX_COLLECTIONS_PER_WORKSPACE = 500;
export const COLLECTION_TTL_HOURS = 24;

export class StorageUnavailableError extends Error {
  constructor(message = 'the plugin storage is unavailable') {
    super(message);
    this.name = 'StorageUnavailableError';
    this.status = 503;
    this.code = 'PROM_STORAGE_UNAVAILABLE';
    this.retryable = true;
  }
}

export class SourceConflictError extends Error {
  constructor(message = 'a source with this endpoint already exists in the workspace') {
    super(message);
    this.name = 'SourceConflictError';
    this.status = 409;
    this.code = 'PROM_SOURCE_CONFLICT';
    this.retryable = false;
  }
}

const TRANSIENT_DB_CODES = new Set([
  '55P03',
  '57014',
  '40001',
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
  '08P01',
  '57P01',
  '57P03',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
]);

export function storageFailure(error) {
  if (!(error instanceof Error)) return error;
  if (TRANSIENT_DB_CODES.has(error.code)) {
    return new StorageUnavailableError(
      'the plugin database could not be reached in time; retry',
    );
  }
  return error;
}

const MIGRATIONS = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS prometheus_sources (
        source_id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL,
        created_by uuid NOT NULL,
        name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
        endpoint text NOT NULL,
        credential_kind text NOT NULL,
        credential_ref text NOT NULL CHECK (credential_ref ~ '^secretref:'),
        verify_tls boolean NOT NULL DEFAULT true,
        status text NOT NULL CHECK (status IN ('UNVERIFIED','READY','DEGRADED','UNAVAILABLE')),
        last_probe jsonb,
        budget jsonb NOT NULL,
        metric_templates jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (workspace_id, endpoint)
      );
      CREATE INDEX IF NOT EXISTS prometheus_sources_workspace_idx
        ON prometheus_sources (workspace_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS prometheus_source_audit (
        audit_id bigserial PRIMARY KEY,
        source_id uuid NOT NULL,
        workspace_id uuid NOT NULL,
        actor_id uuid NOT NULL,
        action text NOT NULL CHECK (action IN ('CREATE','UPDATE','PROBE')),
        detail jsonb NOT NULL DEFAULT '{}'::jsonb,
        at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS prometheus_source_audit_source_idx
        ON prometheus_source_audit (source_id, at DESC);
      CREATE TABLE IF NOT EXISTS prometheus_collections (
        collection_id uuid PRIMARY KEY,
        source_id uuid NOT NULL,
        workspace_id uuid NOT NULL,
        created_by uuid NOT NULL,
        outcome text NOT NULL,
        content_ref text NOT NULL,
        body text NOT NULL,
        observed_at timestamptz NOT NULL,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS prometheus_collections_workspace_idx
        ON prometheus_collections (workspace_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS prometheus_collections_expiry_idx
        ON prometheus_collections (expires_at);
    `,
  },
];

function migrationChecksum(sql) {
  return `sha256:${crypto.createHash('sha256').update(sql).digest('hex')}`;
}

export function sourceView(row) {
  return {
    sourceId: row.source_id,
    workspaceId: row.workspace_id,
    name: row.name,
    endpoint: row.endpoint,
    credential: { kind: row.credential_kind, ref: row.credential_ref },
    verifyTls: row.verify_tls,
    status: row.status,
    ...(row.last_probe ? { lastProbe: row.last_probe } : {}),
    budget: row.budget,
    metricTemplates: row.metric_templates,
    createdAt: row.created_at.toISOString(),
  };
}

export class PostgresStore {
  constructor(pool) {
    this.pool = pool;
    this.mode = 'postgres';
  }

  async close() {
    await this.pool.end();
  }

  async query(text, values) {
    try {
      return await this.pool.query(text, values);
    } catch (error) {
      throw storageFailure(error);
    }
  }

  async migrate() {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('opsweave.prometheus-source.migrations'))",
      );
      await client.query(`
        CREATE TABLE IF NOT EXISTS prometheus_schema_migrations (
          version integer PRIMARY KEY,
          checksum text NOT NULL,
          applied_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      for (const migration of MIGRATIONS) {
        const checksum = migrationChecksum(migration.sql);
        const existing = await client.query(
          'SELECT checksum FROM prometheus_schema_migrations WHERE version=$1',
          [migration.version],
        );
        if (existing.rows[0]) {
          if (existing.rows[0].checksum !== checksum) {
            throw new Error(
              `migration ${migration.version} was applied with a different checksum; add a forward migration`,
            );
          }
          continue;
        }
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO prometheus_schema_migrations (version,checksum) VALUES ($1,$2)',
          [migration.version, checksum],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw storageFailure(error);
    } finally {
      client.release();
    }
  }

  async listSources(workspaceIds) {
    const result = await this.query(
      'SELECT * FROM prometheus_sources WHERE workspace_id = ANY($1::uuid[]) ORDER BY created_at DESC',
      [workspaceIds],
    );
    return result.rows.map(sourceView);
  }

  async getSource(sourceId, workspaceIds) {
    const result = await this.query(
      'SELECT * FROM prometheus_sources WHERE source_id=$1 AND workspace_id = ANY($2::uuid[])',
      [sourceId, workspaceIds],
    );
    return result.rows[0] || null;
  }

  async createSource({
    sourceId,
    workspaceId,
    createdBy,
    name,
    endpoint,
    credential,
    verifyTls,
    budget,
    metricTemplates,
  }) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `INSERT INTO prometheus_sources
           (source_id,workspace_id,created_by,name,endpoint,credential_kind,credential_ref,
            verify_tls,status,budget,metric_templates)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'UNVERIFIED',$9::jsonb,$10::jsonb)
         RETURNING *`,
        [
          sourceId,
          workspaceId,
          createdBy,
          name,
          endpoint,
          credential.kind,
          credential.ref,
          verifyTls,
          JSON.stringify(budget),
          JSON.stringify(metricTemplates),
        ],
      );
      await client.query(
        'INSERT INTO prometheus_source_audit (source_id,workspace_id,actor_id,action,detail) VALUES ($1,$2,$3,$4,$5::jsonb)',
        [
          sourceId,
          workspaceId,
          createdBy,
          'CREATE',
          JSON.stringify({ name, endpoint, verifyTls, budget }),
        ],
      );
      await client.query('COMMIT');
      return result.rows[0];
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (error && error.code === '23505') throw new SourceConflictError();
      throw storageFailure(error);
    } finally {
      client.release();
    }
  }

  async updateSource(sourceId, workspaceIds, patch, actorId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        'SELECT * FROM prometheus_sources WHERE source_id=$1 AND workspace_id = ANY($2::uuid[]) FOR UPDATE',
        [sourceId, workspaceIds],
      );
      if (!current.rows[0]) {
        await client.query('ROLLBACK');
        return null;
      }
      const result = await client.query(
        `UPDATE prometheus_sources SET
           name=$2, endpoint=$3, credential_kind=$4, credential_ref=$5,
           verify_tls=$6, budget=$7::jsonb, metric_templates=$8::jsonb,
           status=CASE WHEN endpoint<>$3 OR credential_kind<>$4
                            OR credential_ref<>$5 OR verify_tls<>$6
                       THEN 'UNVERIFIED' ELSE status END,
           last_probe=CASE WHEN endpoint<>$3 OR credential_kind<>$4
                                OR credential_ref<>$5 OR verify_tls<>$6
                           THEN NULL ELSE last_probe END,
           updated_at=now()
         WHERE source_id=$1 RETURNING *`,
        [
          sourceId,
          patch.name,
          patch.endpoint,
          patch.credential.kind,
          patch.credential.ref,
          patch.verifyTls,
          JSON.stringify(patch.budget),
          JSON.stringify(patch.metricTemplates),
        ],
      );
      await client.query(
        'INSERT INTO prometheus_source_audit (source_id,workspace_id,actor_id,action,detail) VALUES ($1,$2,$3,$4,$5::jsonb)',
        [
          sourceId,
          current.rows[0].workspace_id,
          actorId,
          'UPDATE',
          JSON.stringify({ name: patch.name, endpoint: patch.endpoint }),
        ],
      );
      await client.query('COMMIT');
      return result.rows[0];
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (error && error.code === '23505') throw new SourceConflictError();
      throw storageFailure(error);
    } finally {
      client.release();
    }
  }

  async recordProbe(sourceId, workspaceIds, result, status, actorId) {
    const query = await this.query(
      `UPDATE prometheus_sources
          SET status=$3, last_probe=$4::jsonb, updated_at=now()
        WHERE source_id=$1 AND workspace_id = ANY($2::uuid[])
        RETURNING *`,
      [sourceId, workspaceIds, status, JSON.stringify(result)],
    );
    if (!query.rows[0]) return null;
    await this.query(
      'INSERT INTO prometheus_source_audit (source_id,workspace_id,actor_id,action,detail) VALUES ($1,$2,$3,$4,$5::jsonb)',
      [sourceId, query.rows[0].workspace_id, actorId, 'PROBE', JSON.stringify(result)],
    );
    return sourceView(query.rows[0]);
  }

  async saveCollection({
    collectionId,
    sourceId,
    workspaceId,
    createdBy,
    outcome,
    contentRef,
    body,
    observedAt,
    expiresAt,
  }) {
    await this.query(
      `INSERT INTO prometheus_collections
         (collection_id,source_id,workspace_id,created_by,outcome,content_ref,body,observed_at,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        collectionId,
        sourceId,
        workspaceId,
        createdBy,
        outcome,
        contentRef,
        body,
        observedAt,
        expiresAt,
      ],
    );
    const expired = await this.query(
      `SELECT collection_id FROM prometheus_collections
        WHERE workspace_id=$1
        ORDER BY created_at DESC
        OFFSET $2`,
      [workspaceId, MAX_COLLECTIONS_PER_WORKSPACE],
    );
    if (expired.rows.length) {
      await this.query(
        'DELETE FROM prometheus_collections WHERE collection_id = ANY($1::uuid[])',
        [expired.rows.map((row) => row.collection_id)],
      );
    }
    await this.query('DELETE FROM prometheus_collections WHERE expires_at < now()');
  }

  async getCollection(collectionId, workspaceIds) {
    const result = await this.query(
      `SELECT collection_id,source_id,workspace_id,created_by,outcome,content_ref,body,
              observed_at,expires_at
         FROM prometheus_collections
        WHERE collection_id=$1 AND workspace_id = ANY($2::uuid[]) AND expires_at > now()`,
      [collectionId, workspaceIds],
    );
    return result.rows[0] || null;
  }
}

export class MemoryStore {
  constructor() {
    this.mode = 'memory';
    this.sources = new Map();
    this.collections = new Map();
    this.audit = [];
  }

  async close() {}

  async listSources(workspaceIds) {
    const allowed = new Set(workspaceIds);
    return [...this.sources.values()]
      .filter((row) => allowed.has(row.workspace_id))
      .sort((a, b) => b.created_at - a.created_at)
      .map(sourceView);
  }

  async getSource(sourceId, workspaceIds) {
    const row = this.sources.get(sourceId);
    return row && workspaceIds.includes(row.workspace_id) ? row : null;
  }

  async createSource({
    sourceId,
    workspaceId,
    createdBy,
    name,
    endpoint,
    credential,
    verifyTls,
    budget,
    metricTemplates,
  }) {
    for (const row of this.sources.values()) {
      if (row.workspace_id === workspaceId && row.endpoint === endpoint) {
        throw new SourceConflictError();
      }
    }
    const row = {
      source_id: sourceId,
      workspace_id: workspaceId,
      created_by: createdBy,
      name,
      endpoint,
      credential_kind: credential.kind,
      credential_ref: credential.ref,
      verify_tls: verifyTls,
      status: 'UNVERIFIED',
      last_probe: null,
      budget,
      metric_templates: metricTemplates,
      created_at: new Date(),
      updated_at: new Date(),
    };
    this.sources.set(sourceId, row);
    this.audit.push({ action: 'CREATE', sourceId });
    return row;
  }

  async updateSource(sourceId, workspaceIds, patch) {
    const row = await this.getSource(sourceId, workspaceIds);
    if (!row) return null;
    const endpointChanged =
      row.endpoint !== patch.endpoint ||
      row.credential_kind !== patch.credential.kind ||
      row.credential_ref !== patch.credential.ref ||
      row.verify_tls !== patch.verifyTls;
    Object.assign(row, {
      name: patch.name,
      endpoint: patch.endpoint,
      credential_kind: patch.credential.kind,
      credential_ref: patch.credential.ref,
      verify_tls: patch.verifyTls,
      budget: patch.budget,
      metric_templates: patch.metricTemplates,
      status: endpointChanged ? 'UNVERIFIED' : row.status,
      last_probe: endpointChanged ? null : row.last_probe,
      updated_at: new Date(),
    });
    this.audit.push({ action: 'UPDATE', sourceId });
    return row;
  }

  async recordProbe(sourceId, workspaceIds, result, status) {
    const row = await this.getSource(sourceId, workspaceIds);
    if (!row) return null;
    row.status = status;
    row.last_probe = result;
    row.updated_at = new Date();
    this.audit.push({ action: 'PROBE', sourceId });
    return sourceView(row);
  }

  async saveCollection(entry) {
    this.collections.set(entry.collectionId, {
      collection_id: entry.collectionId,
      source_id: entry.sourceId,
      workspace_id: entry.workspaceId,
      created_by: entry.createdBy,
      outcome: entry.outcome,
      content_ref: entry.contentRef,
      body: entry.body,
      observed_at: entry.observedAt,
      expires_at: entry.expiresAt,
    });
  }

  async getCollection(collectionId, workspaceIds) {
    const row = this.collections.get(collectionId);
    if (!row || !workspaceIds.includes(row.workspace_id)) return null;
    return row;
  }
}

export async function openStorage({ databaseUrl, allowMemory = false }) {
  if (databaseUrl) {
    const pool = new Pool({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
      max: 5,
      options: `-c statement_timeout=${STATEMENT_TIMEOUT_MS} -c lock_timeout=${LOCK_TIMEOUT_MS} -c idle_in_transaction_session_timeout=${IDLE_TX_TIMEOUT_MS}`,
    });
    const store = new PostgresStore(pool);
    await store.migrate();
    return store;
  }
  if (allowMemory) return new MemoryStore();
  throw new StorageUnavailableError(
    'OPSWEAVE_PLUGIN_DATABASE_URL is unset; set OPSWEAVE_ALLOW_MEMORY_STORAGE=1 only for a test process',
  );
}
