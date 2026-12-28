import { afterEach, expect, it, vi } from 'vitest';
import { extensionGateway } from './extension-gateway';

function setup(reviewing?: () => Promise<void> | undefined) {
  const owner = new AbortController();
  const current = vi.fn(() => true);
  const unauthorized = vi.fn();
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ value: 1 }));
  vi.stubGlobal('fetch', fetcher);
  const client = extensionGateway({ pluginId: 'org.example', owner: owner.signal, current, reviewing, unauthorized, csrf: () => 'local-test' });
  return { client, owner, current, unauthorized, fetcher };
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('binds same-origin plugin paths, credentials and one key to every POST', async () => {
  const { client, fetcher } = setup();
  expect(Object.isFrozen(client)).toBe(true);
  expect(Object.keys(client)).toEqual(['get', 'post']);
  await expect(client.get('/api/data?limit=1')).resolves.toEqual({ value: 1 });
  await client.post('/data', { a: 1 });
  await client.post('/data', { a: 2 });
  const [[path, first], [, second], [, third]] = fetcher.mock.calls;
  expect(path).toBe('/api/v1/gateway/org.example/api/data?limit=1');
  expect(first).toMatchObject({ mode: 'same-origin', redirect: 'error', cache: 'no-store' });
  expect(new Headers(first.headers).has('x-csrf-token')).toBe(false);
  const sent = new Headers(second.headers);
  expect(sent.get('x-csrf-token')).toBe('local-test');
  expect(sent.get('idempotency-key')).not.toEqual(new Headers(third.headers).get('idempotency-key'));
});

it('rejects all navigation aliases, broken encodings and invalid headers before sending', async () => {
  const { client, fetcher } = setup();
  for (const path of ['api/x', '//example.invalid', '/./x', '/../x', '/a/%2E%2e', '/%252f', '/%2f', '/x%5c', '/%', '/a#x', '/x\n']) {
    await expect(client.get(path)).rejects.toMatchObject({ code: 'INVALID_PATH' });
  }
  await expect(client.post('/data', {}, 'a\nb')).rejects.toMatchObject({ code: 'INVALID_KEY' });
  expect(fetcher).not.toHaveBeenCalled();
});

it('drops late replies and denies new requests after grant change or disposal', async () => {
  const { client, fetcher, owner, current } = setup();
  const request = client.get('/data');
  current.mockReturnValue(false);
  await expect(request).rejects.toMatchObject({ code: 'CANCELLED' });
  current.mockReturnValue(true);
  owner.abort();
  await expect(client.post('/data', {})).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('distinguishes timeout, offline and a denied response without leaking the upstream message or retrying', async () => {
  vi.useFakeTimers();
  const { client, fetcher, unauthorized } = setup();
  fetcher.mockImplementationOnce((_, init) => new Promise((_, reject) => init.signal!.addEventListener('abort', reject)));
  const timeout = expect(client.post('/data', {})).rejects.toMatchObject({ code: 'TIMEOUT' });
  await vi.advanceTimersByTimeAsync(15_000);
  await timeout;
  fetcher.mockRejectedValueOnce(new Error('private'));
  await expect(client.get('/data')).rejects.toMatchObject({ code: 'OFFLINE', message: 'OFFLINE' });
  fetcher.mockResolvedValueOnce(Response.json({ code: 'UNAUTHORIZED', message: 'private' }, { status: 401 }));
  await expect(client.get('/data')).rejects.toMatchObject({ status: 401, message: 'UNAUTHORIZED' });
  expect(unauthorized).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('shares the review verdict with reads without sending or replaying mutations', async () => {
  let release!: () => void;
  let held: Promise<void> | undefined = new Promise(resolve => { release = resolve; });
  const { client, current, fetcher } = setup(() => held);
  current.mockReturnValue(false);
  const read = client.get('/read');
  await expect(client.post('/write', {})).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(fetcher).not.toHaveBeenCalled();
  current.mockReturnValue(true);
  held = undefined;
  release();
  await expect(read).resolves.toEqual({ value: 1 });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('waits for the same principal on delivery, and ignores a removed principal', async () => {
  let release!: () => void;
  let held: Promise<void> | undefined;
  const { client, owner, fetcher } = setup(() => held);
  const result = client.get('/read');
  held = new Promise(resolve => { release = resolve; });
  const rejected = expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
  await new Promise(resolve => setTimeout(resolve, 10));
  owner.abort();
  await rejected;
  release();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('bounds pending verification by the existing timeout before sending', async () => {
  vi.useFakeTimers();
  const { client, fetcher } = setup(() => new Promise(() => {}));
  const timeout = expect(client.get('/read')).rejects.toMatchObject({ code: 'TIMEOUT' });
  await vi.advanceTimersByTimeAsync(15_000);
  await timeout;
  expect(fetcher).not.toHaveBeenCalled();
});
