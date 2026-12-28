import { onCleanup, type JSXValue } from '@zeus-js/zeus';
import type { ButtonElement } from '@zeus-web/button/wc';
import type { Message } from './messages';
import type { Context } from './session';

export function Action(props: { label: string; id: string; run: () => unknown; disabled?: boolean; primary?: boolean }): JSXValue {
  let element: ButtonElement | null = null;
  const press = () => { if (element && !props.disabled) void props.run(); };
  function attach(node: HTMLElement | null) {
    element?.removeEventListener('press', press);
    element = node as ButtonElement | null;
    element?.addEventListener('press', press);
  }
  onCleanup(() => attach(null));
  return <zw-button class="ow-zeus-button" ref={attach} type="button" data-testid={props.id}
    variant={props.primary ? 'primary' : 'secondary'} disabled={!!props.disabled}>{props.label}</zw-button>;
}

export function Feedback(props: {
  ctx: Context; source: { error: () => Message | null; busy: () => boolean }; retry: () => unknown; id: string;
}): JSXValue {
  const { ctx, source } = props;
  return <>
    {source.busy() ? <p role="status">{ctx.t['catalog.loading']}</p> : null}
    {source.error() ? <div role="alert">
      <span>{ctx.t[source.error()!]}</span>
      <Action id={props.id + '-retry'} label={ctx.t['catalog.refresh']} run={props.retry} disabled={ctx.writing()} />
    </div> : null}
  </>;
}

// Set the live value, never a serialized value attribute containing user input.
export function editor(initial: string) {
  let element: HTMLTextAreaElement | null = null;
  let text = initial;
  return {
    ref(node: HTMLTextAreaElement | null) { element = node; if (node) node.value = text; },
    input(event: Event) { text = (event.currentTarget as HTMLTextAreaElement).value; },
    reset(value: string) { text = value; if (element) element.value = value; },
    read: () => text,
  };
}
