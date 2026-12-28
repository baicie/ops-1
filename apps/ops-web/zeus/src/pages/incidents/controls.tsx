import { createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { statusForCode } from '@opsweave/ui/status-tone';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { claimFailureKey } from '../../../../src/incident-claims';
import { incidentFailureKey } from '../../../../src/incident-model';
import type { WriteFailure } from '../../resources/incidents';
import type { ReadState } from '../../resources/read-port';
import { locale, t } from '../../i18n';
import { StatusChip, indicatorForCode } from '../../ui/status-chip';
import { Button } from '../../ui/button';

export const button = 'inline-flex min-h-control-md items-center justify-center gap-2 rounded-control border border-solid border-border bg-card px-3 text-sm font-medium text-foreground hover:bg-muted disabled:opacity-50';
export const stack = 'panel grid min-w-0 content-start gap-3 p-4 [overflow-wrap:anywhere]';
export const table = 'ow-table w-full border-collapse text-left text-sm [&_th]:bg-surface-3 [&_th]:p-2 [&_th]:text-muted-foreground [&_td]:p-2 [&_td]:[overflow-wrap:anywhere] '
  + '[&_tr]:border-0 [&_tr]:border-b [&_tr]:border-solid [&_tr]:border-border [&_tr:last-child]:border-b-0 [&_tbody_tr:hover]:bg-muted '
  + 'max-md:block max-md:[&_thead]:hidden max-md:[&_tbody]:block max-md:[&_tr]:grid max-md:[&_tr]:grid-cols-2 max-md:[&_td]:min-w-0 max-md:[&_td:first-child]:col-span-2';
export const number = (value: number) => value.toLocaleString(locale());
export const statusText = (code: string) => t(statusForCode(code)?.labelKey ?? 'status.unknown');
export function date(value?: string | null) {
  if (!value) return t('state.unknown');
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeStyle: 'medium' }).format(ms)
    : t('incidents.timeline.unparseable', { value });
}
export function Code(props: { value: string; testId?: string }): JSXValue {
  return <span data-testid={props.testId}><span data-status={props.value}>
    <StatusChip state={indicatorForCode(props.value)} label={statusText(props.value)} />
  </span></span>;
}

export function Copy(props: { value: string; id?: string; disabled?: boolean }): JSXValue {
  const [result, setResult] = createSignal<MessageKey | null>(null);
  let token = 0;
  onCleanup(() => { token++; });
  const copy = async () => {
    if (props.disabled) return;
    const value = props.value;
    const intent = ++token;
    let key: MessageKey = 'incidents.table.copied';
    try { await navigator.clipboard.writeText(value); }
    catch { key = 'incidents.table.copyFailed'; }
    if (token === intent && value === props.value) setResult(key);
  };
  return (
    <span class="inline-flex flex-wrap gap-1">
      <Button testId={props.id} variant="ghost" size="sm" disabled={props.disabled}
        label={t(props.id === 'evidence-content-copy' ? 'incidents.content.action.copy' : 'table.copyIdentifier')} onPress={copy} />
      {result() ? <span class="text-sm" role="status">{t(result()!)}</span> : null}
    </span>
  );
}

function safeCode(error?: WriteFailure) {
  return error?.kind === 'http' && /^[A-Z][A-Z0-9_]{0,99}$/.test(error.code) ? error.code : '';
}
export function message(error?: WriteFailure) {
  if (error?.kind === 'not-sent') return t('incidents.permission.writeBlocked');
  const code = safeCode(error);
  const key = incidentFailureKey(code) ?? claimFailureKey(code);
  return key ? t(key) : code ? t('incidents.error.unknown', { code }) : t('incidents.error.network');
}
export function Failure(props: { error?: WriteFailure; id?: string; writing?: boolean }): JSXValue {
  const error = () => props.error;
  return (
    <div class="contents">
      {error() ? <div role="alert" class="inline-error [overflow-wrap:anywhere]" data-testid={props.id} data-error-code={safeCode(error()) || 'UNREACHABLE'}>
        <span>{message(error())}</span>
        {safeCode(error()) ? <code data-testid="incident-error-code">{safeCode(error())}</code> : null}
        {props.writing && error()?.kind !== 'http' && error()?.kind !== 'not-sent' ? <p>{t('verify.readbackFailed')}</p> : null}
      </div> : null}
    </div>
  );
}

