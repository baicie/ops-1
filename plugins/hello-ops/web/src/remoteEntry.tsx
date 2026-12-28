import { createSignal, render, type JSXValue } from '@zeus-js/zeus';
import type { ButtonElement } from '@zeus-web/button/wc';
import { messages, type Message } from './messages';
import style from './style.css?inline';

export type HelloHost = Readonly<{
  pluginId: string;
  version: string;
  activationRevision: number;
  renderer: 'zeus-v1';
  locale: keyof typeof messages;
  signal: AbortSignal;
  api: {
    get(path: string): Promise<unknown>;
    post(path: string, body: unknown): Promise<unknown>;
  };
}>;

const PLUGIN = 'dev.opsweave.hello';
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function readResponse(host: HelloHost, data: unknown, echo?: { greeting: string; sentAt: string }) {
  if (!object(data) || data.pluginId !== host.pluginId || data.version !== host.version
    || !text(data.instanceId) || !text(data.requestId) || 'code' in data) return;
  const info = { pluginId: host.pluginId, version: host.version, instanceId: data.instanceId, requestId: data.requestId };
  if (echo) {
    if (!object(data.echoed) || data.echoed.greeting !== echo.greeting || data.echoed.sentAt !== echo.sentAt) return;
    return { ...info, echoed: echo, deliveredSignedContext: typeof data.deliveredSignedContext === 'boolean' ? data.deliveredSignedContext : undefined,
      deliveredUnsignedRole: data.deliveredUnsignedRole === null ? null : undefined,
      note: text(data.note) ? data.note : undefined };
  }
  const rt = data.runtime;
  if (!object(rt) || !text(rt.language)) return;
  const runtime = { language: rt.language, node: text(rt.node) ? rt.node : undefined,
    pid: typeof rt.pid === 'number' ? rt.pid : undefined,
    uptimeSeconds: typeof rt.uptimeSeconds === 'number' ? rt.uptimeSeconds : undefined };
  return { ...info, runtime, timestamp: text(data.timestamp) ? data.timestamp : undefined,
    message: text(data.message) ? data.message : undefined };
}

function problem(error: unknown): Message {
  if (object(error)) {
    if (error.status === 401 || error.status === 403) return 'hello.denied';
    if (error.code === 'TIMEOUT') return 'hello.timeout';
    if (error.code === 'OFFLINE') return 'hello.offline';
    if (error.code === 'CANCELLED') return 'hello.cancelled';
  }
  return 'hello.unavailable';
}

