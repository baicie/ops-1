import '@zeus-web/button/wc/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { register, type DataHost } from '../src/remoteEntry';
import { messages } from '../src/messages';
import { DATASETS, PLUGIN, starter } from '../src/model';
import entrySource from '../src/remoteEntry.tsx?raw';
import controller from '../src/session.ts?raw';
import detailSource from '../src/detail.tsx?raw';
import controlSource from '../src/controls.tsx?raw';
import rulesSource from '../src/quality.tsx?raw';
import lineageSource from '../src/lineage.tsx?raw';

const id = (n: number) => '8b10b027-415c-4897-839f-' + String(n).padStart(12, '0');
const now = '2026-12-26T00:00:00Z';
const row = { datasetId: id(1), name: 'First', ownerPluginId: PLUGIN, schemaRevision: 1, updatedAt: now };
const other = { ...row, datasetId: id(2), name: 'Second' };
const schema = { fields: starter, schemaRevision: 1, digest: 'sha256:' + '1'.repeat(64), status: 'PUBLISHED' };
const draft = { ...schema, schemaRevision: 2, digest: 'sha256:' + '2'.repeat(64), status: 'DRAFT' };
const rule = { datasetId: id(1), ruleId: id(3), version: 1, enabled: true, ruleType: 'RECORD_COUNT', severity: 'MEDIUM', schemaRevision: 1 };
const run = { datasetId: id(1), runId: id(4), status: 'PENDING', recordsExamined: 0, recordsFailed: 0, schemaRevision: 1,
  startedAt: null, ruleSetDigest: 'sha256:' + '3'.repeat(64), results: [] };
const batch = { lineageId: id(5), dataset: { datasetId: id(1), schemaRevision: 1 }, sourceIdentity: null, sourceBatchKey: 'first-batch',
  pipeline: null, job: null, accepted: 1, rejected: 0, metadataStatus: 'UNKNOWN', occurredAt: now };
const path = DATASETS + '/' + row.datasetId;
const lineage = path + '/lineage?limit=50';
const jobs = path + '/quality-runs';
const poll = jobs + '/' + run.runId;
const get = vi.fn<DataHost['api']['get']>();
const post = vi.fn<DataHost['api']['post']>();
const base = async (url: string): Promise<unknown> => {
  if (url === DATASETS) return { items: [row, other] };
  if (url.endsWith('/schemas')) return [schema];
  if (url.endsWith('/records?limit=100')) return { items: [{ recordId: id(7), field: 'sample' }] };
  if (url === lineage) return { items: [batch], nextCursor: 'opaque+/=' };
  if (url === lineage + '&cursor=opaque%2B%2F%3D') return { items: [batch, { ...batch, lineageId: id(6), sourceBatchKey: 'second-batch' }] };
  if (url.endsWith('/lineage/' + batch.lineageId)) return batch;
  if (url.endsWith('/schemas/2/diff?against=1')) return { fromRevision: 1, toRevision: 2, compatible: true, changes: [] };
  if (url === poll) return { ...run, status: 'FAILED', recordsExamined: 1, recordsFailed: 1,
    results: [{ ruleId: id(3), ruleVersion: 1, status: 'FAILED', summary: { count: 1 } }] };
  return { items: [] };
};
let host: DataHost;
let owner: AbortController;
let root: HTMLElement;
const find = (query: string) => root.querySelector<HTMLElement>(query);
const by = (test: string) => find('[data-testid="' + test + '"]');
const settle = async () => { await vi.advanceTimersByTimeAsync(0); };
function mount() { return register(host).components['catalog-page'](root); }
async function open(n = 1) {
  await settle();
  find('[data-dataset-id="' + id(n) + '"] button')!.click();
  await settle();
}
async function click(test: string) {
  const wc = by(test) as HTMLElementTagNameMap['zw-button'];
  expect(wc, test).toBeTruthy();
  const ready = wc.componentOnReady();
  await vi.advanceTimersByTimeAsync(30);
  await ready;
  wc.querySelector('button')!.click();
  await settle();
}
async function enter(test: string, text: string) {
  const el = by(test) as HTMLInputElement;
  el.value = text;
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  await settle();
}
beforeEach(() => {
  vi.useFakeTimers();
  owner = new AbortController();
  root = document.createElement('div');
  document.body.appendChild(root);
  get.mockReset().mockImplementation(base);
  post.mockReset();
  host = { pluginId: PLUGIN, renderer: 'zeus-v1', locale: 'en', signal: owner.signal,
    activationRevision: 3, version: '1.0.0', api: { get, post } };
});
afterEach(() => {
  owner.abort();
  root.remove();
  vi.useRealTimers();
});

