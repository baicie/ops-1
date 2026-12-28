import type { InstanceDetail, LogEvent } from '@opsweave/platform-client/contracts';
import { validId } from './nodes/model';

export const LEVELS = ['ALL', 'INFO', 'WARN', 'ERROR', 'DEBUG', 'TRACE', 'UNKNOWN'];
const record = (item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item);
const positive = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const time = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));

export function isDetail(data: unknown, id: string): data is InstanceDetail {
  return record(data) && data.id === id && validId(data.streamId) && validId(data.nodeId)
    && typeof data.nodeName === 'string' && typeof data.nodeStatus === 'string'
    && typeof data.pluginId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(data.pluginId)
    && typeof data.version === 'string' && typeof data.state === 'string'
    && typeof data.slot === 'number' && Number.isSafeInteger(data.slot) && data.slot >= 0;
}

function isLine(data: unknown, detail: InstanceDetail): data is LogEvent {
  // The Node ring has its own stream UUID. The Kernel detail's stream ID
  // names the instance. Bind the event to the instance and node explicitly.
  return record(data) && data.instanceId === detail.id && data.nodeId === detail.nodeId
    && validId(data.eventId) && validId(data.streamId) && positive(data.streamEpoch) && positive(data.sequence)
    && time(data.observedAt) && (data.occurredAt == null || time(data.occurredAt))
    && typeof data.message === 'string' && data.message.length <= 32_768 && typeof data.truncated === 'boolean'
    && typeof data.channel === 'string' && ['stdout', 'stderr', 'runtime'].includes(data.channel)
    && typeof data.level === 'string' && LEVELS.indexOf(data.level) > 0;
}

export class InvalidFrame extends Error {}
export type Frame =
  | { type: 'log'; cursor: string; row: LogEvent }
  | { type: 'gap'; cursor?: string; code: string }
  | { type: 'status' | 'heartbeat' | 'denied' | 'disconnected' };

const MAX_FRAME = 128 * 1024;
const GAP_CODES = new Set(['TAIL_FROM_NOW', 'STREAM_EPOCH_CHANGED', 'CURSOR_EXPIRED']);
function parse(text: string, detail: InstanceDetail): Frame | null {
  if (text.length > MAX_FRAME) throw new InvalidFrame();
  let type = '';
  let cursor: string | undefined;
  const parts: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const index = line.indexOf(':');
    if (index < 0) continue;
    const field = line.slice(0, index);
    const value = line.slice(index + 1).replace(/^ /, '');
    if (field === 'event') type = value;
    if (field === 'data') parts.push(value);
    if (field === 'id') {
      if (!value.length || value.length > 1024 || /[\x00-\x1f\x7f]/.test(value)) throw new InvalidFrame();
      cursor = value;
    }
  }
  if (!parts.length && !type) return null;
  let data: unknown;
  try { data = JSON.parse(parts.join('\n')); } catch { throw new InvalidFrame(); }
  if (!record(data)) throw new InvalidFrame();
  if (type === 'log' && cursor && isLine(data, detail)) return { type, cursor, row: data };
  if (type === 'gap') {
    const code = typeof data.code === 'string' && GAP_CODES.has(data.code) ? data.code : 'GAP';
    return { type, cursor, code };
  }
  if (type === 'heartbeat' && time(data.observedAt)) return { type };
  if (type === 'status') {
    if (data.code === 'NODE_REVOKED' || data.code === 'FORBIDDEN') return { type: 'denied' };
    if (data.code) return { type: 'disconnected' };
    if (data.state === 'CONNECTED' && data.instanceId === detail.id && data.nodeId === detail.nodeId) return { type };
  }
  throw new InvalidFrame();
}

/** Incremental UTF-8 decoding. A partial record never advances the cursor. */
export async function consume(
  stream: ReadableStream<Uint8Array>, detail: InstanceDetail, signal: AbortSignal, deliver: (frame: Frame) => void,
) {
  const reader = stream.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      try { buffer += decoder.decode(value, { stream: !done }); } catch { throw new InvalidFrame(); }
      const boundary = /\r?\n\r?\n/g;
      let offset = 0;
      for (let match = boundary.exec(buffer); match; match = boundary.exec(buffer)) {
        if (signal.aborted) return;
        const frame = parse(buffer.slice(offset, match.index), detail);
        offset = boundary.lastIndex;
        if (frame) deliver(frame);
      }
      buffer = buffer.slice(offset);
      if (buffer.length > MAX_FRAME || (done && buffer.trim())) throw new InvalidFrame();
      if (done) return;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}
