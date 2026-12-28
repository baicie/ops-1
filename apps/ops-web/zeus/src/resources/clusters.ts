import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from '@zeus-js/zeus';
import { ApiError } from '@opsweave/platform-client/core/transport';
import { readClusters, type ClusterView } from '../../../src/clusters/model';
import type { SessionController } from '../session/session';
import { visible } from '../shell/visibility';
import { createReadPort, type ReadFailure, type ReadOutcome } from './read-port';

export interface ClusterScreen {
  key: string;
  data?: ClusterView;
  error?: ReadFailure;
  stale: boolean;
  busy: boolean;
  retry: number;
}

async function read(workspace: string | null, cluster: string | undefined, signal: AbortSignal): Promise<ReadOutcome<ClusterView>> {
  // Share the exact grant → membership → validated snapshot sequence with Ops.
  // Limit the entire sequence even if a transport cannot cancel its promise.
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    return { kind: 'value', value: await Promise.race([readClusters(workspace, cluster, signal), cancelled]) };
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof ApiError) {
      return { kind: 'http', status: error.status, code: error.code, requestId: error.requestId,
        retryAfterMs: error.retryAfterMs };
    }
    return { kind: error instanceof TypeError ? 'offline' : 'invalid' };
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

const loading = (key: string): ClusterScreen => ({ key, stale: false, busy: true, retry: 0 });

/** A selected target or attention filter never creates another network scope. */
export function createClusterResource(session: SessionController, workspace: Accessor<string | null>, cluster: Accessor<string | undefined>) {
  const allowed = createMemo(() => session.canOpenOps() && session.hasOpsPermission('clusters.read'));
  const epoch = createMemo(() => session.state().sessionEpoch);
  const grant = createMemo(() => session.state().grantEpoch);
  const identity = createMemo(() => session.state().user?.id);
  const key = createMemo(() => JSON.stringify([epoch(), grant(), identity(), allowed(), workspace(), cluster()]));
  const [screen, setScreen] = createSignal(loading(key()));
  const [online, setOnline] = createSignal(navigator.onLine !== false);
  const offline = () => setOnline(false);
  const connected = () => setOnline(true);
  window.addEventListener('offline', offline);
  window.addEventListener('online', connected);
  onCleanup(() => {
    window.removeEventListener('offline', offline);
    window.removeEventListener('online', connected);
  });

  let recheck = false;
  // A tab visibility change destroys the polling port, not a server embargo.
  let limited: { key: string; until: number; error: ReadFailure } | undefined;
  let reload: (() => void) | undefined;
  createEffect(() => {
    const current = key();
    if (limited && limited.key !== current) limited = undefined;
    const blank = loading(current);
    if (!visible()) {
      recheck = true;
      setScreen(blank);
      return;
    }
    if (!allowed()) {
      setScreen({ ...blank, busy: false, error: { kind: 'http', status: 403, code: 'APPLICATION_PERMISSION_FORBIDDEN' } });
      reload = () => { void session.reverify(true); };
      onCleanup(() => { reload = undefined; });
      return;
    }
    if (!online()) {
      recheck = true;
      setScreen(last => {
        const data = last.key === current ? last.data : undefined;
        return { ...blank, busy: false, data, stale: !!data?.snapshot, error: { kind: 'offline' } };
      });
      return;
    }
    setScreen(blank);
    const ws = workspace();
    const id = cluster();
    let disposed = false;
    let failures = 0;
    let timer: number | undefined;
    let expiry: number | undefined;
    const active = () => !disposed && visible() && online() && current === key();
    // Use the shared H1 single-flight and ticket checks. Clusters have their
    // own 10/20/40/60 retry sequence and a 20s stale deadline.
    const port = createReadPort<ClusterView>({
      scope: { sessionEpoch: epoch(), grantEpoch: grant(), resource: 'clusters', workspaceId: ws ?? undefined, entityId: id },
      isCurrent: active,
      read: signal => read(ws, id, signal),
      onUnauthorized: ticket => session.onUnauthorized(ticket),
      onDenied: () => { void session.reverify(true); },
    });
    const refresh = () => {
      if (!active()) return;
      window.clearTimeout(timer);
      if (limited && limited.until > Date.now()) {
        const remaining = limited.until - Date.now();
        const error = limited.error;
        setScreen(last => ({ ...last, busy: false, error, retry: Math.ceil(remaining / 1000) }));
        timer = window.setTimeout(refresh, Math.min(remaining, 2_147_483_647));
        return;
      }
      limited = undefined;
      setScreen(last => ({ ...last, busy: true, retry: 0 }));
      void port.refresh();
    };
    port.subscribe(state => {
      if (!active()) return;
      let delay = 10;
      if (state.phase === 'ready' && !state.refreshing) {
        failures = 0;
        window.clearTimeout(expiry);
        setScreen({ ...blank, data: state.value, busy: false });
        if (state.value.snapshot) {
          expiry = window.setTimeout(() => {
            if (active()) setScreen(last => ({ ...last, stale: true }));
          }, 20_000);
        }
      } else if ('error' in state) {
        const refused = state.phase === 'denied' || state.phase === 'missing';
        delay = refused ? 0 : Math.min(60, 10 * 2 ** Math.min(failures++, 3));
        const error = state.error;
        if (error.kind === 'http' && error.status === 429 && error.retryAfterMs) {
          delay = Math.max(delay, Math.ceil(error.retryAfterMs / 1000));
          limited = { key: current, until: Date.now() + delay * 1000, error };
        }
        const data = state.phase === 'stale' ? state.value : undefined;
        window.clearTimeout(expiry);
        setScreen({ ...blank, error: state.error, data, busy: false, stale: !!data?.snapshot, retry: delay });
      } else return;
      if (active() && delay) timer = window.setTimeout(refresh, Math.min(delay * 1000, 2_147_483_647));
    });
    onCleanup(() => {
      disposed = true;
      reload = undefined;
      window.clearTimeout(timer);
      window.clearTimeout(expiry);
      port.dispose();
    });
    const restore = recheck;
    recheck = false;
    queueMicrotask(async () => {
      if (restore && active()) await session.reverify(true);
      if (active()) {
        reload = refresh;
        refresh();
      }
    });
  });

  return {
    state: () => screen().key === key() ? screen() : loading(key()),
    refresh: () => reload?.(),
  };
}
