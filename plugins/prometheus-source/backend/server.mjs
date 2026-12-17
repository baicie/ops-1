// OpsWeave Prometheus telemetry source - Plugin Runtime HTTP/JSON v1.
//
// The Kernel sends source/query identifiers, a trusted workspace context and the
// generic telemetry-source-query/v1 request. PromQL construction stays here.

import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  BUDGET_CEILING,
  EVIDENCE_CONTENT_MAX_BYTES,
  listEntities,
  listMetrics,
  normalizeMetricTemplates,
  probe,
  queryMetrics,
  redact,
  resolveBudget,
  signAttestation,
  statusFromProbe,
} from './prometheus.mjs';
import {
  SourceConflictError,
  StorageUnavailableError,
  openStorage,
  sourceView,
} from './storage.mjs';
import { createIdentityResolver, hasScope, workspaceAllowed } from './identity.mjs';
import { assertCredentialBinding, parseCredentialBindings } from './credential-binding.mjs';

const DEFAULTS = {
  pluginId: 'opsweave.prometheus-source',
  version: '0.0.1',
  capabilityDigest:
    'sha256:0000000000000000000000000000000000000000000000000000000000000000',
  buildDigest:
    'sha256:0000000000000000000000000000000000000000000000000000000000000000',
  port: 8080,
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVIDENCE_KINDS = new Set(['METRIC_SNAPSHOT']);
const SOURCE_QUERY_SCHEMA_VERSION = 'telemetry-source-query/v1';

export const ROLE_SCOPES = {
  admin: ['telemetry.source.read', 'telemetry.source.write'],
  operator: ['telemetry.source.read', 'telemetry.source.write'],
  viewer: ['telemetry.source.read'],
};

export const AUTOMATION_SCOPES = {
  SOURCE_COLLECT: ['telemetry.source.write'],
  EVIDENCE_APPEND: ['telemetry.source.write'],
  QUERY_METRICS: ['telemetry.source.write'],
};

function parseSecretMap(raw) {
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseWorkspaceSecretMap(raw) {
  try {
    const parsed = JSON.parse(raw || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [workspaceId, refs] of Object.entries(parsed)) {
      if (!UUID_RE.test(workspaceId) || !refs || typeof refs !== 'object' || Array.isArray(refs)) {
        continue;
      }
      const inner = {};
      for (const [ref, value] of Object.entries(refs)) {
        if (typeof value === 'string' && value) inner[ref] = value;
      }
      if (Object.keys(inner).length > 0) out[workspaceId.toLowerCase()] = inner;
    }
    return out;
  } catch {
    return {};
  }
}

export function secretConfiguration(env = process.env) {
  if (env.OPSWEAVE_PLUGIN_SECRETS) {
    return {
      mode: 'workspace',
      workspaceSecrets: parseWorkspaceSecretMap(env.OPSWEAVE_PLUGIN_SECRETS),
      secrets: {},
    };
  }
  if (
    env.OPSWEAVE_ALLOW_DEV_SECRETS === '1' &&
    env.NODE_ENV !== 'production' &&
    env.OPSWEAVE_PROMETHEUS_SECRETS
  ) {
    return {
      mode: 'dev',
      workspaceSecrets: null,
      secrets: parseSecretMap(env.OPSWEAVE_PROMETHEUS_SECRETS),
    };
  }
  return { mode: 'none', workspaceSecrets: null, secrets: {} };
}

function rid(req) {
  const value = req.headers['x-opsweave-request-id'];
  return typeof value === 'string' && value.length <= 128 ? value : crypto.randomUUID();
}

function send(res, status, body, id) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-opsweave-request-id': id,
  });
  res.end(payload);
}