it('registers one declared page and navigation without requesting data or changing host styles', async () => {
  const registry = Reflect.get(window, '__OPSWEAVE_REMOTES__');
  expect(registry[PLUGIN].register).toBe(register);
  const ext = register({ ...host, locale: 'zh-CN' });
  expect(ext.navigation['data-catalog-nav']).toEqual({ label: messages['zh-CN']['catalog.title'], order: 30 });
  expect(() => register({ ...host, pluginId: 'other' })).toThrow('INVALID_HOST');
  expect(() => register({ ...host, renderer: 'old' as 'zeus-v1' })).toThrow('INVALID_HOST');
  expect(get).not.toHaveBeenCalled();
  const before = document.head.innerHTML;
  const stop = ext.components['catalog-page'](root);
  await settle();
  expect(find('h1')?.textContent).toBe(messages['zh-CN']['catalog.title']);
  expect(document.head.innerHTML).toBe(before);
  expect(() => ext.components['catalog-page'](root)).toThrow('INVALID_MOUNT');
  stop();
  stop();
  expect(root.childNodes.length).toBe(0);
});

it('creates the first revision, reviews the diff and publishes only the confirmed draft', async () => {
  let created = false;
  let published = false;
  get.mockImplementation(async url => {
    if (url === DATASETS) return { items: created ? [{ ...row, schemaRevision: published ? 2 : 1 }] : [] };
    if (published && url === path + '/schemas') return [{ ...draft, status: 'PUBLISHED' }, schema];
    return base(url);
  });
  post.mockImplementation(async url => {
    if (url === DATASETS) { created = true; return row; }
    if (url === path + '/schemas/drafts') return draft;
    if (url === path + '/schemas/2/publish') { published = true; return { ...draft, status: 'PUBLISHED' }; }
  });
  mount();
  await settle();
  expect(by('catalog-empty')).toBeTruthy();
  await enter('catalog-dataset-name', row.name);
  await click('catalog-create-dataset');
  expect(post.mock.calls[0][1]).toEqual({ name: row.name, fields: starter,
    retentionPolicy: { mode: 'RETAIN', maxRecords: 10000, maxBytes: 16777216 } });
  expect(by('catalog-dataset-id')?.textContent).toContain(id(1));
  expect(by('catalog-draft-fields')?.dataset.draftState).toBe('ready');
  expect(JSON.parse((by('catalog-draft-fields') as HTMLTextAreaElement).value)).toEqual(starter);
  await click('catalog-create-draft');
  expect(post.mock.calls[1][1]).toEqual({ baseRevision: 1, fields: starter });
  expect(by('catalog-schema-diff')?.textContent).toContain('"compatible": true');
  await click('catalog-publish-draft');
  expect(post.mock.calls[2][1]).toEqual({});
  expect(new Set(post.mock.calls.map(args => args[2])).size).toBe(3);
  expect(by('catalog-schema-revisions')?.textContent).toContain('"schemaRevision": 2');
  expect(by('catalog-publish-draft')).toBeNull();
});

it('rejects invalid fields and rule config without writing', async () => {
  mount();
  await open();
  await enter('catalog-dataset-name', row.name);
  await enter('catalog-dataset-fields', '[]');
  await click('catalog-create-dataset');
  expect(by('catalog-notice')?.textContent).toContain(messages.en['catalog.invalidFields']);
  await enter('catalog-draft-fields', '{');
  await click('catalog-create-draft');
  await enter('quality-rule-config', '[]');
  await click('quality-create-rule');
  expect(by('catalog-notice')?.textContent).toContain(messages.en['catalog.invalidConfig']);
  expect(post).not.toHaveBeenCalled();
});

