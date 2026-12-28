import { createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { canEnterSurface } from '@opsweave/platform-client/core/access';
import { identityDisambiguator, shortLocator } from '@opsweave/platform-client/identity';
import { t } from '../i18n';
import type { SessionController } from '../session/session';
import { visible } from '../shell/visibility';

/** A cross-surface link is a full document navigation. A role is never a surface grant. */
export function mayOpenPlatform(session: SessionController): boolean {
  const state = session.state();
  return visible() && state.phase === 'authenticated' && !state.rechecking && !state.reverifyFailed
    && session.canOpenOps() && state.accessSource === 'declared' && canEnterSurface(state.access, 'admin');
}

/** Compact row labels, with the full locator as the last resort for colliding prefixes. */
export function triageLabels(rows: readonly { id: string; name?: string }[]): Map<string, string> {
  const names = new Set<string>();
  const repeated = new Set<string>();
  const labels = new Map<string, string>();
  for (const { name } of rows) {
    if (!name) continue;
    if (names.has(name)) repeated.add(name);
    names.add(name);
  }
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const { id, name } of rows) {
    const tag = identityDisambiguator(id, rows.length) || shortLocator(id, 4, 6);
    const label = name ? (repeated.has(name) ? name + ' · ' + tag : name) : tag;
    if (seen.has(label)) ambiguous.add(label);
    seen.add(label);
    labels.set(id, label);
  }
  for (const { id, name } of rows) {
    if (ambiguous.has(labels.get(id)!)) labels.set(id, name ? name + ' · ' + id : id);
  }
  return labels;
}

export function CopyIdentifier(props: {
  id: string;
  label: 'observability.row.copyId' | 'observabilityEntity.copyId' | 'table.copyIdentifier';
  testId: string;
}): JSXValue {
  const [state, setState] = createSignal<'idle' | 'pending' | 'copied' | 'failed'>('idle');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let live = true;
  onCleanup(() => { live = false; clearTimeout(timer); });
  async function copy() {
    const id = props.id;
    if (!id || state() === 'pending') return;
    clearTimeout(timer);
    setState('pending');
    let copied = false;
    try {
      await navigator.clipboard.writeText(id);
      copied = true;
    } catch { /* Browsers can deny clipboard writes even on an explicit click. */ }
    if (!live || props.id !== id) return;
    setState(copied ? 'copied' : 'failed');
    timer = setTimeout(() => setState('idle'), 2200);
  }
  return (
    <span class="inline-flex items-center gap-1 self-center">
      <button type="button" class="icon-btn" data-testid={props.testId} data-copy-state={state()}
        aria-label={t(props.label) + ' · ' + props.id} title={t(props.label)} onClick={() => void copy()}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d={state() === 'copied' ? 'M4 12l5 5L20 6' : 'M9 9h12v12H9z M15 5V3H3v12h2'} />
        </svg>
      </button>
      <span role="status" class={state() === 'failed' ? 'ow-cell-meta' : 'sr-only'}>
        {state() === 'failed' ? t('error.copyFailed') : state() === 'copied' ? t('status.confirmed') : ''}
      </span>
    </span>
  );
}
