import { createSignal, onCleanup } from '@zeus-js/zeus';
import { messages, type Message } from './messages';
import { record, type Decode } from './model';

export type DataHost = Readonly<{
  pluginId: string;
  version: string;
  activationRevision: number;
  renderer: 'zeus-v1';
  locale: keyof typeof messages;
  signal: AbortSignal;
  api: {
    get(path: string): Promise<unknown>;
    post(path: string, body: unknown, idempotencyKey?: string): Promise<unknown>;
  };
}>;

const codes = new Map<string, Message>([
  ['REQUIRED_FIELD', 'catalog.requiredField'],
  ['NULL_RATE', 'catalog.nullRate'],
  ['UNIQUE_KEY', 'catalog.uniqueKey'],
  ['RECORD_COUNT', 'catalog.recordCount'],
  ['LOW', 'catalog.low'],
  ['MEDIUM', 'catalog.medium'],
  ['HIGH', 'catalog.high'],
  ['PENDING', 'catalog.waiting'],
  ['RUNNING', 'catalog.running'],
  ['PASSED', 'catalog.passed'],
  ['FAILED', 'catalog.failedRun'],
  ['ERROR', 'catalog.error'],
  ['CANCELLED', 'catalog.stopped'],
  ['AVAILABLE', 'catalog.available'],
  ['PARTIAL', 'catalog.partial'],
  ['NOT_CAPTURED', 'catalog.notCaptured'],
]);

function problem(cause: unknown): Message {
  if (record(cause)) {
    if (cause.status === 401 || cause.status === 403 || cause.code === 'FORBIDDEN' || cause.code === 'UNAUTHENTICATED') return 'catalog.denied';
    if (cause.status === 404 || cause.code === 'DATASET_NOT_FOUND') return 'catalog.missing';
    if (cause.status === 409) return 'catalog.conflict';
    if (cause.code === 'TIMEOUT') return 'catalog.timeout';
    if (cause.code === 'OFFLINE') return 'catalog.offline';
    if (cause.code === 'CANCELLED') return 'catalog.cancelled';
    if (typeof cause.status === 'number' && cause.status >= 400 && cause.status < 500) return 'catalog.refused';
  }
  return 'catalog.unavailable';
}

export function session(host: DataHost, active: () => boolean, deny: () => void) {
  const t = messages[host.locale];
  const fmt = new Intl.NumberFormat(host.locale);
  const date = new Intl.DateTimeFormat(host.locale, { dateStyle: 'medium', timeStyle: 'short' });
  const [writing, setWriting] = createSignal(false);
  const [notice, setNotice] = createSignal<Message | null>(null);
  const [uncertain, setUncertain] = createSignal(false);
  const locked = () => !active() || writing() || uncertain();
  let scope = 0;
  function report(cause: unknown) {
    const reason = problem(cause);
    if (reason === 'catalog.denied' || reason === 'catalog.missing') {
      scope++;
      setNotice(reason);
      deny();
    }
    return reason;
  }
  async function write<T>(path: string, body: unknown, decode: Decode<T>): Promise<T | null> {
    if (locked()) return null;
    const owner = scope;
    setWriting(true);
    setNotice(null);
    try {
      const reply = await host.api.post(path, body, 'catalog-' + crypto.randomUUID());
      if (!active() || owner !== scope) return null;
      const data = record(reply) && 'code' in reply ? null : decode(reply);
      if (data === null) setUncertain(true);
      return data;
    } catch (cause) {
      if (active() && owner === scope) {
        setNotice(report(cause));
        const status = record(cause) ? cause.status : undefined;
        if (typeof status !== 'number' || status < 400 || status >= 500 || status === 408) setUncertain(true);
      }
      return null;
    } finally {
      if (active()) setWriting(false);
    }
  }
  function reset() {
    if (writing()) return;
    scope++;
    setNotice(null);
    setUncertain(false);
  }
  return {
    host, t, write, writing, notice, setNotice, uncertain, locked, reset, report, active,
    code: (value: string) => {
      const key = codes.get(value);
      return key ? t[key] + ' · ' + value : t['catalog.unknown'];
    },
    current: () => scope, num: (n: number) => fmt.format(n),
    time: (s: string | null) => s ? date.format(new Date(s)) : t['catalog.unknown'],
  };
}
export type Context = ReturnType<typeof session>;

/** Each resource only accepts the latest request issued by this mounted view. */
export function resource<T>(ctx: Context) {
  const [data, setData] = createSignal<T | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<Message | null>(null);
  let ticket = 0;
  let live = true;
  onCleanup(() => { live = false; });
  function reset(value: T | null = null) {
    ticket++;
    setData(() => value);
    setBusy(false);
    setError(null);
  }
  async function load(path: string, decode: Decode<T>, retain = false) {
    if (!live || !ctx.active()) return null;
    const scope = ctx.current();
    const key = ++ticket;
    const current = () => key === ticket && scope === ctx.current() && live && ctx.active();
    if (!retain) setData(null);
    setBusy(true);
    setError(null);
    try {
      const raw = await ctx.host.api.get(path);
      if (!current()) return null;
      const result = record(raw) && 'code' in raw ? null : decode(raw);
      if (result === null) setError('catalog.unavailable');
      else setData(() => result);
      return result;
    } catch (cause) {
      if (current()) setError(ctx.report(cause));
      return null;
    } finally {
      if (current()) setBusy(false);
    }
  }
  return { data, reset, busy, error, load };
}
