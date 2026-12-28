/**
 * H1 read port: the one read-state machine the candidate pages bind to.
 *
 * `ReadState` / `ReadPort` / `RequestScope` / `ReadFailure` mirror
 * contracts/ops-web-host-v1.md H1. Every asynchronous branch validates the
 * scope ticket, the port instance and the monotonic request sequence BEFORE it
 * writes a value, an error, a time or a loading flag, so an A->B->A switch or a
 * late `finally` can never touch the newer request's state.
 */

export type ReadFailure =
  | { kind: 'http'; status: number; code: string; requestId?: string; retryAfterMs?: number }
  | { kind: 'timeout' | 'offline' | 'invalid' };

export type ReadState<T> =
  | { phase: 'idle' | 'loading' | 'empty' | 'disposed' }
  | { phase: 'ready'; value: T; receivedAt: string; refreshing: boolean }
  | { phase: 'stale'; value: T; receivedAt: string; error: ReadFailure }
  | { phase: 'denied' | 'missing' | 'error'; error: ReadFailure };

export interface RequestScope {
  readonly sessionEpoch: number;
  readonly grantEpoch: number;
  readonly resource: string;
  readonly workspaceId?: string;
  readonly entityId?: string;
  readonly variant?: string;
}

/** The full scope tuple as one comparable key. */
export function scopeKey(scope: RequestScope): string {
  return [
    scope.sessionEpoch,
    scope.grantEpoch,
    scope.resource,
    scope.workspaceId ?? '',
    scope.entityId ?? '',
    scope.variant ?? '',
  ].join('|');
}

export interface ReadPort<T> {
  current(): ReadState<T>;
  subscribe(notify: (state: ReadState<T>) => void): () => void;
  refresh(): Promise<void>;
  dispose(): void;
}

/** What a `read` function resolves to. `retryAfterMs` comes from a 429 Retry-After header. */
export type ReadOutcome<T> =
  | { kind: 'value'; value: T }
  | { kind: 'http'; status: number; code: string; requestId?: string; retryAfterMs?: number }
  | { kind: 'timeout' | 'offline' | 'invalid' };

export type Timeout = ReturnType<typeof setTimeout>;

export interface ReadPortOptions<T> {
  scope: RequestScope;
  read: (signal: AbortSignal, scope: RequestScope) => Promise<ReadOutcome<T>>;
  /** Poll cadence in milliseconds. Absent = one-shot read (no timer, no retry). */
  intervalMs?: number;
  /** Per-attempt abort deadline. Defaults to the host contract's 5s read budget. */
  timeoutMs?: number;
  /** Shared page limiter (H3: 4 active, 8 waiting merged keys). */
  limiter?: RequestLimiter;
  /** Extra authority check: the owner invalidates ports whose scope was superseded. */
  isCurrent?: () => boolean;
  /** Confirmed success with an empty business collection becomes `phase: 'empty'`. */
  isEmpty?: (value: T) => boolean;
  now?: () => number;
  setTimer?: (handler: () => void, ms: number) => Timeout;
  clearTimer?: (handle: Timeout) => void;
  /** 401 while this attempt is still current: the owner ends the session. */
  onUnauthorized?: (scope: RequestScope) => void;
  /** 403: the owner clears the related scope. */
  onDenied?: (scope: RequestScope, status: number) => void;
  /** 404: the owner clears the related scope. */
  onMissing?: (scope: RequestScope, status: number) => void;
}

export interface ReadPortHandle<T> extends ReadPort<T> {
  readonly scope: RequestScope;
  /** Hidden tab: stop timers, abort the in-flight request, keep the last state. */
  pause(): void;
  /** Visible tab (after re-verification): start polling again and refresh immediately. */
  resume(): void;
  readonly paused: boolean;
}

/* ── page limiter: max 4 active reads, max 8 waiting merged current keys ───── */

export class ReadQueueFullError extends Error {
  readonly code = 'TRY_LATER';
  constructor() {
    super('READ_QUEUE_FULL');
    this.name = 'ReadQueueFullError';
  }
}

