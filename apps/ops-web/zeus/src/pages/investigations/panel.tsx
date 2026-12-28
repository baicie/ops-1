import { createMemo, For, type JSXValue } from '@zeus-js/zeus';
import { useSession } from '../../context';
import { locale, t } from '../../i18n';
import { investigationController, limits } from '../../resources/investigation-actions';
import { errorKeyForCode } from '../../resources/investigation-errors';
import { validId } from '../../resources/investigation-read';
import { Button } from '../../ui/button';
import { age, failureText, utcTime } from '../../ui/format';
import { statusKey, VERDICT_SAFETY_KEY } from '../../../../src/investigation-model';
import { RunReport } from './report';
import './style.css';

interface PanelProps { incidentId: string; canOperate: boolean; className?: string }

export function InvestigationPanel(props: PanelProps): JSXValue {
  const session = useSession();
  const scope = createMemo(() => {
    const { sessionEpoch, grantEpoch, phase, user } = session.state();
    if (!session.canOpenOps() || phase !== 'authenticated' || !validId(props.incidentId)) return [];
    const operate = props.canOperate && (user?.role === 'admin' || user?.role === 'operator');
    return [{ key: JSON.stringify([sessionEpoch, grantEpoch, props.incidentId, operate]), id: props.incidentId, operate }];
  });
  return (
    <For each={scope()} by={item => item.key}>{item => (
      <Panel incidentId={item.id} canOperate={item.operate} className={props.className} />
    )}</For>
  );
}

