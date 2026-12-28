import { batch, createEffect, createSignal, onCleanup } from '@zeus-js/zeus';
import type { InstanceDetail, LogEvent } from '@opsweave/platform-client/contracts';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { read, readError, type ConsoleSession } from './session';
import { consume, InvalidFrame, isDetail, type Frame } from './instance-logs-sse';

type Connection = 'connecting' | 'connected' | 'disconnected';
type Detail = Pick<InstanceDetail, 'id' | 'streamId' | 'pluginId' | 'version' | 'state' | 'slot' | 'nodeStatus' | 'nodeId' | 'nodeName'>;
export const LOG_LIMIT = 1000;

export function useInstanceLogs(session: ConsoleSession, id: string) {
  const path = '/api/v1/instances/' + encodeURIComponent(id);
  const [detail, setDetail] = createSignal<Detail | null>(null);
  const [rows, setRows] = createSignal<LogEvent[]>([]);
  const [frozen, freeze] = createSignal<LogEvent[] | null>(null);
  const [newer, setNewer] = createSignal(0);
  const [cursor, setCursor] = createSignal('');
  const [gap, setGap] = createSignal('');
  const [status, setStatus] = createSignal<Connection>('connecting');
  const [error, setError] = createSignal<MessageKey | null>(null);
  const [contains, search] = createSignal('');
  const [level, setLevel] = createSignal('ALL');
  const [follow, setFollow] = createSignal(true);
  const [revision, bump] = createSignal(0);
  const [visible, setVisible] = createSignal(document.visibilityState !== 'hidden');
  const visibility = () => setVisible(document.visibilityState !== 'hidden');
  document.addEventListener('visibilitychange', visibility);
  onCleanup(() => document.removeEventListener('visibilitychange', visibility));
  // A replacement stream resumes at the committed cursor. An interrupted
  // paint must not suppress the corresponding rows when they are replayed.
  let committed: LogEvent | undefined;
  let boundNode = '';

  function clear() {
    committed = undefined;
    boundNode = '';
    batch(() => {
      setRows([]);
      setDetail(null);
      freeze(null);
      setNewer(0);
      setCursor('');
      setGap('');
      search('');
      setLevel('ALL');
    });
  }
  function pause() {
    freeze(frozen() ? null : rows());
    setNewer(0);
  }
  function reconnect(acknowledge = false) {
    if (acknowledge) clear();
    if (error() === 'web.error.forbidden') { void session.verify(); return; }
    bump(previous => previous + 1);
  }

  createEffect(() => {
    revision();
    const { epoch, phase, role, admin, pending } = session.state();
    if (!admin || phase !== 'authenticated' || (role !== 'operator' && role !== 'admin')) return;
    setDetail(null);
    setStatus('connecting');
    setError(null);
    if (pending || !visible()) return;
    const owner = new AbortController();
    const signal = owner.signal;
    const active = () => !signal.aborted && session.state().epoch === epoch;
    let timeout: ReturnType<typeof setTimeout>;
    let paint: ReturnType<typeof setTimeout> | undefined;
    let queue: LogEvent[] = [];
    let received = 0;
    let latest = '';
    let pendingGap = '';
    function flush() {
      clearTimeout(paint);
      paint = undefined;
      if (!active()) return;
      batch(() => {
        if (queue.length) {
          committed = queue[queue.length - 1];
          if (pendingGap) setGap(pendingGap);
          setRows(previous => previous.concat(queue).slice(-LOG_LIMIT));
          if (frozen()) setNewer(previous => Math.min(LOG_LIMIT, previous + received));
        }
        if (latest) setCursor(latest);
      });
      queue = [];
      received = 0;
      latest = '';
      pendingGap = '';
    }
    function stop() {
      owner.abort();
      clearTimeout(timeout);
      clearTimeout(paint);
      queue = [];
    }
    onCleanup(stop);
    function fail(key: MessageKey, erase = false) {
      if (!active()) return;
      if (erase) clear(); else flush();
      stop();
      setStatus('disconnected');
      setError(key);
    }
    function timeoutAfter(ms: number) {
      clearTimeout(timeout);
      timeout = setTimeout(() => fail('web.error.timeout'), ms);
    }
    function receive(frame: Frame) {
      if (!active()) return;
      if (frame.type === 'denied') { fail('web.error.forbidden', true); return; }
      if (frame.type === 'disconnected') { fail('instanceLogs.error.disconnected'); return; }
      // The Kernel emits heartbeats every 15 seconds.
      timeoutAfter(35_000);
      setStatus('connected');
      if (frame.type === 'gap') {
        pendingGap = '';
        setGap(frame.code);
        if (frame.cursor) latest = frame.cursor;
        flush();
      }
      if (frame.type !== 'log') return;
      const row = frame.row;
      const last = queue.at(-1) ?? committed;
      if (last) {
        if (row.streamId !== last.streamId || row.streamEpoch !== last.streamEpoch) pendingGap = 'STREAM_EPOCH_CHANGED';
        else if (row.sequence <= last.sequence) return;
        else if (row.sequence !== last.sequence + 1 && !pendingGap && !gap()) pendingGap = 'GAP';
      }
      latest = frame.cursor;
      queue.push(row);
      if (queue.length > LOG_LIMIT) queue.shift();
      received++;
      if (paint === undefined) paint = setTimeout(flush, 40);
    }

    async function connect() {
      if (!active()) return;
      const reply = await read<InstanceDetail>(path, signal, {
        validate: (value): value is InstanceDetail => isDetail(value, id),
      });
      if (!active()) return;
      if (reply.kind === 'http' && reply.status === 401) { session.deny(401); return; }
      if (reply.kind !== 'value' || !reply.value) {
        if (reply.kind === 'http' && [403, 404].includes(reply.status)) fail('web.error.forbidden', true);
        else fail(readError(reply));
        return;
      }
      const { nodeId, nodeName, nodeStatus, pluginId, version, slot, state, streamId } = reply.value;
      if (boundNode && boundNode !== nodeId) { clear(); setGap('STREAM_EPOCH_CHANGED'); }
      boundNode = nodeId;
      setDetail({ id, nodeId, nodeName, nodeStatus, pluginId, version, slot, state, streamId });
      timeoutAfter(5_000);
      try {
        // EventSource hides HTTP status. Reading the same SSE endpoint with
        // fetch allows immediate denial handling and explicit 410 acknowledgment.
        const response = await fetch(path + '/logs/live' + (cursor() ? '?cursor=' + encodeURIComponent(cursor()) : ''), {
          signal, mode: 'same-origin', credentials: 'same-origin', cache: 'no-store',
          redirect: 'error', headers: { accept: 'text/event-stream' },
        });
        if (!active()) { void response.body?.cancel().catch(() => undefined); return; }
        if (!response.ok) {
          if (response.status === 401) { session.deny(401); return; }
          if (response.status === 403 || response.status === 404) { fail('web.error.forbidden', true); return; }
          if (response.status === 410) setGap('CURSOR_EXPIRED');
          fail(response.status === 409 ? 'state.unreachable' :
            response.status === 429 ? 'web.error.tryLater' : 'instanceLogs.error.disconnected');
          return;
        }
        if (!response.body || response.headers.get('content-type')?.split(';')[0].trim() !== 'text/event-stream') throw new InvalidFrame();
        timeoutAfter(35_000);
        await consume(response.body, reply.value, signal, receive);
        fail('instanceLogs.error.disconnected');
      } catch (cause) {
        fail(cause instanceof InvalidFrame ? 'web.error.invalid' : 'instanceLogs.error.disconnected');
      }
    }
    queueMicrotask(() => { void connect(); });
  });
  return { detail, rows, frozen, pause, newer, follow, setFollow, contains, search, level, setLevel, reconnect,
    cursor, status, error, gap };
}