export function Freshness(props: { state: ReadState<unknown> }): JSXValue {
  const description = () => {
    const state = props.state;
    if (state.phase === 'stale') return t('incidents.freshness.stale', { at: date(state.receivedAt), reason: message(state.error) });
    if (state.phase === 'ready') return t('incidents.freshness.observed', { at: date(state.receivedAt) });
    return '';
  };
  return <p class="text-sm text-muted-foreground" data-testid="incident-freshness" data-stale={props.state.phase === 'stale' ? 'true' : 'false'}>{description()}</p>;
}

export interface Choice { value: string; label: string; id?: string }
export function Select(props: { id: string; label: MessageKey; value: string; options: Choice[]; change(value: string): void; placeholder?: MessageKey }): JSXValue {
  const [open, toggle] = createSignal(false);
  let root: HTMLElement | null = null;
  let trigger: HTMLElement | null = null;
  const exit = (event: FocusEvent) => { if (!root?.contains(event.relatedTarget as Node | null)) toggle(false); };
  const bind = (node: HTMLElement | null) => {
    root?.removeEventListener('focusout', exit);
    root = node;
    root?.addEventListener('focusout', exit);
  };
  const selected = () => props.options.findIndex(option => option.value === props.value);
  const items = () => [...root!.querySelectorAll<HTMLElement>('[role=option]')];
  const focus = (index: number) => {
    toggle(true);
    queueMicrotask(() => { if (root?.isConnected && open()) items()[index]?.focus(); });
  };
  const close = () => { toggle(false); trigger?.focus(); };
  const key = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && open()) {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const n = props.options.length;
      const index = items().indexOf(document.activeElement as HTMLElement);
      focus(event.key === 'Home' ? 0 : event.key === 'End' ? n - 1 : index < 0 ? Math.max(0, selected())
        : (index + n + (event.key === 'ArrowDown' ? 1 : -1)) % n);
    }
  };
  return (
    <div class="relative grid min-w-0 gap-1" ref={bind} onKeyDown={key}>
      <label class="text-sm" for={props.id}>{t(props.label)}</label>
      <button type="button" class={button + ' max-w-full'} ref={(node: HTMLElement | null) => { trigger = node; }}
        id={props.id} data-testid={props.id} aria-haspopup="listbox" aria-expanded={open() ? 'true' : 'false'}
        onClick={() => open() ? close() : focus(Math.max(0, selected()))}>
        <span class="truncate">{props.options[selected()]?.label ?? t(props.placeholder ?? props.label)}</span><span aria-hidden="true">▾</span>
      </button>
      {open() ? <div class="panel absolute top-full z-20 mt-1 grid max-h-64 w-full gap-1 overflow-auto p-1" role="listbox" aria-label={t(props.label)}>
        {props.options.map(option => (
          <button role="option" type="button" tabindex={-1} class="rounded-control border-0 bg-card p-2 text-left [overflow-wrap:anywhere] focus:bg-muted hover:bg-muted"
            data-testid={option.id ?? props.id + '-option-' + option.value} aria-selected={props.value === option.value ? 'true' : 'false'}
            onClick={() => { close(); props.change(option.value); }}>{option.label}</button>
        ))}
      </div> : null}
    </div>
  );
}

export function Input(props: { id: string; label: MessageKey; value: string; change(value: string): void; multiline?: boolean; type?: string; max?: number }): JSXValue {
  const input = (event: Event) => props.change((event.currentTarget as HTMLInputElement).value);
  return (
    <label class="grid min-w-0 gap-1 text-sm">
      <span>{t(props.label)}</span>
      {props.multiline ? <textarea class="w-full" rows={3} data-testid={props.id} value={props.value} maxlength={props.max} onInput={input} />
        : <input class="w-full" data-testid={props.id} value={props.value} type={props.type ?? 'text'} maxlength={props.max} onInput={input} />}
    </label>
  );
}

export function Modal(props: { id: string; title: MessageKey; close(): void; children?: JSXValue }): JSXValue {
  const origin = document.activeElement;
  onCleanup(() => { queueMicrotask(() => { if (origin instanceof HTMLElement && origin.isConnected) origin.focus(); }); });
  const bind = (node: HTMLElement | null) => {
    const dialog = node as HTMLDialogElement | null;
    queueMicrotask(() => { if (dialog?.isConnected && !dialog.open) dialog.showModal(); });
  };
  return (
    <dialog ref={bind} class="panel max-h-[90dvh] w-[min(36rem,95vw)] overflow-auto p-5 text-foreground"
      aria-labelledby={props.id + '-title'} onCancel={(event: Event) => { event.preventDefault(); props.close(); }}>
      <div class="grid min-w-0 gap-4">
        <h2 id={props.id + '-title'}>{t(props.title)}</h2>
        {props.children}
      </div>
    </dialog>
  );
}
