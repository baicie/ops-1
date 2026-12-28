import './button.css';
import type { JSXValue } from '@zeus-js/zeus';
import type { JSX } from '@zeus-js/zeus/jsx';

// Each Vite 8 entry imports @zeus-web/button/wc/auto. Its registration
// augments both the DOM and the Zeus JSX element maps.
type ButtonElement = HTMLElementTagNameMap['zw-button'];
type Props = JSX.IntrinsicElements['zw-button'];
type ButtonSize = Props['size'];
type ButtonType = Props['type'];
type ButtonVariant = Props['variant'];

/** The `press` CustomEvent detail the Zeus Button emits. */
export interface ButtonPressDetail {
  nativeEvent: MouseEvent;
}

export interface ButtonProps {
  /** Visible text and the default accessible name. */
  label: string;
  /** Receives `CustomEvent.detail` from the element's `press` event. */
  onPress?: (detail: ButtonPressDetail) => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  type?: ButtonType;
  disabled?: boolean;
  loading?: boolean;
  pressed?: boolean;
  /** Overrides the accessible name without changing the visible label. */
  ariaLabel?: string;
  testId?: string;
}

/**
 * The single wrapper around the Zeus Button Web Component (`zw-button`).
 *
 * - `@zeus-web/button/wc/auto` registers the element; `@zeus-web/button/wc`
 *   supplies the element types (the documented pair, ADR-038 source table).
 * - Variant/size/disabled/loading/pressed/type and `aria-label` are controlled
 *   by this wrapper's props; the element reflects its own state to data-*
 *   attributes and maps `aria-label` onto the inner native `<button>`.
 * - The element renders its `<button part="button">` in light DOM (`shadow:
 *   false`), so keyboard activation (Enter/Space -> click -> `press`) and the
 *   accessible name come from that real button; `focus()`/`blur()` go through
 *   the element's exposed methods rather than the host wrapper.
 * - The `press` listener is attached and removed in the element `ref` callback
 *   (called with the node on mount and with `null` on scope dispose), and its
 *   callback receives only the event detail. A `createEffect` is deliberately
 *   not used: it runs before the template (and therefore the ref) exists.
 */
export function Button(props: ButtonProps): JSXValue {
  let detach: (() => void) | undefined;

  const onPress = (event: Event) => {
    const element = event.currentTarget as ButtonElement | null;
    // The element blocks disabled/loading clicks itself; re-check so a
    // synthetic event cannot bypass the controlled attributes.
    if (!element || element.disabled || element.loading) return;
    const detail = (event as CustomEvent<ButtonPressDetail>).detail;
    props.onPress?.(detail);
  };

  const bindListener = (node: HTMLElement | null): void => {
    detach?.();
    detach = undefined;
    if (!node) return;
    const element = node as ButtonElement;
    element.addEventListener('press', onPress);
    detach = () => element.removeEventListener('press', onPress);
  };

  return (
    <zw-button
      class="ow-zeus-button"
      ref={bindListener}
      variant={props.variant ?? 'primary'}
      size={props.size ?? 'md'}
      type={props.type ?? 'button'}
      disabled={props.disabled === true}
      loading={props.loading === true}
      pressed={props.pressed}
      aria-label={props.ariaLabel ?? props.label}
      data-testid={props.testId}
    >
      {props.label}
    </zw-button>
  );
}

/** Focus the element's inner control through its exposed method (Shadow DOM safe). */
export function focusButton(element: ButtonElement | null | undefined): void {
  if (!element) return;
  void element.focus();
}
