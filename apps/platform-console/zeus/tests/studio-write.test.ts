import { afterEach, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import type { PipelineDraft } from '@opsweave/platform-client/contracts';
import { studioActions } from '../src/studio/actions';
import source from '../../src/studio/ir/fixtures/pipeline-definition.json';
import { createSession } from '../src/session';
import { studioScope } from '../src/studio/scope';
import { isDraft, isDraftList, isPublication, isValidation, isPreview } from '../src/studio/replies';

const id = source.pipelineId;
const uuid = '67df5b44-bc1e-4cd7-bb8a-80ecb512dd1e';
const root = '/api/v1/pipelines';
const base = root + '/' + id + '/drafts';
const path = base + '/' + uuid;
const definition = { ...source, digest: '', status: 'DRAFT' };
const save = { method: 'PUT', body: JSON.stringify({ definition }), draftVersion: 2 };
const publish = { method: 'POST', body: '{}', draftVersion: 2 };
const create = { method: 'POST', body: '{"baseRevision":1}' };
const post = (data: unknown) => ({ method: 'POST', body: JSON.stringify(data) });
const preview = { definition, sampleInput: [{ n: 1 }], maxRecords: 50 };
const digest = 'sha256:' + 'a'.repeat(64);

afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

it('accepts only the five scoped requests and binds each to one pipeline', () => {
  for (const [url, init] of [[base, create], [path, save], [path + '/publish', publish],
    [root + '/preview', post(preview)], [root + '/validate', post(definition)]] as const) {
    expect(studioScope(url, init)?.key).toBe(root + '/' + id);
    expect(studioScope(url + '?drop=x', init)).toBeNull();
    expect(studioScope(url + '/', init)).toBeNull();
  }
});

it('rejects forged versions, over-budget samples, malformed shapes and cross-pipeline saves', () => {
  for (const draftVersion of [0, -1, 1.2, undefined, Number.MAX_SAFE_INTEGER + 1]) {
    expect(studioScope(path, { ...save, draftVersion })).toBeNull();
    expect(studioScope(path + '/publish', { ...publish, draftVersion })).toBeNull();
  }
  for (const data of [{ maxRecords: 51 }, { sampleInput: [null] }, { sampleInput: { a: '大'.repeat(90_000) } },
    { workspaceId: uuid }, { definition: { ...definition, nodes: Array(65).fill(definition.nodes[0]) } }]) {
    expect(studioScope(root + '/preview', post({ ...preview, ...data }))).toBeNull();
  }
  expect(studioScope(path.replace(id, 'wrong-pipeline'), save)).toBeNull();
  expect(studioScope(path.replace(uuid, '../other'), save)).toBeNull();
  expect(studioScope(path + '/publish', { ...publish, body: '{"force":true}' })).toBeNull();
  expect(studioScope(base, post({ baseRevision: 0 }))).toBeNull();
  expect(studioScope(root + '/validate', post({ ...definition, role: 'admin' }))).toBeNull();
});

it('rejects mismatched draft identity, digest, plan, preview and publish receipts', () => {
  const row = { draftId: uuid, pipelineId: id, baseRevision: definition.revision, version: 1, status: 'DRAFT',
    definition: { ...definition, digest }, definitionDigest: digest, createdBy: uuid, updatedBy: uuid,
    createdAt: source.createdAt, updatedAt: source.createdAt };
  expect(isDraftList([row], id)).toBe(true);
  expect(isDraftList([row, row], id)).toBe(false);
  expect(isDraft(row, id, 'other')).toBe(false);
  expect(isDraft({ ...row, definitionDigest: '' }, id)).toBe(false);
  const receipt = { pipelineId: id, revision: 3, status: 'PUBLISHED', digest, definition: { ...source, revision: 3, digest }, plan: {} };
  expect(isPublication(receipt, id, 2)).toBe(true);
  expect(isPublication(receipt, id, 3)).toBe(false);
  expect(isPublication({ ...receipt, digest: '' }, id, 1)).toBe(false);
  const valid = { valid: true, errors: [], warnings: [], canonicalOrder: ['node'], planDigest: digest, digest };
  expect(isValidation(valid, ['node'])).toBe(true);
  expect(isValidation(valid, ['other'])).toBe(false);
  const result = { previewId: uuid, status: 'COMPLETED', processedRecords: 1, elapsedMs: 1, truncated: false,
    errors: [], nodeOutputs: [{ nodeId: 'node', nodeType: 'source', inputCount: 1, outputCount: 1,
      durationMs: 1, errors: [], sampleRows: [{}] }] };
  expect(isPreview(result, ['node'])).toBe(true);
  expect(isPreview(result, ['other'])).toBe(false);
  result.nodeOutputs[0].sampleRows = Array(11).fill({});
  expect(isPreview(result, ['node'])).toBe(false);
});

it.each(['viewer', 'operator', 'admin'])('enforces %s and owns version, CSRF, key and concurrency', async role => {
  const session = createSession();
  const fetcher = vi.fn(async (_path: string, _request: RequestInit) => Response.json({
    user: { id: uuid, displayName: 'Local', role }, csrfToken: 'local-test',
    access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] }, applications: { applications: [], denied: [] },
  }));
  vi.stubGlobal('fetch', fetcher);
  await session.verify();
  const owner = new AbortController();
  const headers = { 'if-match': '999', 'x-csrf-token': 'fake', 'idempotency-key': 'fake' };
  const first = session.write(path, owner.signal, { ...save, headers });
  expect((await session.write(base, owner.signal, create)).kind).toBe('not-sent');
  expect((await first).kind).toBe(role === 'viewer' ? 'not-sent' : 'value');
  if (role === 'viewer') expect(fetcher).toHaveBeenCalledTimes(1);
  else {
    const h = new Headers(fetcher.mock.calls[1][1].headers);
    expect(h.get('if-match')).toBe('2');
    expect(h.has('idempotency-key')).toBe(false);
    expect(h.get('x-csrf-token')).toBe('local-test');
    fetcher.mockRejectedValueOnce(new Error('offline'));
    const lost = await session.write(path + '/publish', owner.signal, { ...publish, headers });
    expect(lost.kind).toBe('offline');
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(new Headers(fetcher.mock.calls[2][1].headers).get('idempotency-key')).toMatch(/^.{8,128}$/);
  }
  session.dispose();
});

