import { createEffect, createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import type { Connector } from '../../../src/sources-model';
import { locale, t } from '../i18n';
import { Button } from '../ui/button';
import { ValueToken } from '../ui/status-chip';
import { ConfigPreview } from './sources-config';

export const reach = {
  granted: ['ready', 'sources.reach.granted'], notGranted: ['notConfigured', 'sources.reach.notGranted'],
  expired: ['attention', 'sources.reach.expired'], revoked: ['revoked', 'sources.reach.revoked'],
  unknown: ['unknown', 'sources.reach.unknown'],
} as const;
export const trustLabel = {
  SOURCE_ATTESTED: 'sources.trust.sourceAttested', OPERATOR_ASSERTED: 'sources.trust.operatorAsserted',
  UNVERIFIED: 'sources.trust.unverified', UNKNOWN: 'sources.trust.unknown',
} as const;
export const trustReason = {
  signed: 'sources.trust.reason.signed', system: 'sources.trust.reason.system',
  publisherRevoked: 'sources.trust.reason.publisherRevoked', unsigned: 'sources.trust.reason.unsigned',
  missing: 'sources.trust.reason.missing',
} as const;

export function number(value: number): string {
  return new Intl.NumberFormat(locale()).format(value);
}

export function Replicas(props: { item: Connector }): JSXValue {
  return (
    <span class="ow-tnum">
      {props.item.readyInstances === null ? <ValueToken token="NO_DATA" detail={t('ui.noData.detail')} /> : (
        <>
          {number(props.item.readyInstances!)} / {props.item.totalInstances === null
            ? <ValueToken token="NO_DATA" detail={t('ui.noData.detail')} />
            : number(props.item.totalInstances!)}
        </>
      )}
    </span>
  );
}

interface SourceDialogProps {
  item: Connector;
  canOperate: boolean;
  canManage: boolean;
  grantsWithheld: boolean;
  configUnavailable: boolean;
  close: () => void;
}

export function SourceDialog(props: SourceDialogProps): JSXValue {
  const [view, show] = createSignal<'menu' | 'detail' | 'config'>('menu');
  const [copy, setCopy] = createSignal<'idle' | 'ok' | 'error'>('idle');
  let dialog: HTMLDialogElement | null = null;
  let active = true;
  let sequence = 0;

  const bind = (element: HTMLDialogElement | null) => {
    dialog = element;
    if (!dialog) return;
    queueMicrotask(() => { if (active && dialog?.isConnected && !dialog.open) dialog.showModal(); });
  };
  onCleanup(() => {
    active = false;
    if (dialog?.open) dialog.close();
  });

  createEffect(() => {
    const current = view();
    queueMicrotask(() => {
      if (!active || !dialog?.open || current !== view()) return;
      dialog.querySelector<HTMLElement>('.ow-dialog-head button')?.focus();
      const body = dialog.querySelector('.ow-dialog-body');
      if (body) body.scrollTop = 0;
    });
  });

  function wrapTab(event: KeyboardEvent) {
    if (!dialog || event.key !== 'Tab') return;
    const focusable = dialog.querySelectorAll<HTMLElement>('button:enabled, input:enabled, select:enabled, a[href]');
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }

  async function copyId() {
    const ticket = ++sequence;
    try {
      await navigator.clipboard.writeText(props.item.pluginId);
      if (active && ticket === sequence) setCopy('ok');
    } catch {
      if (active && ticket === sequence) setCopy('error');
    }
  }

  return (
    <dialog class="sources-sheet" role="dialog" aria-modal="true" aria-labelledby="source-title" aria-describedby="source-description"
      data-testid={'sources-' + view()} ref={bind} onClose={() => { if (active) props.close(); }} onKeyDown={wrapTab}>
      <div class="ow-dialog-head">
        <h2 id="source-title" class="ow-dialog-title">{view() === 'config' ? t('sources.config.title') : props.item.name}</h2>
        <Button label={t('action.close')} variant="ghost" size="sm" testId="sources-sheet-close" onPress={props.close} />
      </div>
      <p id="source-description" class="ow-dialog-description">
        {view() === 'config' ? t('sources.config.description', { name: props.item.name })
          : view() === 'detail' ? t('sources.detail.description') : t('sources.action.rowMenu', { name: props.item.name })}
      </p>
      <div class="ow-dialog-body">
        {view() === 'menu' ? (
          <div class="sources-options">
            <button type="button" data-action="copy-id" onClick={() => void copyId()}>{t('sources.action.copyId')}</button>
            <button type="button" data-action="detail" onClick={() => show('detail')}>{t('sources.action.inspect')}</button>
            <button type="button" data-action="configure" onClick={() => show('config')}>{t('sources.action.configure')}</button>
            {props.canManage ? (
              <a href={'/admin/plugins/' + encodeURIComponent(props.item.pluginId)} data-action="admin">{t('sources.action.manage')}</a>
            ) : <button type="button" data-action="admin" disabled title={t('sources.action.operatorOnly')}>{t('sources.action.manage')}</button>}
          </div>
        ) : null}
        {view() === 'detail' ? (
          <div class="ow-source-detail">
            <ul class="detail-list">
              <li><span>{t('sources.detail.pluginId')}</span><span class="ow-source-id">
                <span class="mono small">{props.item.pluginId}</span>
                <Button testId="sources-copy-id" label={t('sources.action.copyId')} size="sm" variant="secondary" onPress={() => void copyId()} />
              </span></li>
              <li><span>{t('sources.table.reach')}</span><span>{t(reach[props.item.reach][1])}</span></li>
              <li><span>{t('table.trust')}</span><span>{t(trustLabel[props.item.trust])}</span></li>
              <li><span>{t('sources.detail.trustReason')}</span><span>{t(trustReason[props.item.trustReason])}</span></li>
              <li><span>{t('table.publisher')}</span><span class="mono small">{props.item.publisher ?? t('state.noData')}</span></li>
              <li><span>{t('table.version')}</span><span class="mono small">{props.item.activeVersion ?? props.item.latestVersion ?? t('state.noData')}</span></li>
              <li><span>{t('table.instances')}</span><Replicas item={props.item} /></li>
            </ul>
            <h3 class="ow-source-subhead">{t('sources.detail.capabilities')}</h3>
            {props.grantsWithheld ? <p class="ow-source-note">{t('sources.notice.grants.detail')}</p> : null}
            <ul class="detail-list">
              {props.item.capabilities.map(item => (
                <li><span class="mono small">{item.name} · v{number(item.major)}</span><span>{t('sources.detail.provides')}</span></li>
              ))}
            </ul>
            <h3 class="ow-source-subhead">{t('sources.detail.collection')}</h3>
            <p class="ow-source-note" data-testid="sources-collection-absent">{t('sources.detail.collection.absent')}</p>
            <div class="ow-source-actions">
              <Button label={t('sources.action.configure')} variant="secondary" testId="sources-detail-configure" onPress={() => show('config')} />
            </div>
          </div>
        ) : null}
        {view() === 'config'
          ? <ConfigPreview canOperate={props.canOperate} contributed={props.configUnavailable || !!props.item.configPath} close={props.close} />
          : null}
        {copy() !== 'idle' ? <p role="status">{copy() === 'error' ? t('error.copyFailed') : '✓ ' + t('sources.action.copyId')}</p> : null}
      </div>
    </dialog>
  );
}
