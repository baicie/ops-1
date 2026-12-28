import { createEffect, createSignal, render, type JSXValue } from '@zeus-js/zeus';
import type { ButtonElement } from '@zeus-web/button/wc';
import { messages } from './messages';
import { endpoint, ID } from './model';
import { createView, type IntegrationHost } from './session';
import style from './style.css?inline';

function Action(props: {
  label: string; id: string; invoke: () => void; disabled: boolean; primary?: boolean; pressed?: boolean;
}): JSXValue {
  let current: ButtonElement | null = null;
  const press = () => { if (!props.disabled) props.invoke(); };
  function bind(node: HTMLElement | null) {
    current?.removeEventListener('press', press);
    current = node as ButtonElement | null;
    current?.addEventListener('press', press);
  }
  return <zw-button class="ow-zeus-button" ref={bind} type="button" disabled={props.disabled}
    pressed={props.pressed} variant={props.primary ? 'primary' : 'secondary'}
    aria-label={props.label} data-testid={'integration-' + props.id}>{props.label}</zw-button>;
}

// A textarea has no value attribute. Keep its live DOM property in sync,
// also when a dirty input is reused for another source. Avoid moving the caret.
function bindValue(read: () => string) {
  const [field, setField] = createSignal<HTMLInputElement | HTMLTextAreaElement | null>(null);
  createEffect(() => {
    const node = field();
    if (node && node.value !== read()) node.value = read();
  });
  return (element: HTMLElement | null) => { setField(element as HTMLInputElement | HTMLTextAreaElement | null); };
}

