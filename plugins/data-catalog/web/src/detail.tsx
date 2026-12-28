import { createSignal, type JSXValue } from '@zeus-js/zeus';
import { Action, editor, Feedback } from './controls';
import { DATASETS, fields, json, parse, record, records, schema, schemas, type Dataset, type Schema } from './model';
import { Quality } from './quality';
import { LineageView } from './lineage';
import { resource, type Context } from './session';

export function Detail(props: {
  ctx: Context; row: Dataset; onSchemas: (n: number) => void; onBatches: (n: number) => void; refresh: () => void;
}): JSXValue {
  const { ctx, row } = props;
  const { t, num } = ctx;
  const path = DATASETS + '/' + row.datasetId;
  const base = row.schemaRevision;
  const config = editor('');
  const history = resource<Schema[]>(ctx);
  const preview = resource<unknown[]>(ctx);
  const diff = resource<{ compatible: boolean }>(ctx);
  const [draft, setDraft] = createSignal<Schema | null>(null);
  const published = () => history.data()?.find(item => item.schemaRevision === base && item.status === 'PUBLISHED');
  const state = () => history.busy() ? 'loading' : published() ? 'ready' : 'unavailable';
  async function read() {
    const rows = await history.load(path + '/schemas', schemas);
    if (!rows) return;
    props.onSchemas(rows.length);
    config.reset(json(published()?.fields ?? []));
  }
  async function compare() {
    const revision = draft()?.schemaRevision;
    if (revision) await diff.load(path + '/schemas/' + revision + '/diff?against=' + base, data =>
      record(data) && data.fromRevision === base && data.toRevision === revision && typeof data.compatible === 'boolean'
        && Array.isArray(data.changes) ? data as { compatible: boolean } : null);
  }
  async function createDraft() {
    if (!published() || ctx.locked() || diff.busy()) return;
    const value = parse(config.read());
    if (!fields(value)) { ctx.setNotice('catalog.invalidFields'); return; }
    const result = await ctx.write(path + '/schemas/drafts', { baseRevision: base, fields: value }, data => {
      const item = schema(data);
      return item?.status === 'DRAFT' && item.schemaRevision > base ? item : null;
    });
    if (!result) return;
    const rows = [result, ...(history.data() ?? []).filter(item => item.schemaRevision !== result.schemaRevision)];
    history.reset(rows);
    props.onSchemas(rows.length);
    setDraft(result);
    await compare();
  }
  async function publish() {
    const row = draft();
    if (!row || !diff.data()?.compatible || ctx.locked()) return;
    const result = await ctx.write(path + '/schemas/' + row.schemaRevision + '/publish', {}, data => {
      const item = schema(data);
      return item?.status === 'PUBLISHED' && item.schemaRevision === row.schemaRevision && item.digest === row.digest ? item : null;
    });
    if (result) props.refresh();
  }
  const loadRecords = () => preview.load(path + '/records?limit=100', records);
  void read();
  return <div class="dc-stack" data-testid="catalog-dataset-detail">
    <section>
      <header><h2>{row.name}</h2><small data-testid="catalog-dataset-id">{t['catalog.datasetId']} · {row.datasetId}</small></header>
      <h3>{t['catalog.schemas']}</h3>
      <Feedback ctx={ctx} source={history} id="catalog-schemas" retry={read} />
      {history.data() ? <pre tabindex={0} data-testid="catalog-schema-revisions">{json(history.data())}</pre> : null}
      {history.data() && !published() ? <p role="alert">{t['catalog.noBase']}</p> : null}
      <div class="dc-form">
        <label>{t['catalog.draft']} · {t['catalog.base']} r{num(base)}
          <textarea rows={7} data-testid="catalog-draft-fields" data-draft-state={state()}
            ref={config.ref} onInput={(e: Event) => { config.input(e); setDraft(null); diff.reset(); }}
            disabled={ctx.locked() || !published() || diff.busy()} spellcheck={false} />
        </label>
        <div class="dc-actions">
          <Action id="catalog-create-draft" label={t['catalog.createDraft']} run={createDraft}
            disabled={ctx.locked() || !published() || diff.busy() || !!draft()} />
          {draft() && diff.data()?.compatible ? <Action id="catalog-publish-draft" primary disabled={ctx.locked()}
            label={t['catalog.publish'] + ' r' + num(draft()!.schemaRevision)} run={publish} /> : null}
        </div>
      </div>
      <Feedback ctx={ctx} source={diff} id="catalog-diff" retry={compare} />
      {diff.data() ? <><h3>{t['catalog.diff']}</h3><pre tabindex={0} data-testid="catalog-schema-diff">{json(diff.data())}</pre></> : null}
      <Action id="catalog-load-records" label={t['catalog.records']} run={loadRecords} disabled={preview.busy() || ctx.writing()} />
      <Feedback ctx={ctx} source={preview} id="catalog-records" retry={loadRecords} />
      {preview.data() ? <pre tabindex={0} data-testid="catalog-records">
        {preview.data()?.length ? json(preview.data()) : t['catalog.noRecords']}
      </pre> : null}
    </section>
    <Quality ctx={ctx} row={row} ready={() => !!published()} />
    <LineageView ctx={ctx} row={row} onCount={props.onBatches} />
  </div>;
}