export interface RequestLimiter {
  run<T>(key: string, signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T>;
  /** Cancel every waiting key (used when the scope or session is torn down). */
  clear(): void;
  readonly active: number;
  readonly waiting: number;
}

export interface LimiterOptions {
  concurrency?: number;
  waiting?: number;
}

function abortError(): Error {
  if (typeof DOMException !== 'undefined') return new DOMException('The read was cancelled.', 'AbortError');
  const error = new Error('The read was cancelled.');
  error.name = 'AbortError';
  return error;
}

export function isAbortError(error: unknown): boolean {
  return Boolean(error) && ((error as { name?: string }).name === 'AbortError'
    || (error as { code?: number }).code === 20);
}

interface Waiting {
  key: string;
  task: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export function createRequestLimiter(options: LimiterOptions = {}): RequestLimiter {
  const concurrency = options.concurrency ?? 4;
  const waitingMax = options.waiting ?? 8;
  let active = 0;
  const queue: Waiting[] = [];

  function settleWaiting(entry: Waiting, reason: 'abort' | 'clear'): void {
    queue.splice(queue.indexOf(entry), 1);
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
    entry.reject(reason === 'abort' ? abortError() : new Error('READER_CLEARED'));
  }

  function pump(): void {
    while (active < concurrency && queue.length > 0) {
      const next = queue.shift()!;
      if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort);
      if (next.signal?.aborted) {
        next.reject(abortError());
        continue;
      }
      active += 1;
      next.task().then(next.resolve, next.reject).finally(() => {
        active -= 1;
        pump();
      });
    }
  }

