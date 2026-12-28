import type { JSXValue } from '@zeus-js/zeus';
import { Action, Feedback } from './controls';
import { batch, DATASETS, json, lineage, type Batch, type Dataset, type Lineage } from './model';
import { resource, type Context } from './session';

export function LineageView(props: { ctx: Context; row: Dataset; onCount: (n: number) => void }): JSXValue {
  const { ctx, row } = props;
  const { t, num, time } = ctx;
  const base = DATASETS + '/' + row.datasetId + '/lineage';
  const list = resource<Batch>(ctx);
  const detail = resource<Lineage>(ctx);
  const rows = () => list.data()?.items ?? [];
  const consumed = new Set<string>();
  let selected = '';
  async function more() {
    if (list.busy()) return;
    const cursor = list.data()?.nextCursor;
    const page = await list.load(base + '?limit=50' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), value => {
      const next = batch(row.datasetId)(value);
      if (!next || (next.nextCursor && (consumed.has(next.nextCursor) || next.nextCursor === cursor))) return null;
      const seen = new Set(rows().map(item => item.lineageId));
      return { items: [...rows(), ...next.items.filter(item => !seen.has(item.lineageId))], nextCursor: next.nextCursor };
    }, true);
    if (page) {
      if (cursor) consumed.add(cursor);
      props.onCount(page.items.length);
    }
  }
  function open(id: string) {
    selected = id;
    void detail.load(base + '/' + id, value => {
      const item = lineage(row.datasetId)(value);
      return item?.lineageId === id ? item : null;
    });
  }
  void more();
  return <section>
    <h3>{t['catalog.lineage']}</h3><p>{t['catalog.trace']}</p>
    <Feedback ctx={ctx} source={list} id="catalog-lineage" retry={more} />
    {list.data() && !rows().length ? <p>{t['catalog.noLineage']}</p> : null}
    {rows().length ? <table><thead><tr>
      <th>{t['catalog.source']}</th><th>{t['catalog.pipeline']}</th><th>{t['catalog.job']}</th>
      <th>{t['catalog.accepted']}</th><th>{t['catalog.rejected']}</th><th>{t['catalog.metadata']}</th><th>{t['catalog.time']}</th>
    </tr></thead><tbody>{rows().map(item => <tr data-lineage-id={item.lineageId}>
      <td data-label={t['catalog.source']}><button type="button" class="dc-link"
        onClick={() => open(item.lineageId)}>{item.sourceIdentity ?? item.sourceBatchKey}</button></td>
      <td data-label={t['catalog.pipeline']}>{item.pipeline ? item.pipeline.pipelineId + ' · ' +
        (item.pipeline.revision ? 'r' + num(item.pipeline.revision) : t['catalog.unknown']) : t['catalog.unknown']}</td>
      <td data-label={t['catalog.job']}>{item.job?.jobId ?? t['catalog.unknown']}</td>
      <td data-label={t['catalog.accepted']}>{num(item.accepted)}</td>
      <td data-label={t['catalog.rejected']}>{num(item.rejected)}</td>
      <td data-label={t['catalog.metadata']}>{ctx.code(item.metadataStatus)}</td>
      <td data-label={t['catalog.time']}>{time(item.occurredAt)}</td>
    </tr>)}</tbody></table> : null}
    {list.data()?.nextCursor && !list.error() ? <Action id="catalog-lineage-more" label={t['catalog.more']}
      disabled={list.busy()} run={more} /> : null}
    <Feedback ctx={ctx} source={detail} id="catalog-lineage-detail" retry={() => open(selected)} />
    {detail.data() ? <>
      <header><h4>{t['catalog.detail']}</h4><Action id="catalog-lineage-close" label={t['catalog.close']} run={() => detail.reset()} /></header>
      <pre tabindex={0} data-testid="catalog-lineage-detail">{json(detail.data())}</pre>
    </> : null}
    {list.data() ? <pre tabindex={0} data-testid="catalog-lineage">{json(rows())}</pre> : null}
  </section>;
}
