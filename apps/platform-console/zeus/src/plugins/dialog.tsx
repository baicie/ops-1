import { createEffect, createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import type { ConsoleSession } from '../session';
import { t } from '../messages';
import { number } from '../nodes/model';
import { Button } from '../ui/button';
import { allowed, options, perform, type Intent, type Result } from './write';

export const actionLabels = {
  disable: 'action.disable', enable: 'action.enable', uninstall: 'action.uninstall', rollback: 'action.rollback',
  deployments: 'action.deploy', activations: 'action.activate',
} as const;
const titles = {
  disable: 'plugins.confirm.disable.title', enable: 'plugins.confirm.enable.title',
  uninstall: 'plugins.confirm.uninstall.title', rollback: 'plugins.confirm.rollback.title',
  deployments: 'pluginDetail.deployModal.title', activations: 'pluginDetail.confirmActivate.title',
} as const;
const descriptions = {
  disable: 'plugins.confirm.disable.description', enable: 'plugins.confirm.enable.description',
  uninstall: 'plugins.confirm.uninstall.description', rollback: 'plugins.confirm.rollback.description',
  deployments: 'pluginDetail.deployModal.versionHint', activations: 'pluginDetail.confirmActivate.before',
} as const;

export function PluginDialog(props: {
  session: ConsoleSession; intent: Intent; writing: (value: boolean) => void;
  close: (showDeployments: boolean) => void; fresh: () => boolean;
}): JSXValue {
  const intent = props.intent;
  const { targets, action, version } = intent;
  const epoch = props.session.state().epoch;
  const name = () => targets.length === 1 ? targets[0].name : t('plugins.batch.name', { count: number(targets.length) });
  const [busy, setBusy] = createSignal(false);
  const [results, setResults] = createSignal<Result[]>([]);
  const [invalid, setInvalid] = createSignal(false);
  const controller = new AbortController();
  const opener = document.activeElement as HTMLElement | null;
  let dialog: HTMLDialogElement | null = null;
  let live = true;
  const failures = () => results().filter(r => !r.verified).length;
  const current = () => live && allowed(props.session, action) && epoch === props.session.state().epoch;
  function close() {
    if (!live) return;
    live = false;
    controller.abort();
    dialog?.close();
    props.close(action === 'deployments' && Boolean(results()[0]?.verified));
  }
  const hide = () => { if (document.visibilityState === 'hidden') close(); };
  document.addEventListener('visibilitychange', hide);
  createEffect(() => { if (!current()) queueMicrotask(close); });
  onCleanup(() => {
    live = false;
    controller.abort();
    document.removeEventListener('visibilitychange', hide);
    dialog?.close();
    props.writing(false);
    if (opener?.isConnected) opener.focus();
    else document.querySelector<HTMLElement>('.pg-page h1')?.focus();
  });
  async function submit(e: Event) {
    e.preventDefault();
    if (!current() || busy() || results().length || !props.fresh()) return;
    const form = e.currentTarget as HTMLFormElement;
    if (!form.reportValidity()) return;
    const fields = new FormData(form);
    const config = action === 'deployments' ? options(String(fields.get('replicas')), String(fields.get('selector'))) : null;
    setInvalid(action === 'deployments' && !config);
    if (invalid()) return;
    setBusy(true);
    props.writing(true);
    const outcome: Result[] = [];
    for (const target of targets) {
      if (!current()) return;
      const result = await perform(props.session, controller.signal, intent, target, config ?? undefined);
      if (!current()) return;
      outcome.push(result ?? { id: target.id, key: 'verify.writeFailed' });
    }
    setResults(outcome);
    setBusy(false);
    props.writing(false);
  }
  return (
    <dialog class="nd-dialog" aria-labelledby="pg-title" data-testid="confirm-dialog"
      onCancel={(e: Event) => { e.preventDefault(); if (!busy()) close(); }}
      ref={(el: HTMLDialogElement | null) => {
        dialog = el;
        if (el) queueMicrotask(() => { if (live && el.isConnected) el.showModal(); });
      }}>
      <form class="page-stack" onSubmit={submit}>
        <h2 id="pg-title">{t(titles[action], { name: name(), version: version ?? '' })}</h2>
        <p>{t(descriptions[action], { version: version ?? '' })}
          {action === 'activations' ? <span> <code>{targets[0].id}</code>{t('pluginDetail.confirmActivate.after')}</span> : null}
        </p>
        {action === 'uninstall' ? <p>{t('pluginDetail.confirmUninstall.retained')}</p> : null}
        {action === 'rollback' ? <p>{t('pluginDetail.confirmRollback.description')}</p> : null}
        <code>{targets.map(item => item.id).join(', ')}</code>
        {action === 'deployments' && !results().length ? (
          <section class="page-stack">
            <strong>{t('table.version')} {version}</strong>
            <label class="field">{t('field.desiredReplicas')}
              <input name="replicas" type="number" min={0} max={20} required value="2" disabled={busy()} />
            </label>
            <label class="field">{t('field.nodeSelector')}
              <input name="selector" value="role=node" disabled={busy()} />
              <span class="field-hint" role={invalid() ? 'alert' : undefined}>{t('pluginDetail.deployModal.selectorHint')}</span>
            </label>
            <p>{t('pluginDetail.deployModal.note')}</p>
          </section>
        ) : null}
        <div role="status" data-testid="plugin-results">
          {failures() ? <p data-confirm-error="true">{t('plugins.verb.partial', {
            failed: number(failures()), total: number(targets.length),
          })}</p> : null}
          {results().map(result => <p data-result={result.key}><code>{result.id}</code> {t(result.key, { state: result.state ?? '' })}</p>)}
          {!props.fresh() && !busy() && !results().length ? <p>{t('state.stale')}</p> : null}
        </div>
        <div class="console-actions">
          <Button variant="secondary" disabled={busy()} label={t(results().length ? 'action.close' : 'action.cancel')}
            testId="plugin-close" onPress={close} />
          {results().length ? null : <Button type="submit" variant={action === 'disable' || action === 'uninstall' ? 'danger' : 'primary'}
            disabled={busy() || !props.fresh()} label={t(busy() ? 'action.working' : actionLabels[action])} testId="plugin-confirm" />}
        </div>
      </form>
    </dialog>
  );
}
