import '@zeus-web/button/wc/auto';
import type { JSXValue } from '@zeus-js/zeus';
import { t } from '../i18n';

export { Button, focusButton, type ButtonPressDetail, type ButtonProps } from '@opsweave/ui/zeus/button';

// These two read-only actions have no disabled, loading or toggle state.
// Reuse the Zeus UI ghost theme without creating a custom element and
// slot bindings on every transition between fleet and node detail.
export function ToolbarRefresh(props: { testId: string; onPress(): void }): JSXValue {
  return (
    <span class="ow-zeus-button inline-flex max-w-full" data-variant="ghost" data-testid={props.testId}>
      <button type="button" part="button" onClick={() => props.onPress()}>{t('action.refresh')}</button>
    </span>
  );
}
