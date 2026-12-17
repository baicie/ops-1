// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authGeneration } from '@opsweave/platform-client/auth-generation';
import { ApiError } from '@opsweave/platform-client/api';
import { useObservedPolling } from '@opsweave/ui/async-boundary';

type Read = { node: string; signal: AbortSignal; resolve: (v: string) => void; reject: (e: Error) => void };
let requests: Read[];
let root: Root;
let view: ReturnType<typeof useObservedPolling<string>>;

function Probe({ node, interval }: { node: string; interval: number }) {
  view = useObservedPolling<string>(
    (signal) => new Promise((resolve, reject) => requests.push({ node, signal, resolve, reject })),
    interval, node,
  );
  return null;
}

async function show(node: string, interval = 0) {
  await act(async () => root.render(<Probe node={node} interval={interval} />));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  requests = [];
  root = createRoot(document.createElement('div'));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('loads the next node without a timer and ignores an older response even if the loader ignores cancellation', async () => {
  await show('a');
  await show('b');
  expect(requests.map((r) => r.node)).toEqual(['a', 'b']);
  expect(requests[0].signal.aborted).toBe(true);
  await act(async () => requests[1].resolve('b'));
  const stamp = view.observedAt;
  await act(async () => {
    vi.advanceTimersByTime(500);
    requests[0].resolve('a');
  });
  expect(view.data).toBe('b');
  expect(view.observedAt).toBe(stamp);
  await show('a');
  expect(view.data).toBeNull();
  expect(view.observedAt).toBeNull();
  expect(view.loading).toBe(true);
});

it('skips overlapping ticks, keeps the last good observation on failure and clears it on revocation', async () => {
  await show('a', 1000);
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(requests).toHaveLength(1);
  await act(async () => requests[0].resolve('ready'));
  const stamp = view.observedAt;
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  await act(async () => requests[1].reject(new ApiError(503, 'UNAVAILABLE', 'offline')));
  expect(view.data).toBe('ready');
  expect(view.observedAt).toBe(stamp);
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  await act(async () => requests[2].reject(new ApiError(403, 'FORBIDDEN', 'denied')));
  expect(view.data).toBeNull();
  expect(view.observedAt).toBeNull();
  expect(view.error).toMatchObject({ status: 403 });
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  await act(async () => requests[3].resolve('restored'));
  expect(view.data).toBe('restored');
  expect(view.error).toBeNull();
});

it('cancels a hung read, retries and ignores a late result from a previous session', async () => {
  await show('a');
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(requests[0].signal.aborted).toBe(true);
  expect(view.error?.name).toBe('TimeoutError');
  await act(async () => { void view.reload(); });
  authGeneration.advance();
  await show('a');
  await act(async () => requests[2].resolve('current'));
  await act(async () => requests[1].reject(new ApiError(401, 'UNAUTHENTICATED', 'expired')));
  expect(view.data).toBe('current');
  expect(view.error).toBeNull();
});