function draftAt(version: number, timeoutSeconds: number): PipelineDraft {
  const value = structuredClone(source);
  value.nodes[0].config.timeoutSeconds = timeoutSeconds;
  return { draftId: uuid, pipelineId: id, baseRevision: value.revision, version, status: 'DRAFT',
    definition: { ...value, status: 'DRAFT', digest }, definitionDigest: digest, createdBy: uuid, updatedBy: uuid,
    createdAt: source.createdAt, updatedAt: source.createdAt };
}

async function editor() {
  const session = createSession();
  const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValueOnce(Response.json({
    user: { id: uuid, displayName: 'Local', role: 'operator' }, csrfToken: 'local-test',
    access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] }, applications: { applications: [], denied: [] },
  }));
  vi.stubGlobal('fetch', fetcher);
  await session.verify();
  const draft = draftAt(1, 15);
  const doc = { draft, source: draft.definition, revision: 1, rows: [draft] };
  let studio!: ReturnType<typeof studioActions>;
  const stop = render(() => {
    studio = studioActions(session, doc, source.nodes[0].nodeId, vi.fn(), vi.fn(), vi.fn());
    return null;
  }, document.createElement('div'));
  studio.h.configure('timeoutSeconds', 16);
  return { studio, fetcher, close: () => { stop(); session.dispose(); } };
}

