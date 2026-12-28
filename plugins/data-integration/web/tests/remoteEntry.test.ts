import '@zeus-web/button/wc/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { register } from '../src/remoteEntry';
import ui from '../src/remoteEntry.tsx?raw';
import state from '../src/session.ts?raw';
import { messages } from '../src/messages';
import { ID, ROOT, RUNS, SOURCES, mappingExample, mappings, uuid } from '../src/model';
import type { IntegrationHost } from '../src/session';

const id = (n: number) => '10000000-0000-4000-8000-00000000000' + n;
const source = { sourceId: id(1), name: 'Fixture source', connectorType: 'http-json', endpoint: 'https://example.invalid/records', status: 'READY' };
const other = { ...source, sourceId: id(2), name: 'Other source' };
const datasetId = id(3);
const spec = { specId: id(4), sourceId: id(1), sourceRevision: 1, schemaRevision: 1,
  targetDatasetId: datasetId, mappings: JSON.parse(mappingExample), mode: 'MANUAL' };
const run = { runId: id(5), specId: id(4), status: 'SUCCEEDED', sourceBatchKey: 'sample-batch-key-001', inputCount: 2, accepted: 2, rejected: 0, unknown: 0 };
const quality = { runId: id(5), total: 2, missing: 0, validationRejected: 0, unknown: 0 };
const lineage = { runId: id(5), sourceId: id(1), sourceBatchKey: run.sourceBatchKey, datasetId,
  counts: { accepted: 2, rejected: 0, unknown: 0 } };
const probe = SOURCES + '/' + source.sourceId;
const batch = ROOT + '/ingestion-specs/' + spec.specId + '/runs';
const report = RUNS + '/' + run.runId;
const sample = { sourceId: id(1), snapshot: { sourceId: id(1), sourceRevision: 1 } };
const preview = { ...sample, records: [{ id: 42, token: 'sensitive field' }], readOnly: true, truncated: false };

let sources: typeof source[];
let runs: typeof run[];
let root: HTMLElement;
let host: IntegrationHost;
let controller: AbortController;
const api = { get: vi.fn<IntegrationHost['api']['get']>(), post: vi.fn<IntegrationHost['api']['post']>() };
const find = (id: string) => root.querySelector<HTMLElement>('[data-testid="integration-' + id + '"]');
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const input = (id: string, value: string) => {
  const element = find(id) as HTMLInputElement;
  element.value = value;
  element.dispatchEvent(new Event('input', { bubbles: true }));
};
async function click(id: string) {
  find(id)!.querySelector('button')!.click();
  await settle();
}
async function mount() {
  const stop = register(host).components['integration-page'](root);
  await settle();
  return stop;
}
async function publish() {
  await click('select-source');
  input('dataset-id', datasetId);
  await click('publish-spec');
}

beforeEach(() => {
  vi.resetAllMocks();
  controller = new AbortController();
  root = document.createElement('div');
  document.body.appendChild(root);
  sources = [source];
  runs = [];
  host = { pluginId: ID, version: '1.0.2', activationRevision: 7, renderer: 'zeus-v1',
    locale: 'en', signal: controller.signal, api };
  api.get.mockImplementation(async path => {
    if (path === SOURCES) return sources;
    if (path === RUNS) return runs;
    if (path === report + '/quality') return quality;
    if (path === report + '/lineage') return lineage;
    throw new Error('unexpected request');
  });
  api.post.mockImplementation(async path => {
    if (path === SOURCES) { sources = [source]; return source; }
    if (path === probe + '/test') return { sourceId: source.sourceId, status: 'OK', latencyMs: 7 };
    if (path === probe + '/discover') return { ...sample, fields: [{ path: 'observed_at' }] };
    if (path === probe + '/preview') return preview;
    if (path === probe + '/ingestion-specs') return spec;
    if (path === batch) { runs = [run]; return run; }
    throw new Error('unexpected request');
  });
});
afterEach(() => { controller.abort(); root.remove(); });

it('registers only the expected signed renderer and does not load data before mounting', () => {
  expect(Reflect.get(window, '__OPSWEAVE_REMOTES__')[ID].register).toBe(register);
  expect(register(host).navigation['data-integration-nav'].order).toBe(31);
  expect(() => register({ ...host, pluginId: 'other' })).toThrow('INVALID_HOST');
  expect(() => register({ ...host, renderer: 'legacy' as 'zeus-v1' })).toThrow('INVALID_HOST');
  expect(api.get).not.toHaveBeenCalled();
});

