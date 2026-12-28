import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ReadQueueFullError,
  createReadPort,
  createRequestLimiter,
  scopeKey,
} from '../src/resources/read-port';
import type { ReadOutcome, ReadState, RequestScope } from '../src/resources/read-port';

const scope: RequestScope = { sessionEpoch: 1, grantEpoch: 1, resource: 'test.fleet', entityId: 'node-a' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function trackedRead<T>() {
  const pending: Array<{ resolve: (outcome: ReadOutcome<T>) => void; signal: AbortSignal }> = [];
  const read = vi.fn((signal: AbortSignal) => new Promise<ReadOutcome<T>>((resolve) => {
    pending.push({ resolve, signal });
  }));
  return { read, pending };
}

describe('read port (host contract H1)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T10:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts idle, notifies subscribers, and unsubscribes idempotently', async () => {
    const { read, pending } = trackedRead<{ n: number }>();
    const port = createReadPort<{ n: number }>({ scope, read, now: () => Date.now() });
    expect(port.current()).toEqual({ phase: 'idle' });

    const seen: ReadState<{ n: number }>[] = [];
    const unsubscribe = port.subscribe((state) => seen.push(state));
    const refresh = port.refresh();
    expect(port.current()).toEqual({ phase: 'loading' });

    pending[0].resolve({ kind: 'value', value: { n: 3 } });
    await refresh;
    expect(port.current()).toEqual({
      phase: 'ready',
      value: { n: 3 },
      receivedAt: '2026-12-17T10:00:00.000Z',
      refreshing: false,
    });
    expect(seen.map((state) => state.phase)).toEqual(['loading', 'ready']);
    unsubscribe();
    unsubscribe();
    port.dispose();
  });

  it('merges a refresh already in flight for the same key', async () => {
    const { read, pending } = trackedRead<string>();
    const port = createReadPort<string>({ scope, read });
    const first = port.refresh();
    const second = port.refresh();
    expect(read).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    pending[0].resolve({ kind: 'value', value: 'ok' });
    await Promise.all([first, second]);
    expect(port.current().phase).toBe('ready');
    port.dispose();
  });

  it('is one-shot without a timer: a first read happens with zero timer cycles and no retry', async () => {
    const { read, pending } = trackedRead<string>();
    const port = createReadPort<string>({ scope, read });
    const refresh = port.refresh();
    pending[0].resolve({ kind: 'value', value: 'once' });
    await refresh;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(port.current().phase).toBe('ready');
    port.dispose();
  });

  it('polls every 5s and keeps one in-flight request per key', async () => {
    const { read, pending } = trackedRead<number>();
    const port = createReadPort<number>({ scope, read, intervalMs: 5_000 });
    const first = port.refresh();
    pending[0].resolve({ kind: 'value', value: 1 });
    await first;

    await vi.advanceTimersByTimeAsync(4_999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    // while the second request is still in flight, no further poll is scheduled and refresh merges
    expect(port.current()).toEqual({ phase: 'ready', value: 1, receivedAt: '2026-12-17T10:00:00.000Z', refreshing: true });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(read).toHaveBeenCalledTimes(2);
    const merged = port.refresh();
    expect(read).toHaveBeenCalledTimes(2);
    pending[1].resolve({ kind: 'value', value: 2 });
    await merged;
    await vi.advanceTimersByTimeAsync(0);
    expect(port.current()).toMatchObject({ phase: 'ready', value: 2, refreshing: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(3);
    port.dispose();
  });

  it('dispose is terminal: no further notify, no write from an in-flight response, refresh is a no-op', async () => {
    const { read, pending } = trackedRead<string>();
    const port = createReadPort<string>({ scope, read });
    const seen: string[] = [];
    port.subscribe((state) => seen.push(state.phase));
    const refresh = port.refresh();
    port.dispose();
    expect(port.current()).toEqual({ phase: 'disposed' });
    pending[0].resolve({ kind: 'value', value: 'late' });
    await refresh;
    expect(port.current()).toEqual({ phase: 'disposed' });
    expect(seen).toEqual(['loading', 'disposed']);
    await port.refresh();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('A->B->A: a disposed old-A port never writes into the fresh A port, and old finally does not clear its loading', async () => {
    const oldRead = trackedRead<string>();
    const oldPort = createReadPort<string>({
      scope: { ...scope, entityId: 'node-a' },
      read: oldRead.read,
    });
    const oldRefresh = oldPort.refresh();
    oldPort.dispose();

    // back to A: a brand-new instance (new seq) is loading
    const newRead = trackedRead<string>();
    const newPort = createReadPort<string>({
      scope: { ...scope, entityId: 'node-a' },
      read: newRead.read,
    });
    const newRefresh = newPort.refresh();
    expect(newPort.current()).toEqual({ phase: 'loading' });

    // the old A response and its finally settle now
    oldRead.pending[0].resolve({ kind: 'value', value: 'stale-a' });
    await oldRefresh;
    expect(newPort.current()).toEqual({ phase: 'loading' });

    newRead.pending[0].resolve({ kind: 'value', value: 'fresh' });
    await newRefresh;
    expect(newPort.current()).toMatchObject({ phase: 'ready', value: 'fresh' });
  });

  it('drops a result whose authority check says the scope moved on', async () => {
    let current = true;
    const { read, pending } = trackedRead<string>();
    const port = createReadPort<string>({ scope, read, isCurrent: () => current });
    const refresh = port.refresh();
    current = false;
    pending[0].resolve({ kind: 'value', value: 'late' });
    await refresh;
    expect(port.current()).toEqual({ phase: 'loading' });
  });

  it('times out at the 5s read budget (and at a 10s text/script budget)', async () => {
    const read = vi.fn((signal: AbortSignal) => new Promise<ReadOutcome<string>>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('The read was cancelled.', 'AbortError')));
    }));
    const port = createReadPort<string>({ scope, read, timeoutMs: 5_000 });
    const refresh = port.refresh();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(port.current()).toEqual({ phase: 'loading' });
    await vi.advanceTimersByTimeAsync(1);
    await refresh;
    expect(port.current()).toEqual({ phase: 'error', error: { kind: 'timeout' } });

    const slowRead = vi.fn((signal: AbortSignal) => new Promise<ReadOutcome<string>>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('The read was cancelled.', 'AbortError')));
    }));
    const slow = createReadPort<string>({ scope, read: slowRead, timeoutMs: 10_000 });
    const slowRefresh = slow.refresh();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(slow.current()).toEqual({ phase: 'loading' });
    await vi.advanceTimersByTimeAsync(5_000);
    await slowRefresh;
    expect(slow.current()).toEqual({ phase: 'error', error: { kind: 'timeout' } });
  });

  it('backs off 2x/4x/8x, caps at 60s, and resets on success', async () => {
    let mode: 'fail' | 'ok' = 'fail';
    const read = vi.fn(async (): Promise<ReadOutcome<string>> => (
      mode === 'fail' ? { kind: 'offline' } : { kind: 'value', value: 'back' }
    ));
    const port = createReadPort<string>({ scope, read, intervalMs: 5_000 });

    await port.refresh();
    expect(port.current()).toEqual({ phase: 'error', error: { kind: 'offline' } });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); // 2x = 10s
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1); // 4x = 20s
    expect(read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(39_999);
    expect(read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1); // 8x = 40s
    expect(read).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(40_000); // still 8x (the 60s cap is above 40s)
    expect(read).toHaveBeenCalledTimes(5);

    mode = 'ok';
    await vi.advanceTimersByTimeAsync(40_000);
    expect(read).toHaveBeenCalledTimes(6);
    expect(port.current()).toMatchObject({ phase: 'ready', value: 'back' });
    await vi.advanceTimersByTimeAsync(5_000); // reset to the normal interval
    expect(read).toHaveBeenCalledTimes(7);
    port.dispose();
  });

  it('caps the backoff at 60s for a 10s interval and respects a longer 429 Retry-After', async () => {
    let first = true;
    const read = vi.fn(async (): Promise<ReadOutcome<string>> => {
      if (first) {
        first = false;
        return { kind: 'http', status: 429, code: 'RATE_LIMITED', retryAfterMs: 90_000 };
      }
      return { kind: 'offline' };
    });
    const port = createReadPort<string>({ scope, read, intervalMs: 10_000 });
    await port.refresh();
    expect(port.current().phase).toBe('error');
    await vi.advanceTimersByTimeAsync(89_999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); // Retry-After (90s) wins over the 2x backoff (20s)
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(39_999); // next: 2x2 = 4x = 40s
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(59_999); // next: 8x = 80s capped at 60s
    expect(read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(4);
    port.dispose();
  });

  it('turns a previous success into stale with its value and time, and clears stale on the next success', async () => {
    const outcomes: ReadOutcome<string>[] = [{ kind: 'value', value: 'v1' }];
    const read = vi.fn(async () => outcomes.shift() as ReadOutcome<string>);
    const port = createReadPort<string>({ scope, read, intervalMs: 5_000, now: () => Date.now() });
    await port.refresh();
    expect(port.current()).toMatchObject({ phase: 'ready', value: 'v1', receivedAt: '2026-12-17T10:00:00.000Z' });

    outcomes.push({ kind: 'http', status: 503, code: 'UNAVAILABLE' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(port.current()).toEqual({
      phase: 'stale',
      value: 'v1',
      receivedAt: '2026-12-17T10:00:00.000Z',
      error: { kind: 'http', status: 503, code: 'UNAVAILABLE' },
    });

    outcomes.push({ kind: 'value', value: 'v2' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(port.current()).toMatchObject({ phase: 'ready', value: 'v2', refreshing: false });
    port.dispose();
  });

  it('maps 401/403/404 to denied/missing and calls the owner without scheduling a retry', async () => {
    const onUnauthorized = vi.fn();
    const onDenied = vi.fn();
    const onMissing = vi.fn();
    const read401 = vi.fn(async (): Promise<ReadOutcome<string>> => ({ kind: 'http', status: 401, code: 'UNAUTHORIZED' }));
    const unauthorizedPort = createReadPort<string>({ scope, read: read401, intervalMs: 5_000, onUnauthorized });
    await unauthorizedPort.refresh();
    expect(unauthorizedPort.current()).toEqual({ phase: 'denied', error: { kind: 'http', status: 401, code: 'UNAUTHORIZED' } });
    expect(onUnauthorized).toHaveBeenCalledWith(scope);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(read401).toHaveBeenCalledTimes(1);
    unauthorizedPort.dispose();

    const read403 = vi.fn(async (): Promise<ReadOutcome<string>> => ({ kind: 'http', status: 403, code: 'FORBIDDEN' }));
    const deniedPort = createReadPort<string>({ scope, read: read403, intervalMs: 5_000, onDenied });
    await deniedPort.refresh();
    expect(deniedPort.current().phase).toBe('denied');
    expect(onDenied).toHaveBeenCalledWith(scope, 403);
    deniedPort.dispose();

    const read404 = vi.fn(async (): Promise<ReadOutcome<string>> => ({ kind: 'http', status: 404, code: 'NOT_FOUND' }));
    const missingPort = createReadPort<string>({ scope, read: read404, intervalMs: 5_000, onMissing });
    await missingPort.refresh();
    expect(missingPort.current()).toEqual({ phase: 'missing', error: { kind: 'http', status: 404, code: 'NOT_FOUND' } });
    expect(onMissing).toHaveBeenCalledWith(scope, 404);
    missingPort.dispose();
  });

  it('pauses while hidden (timers stopped, in-flight aborted) and resumes with an immediate read', async () => {
    const { read, pending } = trackedRead<string>();
    const port = createReadPort<string>({ scope, read, intervalMs: 5_000 });
    const first = port.refresh();
    pending[0].resolve({ kind: 'value', value: 'v1' });
    await first;

    port.pause();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(1);
    await port.refresh(); // hidden refresh is a no-op
    expect(read).toHaveBeenCalledTimes(1);
    expect(pending[0].signal.aborted).toBe(false);

    port.resume();
    expect(read).toHaveBeenCalledTimes(2);
    expect(port.current()).toMatchObject({ phase: 'ready', value: 'v1', refreshing: true });
    pending[1].signal.addEventListener('abort', () => undefined);
    port.dispose();
  });

  it('reports empty only for a confirmed empty value', async () => {
    const read = vi.fn(async (): Promise<ReadOutcome<string[]>> => ({ kind: 'value', value: [] }));
    const port = createReadPort<string[]>({ scope, read, isEmpty: (value) => value.length === 0 });
    await port.refresh();
    expect(port.current()).toEqual({ phase: 'empty' });
    port.dispose();
  });
});

describe('request limiter (H3: 4 active, 8 waiting merged keys)', () => {
  it('runs 4, queues 8, rejects the 13th with a try-later error, and clear() cancels the queue', async () => {
    const limiter = createRequestLimiter();
    const tasks: Array<{ resolve: () => void }> = [];
    const runs = Array.from({ length: 12 }, (_, index) => limiter.run(`key-${index}`, undefined, () => new Promise<void>((resolve) => {
      tasks.push({ resolve });
    })));
    expect(limiter.active).toBe(4);
    expect(limiter.waiting).toBe(8);
    await expect(limiter.run('key-13', undefined, async () => undefined)).rejects.toBeInstanceOf(ReadQueueFullError);

    limiter.clear();
    expect(limiter.waiting).toBe(0);
    const settled = await Promise.allSettled(runs.slice(4));
    expect(settled.every((entry) => entry.status === 'rejected')).toBe(true);

    tasks[0].resolve();
    await flushMicrotasks();
    expect(limiter.active).toBe(3);
    tasks.slice(1, 4).forEach((task) => task.resolve());
    await flushMicrotasks();
    expect(limiter.active).toBe(0);
  });

  it('removes an aborted waiting key and rejects it with AbortError', async () => {
    const limiter = createRequestLimiter();
    const release: Array<() => void> = [];
    for (let index = 0; index < 4; index += 1) {
      void limiter.run(`active-${index}`, undefined, () => new Promise<void>((resolve) => { release.push(resolve); }));
    }
    const abort = new AbortController();
    const waiting = limiter.run('waiting', abort.signal, async () => undefined);
    expect(limiter.waiting).toBe(1);
    abort.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(limiter.waiting).toBe(0);
    release.forEach((resolve) => resolve());
    await flushMicrotasks();
  });

  it('maps a full queue to a TRY_LATER failure from the port', async () => {
    const limiter = createRequestLimiter();
    const release: Array<() => void> = [];
    const held = Array.from({ length: 12 }, (_, index) => limiter.run(`held-${index}`, undefined, () => new Promise<void>((resolve) => { release.push(resolve); })));
    const port = createReadPort<string>({
      scope,
      limiter,
      read: async () => ({ kind: 'value', value: 'never' }),
    });
    await port.refresh();
    expect(port.current()).toEqual({ phase: 'error', error: { kind: 'http', status: 503, code: 'TRY_LATER' } });
    limiter.clear();
    release.forEach((resolve) => resolve());
    await Promise.allSettled(held);
    await flushMicrotasks();
    port.dispose();
  });
});

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
}

describe('scope key', () => {
  it('is the full tuple (sessionEpoch, grantEpoch, resource, workspaceId, entityId, variant)', () => {
    expect(scopeKey({ sessionEpoch: 1, grantEpoch: 2, resource: 'r', entityId: 'e', variant: 'v' }))
      .toBe('1|2|r||e|v');
    expect(scopeKey({ sessionEpoch: 1, grantEpoch: 2, resource: 'r', entityId: 'a' }))
      .not.toBe(scopeKey({ sessionEpoch: 1, grantEpoch: 2, resource: 'r', entityId: 'b' }));
  });
});