  return {
    run<T>(key: string, signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
      if (signal?.aborted) return Promise.reject(abortError());
      if (active < concurrency) {
        active += 1;
        return task().finally(() => {
          active -= 1;
          pump();
        });
      }
      if (queue.length >= waitingMax) return Promise.reject(new ReadQueueFullError());
      return new Promise<T>((resolve, reject) => {
        const entry: Waiting = {
          key,
          task: task as () => Promise<unknown>,
          resolve: resolve as (value: unknown) => void,
          reject,
          signal,
        };
        if (signal) {
          entry.onAbort = () => {
            if (queue.includes(entry)) settleWaiting(entry, 'abort');
          };
          signal.addEventListener('abort', entry.onAbort, { once: true });
        }
        queue.push(entry);
      });
    },
    clear(): void {
      for (const entry of queue.slice()) settleWaiting(entry, 'clear');
    },
    get active() {
      return active;
    },
    get waiting() {
      return queue.length;
    },
  };
}

/* ── the port ──────────────────────────────────────────────────────────────── */

function failureOf(outcome: Exclude<ReadOutcome<unknown>, { kind: 'value' }>): ReadFailure {
  if (outcome.kind === 'http') {
    return {
      kind: 'http',
      status: outcome.status,
      code: outcome.code,
      ...(outcome.requestId === undefined ? {} : { requestId: outcome.requestId }),
      ...(outcome.retryAfterMs === undefined ? {} : { retryAfterMs: outcome.retryAfterMs }),
    };
  }
  return { kind: outcome.kind };
}

export function createReadPort<T>(options: ReadPortOptions<T>): ReadPortHandle<T> {
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? 5_000;
  const intervalMs = options.intervalMs;
  const scheduleTimer = options.setTimer ?? ((handler, ms) => setTimeout(handler, ms));
  const cancelTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));

  const listeners = new Set<(state: ReadState<T>) => void>();
  let state: ReadState<T> = { phase: 'idle' };
  let disposed = false;
  let hidden = false;
  let instance = 0;
  let seq = 0;
  let failures = 0;
  let inflight: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let timer: Timeout | undefined;

  function emit(next: ReadState<T>): void {
    state = next;
    for (const notify of [...listeners]) {
      try {
        notify(next);
      } catch {
        // A listener's own failure must not corrupt the port's state machine.
      }
    }
  }

  function clearTimer(): void {
    if (timer !== undefined) {
      cancelTimer(timer);
      timer = undefined;
    }
  }

  function stillValid(attemptSeq: number, attemptInstance: number): boolean {
    if (disposed || instance !== attemptInstance || seq !== attemptSeq) return false;
    return options.isCurrent ? options.isCurrent() : true;
  }

  function schedule(delayMs: number): void {
    if (disposed || hidden || intervalMs === undefined) return;
    clearTimer();
    timer = scheduleTimer(() => {
      timer = undefined;
      void refresh();
    }, delayMs);
  }

  function settle(outcome: ReadOutcome<T>, attemptSeq: number, attemptInstance: number): void {
    if (!stillValid(attemptSeq, attemptInstance)) return;

    if (outcome.kind === 'value') {
      failures = 0;
      if (options.isEmpty && options.isEmpty(outcome.value)) {
        emit({ phase: 'empty' });
      } else {
        emit({
          phase: 'ready',
          value: outcome.value,
          receivedAt: new Date(now()).toISOString(),
          refreshing: false,
        });
      }
      if (intervalMs !== undefined) schedule(intervalMs);
      return;
    }

    const failure = failureOf(outcome);
    if (outcome.kind === 'http') {
      if (outcome.status === 401) {
        emit({ phase: 'denied', error: failure });
        options.onUnauthorized?.(options.scope);
        return;
      }
      if (outcome.status === 403) {
        emit({ phase: 'denied', error: failure });
        options.onDenied?.(options.scope, 403);
        return;
      }
      if (outcome.status === 404) {
        emit({ phase: 'missing', error: failure });
        options.onMissing?.(options.scope, 404);
        return;
      }
    }

    // Transient (network, timeout, invalid, 429, 5xx, full queue): the first error is
    // visible; only a value that already succeeded in THIS scope may stay as `stale`.
    failures += 1;
    if (state.phase === 'ready') {
      emit({ phase: 'stale', value: state.value, receivedAt: state.receivedAt, error: failure });
    } else if (state.phase === 'stale') {
      emit({ phase: 'stale', value: state.value, receivedAt: state.receivedAt, error: failure });
    } else {
      emit({ phase: 'error', error: failure });
    }

    if (intervalMs !== undefined) {
      // 2x, 4x, 8x the normal interval, capped at 60s; reset by a success above.
      const backoff = Math.min(intervalMs * 2 ** Math.min(failures, 3), 60_000);
      const retryAfter = outcome.kind === 'http' && outcome.retryAfterMs !== undefined
        ? outcome.retryAfterMs
        : 0;
      schedule(Math.max(backoff, retryAfter));
    }
  }

  function refresh(): Promise<void> {
    if (disposed || hidden) return Promise.resolve();
    if (inflight) return inflight;

    clearTimer();
    const attemptSeq = ++seq;
    const attemptInstance = instance;

    if (state.phase === 'ready') {
      emit({ ...state, refreshing: true });
    } else if (state.phase !== 'stale') {
      emit({ phase: 'loading' });
    }

    const abort = new AbortController();
    controller = abort;
    let timedOut = false;
    const timerId = scheduleTimer(() => {
      timedOut = true;
      abort.abort();
    }, timeoutMs);

    const task = (): Promise<ReadOutcome<T>> => options.read(abort.signal, options.scope);
    const promise = (async () => {
      let outcome: ReadOutcome<T>;
      try {
        outcome = options.limiter
          ? await options.limiter.run(`${scopeKey(options.scope)}#${attemptSeq}`, abort.signal, task)
          : await task();
      } catch (error) {
        if (timedOut) outcome = { kind: 'timeout' };
        else if (abort.signal.aborted || isAbortError(error)) return;
        else if (error instanceof ReadQueueFullError) outcome = { kind: 'http', status: 503, code: 'TRY_LATER' };
        else outcome = { kind: 'offline' };
      } finally {
        cancelTimer(timerId);
      }
      if (timedOut) outcome = { kind: 'timeout' };
      else if (abort.signal.aborted) return;
      if (controller === abort) controller = undefined;
      settle(outcome, attemptSeq, attemptInstance);
    })().finally(() => {
      if (inflight === promise) inflight = undefined;
    });
    inflight = promise;
    return promise;
  }

  function pause(): void {
    if (disposed || hidden) return;
    hidden = true;
    clearTimer();
    seq += 1;
    controller?.abort();
    controller = undefined;
    inflight = undefined;
  }

  function resume(): void {
    if (disposed || !hidden) return;
    hidden = false;
    void refresh();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    instance += 1;
    seq += 1;
    clearTimer();
    controller?.abort();
    controller = undefined;
    inflight = undefined;
    emit({ phase: 'disposed' });
    listeners.clear();
  }

  return {
    scope: options.scope,
    current: () => state,
    subscribe(notify: (state: ReadState<T>) => void): () => void {
      if (disposed) return () => undefined;
      listeners.add(notify);
      let live = true;
      return () => {
        if (!live) return;
        live = false;
        listeners.delete(notify);
      };
    },
    refresh,
    dispose,
    pause,
    resume,
    get paused() {
      return hidden;
    },
  };
}