it('performs the manual source, discovery, preview, publication, run and two-panel history workflow', async () => {
  sources = [];
  const head = document.head.innerHTML;
  const dispose = await mount();
  expect(document.head.innerHTML).toBe(head);
  expect(find('empty-sources')).toBeTruthy();
  expect(find('empty-runs')).toBeTruthy();
  input('source-name', source.name);
  input('source-endpoint', source.endpoint);
  await click('create-source');
  expect(api.post).toHaveBeenCalledWith(SOURCES, { name: source.name, endpoint: source.endpoint, connectorType: 'http-json',
    credential: { credentialRef: 'secret://local/http-json/source-1', kind: 'none', maskedHint: 'local' } }, expect.any(String));
  expect(find('selected')?.textContent).toContain(source.name);
  expect((find('source-name') as HTMLInputElement).value).toBe('');
  await click('test');
  expect(find('preview-result')?.textContent).toContain('latencyMs');
  await click('discover');
  expect(find('discovery')?.textContent).toContain('observed_at');
  await click('preview');
  expect(api.post).toHaveBeenCalledWith(probe + '/preview', { path: '/', limit: 5 }, expect.any(String));
  expect(find('preview-result')?.textContent).toContain('"readOnly": true');
  expect(root.textContent).not.toContain('sensitive field');
  input('dataset-id', datasetId);
  await click('publish-spec');
  expect(api.post).toHaveBeenCalledWith(probe + '/ingestion-specs', { sourceRevision: 1, schemaRevision: 1,
    targetDatasetId: datasetId, mappings: spec.mappings }, expect.any(String));
  expect(find('run')).toBeTruthy();
  expect(find('run-row')).toBeNull();
  await click('run');
  expect(find('run-row')?.textContent).toContain('SUCCEEDED');
  const keys = api.post.mock.calls.map(([, , key]) => key);
  expect(new Set(keys).size).toBe(6);
  expect(keys.every(uuid)).toBe(true);
  await click('show-quality');
  await click('show-lineage');
  expect(find('quality')?.textContent).toContain('"total": 2');
  expect(find('lineage')?.textContent).toContain('sourceBatchKey');
  dispose();
  dispose();
  expect(root.childNodes.length).toBe(0);
});

it('checks translation coverage for both languages', () => {
  const keys = [...new Set((ui + state).match(/integration\.[A-Za-z]+/g))].sort();
  for (const catalog of Object.values(messages)) expect(Object.keys(catalog).sort()).toEqual(keys);
});

it.each([
  [{ status: 403 }, 'integration.denied'],
  [{ status: 404 }, 'integration.missing'],
  [{ status: 400, code: 'WORKSPACE_REQUIRED' }, 'integration.workspace'],
] as const)('revokes both lists and sensitive view state on %o and permits an explicit recheck', async (error, key) => {
  host = { ...host, locale: 'zh-CN' };
  runs = [run];
  await mount();
  await click('select-source');
  await click('preview');
  input('source-name', 'fixture draft');
  api.get.mockRejectedValueOnce({ ...error, message: 'private detail' });
  await click('show-quality');
  expect(root.querySelector('[role="alert"]')?.textContent).toContain(messages['zh-CN'][key]);
  expect(root.textContent).not.toContain('private detail');
  expect(find('source-row')).toBeNull();
  expect(find('selected')).toBeNull();
  expect(find('run-row')).toBeNull();
  await click('refresh');
  expect(find('source-row')).toBeTruthy();
  expect(find('selected')).toBeNull();
  expect((find('source-name') as HTMLInputElement).value).toEqual('');
});

it.each([
  [{ code: 'OFFLINE' }, 'integration.offline'],
  [{ code: 'TIMEOUT' }, 'integration.timeout'],
  [{ code: 'CANCELLED' }, 'integration.cancelled'],
] as const)('distinguishes lost source reads from empty or rejected data on %o', async (error, key) => {
  runs = [{ ...run, status: 'PARTIAL' }];
  api.get.mockRejectedValueOnce(error);
  await mount();
  expect(root.textContent).toContain(messages.en[key]);
  expect(find('empty-sources')).toBeNull();
  expect(find('run-row')?.textContent).toContain('PARTIAL');
  await click('refresh');
  expect(find('source-row')).toBeTruthy();
  expect(root.querySelector('[role="alert"]')).toBeNull();
});

it('rejects unsupported URL, plaintext credentials, invalid UUID and malformed mapping before any write', async () => {
  await mount();
  input('source-name', 'fixture');
  input('source-endpoint', 'ftp://example.invalid/records');
  await click('create-source');
  expect(root.textContent).toContain(messages.en['integration.badSource']);
  input('source-endpoint', source.endpoint);
  input('source-ref', 'not-a-reference');
  await click('create-source');
  expect(root.textContent).toContain(messages.en['integration.badSource']);
  await click('select-source');
  input('dataset-id', '../other');
  await click('publish-spec');
  expect(root.textContent).toContain(messages.en['integration.badDataset']);
  input('dataset-id', datasetId);
  input('mapping', '{');
  await click('publish-spec');
  expect(root.textContent).toContain(messages.en['integration.badMapping']);
  expect(api.post).not.toHaveBeenCalled();
  for (const value of [[], {}, Array(257).fill(spec.mappings[0]), [{ ...spec.mappings[0], extra: true }]]) {
    expect(mappings(JSON.stringify(value))).toBeNull();
  }
});

