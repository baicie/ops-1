import type { JSXValue } from '@zeus-js/zeus';
import { deriveInstallationState, INDICATOR_STATE_BY_KIND, LABEL_KEY_BY_KIND } from '@opsweave/platform-client/installation-state';
import { t } from '../messages';

export function Installation(props: { state: string }): JSXValue {
  const kind = () => deriveInstallationState({ state: props.state }).kind;
  return (
    <span class="nd-status" data-status={props.state} data-indicator={INDICATOR_STATE_BY_KIND[kind()]}>
      <span aria-hidden="true" class="state-count-dot" />{t(LABEL_KEY_BY_KIND[kind()])}
    </span>
  );
}
