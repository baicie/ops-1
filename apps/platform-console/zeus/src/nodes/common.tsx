import { createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { statusForCode } from '@opsweave/ui/status-tone';
import { formatBytes, setActiveLocale } from '@opsweave/platform-client/format';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { Button } from '../ui/button';
import { locale, t } from '../messages';
import { at } from './model';
import type { Resource } from './read';

export function bytes(value?: number | null) {
  setActiveLocale(locale());
  return formatBytes(value) ?? t('state.noData');
}

export function Status(props: { code: string; state?: string }): JSXValue {
  const state = () => props.state ?? statusForCode(props.code)?.state ?? 'unknown';
  const title = () => {
    if (state() === 'revoked') return t('state.revoked');
    if (state() === 'stale') return t('state.stale');
    return t(statusForCode(props.code)?.labelKey ?? 'state.unknown');
  };
  return (
    <span class="nd-status" data-indicator={state()} data-status={props.code} title={props.code}>
      <span aria-hidden="true" class="state-count-dot" />{title()}
    </span>
  );
}

export function Feedback<T>(props: { source: Resource<T>; id: string }): JSXValue {
  const source = props.source;
  const state = () => source.error() === 'web.error.forbidden' ? 'forbidden' : source.error() ? 'error' : 'loading';
  return (
    <div class="nd-feedback" data-source={props.id}>
      {source.stale() ? (
        <div role="status" class="callout" data-notice="stale" data-observed-at={source.receivedAt()}>
          <strong>{t('ui.stale.title')}</strong>
          <span>{t('ui.stale.detail', { at: at(source.receivedAt()) })}</span>
          {source.error() ? <span>{t(source.error()!)}</span> : null}
        </div>
      ) : source.data() === null ? (
        <div class="panel-pad console-actions" role="status" data-async-state={state()}>
          <span>{t(source.error() ?? 'state.loading')}</span>
          {source.error() ? <Button testId={props.id + '-retry'} variant="secondary" label={t('action.retry')}
            disabled={source.busy()} onPress={source.refresh} /> : null}
        </div>
      ) : null}
    </div>
  );
}

export function Copy(props: { text: string; label: MessageKey; testId: string }): JSXValue {
  const [status, setStatus] = createSignal<MessageKey | null>(null);
  let live = true;
  onCleanup(() => { live = false; });
  async function copy() {
    const text = props.text;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      if (live) setStatus('status.confirmed');
    } catch { if (live) setStatus('error.copyFailed'); }
  }
  return (
    <span class="console-actions">
      <Button testId={props.testId} variant="secondary" size="sm" label={t(props.label)} onPress={() => void copy()} />
      {status() ? <span role="status">{t(status()!)}</span> : null}
    </span>
  );
}