it('isolates records, follows opaque lineage cursors and deduplicates pages', async () => {
  mount();
  await open();
  expect(by('catalog-records')).toBeNull();
  await click('catalog-load-records');
  expect(by('catalog-records')?.textContent).toContain('sample');
  await click('catalog-lineage-more');
  expect(root.querySelectorAll('[data-lineage-id]')).toHaveLength(2);
  find('[data-lineage-id] button')!.click();
  await settle();
  expect(by('catalog-lineage-detail')?.textContent).toContain('UNKNOWN');
  await click('catalog-lineage-close');
  expect(by('catalog-lineage-detail')).toBeNull();
  await open(2);
  expect(by('catalog-records')).toBeNull();
  expect(by('catalog-lineage')?.textContent).not.toContain('first-batch');
});

it('rejects stale detail responses after another selection', async () => {
  let late!: (value: unknown) => void;
  get.mockImplementation(url => url === path + '/schemas' ? new Promise(resolve => { late = resolve; }) : base(url));
  mount();
  await open();
  expect(by('catalog-draft-fields')?.dataset.draftState).toBe('loading');
  await open(2);
  late([{ ...schema, digest: 'old-data' }]);
  await settle();
  expect(by('catalog-dataset-id')?.textContent).toContain(id(2));
  expect(by('catalog-schema-revisions')?.textContent).not.toContain('old-data');
});

it('creates a scoped rule, dispatches once, polls and renders terminal results', async () => {
  post.mockResolvedValueOnce(rule).mockResolvedValueOnce(run);
  mount();
  await open();
  await enter('quality-rule-type', 'RECORD_COUNT');
  expect(JSON.parse((by('quality-rule-config') as HTMLTextAreaElement).value)).toEqual({ min: 1, max: 10000 });
  await click('quality-create-rule');
  expect(post.mock.calls[0][1]).toMatchObject({ ruleType: 'RECORD_COUNT', schemaRevision: 1, severity: 'MEDIUM' });
  expect(find('[data-rule-id]')).toBeTruthy();
  await click('quality-start-run');
  await vi.advanceTimersByTimeAsync(1_000);
  expect(post).toHaveBeenCalledTimes(2);
  expect(get.mock.calls.filter(args => args[0] === poll)).toHaveLength(1);
  expect(by('quality-run-detail')?.textContent).toContain('FAILED');
  await click('quality-close');
  expect(by('quality-run-detail')).toBeNull();
});

it.each(['budget', 'switch', 'abort'])('stops serial quality reads on %s', async mode => {
  get.mockImplementation(url => url === poll ? Promise.resolve(run) : base(url));
  post.mockResolvedValueOnce(rule).mockResolvedValueOnce(run);
  mount();
  await open();
  await enter('quality-rule-type', 'RECORD_COUNT');
  await click('quality-create-rule');
  await click('quality-start-run');
  await vi.advanceTimersByTimeAsync(250);
  if (mode === 'abort') owner.abort();
  if (mode === 'switch') await open(2);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(get.mock.calls.filter(args => args[0] === poll)).toHaveLength(mode === 'budget' ? 40 : 1);
  if (mode === 'budget') expect(root.textContent).toContain(messages.en['catalog.pending']);
  if (mode === 'abort') expect(root.childNodes.length).toBe(0);
  expect(post).toHaveBeenCalledTimes(2);
});

it.each(['TIMEOUT', 'OFFLINE', 'CANCELLED'])('recovers from %s without rendering the error body', async code => {
  get.mockRejectedValueOnce({ code, message: 'private-message' });
  mount();
  await settle();
  expect(by('catalog-empty')).toBeNull();
  expect(root.textContent).not.toContain('private-message');
  await click('catalog-list-retry');
  expect(find('[data-dataset-id]')).toBeTruthy();
});

