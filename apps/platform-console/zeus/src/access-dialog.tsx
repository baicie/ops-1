import { createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { t } from './messages';
import type { ConsoleSession } from './session';
import { allowed, publisherId, roles, USERS } from './access-read';
import { applyAccess, type Intent, type Lists, type Notice } from './access-write';
import { Button } from './ui/button';

function UserFields(): JSXValue {
  return <div class="form-grid">
    <label class="field">{t('access.field.displayName')}
      <input name="displayName" required autocomplete="off" data-testid="access-name" />
    </label>
    <label class="field">{t('access.field.email')}
      <input name="email" type="email" required autocomplete="off" data-testid="access-email" />
    </label>
    <label class="field">{t('access.field.temporaryPassword')}
      <input name="password" type="password" required minlength={10} autocomplete="new-password"
        aria-describedby="access-password-hint" data-testid="access-password" />
      <span class="field-hint" id="access-password-hint">{t('access.field.temporaryPassword.hint')}</span>
    </label>
    <label class="field">{t('access.field.role')}
      <select name="role" required data-testid="access-role">
        {roles.map(role => <option value={role}>{role}</option>)}
      </select>
    </label>
  </div>;
}

function PublisherFields(): JSXValue {
  return <div class="form-stack">
    <label class="field">{t('access.field.publisherId')}
      <input name="publisherId" required autocomplete="off" aria-describedby="access-id-hint" data-testid="access-publisher-id" />
      <span class="field-hint" id="access-id-hint">{t('access.field.publisherId.hint')}</span>
    </label>
    <label class="field">{t('access.field.publicKey')}
      <input name="publicKeyHex" class="mono" required autocomplete="off" spellcheck={false}
        placeholder={t('access.field.publicKey.placeholder')} data-testid="access-key" aria-describedby="access-key-hint" />
      <span class="field-hint" id="access-key-hint">{t('access.field.publicKey.hint')}</span>
    </label>
    <label class="field">{t('table.note')}
      <input name="note" autocomplete="off" placeholder={t('access.field.note.placeholder')} data-testid="access-note" />
    </label>
  </div>;
}

function copy(action: Intent) {
  switch (action.kind) {
    case 'create': return [t('access.modal.addUser.title'), t('access.usersNote'), t('access.modal.addUser.submit')];
    case 'trust': return [t('access.modal.trustPublisher.title'), t('access.trustNote'), t('access.modal.trustPublisher.submit')];
    case 'revoke': return [t('access.confirmRevoke.title', { id: action.publisher.publisherId }),
      t('access.confirmRevoke.description'), t('access.confirmRevoke.confirm')];
    case 'toggle': {
      const params = { name: action.account.displayName };
      return action.account.disabled
        ? [t('access.confirmEnable.title', params), t('access.confirmEnable.description'), t('access.confirmEnable.confirm')]
        : [t('access.confirmDisable.title', params), t('access.confirmDisable.description'), t('access.confirmDisable.confirm')];
    }
  }
}

export function AccessDialog(props: {
  session: ConsoleSession; lists: Lists; action: Intent; complete: (notice?: Notice) => void; forbidden: () => void;
}): JSXValue {
  const action = props.action;
  const confirm = action.kind === 'revoke' || action.kind === 'toggle';
  const danger = action.kind === 'revoke' || (action.kind === 'toggle' && !action.account.disabled);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<Notice | null>(null);
  const list = action.kind === 'create' || action.kind === 'toggle' ? props.lists.users : props.lists.publishers;
  const [valid, setValid] = createSignal(confirm);
  const owner = new AbortController();
  const epoch = props.session.state().epoch;
  const opener = document.activeElement as HTMLElement | null;
  let dialog: HTMLDialogElement | null = null;
  const title = () => copy(action)[0];
  const submitLabel = () => {
    if (!busy()) return error() ? t('action.retry') : copy(action)[2];
    return action.kind === 'create' ? t('access.modal.addUser.creating') :
      action.kind === 'trust' ? t('access.modal.trustPublisher.adding') : t('action.working');
  };
  const terminal = () => error()?.outcome === 'unconfirmed' || error()?.outcome === 'unchanged';
  const disabled = () => busy() || list.busy() || terminal() || !valid() || !allowed(props.session, USERS);
  const close = () => { if (!busy()) props.complete(); };
  function wipe() {
    const input = dialog?.querySelector<HTMLInputElement>('input[type=password]');
    if (input) input.value = '';
  }
  onCleanup(() => {
    owner.abort();
    wipe();
    dialog?.close();
    if (opener?.isConnected) opener.focus();
    else if (action.kind === 'toggle' || action.kind === 'revoke') {
      // A successful list read replaces the row and its opener.
      const id = action.kind === 'toggle' ? action.account.id : action.publisher.publisherId;
      const row = Array.from(document.querySelectorAll<HTMLElement>('[data-user], [data-publisher]'))
        .find(element => element.dataset.user === id || element.dataset.publisher === id);
      row?.querySelector<HTMLElement>('summary, [data-testid="access-user-toggle"] button')?.focus();
    }
  });

  function validate(event: Event) {
    const form = event.currentTarget as HTMLFormElement;
    const fields = new FormData(form);
    if (action.kind === 'create') {
      setValid(String(fields.get('password') ?? '').length >= 10
        && new TextEncoder().encode(String(fields.get('displayName') ?? '').trim()).length >= 2
        && String(fields.get('email') ?? '').trim().length >= 5);
    } else if (action.kind === 'trust') {
      setValid(publisherId(String(fields.get('publisherId') ?? ''))
        && /^[a-f0-9]{64}$/i.test(String(fields.get('publicKeyHex') ?? '').trim()));
    }
  }

  async function submit(event: Event) {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    if (owner.signal.aborted || disabled() || !form.reportValidity()) return;
    const fields = new FormData(form);
    wipe();
    if (action.kind === 'create') setValid(false);
    setBusy(true);
    setError(null);
    const notice = await applyAccess(props.session, props.lists, owner.signal, action, fields);
    if (notice?.key === 'state.forbidden') { props.forbidden(); return; }
    if (owner.signal.aborted || props.session.state().epoch !== epoch || !notice) return;
    setBusy(false);
    if (notice.outcome === 'verified') { props.complete(notice); return; }
    setError(notice);
  }

  return (
    <dialog class="access-dialog" role="dialog" aria-modal="true" aria-labelledby="access-dialog-title"
      aria-describedby="access-dialog-description" aria-busy={busy() ? 'true' : 'false'}
      data-testid={confirm ? 'confirm-dialog' : action.kind === 'create' ? 'access-create-dialog' : 'access-trust-dialog'}
      data-confirm-state={busy() ? 'pending' : error() ? 'error' : 'idle'} data-dismissible={busy() ? 'false' : 'true'}
      onCancel={(event: Event) => { event.preventDefault(); close(); }}
      onClick={(event: MouseEvent) => { if (event.target === dialog) close(); }}
      ref={(element: HTMLDialogElement | null) => {
        dialog = element;
        if (element) queueMicrotask(() => {
          if (owner.signal.aborted || !element.isConnected) return;
          element.showModal();
          element.querySelector<HTMLElement>('input, [data-testid="access-cancel"] button')?.focus();
        });
      }}>
      <form autocomplete="off" onInput={validate} onSubmit={submit}>
        <div class="ow-dialog-head">
          <h2 class="ow-dialog-title" id="access-dialog-title">{title()}</h2>
          <button class="icon-btn" type="button" disabled={busy()} onClick={close}
            aria-label={busy() ? t('aria.closeBlocked') : t('aria.closeDialog')}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" stroke-width="1.5" />
            </svg>
          </button>
        </div>
        <div class="ow-dialog-body">
          <p class="ow-dialog-description" id="access-dialog-description">{copy(action)[1]}</p>
          {!confirm ? <fieldset disabled={busy() || terminal()}>
            {action.kind === 'create' ? <UserFields /> : <PublisherFields />}
          </fieldset> : null}
          {error() ? <p role="alert" class="inline-error" data-confirm-error="" data-outcome={error()?.outcome}>
            {t(error()?.key ?? 'verify.writeFailed', { state: error()?.state ?? '' })}
            {error()?.code ? <code>{error()?.code}</code> : null}
          </p> : null}
        </div>
        <div class="ow-dialog-foot">
          <Button testId="access-cancel" variant="secondary" disabled={busy()} label={terminal() ? t('action.close') : t('action.cancel')} onPress={close} />
          {!terminal() ? (confirm
            ? <button class="access-confirm" type="submit" data-confirm-submit="" data-danger={danger ? 'true' : 'false'}
              disabled={disabled()}>{submitLabel()}</button>
            : <Button testId="access-submit" type="submit" label={submitLabel()} disabled={disabled()} />) : null}
        </div>
      </form>
    </dialog>
  );
}
