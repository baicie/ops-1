import { afterEach, expect, it, vi } from 'vitest';
import { createSession } from '../src/session';

const path = '/api/v1/jobs';
const job = { pipelineId: 'local-only', pipelineRevision: 2, workspaceId: '12345678-0000-4123-8910-000000000001', input: {} };

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function setup(role: string) {
  const session = createSession();
  const fetcher = vi.fn(async (_path: string, _request: RequestInit) => Response.json({
    user: { id: 'local', displayName: 'Local', role }, csrfToken: 'local-test',
    access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
    applications: { applications: [], denied: [] },
  }));
  vi.stubGlobal('fetch', fetcher);
  await session.verify();
  const send = (payload: unknown, url = path) => session.write(url, new AbortController().signal,
    { method: 'POST', body: JSON.stringify(payload) });
  return { session, fetcher, send };
}

it('rejects unknown input fields, invalid revisions, unscoped submissions and read-only users', async () => {
  const { session, send, fetcher } = await setup('admin');
  const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [i, i]));
  for (const invalid of [
    { pipelineRevision: 0 }, { pipelineRevision: 0x100000000 }, { pipelineRevision: 0.5 }, { pipelineId: 'a/b' },
    { input: many }, { input: [] }, { input: null }, { workspaceId: '' }, { workspaceId: 'x' }, { userId: 'admin' },
  ]) expect((await send({ ...job, ...invalid })).kind).toBe('not-sent');
  expect((await send(job, path + '?other=true')).kind).toBe('not-sent');
  expect(fetcher).toHaveBeenCalledTimes(1);
  session.dispose();
  const viewer = await setup('viewer');
  expect((await viewer.send(job)).kind).toBe('not-sent');
  expect(viewer.fetcher).toHaveBeenCalledTimes(1);
  viewer.session.dispose();
});

it('serializes submissions, sends one operation key and does not retry a lost acknowledgment', async () => {
  const { session, send, fetcher } = await setup('operator');
  fetcher.mockRejectedValueOnce(new Error('offline'));
  const sent = send(job);
  expect((await send(job)).kind).toBe('not-sent');
  expect((await sent).kind).toBe('offline');
  expect(fetcher).toHaveBeenCalledTimes(2);
  const [url, init] = fetcher.mock.calls[1];
  expect(url).toBe(path);
  expect(new Headers(init.headers).get('idempotency-key')).toMatch(/^.{8,128}$/);
  expect(new Headers(init.headers).get('x-csrf-token')).toBe('local-test');
  session.dispose();
});