it('retains both versions during local conflict edits and writes only on explicit latest-version confirmation', async () => {
  const { studio, fetcher, close } = await editor();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  try {
    fetcher.mockResolvedValueOnce(Response.json({}, { status: 409 })).mockResolvedValueOnce(Response.json(draftAt(2, 22)));
    await studio.run('save');
    expect(studio.recovery()).toBe('conflict');
    expect(studio.editable()).toBe(false);
    studio.keepEditing();
    expect(studio.editable()).toBe(true);
    studio.h.configure('timeoutSeconds', 23);
    expect(studio.h.value().nodes[0].config.timeoutSeconds).toBe(23);
    expect(studio.h.base().nodes[0].config.timeoutSeconds).toBe(15);
    expect(studio.latest()?.definition.nodes[0].config.timeoutSeconds).toBe(22);
    expect(studio.draft()?.version).toBe(1);
    expect(studio.publishable()).toBe(false);
    for (const action of ['save', 'validate', 'preview', 'publish'] as const) await studio.run(action);
    await studio.run('save', true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(3); // Session, rejected PUT and read-back.
    expect(studio.editable()).toBe(true);
    confirm.mockReturnValue(true);
    fetcher.mockResolvedValueOnce(Response.json(draftAt(3, 23)));
    await studio.run('save', true);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(new Headers(fetcher.mock.calls[3][1].headers).get('if-match')).toBe('2');
    expect(studio.recovery()).toBeNull();
    expect(studio.draft()?.version).toBe(3);
    expect(studio.h.dirty()).toBe(false);
    expect(studio.publishable()).toBe(false);
  } finally { confirm.mockRestore(); close(); }
});

it.each(['offline', 'published', 'missing', 'denied'])('cannot unlock local editing after %s', async reason => {
  const { studio, fetcher, close } = await editor();
  try {
    if (reason === 'offline') fetcher.mockRejectedValueOnce(new Error('offline'));
    else fetcher.mockResolvedValueOnce(Response.json({}, { status: 409 }));
    if (reason === 'missing') fetcher.mockRejectedValueOnce(new Error('offline'));
    else if (reason === 'denied') fetcher.mockResolvedValueOnce(Response.json({}, { status: 403 }));
    else fetcher.mockResolvedValueOnce(Response.json({ ...draftAt(2, 22), status: reason === 'published' ? 'PUBLISHED' : 'DRAFT' }));
    await studio.run('save');
    studio.keepEditing();
    expect(studio.recovery()).toBe(reason === 'offline' ? 'unconfirmed' : 'conflict');
    expect(studio.editable()).toBe(false);
    expect(studio.publishable()).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally { close(); }
});

it('locks the local edits again on refresh, another conflict and uncertain write outcomes', async () => {
  const { studio, fetcher, close } = await editor();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    fetcher.mockResolvedValueOnce(Response.json({}, { status: 409 })).mockResolvedValueOnce(Response.json(draftAt(2, 20)));
    await studio.run('save');
    studio.keepEditing();
    studio.h.configure('timeoutSeconds', 21);
    fetcher.mockResolvedValueOnce(Response.json(draftAt(2, 20)));
    await studio.verify();
    expect(studio.editable()).toBe(false);
    expect(studio.recovery()).toBe('conflict');
    studio.keepEditing();
    fetcher.mockResolvedValueOnce(Response.json({}, { status: 409 })).mockResolvedValueOnce(Response.json(draftAt(3, 22)));
    await studio.run('save', true);
    expect(studio.editable()).toBe(false);
    expect(studio.recovery()).toBe('conflict');
    expect(studio.latest()?.version).toBe(3);
    expect(studio.h.value().nodes[0].config.timeoutSeconds).toBe(21);
    studio.keepEditing();
    fetcher.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json(draftAt(3, 22)));
    await studio.run('save', true);
    expect(studio.recovery()).toBe('unconfirmed');
    studio.keepEditing();
    expect(studio.editable()).toBe(false);
    expect(studio.publishable()).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(2);
    const writes = fetcher.mock.calls.filter(([, request]) => request?.method === 'PUT');
    expect(writes.map(([, request]) => new Headers(request.headers).get('if-match'))).toEqual(['1', '2', '3']);
  } finally { confirm.mockRestore(); close(); }
});
