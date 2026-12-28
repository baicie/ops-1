import { createEffect, createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import type { NodeView } from '@opsweave/platform-client/contracts';
import { t } from '../messages';
import type { ConsoleSession } from '../session';
import { Button } from '../ui/button';
import { Copy } from './common';
import { at } from './model';
import { enroll, mayWrite, revoke, type Enrollment, type Notice } from './write';

// The example is intentionally literal. Never interpolate an enrollment value
// into shell history or into the copyable setup instructions.
const command = [
  'export OPSWEAVE_KERNEL_URL=http://<kernel-host>:18181',
  'export OPSWEAVE_ENROLLMENT_TOKEN=<token>',
  'export OPSWEAVE_NODE_NAME=node-a',
  'export OPSWEAVE_NODE_LABELS=role=node,zone=lab',
  'export OPSWEAVE_DOCKER_HOST=unix:///run/user/$(id -u)/docker.sock',
  'opsweave-node',
].join('\n');

export type Intent = { kind: 'join' } | { kind: 'revoke'; node: NodeView };

export function NodeDialog(props: {
  intent: Intent; session: ConsoleSession; setWriting: (active: boolean) => void; close: () => void;
}): JSXValue {
  const action = props.intent;
  const epoch = props.session.state().epoch;
  const controller = new AbortController();
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal<Notice | null>(null);
  const [issued, setIssued] = createSignal<Enrollment | null>(null);
  const [shown, setShown] = createSignal(false);
  const opener = document.activeElement as HTMLElement | null;
  let dialog: HTMLDialogElement | null = null;
  let expiry: ReturnType<typeof setTimeout>;
  let live = true;

  function close() {
    if (!live) return;
    live = false;
    controller.abort();
    clearTimeout(expiry);
    dialog?.close();
    setIssued(null);
    props.close();
  }
  function hide() {
    if (document.visibilityState === 'hidden') close();
  }
  document.addEventListener('visibilitychange', hide);
  createEffect(() => {
    const current = props.session.state();
    if (!current.admin || current.epoch !== epoch || current.role !== 'admin') queueMicrotask(close);
  });
  onCleanup(() => {
    live = false;
    clearTimeout(expiry);
    controller.abort();
    if (action.kind === 'revoke') props.setWriting(false);
    document.removeEventListener('visibilitychange', hide);
    dialog?.close();
    if (opener?.isConnected) opener.focus();
  });

  async function submit(event: Event) {
    event.preventDefault();
    if (!live || !mayWrite(props.session) || busy() || issued() || notice()) return;
    const form = event.currentTarget as HTMLFormElement;
    if (!form.reportValidity()) return;
    const fields = new FormData(form);
    setBusy(true);
    // The verification GET replaces polling while DELETE is being reconciled.
    if (action.kind === 'revoke') props.setWriting(true);
    const result = action.kind === 'join'
      ? await enroll(props.session, controller.signal, String(fields.get('label')), Number(fields.get('ttl')))
      : await revoke(props.session, controller.signal, action.node.id);
    if (!live || props.session.state().epoch !== epoch) return;
    setBusy(false);
    if (result && 'token' in result) {
      setIssued(result);
      expiry = setTimeout(close, Math.max(0, Date.parse(result.expiresAt) - Date.now()));
    } else {
      setNotice(result ?? { key: 'verify.readbackFailed' });
      if (action.kind === 'revoke') props.setWriting(false);
    }
  }

  return (
    <dialog class="nd-dialog" aria-labelledby="node-dialog-title"
      data-testid={action.kind === 'join' ? 'node-join-dialog' : 'confirm-dialog'}
      onCancel={(e: Event) => { e.preventDefault(); if (!busy()) close(); }}
      ref={(element: HTMLDialogElement | null) => {
        dialog = element;
        if (element) queueMicrotask(() => { if (live && element.isConnected) element.showModal(); });
      }}>
      <form class="page-stack" onSubmit={submit}>
        <h2 id="node-dialog-title">{action.kind === 'join' ? t('nodes.join.title')
          : t('nodeDetail.confirmRevoke.title', { name: action.node.name })}</h2>
        {action.kind === 'join' ? (
          <section class="page-stack">
            <p>{t('nodes.join.note')}</p>
            {!issued() && !notice() ? (
              <div class="nd-grid">
                <label class="field">{t('nodes.join.field.label')}
                  <input name="label" value="role=node" autocomplete="off" data-testid="node-join-label" />
                  <span class="field-hint">{t('nodes.join.field.label.hint')}</span>
                </label>
                <label class="field">{t('nodes.join.field.ttl')}
                  <input type="number" name="ttl" value="30" min={5} max={1440} required data-testid="node-join-ttl" />
                </label>
              </div>
            ) : null}
            <div>
              <p>{t('nodes.join.commandLabel')}</p><pre>{command}</pre>
              <Copy text={command} label="action.copy" testId="node-copy-command" />
            </div>
            {issued() ? (
              <div class="page-stack" data-testid="node-issued">
                <p role="status">{t('nodes.join.created', { expiresAt: at(issued()!.expiresAt) })}</p>
                <label class="field">{t('nodes.join.tokenLabel')}
                  <input type="text" readonly autocomplete="off" data-testid="node-issued-value"
                    value={shown() ? issued()!.token : ''} />
                  <span class="field-hint">{t('nodes.join.tokenHint')}</span>
                </label>
                <div class="console-actions">
                  <Button label={shown() ? t('action.hide') : t('action.reveal')} testId="node-token-toggle"
                    variant="secondary" onPress={() => setShown(!shown())} />
                  <Copy label="nodes.join.copyToken" testId="node-token-copy" text={issued()!.token} />
                </div>
              </div>
            ) : null}
          </section>
        ) : <p>{t('nodeDetail.confirmRevoke.description')}</p>}
        {notice() ? (
          <p role="status" data-testid="node-write-result" data-result={notice()!.key}>
            {t(notice()!.key, { state: notice()!.state ?? '' })}
            {notice()!.key === 'nodeDetail.revoked.title' ? <span> {t('nodeDetail.revoked.detail')}</span> : null}
          </p>
        ) : null}
        <div class="console-actions">
          <Button label={issued() || notice() ? t('action.close') : t('action.cancel')} testId="node-dialog-close"
            variant="secondary" disabled={busy()} onPress={close} />
          {!issued() && !notice() ? <Button type="submit" variant={action.kind === 'join' ? 'primary' : 'danger'}
            label={busy() ? t('action.working') : action.kind === 'join' ? t('nodes.join.submit') : t('nodeDetail.confirmRevoke.confirm')}
            disabled={!mayWrite(props.session) || busy()} testId="node-confirm" /> : null}
        </div>
      </form>
    </dialog>
  );
}