function Integration(props: { host: IntegrationHost; active: () => boolean }): JSXValue {
  const { host, active } = props;
  const t = messages[host.locale];
  const formatter = new Intl.NumberFormat(host.locale);
  const number = (value: number | undefined) => value === undefined ? '—' : formatter.format(value);
  const v = createView(host, active);
  const input = (change: (value: string) => void) => (e: Event) => {
    if (active() && !v.busy()) change((e.currentTarget as HTMLInputElement | HTMLTextAreaElement).value);
  };
  const name = bindValue(v.name);
  const address = bindValue(v.address);
  const credential = bindValue(v.ref);
  const dataset = bindValue(v.dataset);
  const mapping = bindValue(v.mapping);
  void v.refresh();

  return <article class="ow-di" data-testid="integration-page" lang={host.locale}>
    <style>{style}</style>
    <header>
      <h1>{t['integration.title']}</h1>
      <span>{t['integration.revision']} {number(host.activationRevision)}</span>
      <Action label={t['integration.refresh']} id="refresh" invoke={v.refresh} disabled={v.busy()} />
    </header>
    <p>{t['integration.about']}</p>
    <code>{host.pluginId}</code>
    <dl>
      <div><dt>{t['integration.sources']}</dt><dd>{number(v.sources()?.length)}</dd></div>
      <div><dt>{t['integration.runs']}</dt><dd>{number(v.runs()?.length)}</dd></div>
      <div><dt>{t['integration.fields']}</dt><dd>{number(v.fields())}</dd></div>
    </dl>
    {v.busy() ? <p role="status">{t['integration.busy']}</p> : null}
    {v.error() ? <p role="alert">{t[v.error()!]}</p> : null}
    {v.uncertain() ? <p role="alert">{t['integration.unconfirmed']}</p> : null}
    <section>
      <h2>{t['integration.sources']}</h2>
      {!v.sources() ? null : !v.sources()!.length ? <p data-testid="integration-empty-sources">{t['integration.emptySources']}</p>
        : <table aria-label={t['integration.sources']}>
          <thead><tr>
            <th scope="col">{t['integration.name']}</th><th scope="col">{t['integration.type']}</th>
            <th scope="col">{t['integration.status']}</th><th scope="col">{t['integration.endpoint']}</th>
          </tr></thead>
          <tbody>{v.sources()!.map(row => <tr data-testid="integration-source-row" onClick={() => v.choose(row.sourceId)}>
            <td data-label={t['integration.name']}><Action label={row.name} id="select-source"
              pressed={row.sourceId === v.selected()?.sourceId} disabled={v.busy()} invoke={() => v.choose(row.sourceId)} /></td>
            <td data-label={t['integration.type']}>{row.connectorType}</td>
            <td data-label={t['integration.status']}><code>{row.status}</code></td>
            <td data-label={t['integration.endpoint']}>{endpoint(row.endpoint) ?? '—'}</td>
          </tr>)}</tbody>
        </table>}
    </section>
    {v.sources() ? <section>
      <h2>{t['integration.createHeading']}</h2>
      <p>{t['integration.sourceHint']}</p>
      <div class="ow-di-inputs">
        <label>{t['integration.name']}<input data-testid="integration-source-name" maxlength={128}
          disabled={v.busy()} ref={name} onInput={input(v.setName)} /></label>
        <label>{t['integration.endpoint']}<input data-testid="integration-source-endpoint" type="url" autocomplete="off"
          placeholder={t['integration.addressExample']} disabled={v.busy()} ref={address} onInput={input(v.setAddress)} /></label>
        <label>{t['integration.reference']}<input data-testid="integration-source-ref" autocomplete="off"
          disabled={v.busy()} ref={credential} onInput={input(v.setRef)} /></label>
      </div>
      <Action label={t['integration.create']} id="create-source" invoke={v.create} primary={!v.selected()}
        disabled={v.busy() || v.uncertain() || !v.name().trim() || !v.address().trim()} />
    </section> : null}

    {v.selected() ? <section data-testid="integration-selected">
      <h2>{v.selected()?.name}</h2>
      <code>{v.selected()?.sourceId}</code>
      <div class="ow-di-actions">
        <Action label={t['integration.test']} id="test" disabled={v.busy()} invoke={() => v.probe('test')} />
        <Action label={t['integration.discover']} id="discover" disabled={v.busy()} invoke={() => v.probe('discover')} />
        <Action label={t['integration.preview']} id="preview" disabled={v.busy()} invoke={() => v.probe('preview')} />
      </div>
      {v.discovery() ? <pre tabindex={0} data-testid="integration-discovery">{v.discovery()}</pre> : null}
      {v.preview() ? <pre tabindex={0} data-testid="integration-preview-result">{v.preview()}</pre> : null}
      <h3>{t['integration.publishHeading']}</h3>
      <p>{t['integration.specHint']}</p>
      <label>{t['integration.dataset']}<input data-testid="integration-dataset-id" placeholder={t['integration.datasetHint']}
        ref={dataset} disabled={v.busy()} onInput={input(v.editDataset)} /></label>
      <label>{t['integration.mapping']}<textarea data-testid="integration-mapping" rows={9} spellcheck={false}
        ref={mapping} disabled={v.busy()} onInput={input(v.editMapping)} /></label>
      <div class="ow-di-actions">
        <Action id="publish-spec" label={t['integration.publish']} primary={!v.spec()} invoke={v.publish}
          disabled={v.busy() || v.uncertain() || !!v.spec() || !v.dataset().trim()} />
        {v.spec() ? <Action id="run" label={t['integration.runOnce']} invoke={v.runOnce} primary
          disabled={v.busy() || v.uncertain() || !v.runs() || v.suspended()} /> : null}
      </div>
      {v.spec() ? <p>{t['integration.published']} <code>{v.spec()}</code></p> : null}
      {v.suspended() ? <p role="status">{t['integration.suspended']}</p> : null}
    </section> : null}

    <section>
      <h2>{t['integration.runs']}</h2>
      {!v.runs() ? null : !v.runs()!.length ? <p data-testid="integration-empty-runs">{t['integration.emptyRuns']}</p>
        : <table aria-label={t['integration.runs']}>
          <thead><tr>
            <th scope="col">{t['integration.run']}</th><th scope="col">{t['integration.status']}</th>
            <th scope="col">{t['integration.input']}</th><th scope="col">{t['integration.accepted']}</th>
            <th scope="col">{t['integration.rejected']}</th><th scope="col">{t['integration.unknown']}</th>
            <th scope="col">{t['integration.details']}</th>
          </tr></thead>
          <tbody>{v.runs()!.map(row => <tr data-testid="integration-run-row">
            <td data-label={t['integration.run']}><code title={row.runId}>{row.runId.slice(0, 8)}…</code></td>
            <td data-label={t['integration.status']}><code>{row.status}</code></td>
            <td data-label={t['integration.input']}>{number(row.inputCount)}</td>
            <td data-label={t['integration.accepted']}>{number(row.accepted)}</td>
            <td data-label={t['integration.rejected']}>{number(row.rejected)}</td>
            <td data-label={t['integration.unknown']}>{number(row.unknown)}</td>
            <td data-label={t['integration.details']}><div class="ow-di-actions">
              <Action id="show-quality" label={t['integration.quality']} invoke={() => v.inspect('quality', row)} disabled={v.busy()} />
              <Action id="show-lineage" label={t['integration.lineage']} invoke={() => v.inspect('lineage', row)} disabled={v.busy()} />
            </div></td>
          </tr>)}</tbody>
        </table>}
    </section>
    {v.quality() ? <section data-testid="integration-quality"><h2>{t['integration.quality']}</h2>
      <pre tabindex={0}>{v.quality()}</pre></section> : null}
    {v.lineage() ? <section data-testid="integration-lineage"><h2>{t['integration.lineage']}</h2>
      <pre tabindex={0}>{v.lineage()}</pre></section> : null}
  </article>;
}

export function register(host: IntegrationHost) {
  if (host.pluginId !== ID || host.renderer !== 'zeus-v1' || host.signal.aborted
    || !Object.hasOwn(messages, host.locale)) throw new Error('INVALID_HOST');
  let mounted = false;
  function mount(container: HTMLElement) {
    if (mounted || host.signal.aborted || container.hasChildNodes()) throw new Error('INVALID_MOUNT');
    let disposed = false;
    const active = () => !disposed && !host.signal.aborted;
    const stop = render(() => <Integration host={host} active={active} />, container);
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
    components: { 'integration-page': mount },
    navigation: { 'data-integration-nav': { label: messages[host.locale]['integration.title'], order: 31 } },
  };
}

const remotes = window as Window & { __OPSWEAVE_REMOTES__?: Record<string, unknown> };
remotes.__OPSWEAVE_REMOTES__ ??= Object.create(null) as Record<string, unknown>;
if (Object.hasOwn(remotes.__OPSWEAVE_REMOTES__, ID)) throw new Error('DUPLICATE_PLUGIN');
remotes.__OPSWEAVE_REMOTES__['opsweave.data-integration'] = { register };
