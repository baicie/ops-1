import { expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repository = fileURLToPath(new URL('../../../', import.meta.url));
const origin = 'http://127.0.0.1:48162';
const remote = 'remoteEntry.zeus-v1.js';
const prefix = '/api/v1/gateway/';
const extensionList = '/api/v1/extensions';
const version = '0.0.1';
const publisher = 'trusted-team';
const timestamp = '2026-12-26T01:00:00Z';
const id = (index: number) => '10000000-0000-4000-8000-' + String(index).padStart(12, '0');
const actor = id(1);
const csrf = 'local-fixture';
const workspaceId = id(2);
export const datasetId = id(3);
const sourceId = id(4);
const specId = id(5);
const runId = id(6);
const qualityRunId = id(7);
const ruleId = id(8);
const digest = 'sha256:' + '1'.repeat(64);

function extension(folder: string, pluginId: string, slug: string, marker: string, navigation: string, order: number) {
  const path = '/ext/' + publisher + '/' + slug;
  const assetBase = '/assets/' + publisher + '/' + pluginId + '/' + version;
  const remoteEntry = 'frontend/' + remote;
  const contributions = [
    { kind: 'route.page.v1', id: marker, path, surface: 'admin' },
    { kind: 'navigation.item.v1', id: navigation, path, surface: 'admin' },
  ];
  if (slug === 'hello') contributions.push({ kind: 'settings.section.v1', id: 'hello-settings', path: path + '/settings', surface: 'admin' });
  return {
    folder, slug, marker, route: '/admin' + path, asset: assetBase + '/' + remoteEntry,
    view: { pluginId, publisher, version, activationRevision: order, assetBase, remoteEntry, contributions, rejections: [] },
  };
}
export const hello = extension('hello-ops', 'dev.opsweave.hello', 'hello', 'hello-page', 'hello-nav', 1);
export const catalog = extension('data-catalog', 'opsweave.data-catalog', 'data-catalog', 'catalog-page', 'data-catalog-nav', 2);
export const integration = extension('data-integration', 'opsweave.data-integration', 'data-integration', 'integration-page', 'data-integration-nav', 3);
export const screens = [hello, catalog, integration];
export const greeting = prefix + hello.view.pluginId + '/api/hello';
export const datasets = prefix + catalog.view.pluginId + '/api/data-catalog/datasets';
const connector = prefix + integration.view.pluginId + '/api/data-integration';
export const sources = connector + '/sources';
export const runs = connector + '/ingestion-runs';
const probe = sources + '/' + sourceId;
const ingest = connector + '/ingestion-specs/' + specId + '/runs';
const sample = { sourceId, snapshot: { sourceId, sourceRevision: 1 } };
const source = { sourceId, name: 'Synthetic metrics', connectorType: 'http-json', endpoint: origin + '/fixture-only', status: 'READY' };
const job = { runId, specId, status: 'SUCCEEDED', inputCount: 2, accepted: 2, rejected: 0, unknown: 0, sourceBatchKey: 'synthetic-batch-001' };
const retentionPolicy = { mode: 'RETAIN', maxRecords: 10000, maxBytes: 16777216 };
const dataset = {
  datasetId, workspaceId, name: 'Server metrics', ownerPluginId: catalog.view.pluginId, schemaRevision: 1,
  schemaDigest: digest, retentionPolicy, storageProvider: 'postgres', description: '', updatedAt: timestamp, createdAt: timestamp,
};
const schema = {
  schemaRevision: 1, status: 'PUBLISHED', digest, createdAt: timestamp, publishedAt: timestamp,
  fields: [{ name: 'id', type: 'string', nullable: false, ordinal: 0 }, { name: 'name', type: 'string', nullable: true, ordinal: 1 }],
};
const line = {
  lineageId: id(9), dataset: { datasetId, schemaRevision: 1 }, sourceIdentity: null, sourceBatchKey: job.sourceBatchKey,
  job: null, pipeline: null, accepted: 2, rejected: 0, unknown: 0, occurredAt: timestamp, metadataStatus: 'NOT_CAPTURED',
};
const check = { runId: qualityRunId, datasetId, status: 'PENDING', recordsExamined: 0, recordsFailed: 0, schemaRevision: 2,
  startedAt: null, ruleSetDigest: digest, results: [], createdAt: timestamp };

export function hold() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

export async function pluginFixture(page: Page, baseURL?: string) {
  expect(baseURL).toBe(origin);
  const state = {
    extensions: screens.map(item => item.view), user: actor, denied: '', unavailable: '',
    pause: undefined as { path: string; wait: Promise<void> } | undefined,
    assets: [] as string[], gateway: [] as string[], posts: [] as string[], errors: [] as string[],
    sessions: 0, lists: 0, navigations: 0, logouts: 0, signedOut: false, loseLogout: false,
  };
  const usedKeys = new Set<string>();
  let published = false;
  let draft: typeof schema | undefined;
  let ran = false;
  let rule: Record<string, unknown> | undefined;
  let quality = false;
  page.on('pageerror', error => state.errors.push(error.name));
  await page.context().routeWebSocket('**/*', socket => {
    state.errors.push('unexpected WebSocket');
    return socket.close();
  });
  await page.context().route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const reject = (reason: string) => {
      state.errors.push(reason);
      return route.abort('blockedbyclient');
    };
    const reply = (json: unknown, status = 200) => route.fulfill({ json, status, headers: { 'cache-control': 'no-store' } });
    const refused = () => reply({ code: 'FORBIDDEN', message: 'RAW_GATEWAY_FAILURE', retryable: false }, 403);
    if (url.origin !== origin) return reject('off-origin request');
    if (method === 'GET' && path.startsWith('/admin/') && ['document', 'script', 'stylesheet', 'font', 'image'].includes(request.resourceType())) {
      if (request.isNavigationRequest()) state.navigations++;
      return route.continue();
    }
    if (method === 'POST' && path === '/api/v1/auth/logout') {
      if (request.headers()['x-csrf-token'] !== csrf) return reject('missing logout binding');
      state.logouts++;
      if (state.loseLogout) return route.abort();
      state.signedOut = true;
      return route.fulfill({ status: 204 });
    }
    if (method === 'GET' && path === '/api/v1/auth/me') {
      if (state.signedOut) return reply({ code: 'UNAUTHORIZED' }, 401);
      state.sessions++;
      return reply({ user: { id: state.user, displayName: 'Operator', role: 'admin' },
        access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
        csrfToken: csrf, applications: { applications: [], denied: [] } });
    }
    if (method === 'GET' && path === '/api/v1/overview') return reply({ health: 'READY', attention: [],
        nodesReady: 1, nodesTotal: 1, pluginsInstalled: 1, activeDeployments: 1, instancesReady: 1, instancesTotal: 1 });
    if (method === 'GET' && path === extensionList) {
      state.lists++;
      return reply(state.extensions);
    }
    const entry = screens.find(item => item.asset === path);
    if (entry && method === 'GET' && request.resourceType() === 'script') {
      state.assets.push(path);
      if (!state.extensions.some(view => view.pluginId === entry.view.pluginId)) return reject('withheld script');
      // A missing build must fail the test. Never substitute a miniature remote or change the bundle.
      const body = readFileSync(join(repository, 'plugins', entry.folder, 'web', 'dist', remote));
      return route.fulfill({ contentType: 'text/javascript', body, headers: { 'cache-control': 'no-store' } });
    }
    if (!path.startsWith(prefix) || !['GET', 'POST'].includes(method)) return reject('unexpected API');
    if (!state.extensions.some(view => path.startsWith(prefix + view.pluginId + '/'))) return reject('withheld gateway');
    state.gateway.push(path);
    if (method === 'POST') {
      const headers = request.headers();
      const key = headers['idempotency-key'];
      if (headers['x-csrf-token'] !== csrf || !key || key.length < 8 || key.length > 128 || usedKeys.has(key)) {
        return reject('missing session binding or reused operation key');
      }
      usedKeys.add(key);
      state.posts.push(path);
    }
    const paused = state.pause;
    if (paused?.path === path) await paused.wait;
    if (state.denied === path) return refused();
    if (state.unavailable === path) return route.abort('failed');
    const address = path + url.search;
    const root = datasets + '/' + datasetId;
    const identity = { version, pluginId: hello.view.pluginId, instanceId: id(10), requestId: 'fixture-' + state.gateway.length };
    if (method === 'GET') {
      if (address === greeting) return reply({ ...identity, runtime: { language: 'TypeScript', node: 'v22' }, timestamp });
      if (address === datasets) return reply({ items: [{ ...dataset, schemaRevision: published ? 2 : 1 }], nextCursor: null });
      if (address === root + '/schemas') return reply(draft ? [draft, schema] : [schema]);
      if (address === root + '/schemas/2/diff?against=1' && draft) return reply({
        fromRevision: 1, toRevision: 2, compatible: true, changes: [{ kind: 'ADD', field: 'region', compatible: true }], errors: [],
      });
      if (address === root + '/records?limit=100') return reply({ items: [{ recordId: id(11), name: 'sample-01' }], nextCursor: null });
      if (address === root + '/lineage?limit=50') return reply({ items: [line], nextCursor: null });
      if (address === root + '/lineage/' + line.lineageId) return reply(line);
      if (address === root + '/quality-rules') return reply({ items: rule ? [rule] : [] });
      if (address === root + '/quality-runs?limit=50') return reply({ items: quality ? [check] : [] });
      if (address === root + '/quality-runs/' + qualityRunId && quality) return reply({
        ...check, status: 'FAILED', startedAt: timestamp, recordsExamined: 2, recordsFailed: 1,
        results: [{ ruleId, ruleVersion: 1, status: 'FAILED', summary: { failed: 1 } }],
      });
      if (address === sources) return reply([source]);
      if (address === runs) return reply(ran ? [job] : []);
      if (ran && address === runs + '/' + runId + '/quality') return reply({ runId, total: 2, missing: 0, validationRejected: 0, unknown: 0 });
      if (ran && address === runs + '/' + runId + '/lineage') return reply({
        runId, sourceId, sourceBatchKey: job.sourceBatchKey, datasetId, counts: { accepted: 2, rejected: 0, unknown: 0 },
      });
    } else {
      const body = request.postDataJSON();
      if (address === greeting + '/echo' && body.greeting && body.sentAt) return reply({ ...identity, echoed: body, deliveredSignedContext: true });
      if (address === root + '/schemas/drafts' && body.baseRevision === 1 && body.fields?.at(-1)?.name === 'region') {
        draft = { ...schema, status: 'DRAFT', schemaRevision: 2, digest: 'sha256:' + '2'.repeat(64), fields: body.fields };
        return reply(draft, 201);
      }
      if (address === root + '/schemas/2/publish' && draft && !published) {
        published = true;
        draft = { ...draft, status: 'PUBLISHED' };
        return reply(draft);
      }
      if (address === root + '/quality-rules' && published && body.schemaRevision === 2 && body.ruleType === 'REQUIRED_FIELD') {
        rule = { ...body, ruleId, datasetId, version: 1, enabled: true, createdAt: timestamp, updatedAt: timestamp };
        return reply(rule, 201);
      }
      if (address === root + '/quality-runs' && body.schemaRevision === 2 && rule) { quality = true; return reply(check, 202); }
      if (address === probe + '/test') return reply({ sourceId, status: 'OK', latencyMs: 7 });
      if (address === probe + '/discover') return reply({ ...sample, fields: [{ path: 'observed_at' }] });
      if (address === probe + '/preview' && body.path === '/' && body.limit === 5) return reply({
        ...sample, records: [{ id: 'sample-01', token: 'PREVIEW_PRIVATE_VALUE' }], readOnly: true, truncated: false,
      });
      if (address === probe + '/ingestion-specs' && body.sourceRevision === 1 && body.schemaRevision === 1
        && body.targetDatasetId === datasetId && body.mappings?.length === 3) return reply({ ...body, specId, sourceId, mode: 'MANUAL' }, 201);
      if (address === ingest && !ran) { ran = true; return reply(job, 201); }
    }
    return reject('unhandled plugin request');
  });
  return state;
}