export function createPlugin(options) {
  const pluginId = options.pluginId || DEFAULTS.pluginId;
  const version = options.version || DEFAULTS.version;
  const store = options.store;
  const verifyIdentity = options.verifyIdentity;
  const adapterId = options.adapterId || '';
  const adapterSecret = options.adapterSecret || '';
  const secretMap = options.secretMap || {};
  const workspaceSecretMap = options.workspaceSecretMap || null;
  const credentialBindings = options.credentialBindings || {};
  const allowInsecureEndpoints = options.allowInsecureEndpoints === true;
  const allowUnboundCredentials = options.allowUnboundCredentials === true;
  const secretMode = options.secretMode || (workspaceSecretMap ? 'workspace' : 'none');
  const capabilityDigest = options.capabilityDigest || DEFAULTS.capabilityDigest;
  const buildDigest = options.buildDigest || DEFAULTS.buildDigest;
  const logger = options.logger || console;
  const state = { stopping: false };

  function knownSecrets() {
    const values = [];
    for (const value of Object.values(secretMap)) {
      if (typeof value === 'string') values.push(value);
    }
    for (const perWorkspace of Object.values(workspaceSecretMap || {})) {
      for (const value of Object.values(perWorkspace || {})) {
        if (typeof value === 'string') values.push(value);
      }
    }
    return adapterSecret ? [...values, adapterSecret] : values;
  }

  function fail(res, status, code, message, id, retryable = false) {
    send(
      res,
      status,
      {
        code,
        message: redact(message, knownSecrets()),
        requestId: id,
        retryable,
      },
      id,
    );
  }

  async function readJson(req, limit = 256 * 1024) {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (Buffer.byteLength(body) > limit) {
        throw Object.assign(new Error('request body is larger than this endpoint accepts'), {
          status: 413,
          code: 'REQUEST_TOO_LARGE',
        });
      }
    }
    if (!body) return {};
    try {
      return JSON.parse(body);
    } catch {
      throw Object.assign(new Error('request body is not valid JSON'), {
        status: 400,
        code: 'INVALID_REQUEST',
      });
    }
  }

  function whoOr401(req) {
    const who = verifyIdentity(req.headers);
    if (!who) {
      throw Object.assign(new Error('this endpoint requires a Kernel-signed caller identity'), {
        status: 401,
        code: 'PROM_IDENTITY_UNVERIFIED',
      });
    }
    return who;
  }

  function requireUuidPath(value, code) {
    if (!UUID_RE.test(value)) {
      throw Object.assign(new Error('the path id is not a UUID'), { status: 404, code });
    }
    return value.toLowerCase();
  }

  function requireScope(who, scope) {
    if (!hasScope(who, scope)) {
      throw Object.assign(new Error(`this endpoint requires ${scope}`), {
        status: 403,
        code: 'FORBIDDEN',
      });
    }
  }

  function requireUser(who) {
    if (who.kind !== 'user' || !UUID_RE.test(String(who.userId || ''))) {
      throw Object.assign(new Error('this operation requires a signed user identity'), {
        status: 403,
        code: 'PROM_USER_REQUIRED',
      });
    }
    return who.userId;
  }

  function requireSourceActor(who, row, operation) {
    if (who.kind === 'user' && UUID_RE.test(String(who.userId || ''))) {
      if (!workspaceAllowed(who, row.workspace_id)) {
        throw Object.assign(new Error('this source is outside the caller workspaces'), {
          status: 403,
          code: 'FORBIDDEN',
        });
      }
      return who.userId;
    }
    if (
      who.kind === 'automation' &&
      who.workspaceId === row.workspace_id &&
      who.sourceId === row.source_id &&
      Array.isArray(who.ops) &&
      who.ops.includes(operation)
    ) {
      return who.principalId;
    }
    throw Object.assign(
      new Error('this operation requires a user or an authorized automation principal'),
      { status: 403, code: 'PROM_USER_REQUIRED' },
    );
  }

  function secretAvailable(workspaceId, ref) {
    if (workspaceSecretMap) return Boolean(workspaceSecretMap[workspaceId]?.[ref]);
    return Boolean(secretMap[ref]);
  }

  function resolveSecret(workspaceId, ref, credentialKind = 'api-token') {
    const value = workspaceSecretMap
      ? workspaceSecretMap[workspaceId]?.[ref]
      : secretMap[ref];
    if (typeof value !== 'string' || !value) {
      throw Object.assign(
        new Error(
          'the secret store has no value for this source credential reference in this workspace',
        ),
        { status: 422, code: 'CREDENTIAL_UNRESOLVED' },
      );
    }
    if (credentialKind === 'basic' && !value.includes(':')) {
      throw Object.assign(
        new Error('a basic credential must resolve to user:password'),
        { status: 422, code: 'PROM_BASIC_CREDENTIAL_INVALID' },
      );
    }
    return value;
  }

  function resolveSecretQuietly(workspaceId, ref, credentialKind = 'api-token') {
    try {
      return resolveSecret(workspaceId, ref, credentialKind);
    } catch {
      return null;
    }
  }

  function enforceSourceBinding(row) {
    assertCredentialBinding({
      bindings: credentialBindings,
      workspaceId: row.workspace_id,
      ref: row.credential_ref,
      endpoint: row.endpoint,
      verifyTls: row.verify_tls,
      allowInsecureEndpoints,
      allowUnbound: allowUnboundCredentials,
    });
  }

  function validateSourceBody(body, { requireWorkspace }) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (name.length < 2 || name.length > 120) {
      throw Object.assign(new Error('name must be 2..120 characters'), {
        status: 400,
        code: 'INVALID_REQUEST',
      });
    }
    const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
    let url;
    try {
      url = new URL(endpoint);
    } catch {
      throw Object.assign(new Error('endpoint is not a valid URL'), {
        status: 400,
        code: 'INVALID_REQUEST',
      });
    }
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw Object.assign(new Error('endpoint must be http or https'), {
        status: 400,
        code: 'INVALID_REQUEST',
      });
    }
    if (url.username || url.password || url.search || url.hash) {
      throw Object.assign(
        new Error('endpoint must not carry credentials, a query or a fragment'),
        { status: 400, code: 'CREDENTIAL_IN_URL' },
      );
    }
    if (url.pathname !== '/' && url.pathname !== '') {
      throw Object.assign(
        new Error('endpoint must be an origin; a Prometheus source cannot choose an API path'),
        { status: 400, code: 'PROM_ENDPOINT_PATH_FORBIDDEN' },
      );
    }
    const credential = body.credential;
    if (!credential || typeof credential !== 'object') {
      throw Object.assign(new Error('credential is required'), {
        status: 400,
        code: 'INVALID_REQUEST',
      });
    }
    if (!['api-token', 'basic'].includes(credential.kind)) {
      throw Object.assign(new Error('credential.kind must be api-token or basic'), {
        status: 400,
        code: 'INVALID_REQUEST',
      });
    }
    if (
      typeof credential.ref !== 'string' ||
      !/^secretref:[A-Za-z0-9._\-/]{1,180}$/.test(credential.ref)
    ) {
      throw Object.assign(
        new Error('credential.ref must be a secretref: handle, not a secret value'),
        { status: 400, code: 'CREDENTIAL_NOT_A_REFERENCE' },
      );
    }
    let workspaceId;
    if (requireWorkspace) {
      workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.toLowerCase() : '';
      if (!UUID_RE.test(workspaceId)) {
        throw Object.assign(new Error('workspaceId is required and must be a UUID'), {
          status: 400,
          code: 'PROM_WORKSPACE_REQUIRED',
        });
      }
    }
    const templates = normalizeMetricTemplates(body.metricTemplates);
    const { budget } = resolveBudget(body.budget || {});
    return {
      name,
      endpoint,
      credential: { kind: credential.kind, ref: credential.ref },
      workspaceId,
      verifyTls: body.verifyTls !== false,
      budget,
      metricTemplates: templates,
    };
  }

  async function handle(req, res) {
    const id = rid(req);
    const url = new URL(req.url, 'http://plugin.invalid');
    const path = url.pathname.replace(/^\/api\/prometheus-source/, '') || '/';

    if (url.pathname === '/_opsweave/health/live') {
      return send(
        res,
        state.stopping ? 503 : 200,
        { status: state.stopping ? 'stopping' : 'live' },
        id,
      );
    }
    if (url.pathname === '/_opsweave/health/ready') {
      return send(
        res,
        state.stopping ? 503 : 200,
        { status: state.stopping ? 'not_ready' : 'ready' },
        id,
      );
    }
    if (url.pathname === '/_opsweave/health/startup') {
      return send(res, 200, { status: 'started' }, id);
    }
    if (url.pathname === '/_opsweave/runtime/v1/info') {
      return send(
        res,
        200,
        {
          pluginId,
          version,
          runtimeProtocol: 'http-json-v1',
          capabilityDigest,
          buildDigest,
        },
        id,
      );
    }
    if (url.pathname === '/_opsweave/runtime-info') {
      return send(
        res,
        200,
        {
          pluginId,
          version,
          protocol: { name: 'http-json', version: '1' },
          capabilityDigest,
          buildDigest,
          attestation: {
            adapterId: adapterId || null,
            configured: Boolean(adapterId && adapterSecret),
          },
          storage: { mode: store.mode },
          secrets: {
            mode: secretMode,
            configured:
              Object.keys(secretMap).length > 0 ||
              Object.values(workspaceSecretMap || {}).some(
                (refs) => Object.keys(refs || {}).length > 0,
              ),
          },
          budgetCeiling: BUDGET_CEILING,
        },
        id,
      );
    }

    const who = whoOr401(req);

    if (path === '/sources' && req.method === 'GET') {
      requireScope(who, 'telemetry.source.read');
      const items = await store.listSources(who.workspaces);
      return send(res, 200, { items }, id);
    }

    if (path === '/sources' && req.method === 'POST') {
      requireScope(who, 'telemetry.source.write');
      const actorId = requireUser(who);
      const body = await readJson(req);
      const parsed = validateSourceBody(body, { requireWorkspace: true });
      if (!workspaceAllowed(who, parsed.workspaceId)) {
        throw Object.assign(
          new Error('the signed caller context does not include this workspace'),
          { status: 403, code: 'PROM_WORKSPACE_FORBIDDEN' },
        );
      }
      if (!secretAvailable(parsed.workspaceId, parsed.credential.ref)) {
        throw Object.assign(
          new Error(
            "this credential reference is not configured for this workspace; a source cannot borrow another workspace's secret",
          ),
          { status: 422, code: 'CREDENTIAL_UNRESOLVED' },
        );
      }
      assertCredentialBinding({
        bindings: credentialBindings,
        workspaceId: parsed.workspaceId,
        ref: parsed.credential.ref,
        endpoint: parsed.endpoint,
        verifyTls: parsed.verifyTls,
        allowInsecureEndpoints,
        allowUnbound: allowUnboundCredentials,
      });
      resolveSecret(parsed.workspaceId, parsed.credential.ref, parsed.credential.kind);
      const row = await store.createSource({
        sourceId: crypto.randomUUID(),
        workspaceId: parsed.workspaceId,
        createdBy: actorId,
        name: parsed.name,
        endpoint: parsed.endpoint,
        credential: parsed.credential,
        verifyTls: parsed.verifyTls,
        budget: parsed.budget,
        metricTemplates: parsed.metricTemplates,
      });
      return send(res, 201, sourceView(row), id);
    }

    const sourceMatch = path.match(/^\/sources\/([^/]+)$/);
    if (sourceMatch && req.method === 'PUT') {
      requireScope(who, 'telemetry.source.write');
      const actorId = requireUser(who);
      const body = await readJson(req);
      const parsed = validateSourceBody(body, { requireWorkspace: false });
      const sourceId = requireUuidPath(sourceMatch[1], 'SOURCE_NOT_FOUND');
      const current = await store.getSource(sourceId, who.workspaces);
      if (!current) {
        throw Object.assign(new Error('no such source'), {
          status: 404,
          code: 'SOURCE_NOT_FOUND',
        });
      }
      if (!secretAvailable(current.workspace_id, parsed.credential.ref)) {
        throw Object.assign(
          new Error(
            "this credential reference is not configured for this source's workspace",
          ),
          { status: 422, code: 'CREDENTIAL_UNRESOLVED' },
        );
      }
      assertCredentialBinding({
        bindings: credentialBindings,
        workspaceId: current.workspace_id,
        ref: parsed.credential.ref,
        endpoint: parsed.endpoint,
        verifyTls: parsed.verifyTls,
        allowInsecureEndpoints,
        allowUnbound: allowUnboundCredentials,
      });
      resolveSecret(current.workspace_id, parsed.credential.ref, parsed.credential.kind);
      const row = await store.updateSource(sourceId, who.workspaces, parsed, actorId);
      if (!row) {
        throw Object.assign(new Error('no such source'), {
          status: 404,
          code: 'SOURCE_NOT_FOUND',
        });
      }
      return send(res, 200, sourceView(row), id);
    }

    const probeMatch = path.match(/^\/sources\/([^/]+)\/probe$/);
    if (probeMatch && req.method === 'POST') {
      requireScope(who, 'telemetry.source.write');
      const actorId = requireUser(who);
      const row = await store.getSource(
        requireUuidPath(probeMatch[1], 'SOURCE_NOT_FOUND'),
        who.workspaces,
      );
      if (!row) {
        throw Object.assign(new Error('no such source'), {
          status: 404,
          code: 'SOURCE_NOT_FOUND',
        });
      }
      enforceSourceBinding(row);
      const result = await probe({
        sourceId: row.source_id,
        endpoint: row.endpoint,
        verifyTls: row.verify_tls,
        budget: row.budget,
        secret: resolveSecretQuietly(
          row.workspace_id,
          row.credential_ref,
          row.credential_kind,
        ),
        credentialKind: row.credential_kind,
      });
      const updated = await store.recordProbe(
        row.source_id,
        who.workspaces,
        result,
        statusFromProbe(result, {
          verifyTls: row.verify_tls,
          endpoint: row.endpoint,
        }),
        actorId,
      );
      if (!updated) {
        throw Object.assign(new Error('no such source'), {
          status: 404,
          code: 'SOURCE_NOT_FOUND',
        });
      }
      return send(res, 200, result, id);
    }

    const entitiesMatch = path.match(/^\/sources\/([^/]+)\/entities$/);
    if (entitiesMatch && req.method === 'GET') {
      requireScope(who, 'telemetry.source.read');
      const row = await store.getSource(
        requireUuidPath(entitiesMatch[1], 'SOURCE_NOT_FOUND'),
        who.workspaces,
      );
      if (!row) {
        throw Object.assign(new Error('no such source'), {
          status: 404,
          code: 'SOURCE_NOT_FOUND',
        });
      }
      enforceSourceBinding(row);
      const result = await listEntities({
        sourceId: row.source_id,
        endpoint: row.endpoint,
        verifyTls: row.verify_tls,
        budget: row.budget,
        secret: resolveSecret(row.workspace_id, row.credential_ref, row.credential_kind),
        credentialKind: row.credential_kind,
      });
      return send(res, 200, result, id);
    }

    const metricsMatch = path.match(/^\/sources\/([^/]+)\/metrics$/);
    if (metricsMatch && req.method === 'GET') {
      requireScope(who, 'telemetry.source.read');
      const row = await store.getSource(
        requireUuidPath(metricsMatch[1], 'SOURCE_NOT_FOUND'),
        who.workspaces,
      );
      if (!row) {
        throw Object.assign(new Error('no such source'), {
          status: 404,
          code: 'SOURCE_NOT_FOUND',
        });
      }
      return send(res, 200, listMetrics(row), id);
    }

    const queryMatch = path.match(/^\/sources\/([^/]+)\/query$/);
    if (queryMatch && req.method === 'POST') {
      requireScope(who, 'telemetry.source.write');
      const row = await store.getSource(
        requireUuidPath(queryMatch[1], 'SOURCE_NOT_FOUND'),
        who.workspaces,
      );
      if (!row) {
        throw Object.assign(new Error('no such source'), {
          status: 404,
          code: 'SOURCE_NOT_FOUND',
        });
      }
      const actorId = requireSourceActor(who, row, 'SOURCE_COLLECT');
      enforceSourceBinding(row);
      const body = await readJson(req);
      if (body.schemaVersion !== SOURCE_QUERY_SCHEMA_VERSION) {
        throw Object.assign(
          new Error(`schemaVersion must be ${SOURCE_QUERY_SCHEMA_VERSION}`),
          { status: 400, code: 'PROM_QUERY_SCHEMA_UNSUPPORTED' },
        );
      }
      if (body.signalKind !== 'METRIC') {
        throw Object.assign(new Error('signalKind must be METRIC'), {
          status: 400,
          code: 'PROM_QUERY_SIGNAL_UNSUPPORTED',
        });
      }
      if (!Array.isArray(body.metricRefs) || body.metricRefs.length < 1 || body.metricRefs.length > 32) {
        throw Object.assign(new Error('metricRefs must contain 1-32 entries'), {
          status: 400,
          code: 'PROM_QUERY_INVALID',
        });
      }
      if (body.metricRefs.some((value) => typeof value !== 'string' || !value || value.length > 64)) {
        throw Object.assign(new Error('metricRefs must be 1-64 character strings'), {
          status: 400,
          code: 'PROM_QUERY_INVALID',
        });
      }
      if (new Set(body.metricRefs).size !== body.metricRefs.length) {
        throw Object.assign(new Error('metricRefs must be unique'), {
          status: 400,
          code: 'PROM_QUERY_INVALID',
        });
      }
      if (!Array.isArray(body.entityRefs) || body.entityRefs.length !== 1) {
        throw Object.assign(new Error('exactly one entityRef is required'), {
          status: 400,
          code: 'PROM_STATEMENT_SCOPE_INVALID',
        });
      }
      if (!Number.isInteger(body.resolutionSeconds) || body.resolutionSeconds < 1 || body.resolutionSeconds > 3600) {
        throw Object.assign(new Error('resolutionSeconds must be between 1 and 3600'), {
          status: 400,
          code: 'PROM_RESOLUTION_INVALID',
        });
      }
      if (!Number.isInteger(body.deadlineMs) || body.deadlineMs < 100 || body.deadlineMs > 30000) {
        throw Object.assign(new Error('deadlineMs must be between 100 and 30000'), {
          status: 400,
          code: 'PROM_QUERY_INVALID',
        });
      }
      const limits = {
        maxSeries: Number(body.limits?.maxSeries),
        maxPoints: Number(body.limits?.maxPoints),
        maxBytes: Number(body.limits?.maxBytes),
      };
      if (
        !Number.isInteger(limits.maxSeries) ||
        limits.maxSeries < 1 ||
        limits.maxSeries > 32 ||
        !Number.isInteger(limits.maxPoints) ||
        limits.maxPoints < 1 ||
        limits.maxPoints > 2000 ||
        !Number.isInteger(limits.maxBytes) ||
        limits.maxBytes < 1 ||
        limits.maxBytes > 262144
      ) {
        throw Object.assign(new Error('limits are outside the connector ceiling'), {
          status: 400,
          code: 'PROM_QUERY_INVALID',
        });
      }
      const result = await queryMetrics({
        source: {
          sourceId: row.source_id,
          endpoint: row.endpoint,
          verifyTls: row.verify_tls,
          budget: row.budget,
          secret: resolveSecret(row.workspace_id, row.credential_ref, row.credential_kind),
          credentialKind: row.credential_kind,
          metric_templates: row.metric_templates,
        },
        request: {
          schemaVersion: body.schemaVersion,
          queryId: body.queryId,
          queryFingerprint: body.queryFingerprint,
          metricRefs: body.metricRefs,
          entityRefs: body.entityRefs,
          window: body.window,
          aggregation: body.aggregation,
          resolutionSeconds: body.resolutionSeconds,
          limits,
          deadlineMs: body.deadlineMs,
        },
      });
      const bodyBytes =
        typeof result.evidenceBody === 'string'
          ? result.evidenceBody
          : JSON.stringify(result);
      await store.saveCollection({
        collectionId: result.collectionId,
        sourceId: row.source_id,
        workspaceId: row.workspace_id,
        createdBy: actorId,
        outcome: result.outcome,
        contentRef: result.contentRef,
        body: bodyBytes,
        observedAt: new Date(result.observedAt),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });
      return send(res, 200, result, id);
    }

    const attestMatch = path.match(/^\/collections\/([^/]+)\/attestation$/);
    if (attestMatch && req.method === 'POST') {
      requireScope(who, 'telemetry.source.write');
      const collection = await store.getCollection(
        requireUuidPath(attestMatch[1], 'COLLECTION_NOT_FOUND'),
        who.workspaces,
      );
      if (!collection) {
        throw Object.assign(
          new Error('no such collection, or it is no longer retained'),
          { status: 404, code: 'COLLECTION_NOT_FOUND' },
        );
      }
      requireSourceActor(who, collection, 'EVIDENCE_APPEND');
      if (!adapterId || !adapterSecret) {
        throw Object.assign(
          new Error(
            'this instance has no evidence adapter credential, so it cannot attest a collection',
          ),
          { status: 503, code: 'EVIDENCE_ADAPTER_NOT_CONFIGURED' },
        );
      }
      const body = await readJson(req);
      const incidentId =
        typeof body.incidentId === 'string' ? body.incidentId.toLowerCase() : '';
      if (!UUID_RE.test(incidentId)) {
        throw Object.assign(new Error('incidentId must be a UUID'), {
          status: 400,
          code: 'INVALID_REQUEST',
        });
      }
      const kind = body.kind === undefined ? 'METRIC_SNAPSHOT' : body.kind;
      if (!EVIDENCE_KINDS.has(kind)) {
        throw Object.assign(new Error('this plugin produces METRIC_SNAPSHOT only'), {
          status: 400,
          code: 'INVALID_REQUEST',
        });
      }
      if (['UNAVAILABLE', 'UNKNOWN', 'INVALID', 'TIMEOUT'].includes(collection.outcome)) {
        throw Object.assign(
          new Error(
            'a collection that never obtained data cannot be attested as a measurement',
          ),
          { status: 409, code: 'PROM_COLLECTION_NOT_ATTESTABLE' },
        );
      }
      const envelope = signAttestation({
        adapterId,
        workspaceId: collection.workspace_id,
        secret: adapterSecret,
        incidentId,
        kind,
        source: `prometheus:${collection.source_id}`,
        collectedAt: collection.observed_at.toISOString(),
        contentRef: collection.content_ref,
        issuedAt: new Date().toISOString(),
      });
      return send(
        res,
        200,
        {
          evidence: {
            kind,
            source: `prometheus:${collection.source_id}`,
            collectedAt: collection.observed_at.toISOString(),
            contentRef: collection.content_ref,
            content: {
              contentType: 'application/json',
              body: collection.body,
            },
            attestation: envelope,
          },
          outcome: collection.outcome,
        },
        id,
      );
    }

    return fail(res, 404, 'NOT_FOUND', 'no such endpoint', id);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      const id = rid(req);
      const status =
        error.status ||
        (error instanceof StorageUnavailableError
          ? 503
          : error instanceof SourceConflictError
            ? 409
            : 500);
      const code = error.code || (status === 500 ? 'INTERNAL' : 'INVALID_REQUEST');
      if (status >= 500) {
        logger.error(
          `prometheus-source internal error (${id}) ${code}: ${redact(
            error instanceof Error ? error.message : String(error),
            knownSecrets(),
          )}`,
        );
      }
      fail(
        res,
        status,
        code,
        status < 500 ? error.message : 'internal prometheus-source error',
        id,
        Boolean(error.retryable),
      );
    });
  });

  return {
    server,
    state,
    async close() {
      state.stopping = true;
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await closed;
      await store.close();
    },
  };
}

