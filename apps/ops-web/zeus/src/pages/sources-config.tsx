import { createMemo, createSignal, type JSXValue } from '@zeus-js/zeus';
import { maskReference, validateCredentialRef, type CredentialRefKind } from '../../../src/sources-model';
import { t } from '../i18n';
import { Button } from '../ui/button';

const rejected = {
  empty: 'sources.config.error.empty',
  looksLikeSecret: 'sources.config.error.looksLikeSecret',
  badShape: 'sources.config.error.badShape',
  tooLong: 'sources.config.error.tooLong',
} as const;

// A preview is local text, never a destination. Do not reflect user information,
// query credentials or fragment data in the secondary, read-only preview.
export function previewEndpoint(value: string): string | null {
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed) || /[?#\\\s]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.username || parsed.password ? null : trimmed;
  } catch {
    return null;
  }
}

export function ConfigPreview(props: { canOperate: boolean; contributed: boolean; close: () => void }): JSXValue {
  const [address, setAddress] = createSignal<string | null>('');
  const [mode, setMode] = createSignal<CredentialRefKind>('secretRef');
  const [credential, setCredential] = createSignal(validateCredentialRef(''));
  const endpointError = () => address() === null;
  const message = createMemo(() => {
    const result = credential();
    if (!result.ok) return result.code === 'empty' ? null : rejected[result.code];
    return result.kind === mode() ? null : 'sources.config.error.modeMismatch';
  });
  const reference = () => {
    const result = credential();
    return result.ok && result.kind === mode() ? result.value : null;
  };
  const updateMode = (event: Event) => {
    setMode((event.currentTarget as HTMLSelectElement).value === 'envVar' ? 'envVar' : 'secretRef');
  };
  const onAddress = (event: Event) => {
    const value = (event.currentTarget as HTMLInputElement).value;
    setAddress(value ? previewEndpoint(value) : '');
  };
  const onCredential = (event: Event) => {
    setCredential(validateCredentialRef((event.currentTarget as HTMLInputElement).value));
  };
  const clearRejected = (field: HTMLInputElement | null) => {
    if (!field) return;
    field.onblur = () => {
      if (field.id === 'source-credential' ? !credential().ok : address() === null) field.value = '';
    };
  };

  return (
    <div class="ow-source-detail" data-testid="sources-config-form">
      <div class="callout" data-notice="notConfigured">
        <div><strong>{props.contributed ? t('workspace.state.unavailable') : t('sources.config.absent.title')}</strong>
          <p>{props.contributed ? t('workspace.home.plugins.unavailable.description') : t('sources.config.absent.detail')}</p>
        </div>
      </div>
      {!props.canOperate ? (
        <div class="callout" data-notice="forbidden"><div>
          <strong>{t('sources.config.forbidden.title')}</strong><p>{t('sources.config.forbidden.detail')}</p>
        </div></div>
      ) : null}
      <form class="ow-source-form" autocomplete="off" onSubmit={(event: Event) => { event.preventDefault(); }}>
        <div class="ow-source-field">
          <label class="field-label" for="source-endpoint">{t('sources.config.endpoint')}</label>
          <input id="source-endpoint" inputmode="url" type="text" autocomplete="off" spellcheck={false}
            readonly={!props.canOperate} placeholder={t('sources.config.endpoint.placeholder')} data-testid="sources-config-endpoint"
            aria-invalid={endpointError() ? 'true' : 'false'} aria-describedby="endpoint-hint endpoint-error" onInput={onAddress} ref={clearRejected} />
          <small class="ow-source-field-hint" id="endpoint-hint">{t('sources.config.endpoint.hint')}</small>
          {endpointError() ? <span class="ow-source-field-error" id="endpoint-error" role="alert">{t('sources.config.error.endpoint')}</span> : null}
        </div>
        <div class="ow-source-field">
          <label class="field-label" for="source-credential-mode">{t('sources.config.mode')}</label>
          <select id="source-credential-mode" data-testid="sources-config-mode" disabled={!props.canOperate}
            aria-describedby="mode-hint" onChange={updateMode}>
            <option value="secretRef">{t('sources.config.mode.secretRef')}</option>
            <option value="envVar">{t('sources.config.mode.envVar')}</option>
          </select>
          <small class="ow-source-field-hint" id="mode-hint">
            {mode() === 'envVar' ? t('sources.config.mode.envVar.hint') : t('sources.config.mode.secretRef.hint')}
          </small>
        </div>
        <div class="ow-source-field">
          <label class="field-label" for="source-credential">{t('sources.config.credential')}</label>
          <input id="source-credential" type="text" autocomplete="off" spellcheck={false} readonly={!props.canOperate}
            placeholder={mode() === 'envVar' ? t('sources.config.credential.placeholder.envVar') : t('sources.config.credential.placeholder.secretRef')}
            data-testid="sources-config-credential" aria-invalid={message() ? 'true' : 'false'} aria-describedby="credential-hint credential-error"
            onInput={onCredential} ref={clearRejected} />
          <small class="ow-source-field-hint" id="credential-hint">{t('sources.config.credential.hint')}</small>
          {message() ? <span class="ow-source-field-error" id="credential-error" role="alert">{t(message()!)}</span> : null}
        </div>
        <ul class="detail-list"><li>
          <span>{t('sources.config.existing')}</span>
          <span class="mono small" data-testid="sources-config-existing">{maskReference(null) ?? t('sources.config.existing.none')}</span>
        </li></ul>
        <div class="ow-source-actions">
          <Button label={t('action.close')} variant="secondary" onPress={props.close} testId="sources-config-close" />
          <button type="button" disabled data-testid="sources-config-save">{t('sources.config.save')}</button>
        </div>
        {props.canOperate && address() && reference() ? (
          <section class="ow-source-preview" data-testid="sources-config-preview" aria-live="polite">
            <h3 class="ow-source-subhead">{t('sources.config.preview')}</h3>
            <p class="ow-source-note">{t('sources.config.preview.detail')}</p>
            <ul class="detail-list">
              <li><span>{t('sources.config.endpoint')}</span><span class="mono small">{address()}</span></li>
              <li><span>{t('sources.config.credentialField')}</span>
                <span class="mono small">{mode() === 'secretRef' ? 'credentialRef' : 'credentialEnv'}: {reference()}</span>
              </li>
            </ul>
          </section>
        ) : null}
      </form>
    </div>
  );
}