it('retains a conflicting draft and rejects a mismatched publication, without admitting a run', async () => {
  await mount();
  api.post.mockRejectedValueOnce({ status: 409, message: 'private detail' });
  await publish();
  expect(root.textContent).toContain(messages.en['integration.conflict']);
  expect((find('dataset-id') as HTMLInputElement).value).toBe(datasetId);
  expect((find('mapping') as HTMLTextAreaElement).value).toBe(mappingExample);
  api.post.mockResolvedValueOnce({ ...spec, mappings: [] });
  await click('publish-spec');
  expect(root.textContent).toContain(messages.en['integration.invalid']);
  expect(root.textContent).toContain(messages.en['integration.unconfirmed']);
  expect(find('run')).toBeNull();
  expect(api.post).toHaveBeenCalledTimes(2);
});

it('drops the prior sample, discovery and run target on a source or draft change', async () => {
  sources = [source, other];
  await mount();
  await publish();
  await click('preview');
  await click('discover');
  input('mapping', '[]');
  expect(find('run')).toBeNull();
  expect(find('preview-result')).toBeTruthy();
  root.querySelectorAll<HTMLElement>('[data-testid="integration-source-row"]')[1].click();
  await settle();
  expect(find('selected')?.textContent).toContain(other.name);
  expect(find('preview-result')).toBeNull();
  expect(find('discovery')).toBeNull();
  expect((find('mapping') as HTMLTextAreaElement).value).toBe(mappingExample);
  expect((find('dataset-id') as HTMLInputElement).value).toBe('');
});

it('blocks mismatched samples, unsafe preview data and a quality result for another run', async () => {
  runs = [run];
  await mount();
  await click('select-source');
  for (const payload of [{ ...preview, readOnly: false }, { ...preview, sourceId: id(2) },
    { ...preview, records: Array(6).fill({}) }, { ...preview, snapshot: { sourceId: id(2), sourceRevision: 1 } }]) {
    api.post.mockResolvedValueOnce(payload);
    await click('preview');
    expect(find('preview-result')).toBeNull();
    expect(root.textContent).toContain(messages.en['integration.invalid']);
  }
  api.get.mockResolvedValueOnce({ ...quality, runId: id(9) });
  await click('show-quality');
  expect(find('quality')).toBeNull();
  expect(root.textContent).toContain(messages.en['integration.invalid']);
});

it('checks history once after an unknown run and never submits a second key for it', async () => {
  await mount();
  await publish();
  api.get.mockClear();
  api.post.mockClear();
  api.post.mockRejectedValueOnce({ code: 'TIMEOUT', message: 'private detail' });
  find('run')!.querySelector('button')!.click();
  find('run')!.dispatchEvent(new CustomEvent('press'));
  await settle();
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.get.mock.calls.map(([path]) => path)).toEqual([SOURCES, RUNS]);
  expect(root.textContent).toContain(messages.en['integration.unconfirmed']);
  await click('refresh');
  expect(root.textContent).toContain(messages.en['integration.suspended']);
  await click('run');
  expect(api.post).toHaveBeenCalledTimes(1);
});

it('preserves an explicit UNKNOWN run, never treating it as success', async () => {
  await mount();
  await publish();
  runs = [{ ...run, status: 'UNKNOWN' }];
  api.post.mockResolvedValueOnce(runs[0]);
  await click('run');
  expect(find('run-row')?.textContent).toContain('UNKNOWN');
  expect(find('run')!.querySelector('button')!.disabled).toBe(true);
  expect(root.textContent).not.toContain('SUCCEEDED');
});

it('rejects malformed identifiers in a list before constructing a request path', async () => {
  sources = [{ ...source, sourceId: '../bad' }];
  runs = [{ ...run, runId: 'bad/path' }];
  await mount();
  expect(root.textContent).toContain(messages.en['integration.invalid']);
  expect(find('source-row')).toBeNull();
  expect(find('run-row')).toBeNull();
  expect(api.post).not.toHaveBeenCalled();
});

it('discards a late write after cancellation, detaches handlers and refuses an obsolete host', async () => {
  let resolve!: (value: unknown) => void;
  const dispose = await mount();
  await publish();
  api.post.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  api.get.mockClear();
  const old = find('run')!;
  old.querySelector('button')!.click();
  controller.abort();
  resolve(run);
  await settle();
  old.dispatchEvent(new CustomEvent('press'));
  dispose();
  expect(root.childNodes.length).toBe(0);
  expect(api.post).toHaveBeenCalledTimes(2);
  expect(api.get).not.toHaveBeenCalled();
  expect(() => register(host)).toThrow('INVALID_HOST');
});

it('refreshes degraded connection state on connector rejection without exposing server messages', async () => {
  await mount();
  await click('select-source');
  sources = [{ ...source, status: 'DEGRADED' }];
  api.post.mockRejectedValueOnce({ code: 'SOURCE_SSRF_BLOCKED', status: 422, message: 'private address' });
  await click('test');
  expect(find('source-row')?.textContent).toContain('DEGRADED');
  expect(root.textContent).toContain(messages.en['integration.blocked']);
  expect(root.textContent).not.toContain('private address');
  expect(api.post).toHaveBeenCalledTimes(1);
});