it('clears protected data on access loss and rejects a late response after teardown', async () => {
  let complete!: (value: unknown) => void;
  get.mockImplementation(url => url === path + '/records?limit=100' ? Promise.reject({ status: 403 }) : base(url));
  mount();
  await open();
  await click('catalog-load-records');
  expect(by('catalog-dataset-detail')).toBeNull();
  expect(root.textContent).not.toContain(row.name);
  expect(root.textContent).toContain(messages.en['catalog.denied']);
  get.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const refresh = by('catalog-refresh')!;
  await click('catalog-refresh');
  owner.abort();
  complete({ items: [row] });
  refresh.dispatchEvent(new CustomEvent('press'));
  await settle();
  expect(root.childNodes.length).toBe(0);
  expect(get.mock.calls.filter(args => args[0] === DATASETS)).toHaveLength(2);
});

it('blocks duplicate writes after a timeout and allows read-only verification', async () => {
  post.mockRejectedValueOnce({ code: 'TIMEOUT' });
  mount();
  await settle();
  await enter('catalog-dataset-name', 'Third');
  await click('catalog-create-dataset');
  expect(by('catalog-notice')?.textContent).toContain(messages.en['catalog.uncertain']);
  await click('catalog-create-dataset');
  await click('catalog-refresh');
  expect(get).toHaveBeenCalledTimes(2);
  expect(post).toHaveBeenCalledTimes(1);
});

it('keeps both translation catalogs complete and used', () => {
  const source = [entrySource, controller, detailSource, controlSource, rulesSource, lineageSource].join('\n');
  const used = [...new Set(source.match(/catalog\.[A-Za-z]+/g))].sort();
  for (const catalog of Object.values(messages)) expect(Object.keys(catalog).sort()).toEqual(used);
});

it('keeps a schema conflict recoverable and rejects a mismatched publish receipt', async () => {
  post.mockRejectedValueOnce({ status: 409, message: 'private-conflict' })
    .mockResolvedValueOnce(draft).mockResolvedValueOnce({ ...draft, status: 'PUBLISHED', schemaRevision: 4 });
  mount();
  await open();
  await click('catalog-create-draft');
  expect(by('catalog-notice')?.textContent).toContain(messages.en['catalog.conflict']);
  expect(root.textContent).not.toContain('private-conflict');
  expect(by('catalog-publish-draft')).toBeNull();
  await click('catalog-create-draft');
  await click('catalog-publish-draft');
  expect(by('catalog-notice')?.textContent).toContain(messages.en['catalog.uncertain']);
  await click('catalog-publish-draft');
  expect(post).toHaveBeenCalledTimes(3);
});

it('does not publish an unverified diff or display a run from another dataset', async () => {
  get.mockImplementation(url => {
    if (url.includes('/diff?')) return Promise.resolve({ compatible: true, changes: [], fromRevision: 1, toRevision: 7 });
    if (url === jobs + '?limit=50') return Promise.resolve({ items: [{ ...run, datasetId: other.datasetId }] });
    return base(url);
  });
  post.mockResolvedValueOnce(draft);
  mount();
  await open();
  await click('catalog-create-draft');
  expect(by('catalog-diff-retry')).toBeTruthy();
  expect(by('catalog-publish-draft')).toBeNull();
  expect(by('quality-runs-retry')).toBeTruthy();
  expect(find('[data-run-id]')).toBeNull();
});

it('cancels callbacks and cannot retry a write when revoked in flight', async () => {
  let complete!: (value: unknown) => void;
  post.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  mount();
  await open();
  await click('catalog-create-draft');
  const submit = by('catalog-create-draft')!;
  submit.dispatchEvent(new CustomEvent('press'));
  owner.abort();
  complete(draft);
  submit.dispatchEvent(new CustomEvent('press'));
  await settle();
  expect(root.childNodes.length).toBe(0);
  expect(post).toHaveBeenCalledTimes(1);
  expect(get.mock.calls.some(([url]) => url.includes('/diff?'))).toBe(false);
});
