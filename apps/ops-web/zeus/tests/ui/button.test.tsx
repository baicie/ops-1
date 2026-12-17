import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import type { JSXValue } from '@zeus-js/zeus';
import type { ButtonElement } from '@zeus-web/button/wc';
import { Button } from '../../src/ui/button';
import type { ButtonPressDetail } from '../../src/ui/button';

/**
 * Behaviour checks for the single Zeus Button wrapper (Z09). They run the real
 * `zw-button` Web Component in jsdom and assert what the candidate shell relies
 * on: the accessible name, the real native control keyboard users reach, the
 * `CustomEvent.detail` hand-off and listener teardown.
 */
let container: HTMLElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  container.remove();
});

/** The lazy element mounts asynchronously; ready wait is part of its public API. */
async function mount(element: () => JSXValue): Promise<{ host: ButtonElement; dispose: () => void }> {
  const dispose = render(element, container);
  const host = container.querySelector('zw-button') as ButtonElement;
  expect(host).not.toBeNull();
  await host.componentOnReady();
  return { host, dispose };
}

async function press(element: Element, nativeEvent: Event = new MouseEvent('click', { bubbles: true })): Promise<void> {
  element.dispatchEvent(new CustomEvent('press', { detail: { nativeEvent }, bubbles: true }));
  await Promise.resolve();
}

describe('Zeus Button wrapper', () => {
  it('renders the registered zw-button with a native, focusable, accessibly named control', async () => {
    const onPress = vi.fn();
    const { host, dispose } = await mount(() => (
      <Button label="刷新观测" ariaLabel="刷新观测数据" testId="refresh-observability" onPress={onPress} />
    ));
    expect(customElements.get('zw-button')).toBeTypeOf('function');
    expect(host.getAttribute('data-testid')).toBe('refresh-observability');

    // The element renders its control in light DOM (shadow: false), so this is the
    // real native <button> a browser gives Enter/Space activation for free.
    const control = host.querySelector('button') as HTMLButtonElement | null;
    expect(control).not.toBeNull();
    expect(control!.tagName).toBe('BUTTON');
    expect(control!.type).toBe('button');
    expect(control!.disabled).toBe(false);
    expect(control!.hidden).toBe(false);
    expect(control!.tabIndex).toBe(0);

    // Accessible name: aria-label is mapped onto the control, and the label text is its content.
    expect(control!.getAttribute('aria-label')).toBe('刷新观测数据');
    expect((control!.textContent ?? '').trim()).toBe('刷新观测');
    expect(control!.getAttribute('aria-hidden')).toBeNull();

    // Focus goes to the inner control; the element's exposed focus() is what a
    // Shadow-DOM host would need, so the wrapper never focuses the host itself.
    control!.focus();
    expect(document.activeElement).toBe(control);

    dispose();
  });

  it('delivers the press CustomEvent detail from a click on the native control', async () => {
    const onPress = vi.fn<(detail: ButtonPressDetail) => void>();
    const { host, dispose } = await mount(() => <Button label="刷新" onPress={onPress} />);

    const control = host.querySelector('button') as HTMLButtonElement;
    control.click();
    await Promise.resolve();

    expect(onPress).toHaveBeenCalledTimes(1);
    const detail = onPress.mock.calls[0][0];
    expect(detail.nativeEvent).toBeInstanceOf(Event);
    expect(detail.nativeEvent.type).toBe('click');

    dispose();
  });

  it('blocks press when disabled, even for a synthetic press event', async () => {
    const onPress = vi.fn();
    const { host, dispose } = await mount(() => <Button label="不可用" disabled onPress={onPress} />);

    const control = host.querySelector('button') as HTMLButtonElement;
    expect(host.disabled).toBe(true);
    expect(control.disabled).toBe(true);

    control.click();
    await press(host);
    expect(onPress).not.toHaveBeenCalled();

    dispose();
  });

  it('removes its press listener on teardown', async () => {
    const onPress = vi.fn();
    const { host, dispose } = await mount(() => <Button label="卸载" onPress={onPress} />);

    await press(host);
    expect(onPress).toHaveBeenCalledTimes(1);

    dispose();
    await press(host);
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});
