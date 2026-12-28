import { createEffect, createMemo, createSignal, For, type JSXValue } from '@zeus-js/zeus';
import { useLocation, useRouter } from '@zeus-js/router';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import type { AuditList } from '@opsweave/platform-client/audit-scope';
import { detailFact, subjectName, type PresentedRow } from '../../src/activity-facts';
import { locale, t } from './messages';
import { useSession } from './session';
import { statusForCode } from '@opsweave/ui/status-tone';
import { Button } from './ui/button';
import {
  activityPath, actorLabel, initialFilters, PAGE_SIZE, ranges, subjectFromSearch,
  subjectLink, subjects, summarize, WINDOW, type Filters,
} from './activity-model';
import { useActivityRead } from './activity-read';
import './activity.css';

const count = (value: number) => new Intl.NumberFormat(locale()).format(value);
const date = (value: string) => new Intl.DateTimeFormat(locale(), {
  dateStyle: 'medium', timeStyle: 'long', timeZone: 'UTC',
}).format(new Date(value));

function age(at: string) {
  const seconds = Math.round((Date.parse(at) - Date.now()) / 1000);
  const format = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto', style: 'short' });
  for (const [step, unit] of [[86400, 'day'], [3600, 'hour'], [60, 'minute']] as const) {
    if (Math.abs(seconds) >= step) return format.format(Math.trunc(seconds / step), unit);
  }
  return format.format(seconds, 'second');
}

function outcome(code: string) {
  return t(statusForCode(code)?.labelKey ?? 'status.unknown');
}

function Outcome(props: { code: string }): JSXValue {
  return <strong class="audit-result" data-status={props.code} title={props.code}
    data-tone={statusForCode(props.code)?.tone ?? 'unknown'}>{outcome(props.code)}</strong>;
}

function Entity(props: { kind: string; id: string }): JSXValue {
  const href = () => subjectLink(props.kind, props.id);
  return href() ? <a href={href()!}><code>{props.id}</code></a> : <code>{props.id}</code>;
}

function Detail(props: { row: PresentedRow }): JSXValue {
  const row = () => props.row;
  const event = () => row().event;
  const details = () => Object.entries(event().details);
  return (
    <div class="audit-detail" data-testid="activity-detail">
      <dl class="audit-facts">
        <dt>{t('activity.detail.subject')}</dt>
        <dd><code>{event().subjectType}</code> <Entity kind={event().subjectType} id={event().subjectId} /></dd>
        <dt>{t('table.actor')}</dt>
        <dd><code>{event().actorType}</code> <code>{event().actorId}</code></dd>
        <dt>{t('activity.detail.outcome')}</dt>
        <dd><Outcome code={event().result} /> <code>{event().action}</code></dd>
        <dt>{t('activity.detail.exact')}</dt>
        <dd>{date(event().occurredAt)} <code>{event().occurredAt}</code></dd>
        <dt>{t('activity.detail.eventId')}</dt><dd><code>{event().id}</code></dd>
        {event().requestId ? <><dt>{t('activity.detail.request')}</dt><dd><code>{event().requestId}</code></dd></> : null}
        {row().count > 1 ? <><dt>{t('activity.detail.folded')}</dt>
          <dd>{t('activity.detail.foldedCount', { count: count(row().count) })}</dd></> : null}
      </dl>
      {row().count > 1 ? (
        <ol data-testid="activity-members">
          {row().members.map(member => (
            <li><code>{member.occurredAt}</code> {detailFact(member)?.value ?? subjectName(member)}</li>
          ))}
        </ol>
      ) : null}
      {details().length ? (
        <div>
          <h3>{t('activity.detail.payload')}</h3>
          <dl class="audit-facts" data-testid="activity-payload">
            {details().map(entry => (
              <>
                <dt><code>{entry[0]}</code></dt>
                <dd>{typeof entry[1] === 'string' && (entry[0] === 'pluginId' || entry[0] === 'pipelineId')
                  ? <Entity kind={entry[0] === 'pluginId' ? 'plugin' : 'pipeline'} id={entry[1]} />
                  : <code>{typeof entry[1] === 'string' ? entry[1] : JSON.stringify(entry[1])}</code>}
                </dd>
              </>
            ))}
          </dl>
          <pre>{JSON.stringify(event().details, null, 2)}</pre>
        </div>
      ) : null}
    </div>
  );
}