export async function startServer(env = process.env) {
  const pluginId = env.OPSWEAVE_PLUGIN_ID || DEFAULTS.pluginId;
  const store = await openStorage({
    databaseUrl: env.OPSWEAVE_PLUGIN_DATABASE_URL || '',
    allowMemory: env.OPSWEAVE_ALLOW_MEMORY_STORAGE === '1',
  });
  const verifyIdentity = createIdentityResolver({
    contextKeyHex: env.OPSWEAVE_CALLER_CONTEXT_KEY || '',
    automationPublicKeyHex: env.OPSWEAVE_AUTOMATION_PUBLIC_KEY || '',
    pluginId,
    roleScopes: ROLE_SCOPES,
    scopePrefix: 'telemetry.source.',
    automationScopes: AUTOMATION_SCOPES,
  });
  const secrets = secretConfiguration(env);
  const plugin = createPlugin({
    pluginId,
    version: env.OPSWEAVE_PLUGIN_VERSION || DEFAULTS.version,
    capabilityDigest: env.OPSWEAVE_CAPABILITY_DIGEST,
    buildDigest: env.OPSWEAVE_BUILD_DIGEST,
    adapterId: env.OPSWEAVE_EVIDENCE_ADAPTER_ID || '',
    adapterSecret: env.OPSWEAVE_EVIDENCE_ADAPTER_SECRET || '',
    secretMap: secrets.secrets,
    workspaceSecretMap: secrets.workspaceSecrets,
    secretMode: secrets.mode,
    credentialBindings: parseCredentialBindings(
      env.OPSWEAVE_PLUGIN_CREDENTIAL_BINDINGS || '',
      pluginId,
    ),
    allowInsecureEndpoints: env.OPSWEAVE_ALLOW_INSECURE_SOURCE_ENDPOINTS === '1',
    allowUnboundCredentials: secrets.mode === 'dev',
    store,
    verifyIdentity,
  });
  const port = Number(env.PORT || DEFAULTS.port);
  plugin.server.listen(port, '0.0.0.0', () => {
    console.log(
      `prometheus-source ${pluginId} listening on ${port} (storage=${store.mode})`,
    );
    if (!env.OPSWEAVE_EVIDENCE_ADAPTER_ID || !env.OPSWEAVE_EVIDENCE_ADAPTER_SECRET) {
      console.log(
        'prometheus-source: no evidence adapter credential configured; collections cannot be attested',
      );
    }
  });
  process.on('SIGTERM', () => {
    plugin
      .close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  });
  return plugin;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer().catch((error) => {
    console.error(
      `prometheus-source failed to start: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    process.exit(1);
  });
}

export { sourceView, EVIDENCE_CONTENT_MAX_BYTES };