function Panel(props: PanelProps): JSXValue {
  const control = investigationController(props.incidentId, props.canOperate);
  const { history, providers, options, provider, budget, validBudget, writable, startReady, start, busy, pending, notice,
    refresh, current, gone, choose, selected, cancel, review, note, setNote } = control;
  const rows = createMemo(() => history.data() ?? []);
  const feedback = () => {
    const key = pending() ? 'investigations.unknownOutcome' : notice();
    return key ? t(key) : '';
  };
  const stale = () => history.state().phase === 'stale';
  const unavailable = () => {
    const value = history.state();
    if (!('error' in value)) return '';
    return value.error.kind === 'http' ? t(errorKeyForCode(value.error.code)) : failureText(value.error);
  };
  const state = () => {
    const result = history.state();
    return 'error' in result ? 'failed' : result.phase === 'ready' ? 'ready' : 'loading';
  };
  const staleCode = () => {
    const result = history.state();
    return result.phase === 'stale' && result.error.kind === 'http' ? result.error.code : 'NETWORK';
  };
  const stamp = () => {
    const result = history.state();
    return result.phase === 'stale' ? utcTime(result.receivedAt) : '';
  };
  let revision = 0;
  const report = createMemo(() => {
    const run = current();
    return run ? [{ key: ++revision, run }] : [];
  });

  return (
    <section class={'panel investigation-panel ' + (props.className ?? '')} data-testid="incident-investigations"
      data-region="ai" data-runs={rows().length} data-state={state()} data-stale={stale() ? 'true' : 'false'}>
      <div class="panel-head investigation-context" data-testid="investigation-context">
        <div>
          <h2>{t('investigations.title')}</h2>
          <p>{t('investigations.description')}</p>
          <dl class="investigation-context-facts" data-testid="investigation-context-facts">
            <div><dt>{t('investigations.context.incident')}</dt><dd class="mono">{props.incidentId.slice(0, 8)}</dd></div>
            <div><dt>{t('investigations.context.coverage')}</dt>
              <dd>{history.data() ? t('investigations.context.coverageValue', { runs: rows().length }) : t('state.unknown')}</dd></div>
            <div><dt>{t('investigations.context.availability')}</dt><dd>{t('investigations.context.availabilityValue')}</dd></div>
          </dl>
        </div>
        <div class="inline-actions">
          {writable() ? (
            <Button testId="investigation-start" disabled={busy() !== null || !startReady()} onPress={start}
              label={busy() === 'start' ? t('investigations.action.starting') : t('investigations.action.start')} />
          ) : null}
          <Button variant="secondary" testId="investigation-refresh" label={t('action.refresh')} onPress={refresh} disabled={busy() !== null} />
        </div>
      </div>
      {writable() ? (
        <details class="investigation-start-options pad" data-testid="investigation-start-options">
          <summary>{t('investigations.options.title')}</summary>
          <p class="muted small">{t('investigations.options.description')}</p>
          <div class="form-stack">
            <div class="field">
              <label for="investigation-provider">{t('investigations.field.provider')}</label>
              {providers.state().phase === 'loading' ? (
                <p class="muted small" aria-busy="true" data-testid="investigation-provider-loading">{t('investigations.options.loading')}</p>
              ) : !providers.fresh() || !options().length ? (
                <p class="muted small" data-testid="investigation-provider-unavailable">{t('investigations.options.unavailable')}</p>
              ) : (
                <select id="investigation-provider" data-testid="investigation-provider" disabled={!!busy()} value={provider()}
                  onChange={(event: Event) => control.setProvider((event.currentTarget as HTMLSelectElement).value)}>
                  {options().map(item => (
                    <option value={item.providerId} selected={provider() === item.providerId}
                      data-testid={'investigation-provider-option-' + item.providerId}>
                      {item.displayName}{item.isDefault ? ' · ' + t('investigations.options.default') : ''}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div class="investigation-limit-grid">
              {limits.map(limit => (
                <div class="field">
                  <label for={'investigation-' + limit.id}>{t(limit.label)}</label>
                  <input id={'investigation-' + limit.id} data-testid={'investigation-' + limit.id} type="number" min={1}
                    max={limit.maximum} step={1} disabled={!!busy()} value={String(budget()[limit.key])}
                    onInput={(event: Event) => {
                      const value = (event.currentTarget as HTMLInputElement).value;
                      control.setBudget(previous => ({ ...previous, [limit.key]: Number(value) }));
                    }} />
                </div>
              ))}
            </div>
            {!validBudget() ? <p class="inline-error" role="alert" data-testid="investigation-limits-invalid">{t('investigations.options.invalid')}</p> : null}
          </div>
        </details>
      ) : null}
      <p class="muted small pad investigation-safety" data-testid="investigation-verdict-untouched">{t(VERDICT_SAFETY_KEY)}</p>
      {pending() || notice() ? (
        <p role="status" class="notice-bar" data-testid="investigation-feedback" data-pending={pending()?.kind}>
          {feedback()}
        </p>
      ) : null}
      {stale() ? <p class="notice-bar" role="status" data-testid="investigation-stale-banner" data-stale-code={staleCode()}>
        {t('investigations.staleNotice', { at: stamp(), reason: unavailable() })}
      </p> : null}
      {state() === 'loading' ? <p class="muted small pad" aria-busy="true" data-testid="investigation-loading">{t('aria.loading')}</p> : null}
      {state() === 'failed' && !stale() ? (
        <div class="pad" data-testid="investigation-unavailable">
          <p role="alert">{t('investigations.unavailable')}</p>
          <p class="mono small" data-testid="investigation-unavailable-code">{unavailable()}</p>
          <Button variant="secondary" label={t('action.retry')} onPress={refresh} />
        </div>
      ) : null}
      {state() === 'ready' && rows().length === 0
        ? <p class="muted small pad" data-testid="investigation-empty">{t('investigations.empty')}</p> : null}
      {rows().length > 0 ? (
        <div class="pad" data-testid="investigation-history">
          <h3>{t('investigations.history.title')} <span class="muted small">· {new Intl.NumberFormat(locale()).format(rows().length)}</span></h3>
          <ul class="record-list" data-testid="investigation-history-list" data-list="run-chooser">
            {rows().map(run => (
              <li data-run-id={run.runId} data-run-status={run.status}>
                <button type="button" class="investigation-run-row" data-testid="investigation-select" disabled={!!busy()}
                  data-selected={selected() === run.runId ? 'true' : 'false'} aria-current={selected() === run.runId ? 'true' : undefined}
                  onClick={() => choose(run.runId)}>
                  <span class="investigation-run-state">
                    <span class="investigation-badge">{t(statusKey(run.status))}</span>
                    {run.review ? <span class="muted small" data-run-review={run.review.decision}>
                      {t(run.review.decision === 'ACCEPTED' ? 'investigations.review.ACCEPTED' : 'investigations.review.REJECTED')}
                    </span> : null}
                  </span>
                  <span class="muted small investigation-run-when">
                    <span title={run.startedAt}>{age(run.startedAt)}</span><span class="mono"> · {run.runId.slice(0, 8)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {gone() ? <p class="muted small" data-testid="investigation-selection-gone">{t('investigations.selectionGone')}</p> : null}
        </div>
      ) : null}
      <For each={report()} by={entry => entry.key}>{entry => (
        <RunReport run={entry.run} writable={writable()} stale={stale()} busy={busy()} note={note()}
          updateNote={setNote} cancel={cancel} review={review} />
      )}</For>
    </section>
  );
}
