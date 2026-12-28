import { createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import type { IncidentEvidence } from '../../../../src/types.ops';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { incidentPath, isEvidence, needsReadback, segment, statusOf, validId } from '../../resources/incidents';
import { t } from '../../i18n';
import type { Actions } from './actions';
import { Modal, button, date, number, statusText } from './controls';

import { availabilityKey, canSave, collectState, isStale, outcomeKey, type CollectionResult as Collection } from '../../../../src/incident-collect';

const gateway = '/api/v1/gateway/opsweave.zabbix-source/api/zabbix-source';
const outcomes: Record<string, MessageKey> = {
  OK: 'incidents.collect.outcome.ok', EMPTY: 'incidents.collect.outcome.empty', NO_DATA: 'incidents.collect.outcome.noData',
  PARTIAL: 'incidents.collect.outcome.partial', UNKNOWN: 'incidents.collect.outcome.unknown',
  TIMEOUT: 'incidents.collect.outcome.timeout', UNAVAILABLE: 'incidents.collect.outcome.unavailable',
};
interface Source { sourceId: string; name: string; status: string }
interface Host { hostId: string; name: string; available: string }
interface Item { itemId: string; key: string; name?: string; valueType: string }
interface Items<T> { items: T[] }
interface Attested {
  evidence: {
    kind: string; source: string; collectedAt: string; contentRef: string;
    content: { contentType: string; body: string };
    attestation: { adapterId: string; issuedAt: string; signature: string };
  };
}
const numeric = (item: Item) => item.valueType === 'FLOAT' || item.valueType === 'INTEGER';
const valueOf = (event: Event) => (event.currentTarget as HTMLSelectElement).value;

export function Collect(props: { actions: Actions; close(): void }): JSXValue {
  const a = props.actions;
  const host = a.host;
  const id = a.row().id;
  const [source, setSource] = createSignal('');
  const [target, setHost] = createSignal('');
  const [chosen, setItems] = createSignal<string[]>([]);
  const [hours, setHours] = createSignal(1);
  const [result, display] = createSignal<Collection | null>(null);
  const [error, fail] = createSignal<MessageKey | null>(null);
  const [stage, setStage] = createSignal<'initial' | 'collecting' | 'submitPending' | 'submitConflict' | 'saved' | 'forbidden' | 'uncertain'>('initial');
  const [now, setNow] = createSignal(Date.now());
  const timer = window.setInterval(() => setNow(Date.now()), 30_000);
  let generation = 0;
  let disposed = false;
  let owner = new AbortController();
  onCleanup(() => { disposed = true; generation++; owner.abort(); window.clearInterval(timer); });
  const sources = host.read<Items<Source>>('incident.sources', () => gateway + '/sources',
    body => Array.isArray(body?.items) && body.items.every(item => validId(item.sourceId)));
  const path = () => gateway + '/sources/' + segment(source());
  const hosts = host.read<Items<Host>>('incident.hosts', () => source() ? path() + '/hosts' : null,
    body => Array.isArray(body?.items) && body.items.every(item => validId(item.hostId)));
  const items = host.read<Items<Item>>('incident.items', () => source() && target() ? path() + '/items?hostId=' + segment(target()) : null,
    body => Array.isArray(body?.items) && body.items.every(item => validId(item.itemId)));
  const selected = () => sources.data()?.items.find(item => item.sourceId === source());
  const saving = () => stage() === 'submitPending';
  const stale = () => !!result() && isStale(result()!.observedAt, now());
  const state = () => {
    if (sources.busy()) return 'loading';
    if (sources.error()) return statusOf(sources.error()) === 403 ? 'forbidden' : 'unavailable';
    if (!sources.data()?.items.length) return 'noSources';
    if (stage() !== 'initial') return stage();
    return collectState({ sourceStatus: 'ready', collection: result(), submit: 'idle', cancelled: false, now: now() });
  };
  const reset = () => {
    generation++;
    owner.abort();
    owner = new AbortController();
    display(null);
    fail(null);
    setStage('initial');
  };
  const close = () => { if (!saving()) { generation++; props.close(); } };
  const toggle = (item: Item) => {
    if (!numeric(item) || saving()) return;
    const ids = chosen();
    if (!ids.includes(item.itemId) && ids.length >= 20) return;
    reset();
    setItems(ids.includes(item.itemId) ? ids.filter(value => value !== item.itemId) : [...ids, item.itemId]);
  };
  const active = (seq: number) => !disposed && seq === generation && host.current() && a.row()?.id === id && a.capabilities().canAddEvidence;
  const collect = async () => {
    const ids = chosen();
    if (a.locked() || !selected() || !ids.length || ids.length > 20 || !ids.every(key =>
      items.data()?.items.some(item => item.itemId === key && numeric(item)))) return;
    reset();
    const seq = generation;
    setStage('collecting');
    const end = Date.now();
    const window = { from: new Date(end - hours() * 3_600_000).toISOString(), to: new Date(end).toISOString() };
    const response = await host.post<Collection>(path() + '/collect', { itemIds: ids, window }, value =>
      validId(value?.collectionId) && value.sourceId === source() && Object.hasOwn(outcomes, value.outcome)
      && value.requestedItems === ids.length && Number.isInteger(value.answeredItems) && value.answeredItems >= 0 && value.answeredItems <= ids.length
      && Array.isArray(value.series) && value.series.every(series => ids.includes(series.itemId) && Array.isArray(series.samples))
      && Number.isFinite(Date.parse(value.observedAt)) && Array.isArray(value.clamped) && typeof value.contentRef === 'string',
    { gateway: true, owner: owner.signal, active: () => active(seq) });
    if (!active(seq)) return;
    if (!response || !response.ok) {
      fail('incidents.collect.errors.collect');
      setStage(response && statusOf(response.error) === 403 ? 'forbidden' : 'initial');
      return;
    }
    setStage('initial');
    setNow(Date.now());
    display(response.value);
  };
  const savable = () => canSave(result()) && stage() === 'initial';
  const save = async () => {
    const collection = result();
    if (!collection || !savable() || a.locked()) return;
    setStage('submitPending');
    const seq = ++generation;
    const current = () => active(seq) && result() === collection;
    const signed = await host.post<Attested>(gateway + '/collections/' + segment(collection.collectionId) + '/attestation',
      { incidentId: id, kind: 'METRIC_SNAPSHOT' }, response => {
        const item = response?.evidence;
        return item?.kind === 'METRIC_SNAPSHOT' && item.contentRef === collection.contentRef
          && item.source === 'zabbix:' + collection.sourceId && Date.parse(item.collectedAt) === Date.parse(collection.observedAt)
          && item.content?.contentType === 'application/json' && typeof item.content.body === 'string' && !!item.content.body
          && new TextEncoder().encode(item.content.body).byteLength <= 65536 && !!item.attestation?.signature;
      }, { gateway: true, owner: owner.signal, active: current });
    if (!current()) return;
    if (!signed || !signed.ok || !host.canAct()) {
      setStage(signed && !signed.ok && statusOf(signed.error) === 403 ? 'forbidden' : 'uncertain');
      fail('incidents.collect.errors.contract');
      return;
    }
    // Forward only the signed fields. In particular a plugin cannot set verifiedTrust.
    const { kind, source: provenance, collectedAt, contentRef, content, attestation } = signed.value.evidence;
    const saved = await host.post<IncidentEvidence>(incidentPath(id) + '/evidence', {
      kind, source: provenance, collectedAt, contentRef, content: { contentType: content.contentType, body: content.body }, attestation,
    }, value => isEvidence(value, id) && value.contentRef === contentRef, { owner: owner.signal, active: current });
    if (!current()) return;
    if (!saved || !saved.ok) {
      setStage(saved && statusOf(saved.error) === 409 ? 'submitConflict' : 'uncertain');
      fail('incidents.collect.errors.save');
      if (saved && needsReadback(saved.error)) a.refresh();
      return;
    }
    setStage('saved');
    a.success('incidents.collect.saved');
  };
  const snapshot = () => result()?.snapshot;
  return (
    <Modal title="incidents.collect.title" id="incident-collect" close={close}>
      <div class="grid min-w-0 gap-3 [overflow-wrap:anywhere]" data-testid="incident-collect" data-collect-state={state()}>
        {state() === 'loading' ? <p data-testid="incident-collect-loading">{t('aria.loading')}</p>
          : state() === 'forbidden' ? <p data-testid="incident-collect-forbidden">{t('incidents.collect.forbidden')}</p>
          : sources.error() ? <p data-testid="incident-collect-unavailable">{t('incidents.collect.unavailable')}</p>
          : state() === 'noSources' ? <p data-testid="incident-collect-empty">{t('incidents.collect.emptySources')}</p>
          : (
            <div class="grid gap-3">
              <label>{t('incidents.collect.source')}
                <select class="w-full" data-testid="incident-collect-source" disabled={saving()} value={source()}
                  onChange={(event: Event) => { reset(); setItems([]); setHost(''); setSource(valueOf(event)); }}>
                  <option value="">{t('incidents.collect.sourcePlaceholder')}</option>
                  {(sources.data()?.items ?? []).map(item => <option value={item.sourceId} selected={source() === item.sourceId}>{item.name}</option>)}
                </select>
              </label>
              {selected() ? <p data-testid="incident-collect-source-status">{selected()!.name} · {statusText(selected()!.status)}</p> : null}
              <label>{t('incidents.collect.host')}
                <select class="w-full" data-testid="incident-collect-host" disabled={saving() || !hosts.data()} value={target()}
                  onChange={(event: Event) => { reset(); setItems([]); setHost(valueOf(event)); }}>
                  <option value="">{t('incidents.collect.hostPlaceholder')}</option>
                  {(hosts.data()?.items ?? []).map(item => <option value={item.hostId} selected={target() === item.hostId}>{item.name} · {t(availabilityKey(item.available))}</option>)}
                </select>
              </label>
              {hosts.error() ? statusOf(hosts.error()) === 403 ? <p data-testid="incident-collect-hosts-forbidden">{t('incidents.collect.hostsForbidden')}</p>
                : <p data-testid="incident-collect-hosts-unavailable">{t('incidents.collect.hostsUnavailable')}</p> : null}
              <div role="group" data-testid="incident-collect-items" aria-label={t('incidents.collect.items')}>
                <p>{t('incidents.collect.itemsHint', { count: number(20) })}</p>
                {items.error() ? statusOf(items.error()) === 403 ? <p data-testid="incident-collect-items-forbidden">{t('incidents.collect.itemsForbidden')}</p>
                  : <p data-testid="incident-collect-items-unavailable">{t('incidents.collect.itemsUnavailable')}</p>
                  : items.data() && !items.data()!.items.length ? <p data-testid="incident-collect-items-empty">{t('incidents.collect.noItems')}</p>
                  : <div class="grid gap-2" data-testid="incident-collect-item-list">
                    {(items.data()?.items ?? []).map(item => <label class="ow-telemetry-choice">
                      <input type="checkbox" data-testid={'incident-collect-item-' + item.itemId} checked={chosen().includes(item.itemId)}
                        disabled={saving() || !numeric(item) || (!chosen().includes(item.itemId) && chosen().length >= 20)} onChange={() => toggle(item)} />
                      {item.name ?? item.key} {!numeric(item) ? t('incidents.collect.unsupportedItem') : null}
                    </label>)}
                  </div>}
              </div>
              <label>{t('incidents.collect.window')}
                <select data-testid="incident-collect-window" disabled={saving()} value={hours() + 'h'}
                  onChange={(event: Event) => { reset(); setHours(valueOf(event) === '24h' ? 24 : valueOf(event) === '6h' ? 6 : 1); }}>
                  <option value="1h">{t('incidents.collect.window1h')}</option>
                  <option value="6h">{t('incidents.collect.window6h')}</option>
                  <option value="24h">{t('incidents.collect.window24h')}</option>
                </select>
              </label>
              <p data-testid="incident-collect-target">{t('incidents.collect.target', { id })}</p>
            </div>
          )}
        {result() && stage() !== 'forbidden' ? <section role="status" class="panel grid gap-2 p-3" data-testid="incident-collect-result" data-outcome={result()!.outcome}>
          <strong data-testid="incident-collect-outcome">{t(outcomeKey(result()!.outcome))}</strong>
          <time data-testid="incident-collect-observed">{date(result()!.observedAt)}</time>
          {stale() ? <p data-testid="incident-collect-stale">{t('incidents.collect.stale')}</p> : null}
          <p data-testid="incident-collect-collected-from">{t('incidents.collect.collectedFrom', { source: selected()?.name ?? source() })}</p>
          <p>{t('incidents.collect.counts', { answered: number(result()!.answeredItems), requested: number(result()!.requestedItems),
            samples: number(result()!.series.reduce((n, item) => n + item.samples.length, 0)) })}</p>
          {result()!.clamped.length ? <p data-testid="incident-collect-clamped">{t('incidents.collect.clamped', { fields: result()!.clamped.join(', ') })}</p> : null}
          {snapshot()?.truncated ? <p data-testid="incident-collect-truncated">{t('incidents.collect.truncated', {
            returned: number(snapshot()!.returnedSamples), requested: number(snapshot()!.requestedSamples), original: number(snapshot()!.originalBytes),
          })}</p> : null}
          <code data-testid="incident-collect-content-ref">{result()!.contentRef}</code>
          {result()!.outcome === 'TIMEOUT' ? <p data-testid="incident-collect-timeout">{t('incidents.collect.timeout')}</p> : null}
          {result()!.outcome === 'UNKNOWN' ? <p data-testid="incident-collect-unknown">{t('incidents.collect.unknown')}</p> : null}
          {['UNAVAILABLE', 'UNKNOWN'].includes(result()!.outcome) ? <p data-testid="incident-collect-no-answer">{t('incidents.collect.noAnswer')}</p> : null}
        </section> : null}
        {stage() === 'submitConflict' ? <p data-testid="incident-collect-conflict">{t('incidents.collect.conflict')}</p> : null}
        {stage() === 'saved' ? <p data-testid="incident-collect-saved">{t('incidents.collect.saved')}</p> : null}
        {error() ? <p role="alert" data-testid={error() === 'incidents.collect.errors.collect' ? 'incident-collect-collect-error' : 'incident-collect-error'}>{t(error()!)}</p> : null}
        <div class="flex flex-wrap justify-end gap-2" data-testid="incident-collect-actions">
          <button class={button} type="button" data-testid="incident-collect-cancel" disabled={saving()} onClick={close}>{t('action.cancel')}</button>
          <button class={button} type="button" data-testid="incident-collect-run" disabled={a.locked() || !chosen().length || saving()} onClick={() => void collect()}>{t('incidents.collect.run')}</button>
          <button class={button} type="button" data-testid="incident-collect-save" disabled={a.locked() || !savable()} onClick={() => void save()}>{t('incidents.collect.save')}</button>
        </div>
      </div>
    </Modal>
  );
}
