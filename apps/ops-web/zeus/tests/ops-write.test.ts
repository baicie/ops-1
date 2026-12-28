import { afterEach, expect, it, vi } from 'vitest';
import { writeOps } from '../src/resources/ops-write';
import { createSessionController, type SessionBody } from '../src/session/session';
import { ADMIN, authorizedBody, deniedBody, fakeHttp } from './support';

const create = '/api/v1/incidents';
const start = create + '/abc/investigations';
const collect = '/api/v1/gateway/opsweave.zabbix-source/api/zabbix-source/sources/abc/collect';
const options = { method: 'POST', body: '{}', headers: { 'Idempotency-Key': 'key' } };
const begin = { ...options, body: JSON.stringify({ idempotencyKey: 'key', deadlineSeconds: 20 }) };
const owner = () => new AbortController().signal;
const fetcher = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
async function setup(body: SessionBody = authorizedBody()) {
  const { me, http } = fakeHttp();
  me.mockResolvedValue(body);
  const session = createSessionController({ http });
  await session.bootstrap();
  vi.stubGlobal('fetch', fetcher);
  return { session, me };
}

afterEach(() => {
  fetcher.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('requires authority, role, CSRF and an active owner', async () => {
  for (const body of [deniedBody(), authorizedBody({ csrfToken: '' }),
    authorizedBody({ user: { ...ADMIN, role: 'viewer' } })]) {
    const { session } = await setup(body);
    expect((await writeOps(session, create, owner(), options)).kind).toBe('not-sent');
    session.dispose();
  }
  const { session } = await setup();
  expect((await writeOps(session, create, AbortSignal.abort(), options)).kind).toBe('not-sent');
  expect(fetcher).not.toHaveBeenCalled();
});

it('rejects unrelated routes, missing and contradictory keys and excessive budgets', async () => {
  const { session } = await setup();
  for (const path of [create + '?', create + '/%2f/owner', 'https://example.invalid' + create,
    '/api/v1/users', collect, start, start + '/./cancel']) {
    expect((await writeOps(session, path, owner(), options)).kind).toBe('not-sent');
  }
  expect((await writeOps(session, start, owner(), { ...begin, headers: { 'idempotency-key': 'wrong' } })).kind).toBe('not-sent');
  expect((await writeOps(session, start, owner(), begin, 25_001)).kind).toBe('not-sent');
  expect((await writeOps(session, create, owner(), options, 15_001)).kind).toBe('not-sent');
  expect((await writeOps(session, create, owner(), { ...options, headers: {} })).kind).toBe('not-sent');
  expect(fetcher).not.toHaveBeenCalled();
});

it('preserves the original routes, current CSRF, request keys and single-flight scope', async () => {
  const { session } = await setup();
  fetcher.mockImplementation(async () => new Response('{}'));
  const one = writeOps(session, start, owner(), begin, 25_000);
  expect((await writeOps(session, start, owner(), begin)).kind).toBe('not-sent');
  expect((await one).kind).toBe('value');
  await writeOps(session, start + '/run-1/cancel', owner(), { method: 'POST', body: '{}' });
  await writeOps(session, collect, owner(), { method: 'POST', body: '{}' });
  expect(fetcher.mock.calls.map(row => row[0])).toEqual([start, start + '/run-1/cancel', collect]);
  const headers = fetcher.mock.calls.map(([, init]) => new Headers(init.headers));
  expect(headers[0].get('x-csrf-token')).toBe(authorizedBody().csrfToken);
  expect(headers[0].get('idempotency-key')).toBe('key');
  expect(headers[1].get('idempotency-key')).toBeTruthy();
  expect(headers[1].get('idempotency-key')).not.toBe('key');
  expect(headers[2].has('idempotency-key')).toBe(false);
});

it('prevents a late result after a role change even if the transport ignores abort', async () => {
  const { session, me } = await setup();
  let finish!: (value: Response) => void;
  fetcher.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const result = writeOps(session, create, owner(), options);
  me.mockResolvedValue(authorizedBody({ user: { ...ADMIN, role: 'viewer' } }));
  await session.reverify(true);
  expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(true);
  finish(new Response('{}', { status: 401 }));
  expect((await result).kind).toBe('cancelled');
  expect(session.state().phase).toBe('authenticated');
  expect(session.writeScope()).toBeNull();
});

it('reports timeout, offline and revision conflict without a replay, handles a current 401', async () => {
  const { session } = await setup();
  vi.useFakeTimers();
  fetcher.mockImplementationOnce((_path, init) => new Promise((_resolve, reject) =>
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason))));
  const result = writeOps(session, create, owner(), options);
  await vi.advanceTimersByTimeAsync(15_000);
  expect((await result).kind).toBe('timeout');
  fetcher.mockRejectedValueOnce(new TypeError());
  expect((await writeOps(session, create, owner(), options)).kind).toBe('offline');
  for (const status of [409, 401]) {
    fetcher.mockResolvedValueOnce(new Response('{}', { status }));
    expect(await writeOps(session, create, owner(), options)).toMatchObject({ kind: 'http', status });
  }
  expect(session.state().phase).toBe('anonymous');
  expect(fetcher).toHaveBeenCalledTimes(4);
});