function EventRow(props: { row: PresentedRow; open: boolean; toggle: () => void }): JSXValue {
  const row = () => props.row;
  const event = () => row().event;
  const detailId = () => 'activity-detail-' + encodeURIComponent(event().id);
  let disclosure: HTMLElement | null = null;
  function close(event: KeyboardEvent) {
    if (event.key === 'Escape' && props.open) {
      props.toggle();
      disclosure?.focus();
    }
  }
  return (
    <tbody onKeyDown={close}>
      <tr data-row-key={row().foldKey} data-expanded={props.open ? 'true' : 'false'} onClick={() => props.toggle()}>
        <td data-identity-key={row().identityKey}>
          <strong>{row().name}</strong> <code title={event().subjectId}>{row().disambiguator}</code>
          <div class="audit-qualifier">
            <span data-actor={event().actorType}>{event().actorType} {row().actor.name}</span>
            {row().detail ? <span><code>{row().detail!.key}</code> {row().detail!.value}</span> : null}
          </div>
          {row().count > 1 ? <span class="muted">{t('table.runCount', { count: count(row().count) })}{' '}
            {t('table.runSpan', { first: age(row().firstAt), last: age(row().lastAt) })}</span> : null}
        </td>
        <td><Outcome code={event().result} /> <span class="muted">{event().action}</span></td>
        <td><time datetime={event().occurredAt} data-when={event().occurredAt} title={date(event().occurredAt)}>
          {age(event().occurredAt)} <span class="muted">{date(event().occurredAt)}</span>
        </time></td>
        <td>
          <button type="button" class="icon-btn" data-testid="activity-disclosure"
            aria-expanded={props.open ? 'true' : 'false'} data-expanded={props.open ? 'true' : 'false'} aria-controls={detailId()}
            aria-label={props.open ? t('activity.detail.collapse') : t('activity.detail.expand')}
            ref={(node: HTMLElement | null) => { disclosure = node; }}
            onClick={(e: Event) => { e.stopPropagation(); props.toggle(); }}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M3 6 8 11 13 6" stroke="currentColor" stroke-width="1.5" />
            </svg>
          </button>
        </td>
      </tr>
      {props.open ? <tr class="audit-expanded"><td id={detailId()} colspan={4}><Detail row={row()} /></td></tr> : null}
    </tbody>
  );
}

interface ChoiceProps {
  id: string;
  label: MessageKey;
  value: string;
  options: readonly (readonly [string, string])[];
  change: (value: string) => void;
}

function Choice(props: ChoiceProps): JSXValue {
  return (
    <select data-testid={props.id} aria-label={t(props.label)} value={props.value}
      onChange={(event: Event) => props.change((event.currentTarget as HTMLSelectElement).value)}>
      {props.options.map(entry => <option value={entry[0]} selected={entry[0] === props.value}>{entry[1]}</option>)}
    </select>
  );
}

const EMPTY: AuditList = { events: [], scope: null };

