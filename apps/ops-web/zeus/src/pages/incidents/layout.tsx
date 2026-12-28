import { createSignal, For, onCleanup, type Accessor, type JSXValue } from '@zeus-js/zeus';

export type PaneId = 'rail' | 'analysis' | 'detail';
export interface Pane { id: PaneId; label: string; content: JSXValue | (() => JSXValue); count?: number }

// The rc.8 compiler treats an inline conditional function result as text.
// Render through a native component so elements retain their listeners and scope.
function Slot(props: { content: Pane['content'] }): JSXValue {
  const content = props.content;
  return typeof content === 'function' ? content() : content;
}

export function useCompactLayout(): Accessor<boolean> {
  const media = window.matchMedia?.('(max-width: 1023px)');
  const [compact, setCompact] = createSignal(media?.matches ?? false);
  const resize = () => setCompact(media.matches);
  media?.addEventListener('change', resize);
  onCleanup(() => media?.removeEventListener('change', resize));
  return compact;
}

export function InvestigationLayout(props: {
  label: string;
  panes: Pane[];
  active: PaneId;
  onChange(id: PaneId): void;
  notice?: JSXValue;
}): JSXValue {
  const compact = useCompactLayout();
  const key = (event: KeyboardEvent) => {
    if (!['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const tabs = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role=tab]')];
    const index = props.panes.findIndex(pane => pane.id === props.active);
    const last = tabs.length - 1;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
      : (index + (event.key === 'ArrowRight' ? 1 : last)) % tabs.length;
    props.onChange(props.panes[next].id);
    tabs[next].focus();
  };
  return (
    <>
      {compact() ? (
        <div class="investigation-tabs" role="tablist" aria-label={props.label} onKeyDown={key} data-testid="investigation-tabs">
          <For each={props.panes} by={pane => pane.id}>{pane => (
            <button type="button" class="investigation-tab" role="tab" id={'incident-tab-' + pane.id} data-testid={'investigation-tab-' + pane.id}
              aria-controls={'incident-pane-' + pane.id} aria-selected={pane.id === props.active ? 'true' : 'false'}
              tabindex={pane.id === props.active ? 0 : -1} onClick={() => props.onChange(pane.id)}>
              {pane.label}
              {pane.count != null ? <span class="investigation-tab-count" data-pane-count={pane.count}>{pane.count}</span> : null}
            </button>
          )}</For>
        </div>
      ) : null}
      <div class="investigation-workspace" data-layout={compact() ? 'compact' : 'wide'}
        data-active-pane={compact() ? props.active : undefined} role="group" aria-label={props.label}>
        {props.notice ? <div class="investigation-notice"><Slot content={props.notice} /></div> : null}
        <For each={props.panes} by={pane => pane.id}>{pane => (
          <section class="investigation-pane" data-pane={pane.id} data-testid={'investigation-pane-' + pane.id}
            id={'incident-pane-' + pane.id} role={compact() ? 'tabpanel' : 'region'} aria-label={compact() ? undefined : pane.label}
            aria-labelledby={compact() ? 'incident-tab-' + pane.id : undefined} hidden={compact() && props.active !== pane.id}>
            <Slot content={pane.content} />
          </section>
        )}</For>
      </div>
    </>
  );
}