function Hello(props: { host: HelloHost; active: () => boolean; settings: boolean }): JSXValue {
  const { host, active, settings } = props;
  const t = messages[host.locale];
  const revision = new Intl.NumberFormat(host.locale).format(host.activationRevision);
  const [busy, setBusy] = createSignal<'read' | 'echo' | null>(null);
  const [payload, setPayload] = createSignal<ReturnType<typeof readResponse>>(undefined);
  const [runtime, setRuntime] = createSignal<string | undefined>(undefined);
  const [error, setError] = createSignal<Message | null>(null);
  const [uncertain, setUncertain] = createSignal(false);

  async function send(action: 'read' | 'echo') {
    if (settings || !active() || busy() || (action === 'echo' && !!error())) return;
    setBusy(action);
    const previous = payload();
    const previousRuntime = runtime();
    setPayload(undefined);
    setRuntime(undefined);
    setError(null);
    setUncertain(false);
    const echo = action === 'echo' ? { greeting: 'hello from the browser', sentAt: new Date().toISOString() } : undefined;
    try {
      const data = echo ? await host.api.post('/api/hello/echo', echo) : await host.api.get('/api/hello');
      if (!active()) return;
      const result = readResponse(host, data, echo);
      if (!result) {
        setError('hello.invalid');
        setUncertain(!!echo);
        return;
      }
      if ('runtime' in result) setRuntime([result.runtime.language, result.runtime.node].filter(Boolean).join(' · '));
      else if (previous?.instanceId === result.instanceId) setRuntime(previousRuntime);
      setPayload(result);
    } catch (cause) {
      if (!active()) return;
      const key = problem(cause);
      setError(key);
      setUncertain(!!echo && key !== 'hello.denied');
    } finally {
      if (active()) setBusy(null);
    }
  }

  // The host owns the WC definition. Release listeners when Zeus drops the ref.
  function bind(action: 'read' | 'echo') {
    let current: ButtonElement | undefined;
    const press = () => void send(action);
    return (node: HTMLElement | null) => {
      current?.removeEventListener('press', press);
      current = node as ButtonElement | undefined;
      current?.addEventListener('press', press);
    };
  }
  if (!settings) void send('read');

  return <article class="ow-hello" lang={host.locale} data-testid={settings ? 'hello-settings' : 'hello-page'}>
    <style>{style}</style>
    <h1>{settings ? t['hello.settings'] : t['hello.title']}</h1>
    <p>{settings ? t['hello.readOnly'] : t['hello.about']}</p>
    <dl>
      <div><dt>{t['hello.plugin']}</dt><dd>{host.pluginId}</dd></div>
      <div><dt>{t['hello.version']}</dt><dd>{host.version}</dd></div>
      <div><dt>{t['hello.revision']}</dt><dd>{revision}</dd></div>
      {!settings ? <>
        <div><dt>{t['hello.instance']}</dt><dd>{payload()?.instanceId ?? '—'}</dd></div>
        <div><dt>{t['hello.runtime']}</dt><dd>{runtime() ?? '—'}</dd></div>
        <div><dt>{t['hello.request']}</dt><dd>{payload()?.requestId ?? '—'}</dd></div>
      </> : null}
    </dl>
    {!settings ? <section aria-busy={busy() ? 'true' : 'false'}>
      <header>
        <h2>{t['hello.live']}</h2>
        <zw-button class="ow-zeus-button" ref={bind('read')} type="button" variant="secondary"
          data-testid="hello-refresh" disabled={!!busy()}>{t['hello.refresh']}</zw-button>
        <zw-button class="ow-zeus-button" ref={bind('echo')} type="button" variant="primary"
          data-testid="hello-echo" disabled={!!busy() || !!error()}>{t['hello.echo']}</zw-button>
      </header>
      {busy() ? <p role="status">{busy() === 'read' ? t['hello.loading'] : t['hello.calling']}</p> : null}
      {error() ? <div role="alert">{t[error()!]} {uncertain() ? t['hello.unconfirmed'] : ''}</div> : null}
      {payload() ? <pre tabindex={0} data-testid="hello-response" aria-live="polite">{JSON.stringify(payload(), null, 2)}</pre> : null}
    </section> : null}
    <p>{t['hello.protocol']}</p>
  </article>;
}

export function register(host: HelloHost) {
  if (host.pluginId !== PLUGIN || host.renderer !== 'zeus-v1' || host.signal.aborted
    || !Object.hasOwn(messages, host.locale)) throw new Error('INVALID_HOST');
  let mounted = false;
  function mount(container: HTMLElement, settings: boolean) {
    if (mounted || host.signal.aborted || container.hasChildNodes()) throw new Error('INVALID_MOUNT');
    let disposed = false;
    const active = () => !disposed && !host.signal.aborted;
    const stop = render(() => <Hello host={host} settings={settings} active={active} />, container);
    mounted = true;
    function dispose() {
      if (disposed) return;
      disposed = true;
      host.signal.removeEventListener('abort', dispose);
      stop();
      mounted = false;
    }
    host.signal.addEventListener('abort', dispose, { once: true });
    if (host.signal.aborted) dispose();
    return dispose;
  }
  return {
    components: {
      'hello-page': (container: HTMLElement) => mount(container, false),
      'hello-settings': (container: HTMLElement) => mount(container, true),
    },
    navigation: { 'hello-nav': { label: messages[host.locale]['hello.name'], order: 20 } },
  };
}

const remotes = window as Window & { __OPSWEAVE_REMOTES__?: Record<string, unknown> };
remotes.__OPSWEAVE_REMOTES__ ??= Object.create(null) as Record<string, unknown>;
if (Object.hasOwn(remotes.__OPSWEAVE_REMOTES__, PLUGIN)) throw new Error('DUPLICATE_PLUGIN');
remotes.__OPSWEAVE_REMOTES__['dev.opsweave.hello'] = { register };