export function ActivityPage(): JSXValue {
  const session = useSession();
  const location = useLocation();
  const router = useRouter();
  const subject = createMemo(() => subjectFromSearch(location().search));
  const source = useActivityRead(session, subject);
  const [filters, setFilters] = createSignal<Filters>(initialFilters);
  const [filtersOpen, setFiltersOpen] = createSignal(false);
  const [expanded, setExpanded] = createSignal<string | null>(null);
  const [page, setPage] = createSignal(0);
  const grant = createMemo(() => session.state().epoch);
  const list = createMemo(() => source.sample()?.list ?? EMPTY);
  const model = createMemo(() => summarize(list(), filters(), subject(), Date.now()));
  // Keep the table and focused disclosure mounted when a poll replaces the list.
  const hasSample = createMemo(() => source.sample() !== null);
  const empty = createMemo(() => model().rows.length === 0);
  const paged = createMemo(() => model().pages > 1);
  const current = createMemo(() => Math.min(page(), model().pages - 1));
  const pageRows = createMemo(() => model().rows.slice(current() * PAGE_SIZE, (current() + 1) * PAGE_SIZE));
  const kinds = () => list().scope?.readableSubjectTypes.join(', ') ?? '';
  const controls = 'activity-filter-panel';
  let toggle: HTMLElement | null = null;
  let search: HTMLInputElement | null = null;

  // Zeus sets the value attribute. A user-edited input also has a dirty value
  // property, which must not survive a reset or identity change.
  createEffect(() => {
    const query = filters().query;
    if (search && search.value !== query) search.value = query;
  });

  createEffect(() => {
    grant();
    setFilters(initialFilters);
    setFiltersOpen(false);
    setPage(0);
    setExpanded(null);
  });
  createEffect(() => {
    subject();
    filters();
    setPage(0);
    setExpanded(null);
  });
  createEffect(() => {
    const visible = pageRows();
    setExpanded(id => visible.some(row => row.event.id === id) ? id : null);
  });

  function update(value: Partial<Filters>) {
    setFilters({ ...filters(), ...value });
  }
  function chooseSubject(value: string) {
    if (value !== subject()) void router.navigate(activityPath(value));
  }
  function reset() {
    setFilters(initialFilters);
    chooseSubject('');
  }
  function move(target: number) {
    setExpanded(null);
    setPage(target);
  }
  function options(key: 'eventType' | 'actor' | 'result', all: MessageKey) {
    const values = new Set(list().events.map(event => key === 'actor' ? actorLabel(event) : event[key]));
    if (filters()[key]) values.add(filters()[key]);
    return [['', t(all)] as const, ...Array.from(values).sort().map(value => [value, key === 'result' ? outcome(value) : value] as const)];
  }
  function closeFilters(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      setFiltersOpen(false);
      toggle?.focus();
    }
  }

  return (
    <section class="page-stack audit-ledger" data-testid="activity-page">
      <header class="page-header">
        <div><h1>{t('page.activity')}</h1><p class="muted">{t('activity.description')}</p></div>
        <Button testId="activity-refresh" label={source.error() ? t('action.retry') : t('action.refresh')}
          disabled={source.busy()} variant="secondary" onPress={source.refresh} />
      </header>
      <div class="audit-controls" data-testid="activity-filters">
        <input type="search" value={filters().query} data-testid="activity-search"
          ref={(node: HTMLInputElement | null) => { search = node; }}
          aria-label={t('activity.search.aria')} placeholder={t('activity.search.placeholder')}
          onInput={(e: Event) => update({ query: (e.currentTarget as HTMLInputElement).value })} />
        <button type="button" data-testid="activity-filter-toggle" class="audit-toggle"
          aria-controls={controls} aria-expanded={filtersOpen() ? 'true' : 'false'} data-active-count={model().active}
          ref={(node: HTMLElement | null) => { toggle = node; }} onClick={() => setFiltersOpen(!filtersOpen())}>
          {t('activity.filters.toggle')} {model().active ? <strong>{count(model().active)}</strong> : null}
        </button>
        {source.sample() ? <span data-testid="activity-count" class="muted" role="status">
          {t('activity.count.summary', {
            shown: count(model().shown), total: count(list().events.length), window: count(WINDOW),
          })}
        </span> : null}
        {model().narrowed ? <Button testId="activity-clear" variant="ghost" size="sm"
          label={t('ui.clearFilters')} onPress={reset} /> : null}
      </div>
      {filtersOpen() ? (
        <div id={controls} class="audit-predicates" data-testid="activity-filter-panel" onKeyDown={closeFilters}>
          <Choice id="filter-range" label="activity.filter.rangeAria" value={filters().range}
            options={ranges.map(entry => [entry[0], t(entry[2])] as const)} change={range => update({ range })} />
          <Choice id="filter-event-type" label="activity.filter.eventType.aria" value={filters().eventType}
            options={options('eventType', 'activity.filter.eventType.all')} change={eventType => update({ eventType })} />
          <Choice id="filter-actor" label="activity.filter.actor.aria" value={filters().actor}
            options={options('actor', 'activity.filter.actor.all')} change={actor => update({ actor })} />
          <Choice id="filter-result" label="activity.filter.result.aria" value={filters().result}
            options={options('result', 'activity.filter.result.all')} change={result => update({ result })} />
          <Choice id="filter-subject" label="activity.filter.aria" value={subject()}
            options={subjects.map(entry => [entry[0], t(entry[1])] as const)} change={chooseSubject} />
        </div>
      ) : null}
      {list().scope?.seesAll === false ? (
        <aside class="callout" data-testid="activity-scope" data-sees-all="false">
          <strong>{t('audit.scope.title')}</strong> {t('audit.scope.detail', { types: kinds() })}
        </aside>
      ) : null}
      {source.stale() && source.sample() ? (
        <aside class="callout" role="status" data-notice="stale" data-observed-at={source.sample()!.receivedAt}>
          <strong>{t('ui.stale.title')}</strong>
          {t('ui.stale.detail', { at: date(source.sample()!.receivedAt) })}
          {source.error() ? <span>{t(source.error()!)}</span> : null}
        </aside>
      ) : null}
      {!hasSample() ? (
        <div class="panel panel-pad" role="status"
          data-async-state={source.error() === 'web.error.forbidden' ? 'forbidden' : source.error() ? 'error' : 'loading'}>
          {t(source.error() ?? 'state.loading')}
        </div>
      ) : empty() ? (
        <section class="panel panel-pad" data-empty-state={model().emptyKind} role="status"
          data-restricted-ask={model().emptyKind === 'restricted' ? subject() ? 'one-kind' : 'every-kind' : undefined}>
          {model().emptyKind === 'restricted' ? subject() ? (
            <div>
              <h2>{t('audit.empty.restricted.title', { subject: subject() })}</h2>
              <p>{t('audit.empty.restricted.detail')}</p>
              <Button label={t('activity.filter.allSubjects')} onPress={() => chooseSubject('')} variant="secondary" />
            </div>
          ) : (
            <div>
              <h2>{t('activity.empty.restricted.title')}</h2>
              <p>{t('activity.empty.restricted.description', { kinds: kinds() })}</p>
            </div>
          ) : model().emptyKind === 'filtered' ? (
            <div><h2>{t('activity.empty.filtered.title')}</h2><p>{t('activity.empty.filtered.description')}</p></div>
          ) : (
            <div><h2>{t('activity.empty.title')}</h2><p>{t('activity.empty.description')}</p></div>
          )}
        </section>
      ) : (
        <section class="panel">
          <table class="audit-table" aria-label={t('page.activity')}>
            <thead><tr>
              <th scope="col">{t('table.event')}</th><th scope="col">{t('table.outcome')}</th>
              <th scope="col">{t('table.occurred')}</th><th aria-label={t('table.details')} scope="col" />
            </tr></thead>
            <For each={pageRows()} by={(row: PresentedRow) => row.event.id}>
              {(row: PresentedRow) => (
                <EventRow row={row} open={expanded() === row.event.id}
                  toggle={() => setExpanded(expanded() === row.event.id ? null : row.event.id)} />
              )}
            </For>
          </table>
          {paged() ? (
            <div class="table-pager" data-testid="activity-pager">
              <span>{t('activity.pagination.summary', {
                page: count(current() + 1), pages: count(model().pages), total: count(model().rows.length),
              })}</span>
              <div class="console-actions">
                <Button label={t('pipelines.pagination.previous')} testId="activity-previous" variant="secondary"
                  disabled={current() === 0} onPress={() => move(current() - 1)} />
                <Button label={t('pipelines.pagination.next')} testId="activity-next" variant="secondary"
                  disabled={current() === model().pages - 1} onPress={() => move(current() + 1)} />
              </div>
            </div>
          ) : null}
        </section>
      )}
      <p class="table-footnote">{t('activity.footnote')}</p>
    </section>
  );
}
