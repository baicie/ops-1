import { createSignal, For, render, type JSXValue } from '@zeus-js/zeus';
import { Action, editor, Feedback } from './controls';
import { Detail } from './detail';
import { messages } from './messages';
import { DATASETS, PLUGIN, dataset, fields, items, json, parse, starter, type Dataset } from './model';
import { resource, session, type DataHost } from './session';
import style from './style.css?inline';
export type { DataHost } from './session';

function CatalogPage({ host, active }: { host: DataHost; active: () => boolean }): JSXValue {
  const [selected, select] = createSignal<{ data: Dataset; key: number }[]>([]);
  const [name, setName] = createSignal('');
  const [schemaCount, countSchemas] = createSignal<number | null>(null);
  const [lineageCount, countBatches] = createSignal<number | null>(null);
  const config = editor(json(starter));
  let generation = 0;
  function close() {
    select([]);
    countSchemas(null);
    countBatches(null);
  }
  const ctx = session(host, active, () => {
    close();
    list.reset();
    setName('');
    config.reset(json(starter));
  });
  const list = resource<Dataset[]>(ctx);
  const { t, num, time } = ctx;
  const open = (data: Dataset) => {
    if (!active() || ctx.writing()) return;
    close();
    select([{ data, key: ++generation }]);
  };
  async function refresh(id?: string) {
    if (!active() || ctx.writing() || list.busy()) return;
    const target = id ?? selected()[0]?.data.datasetId;
    close();
    ctx.reset();
    const rows = await list.load(DATASETS, items(dataset, 'datasetId', 100));
    const row = rows?.find(item => item.datasetId === target);
    if (row) open(row);
  }
  async function create() {
    const label = name().trim();
    if (!label || label.length > 128 || ctx.locked() || !list.data()) return;
    const parsed = parse(config.read());
    if (!fields(parsed)) { ctx.setNotice('catalog.invalidFields'); return; }
    const result = await ctx.write(DATASETS, {
      name: label, fields: parsed, retentionPolicy: { mode: 'RETAIN', maxRecords: 10000, maxBytes: 16777216 },
    }, value => {
      const row = dataset(value);
      return row?.name === label && row.schemaRevision === 1 ? row : null;
    });
    if (!result) return;
    setName('');
    config.reset(json(starter));
    await refresh(result.datasetId);
  }
  const count = (n: number | null | undefined) => n == null ? t[selected().length ? 'catalog.unknown' : 'catalog.select'] : num(n);
  void refresh();

  return <article class="ow-catalog" data-testid="catalog-page" lang={host.locale}>
    <style>{style}</style>
    <header><div><small>{host.pluginId} · {t['catalog.activation']} {num(host.activationRevision)}</small>
      <h1>{t['catalog.title']}</h1><p>{t['catalog.about']}</p></div>
      <Action id="catalog-refresh" label={t['catalog.refresh']} run={() => refresh()} disabled={ctx.writing() || list.busy()} />
    </header>
    <dl>
      <div><dt>{t['catalog.datasets']}</dt><dd>{list.data() ? num(list.data()!.length) : t['catalog.unknown']}</dd></div>
      <div><dt>{t['catalog.schemas']}</dt><dd>{count(schemaCount())}</dd></div>
      <div><dt>{t['catalog.batches']}</dt><dd>{count(lineageCount())}</dd></div>
    </dl>
    {ctx.notice() || ctx.uncertain() ? <div role="alert" data-testid="catalog-notice">
      {ctx.notice() ? <span>{t[ctx.notice()!]}</span> : null}
      {ctx.uncertain() ? <span>{t['catalog.uncertain']}</span> : null}
    </div> : null}
    {ctx.writing() ? <p role="status">{t['catalog.saving']}</p> : null}
    <section>
      <h2>{t['catalog.datasets']}</h2>
      <Feedback ctx={ctx} source={list} id="catalog-list" retry={() => refresh()} />
      {list.data()?.length === 0 ? <p data-testid="catalog-empty">{t['catalog.empty']}</p> : null}
      {list.data()?.length ? <table>
        <thead><tr><th>{t['catalog.name']}</th><th>{t['catalog.schema']}</th>
          <th>{t['catalog.owner']}</th><th>{t['catalog.updated']}</th></tr></thead>
        <tbody>{(list.data() ?? []).map(row => <tr data-dataset-id={row.datasetId}>
          <td data-label={t['catalog.name']}><button type="button" class="dc-link" disabled={ctx.writing()}
            aria-pressed={row.datasetId === selected()[0]?.data.datasetId ? 'true' : 'false'} onClick={() => open(row)}>{row.name}</button></td>
          <td data-label={t['catalog.schema']}>r{num(row.schemaRevision)}</td>
          <td data-label={t['catalog.owner']}>{row.ownerPluginId}</td>
          <td data-label={t['catalog.updated']}>{time(row.updatedAt)}</td>
        </tr>)}</tbody>
      </table> : null}
    </section>
    {list.data() ? <section>
      <h2>{t['catalog.create']}</h2><p>{t['catalog.guidance']}</p>
      <div class="dc-form">
        <label>{t['catalog.name']}<input data-testid="catalog-dataset-name" maxlength={128} value={name()} disabled={ctx.locked()}
          onInput={(event: Event) => setName((event.currentTarget as HTMLInputElement).value)} /></label>
        <label>{t['catalog.fields']}<textarea rows={6} data-testid="catalog-dataset-fields" disabled={ctx.locked()}
          ref={config.ref} onInput={config.input} spellcheck={false} /></label>
        <Action id="catalog-create-dataset" label={t['catalog.create']} primary disabled={!name().trim() || ctx.locked()} run={create} />
      </div>
    </section> : null}
    <For each={selected()} by={entry => entry.key}>
      {entry => <Detail ctx={ctx} row={entry.data} onSchemas={countSchemas} onBatches={countBatches}
        refresh={() => refresh(entry.data.datasetId)} />}
    </For>
  </article>;
}

export function register(host: DataHost) {
  if (host.pluginId !== PLUGIN || host.renderer !== 'zeus-v1' || host.signal.aborted
    || !Object.hasOwn(messages, host.locale)) throw new Error('INVALID_HOST');
  let mounted = false;
  function mount(container: HTMLElement) {
    if (mounted || host.signal.aborted || container.hasChildNodes()) throw new Error('INVALID_MOUNT');
    let disposed = false;
    const active = () => !disposed && !host.signal.aborted;
    const stop = render(() => <CatalogPage host={host} active={active} />, container);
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
    components: { 'catalog-page': mount },
    navigation: { 'data-catalog-nav': { label: messages[host.locale]['catalog.title'], order: 30 } },
  };
}

const registry = window as Window & { __OPSWEAVE_REMOTES__?: Record<string, unknown> };
registry.__OPSWEAVE_REMOTES__ ??= Object.create(null) as Record<string, unknown>;
if (Object.hasOwn(registry.__OPSWEAVE_REMOTES__, PLUGIN)) throw new Error('DUPLICATE_PLUGIN');
registry.__OPSWEAVE_REMOTES__['opsweave.data-catalog'] = { register };
