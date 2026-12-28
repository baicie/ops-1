import { createEffect, createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { useLocation } from '@zeus-js/router';
import type { Publisher } from '@opsweave/platform-client/contracts';
import { shortDigest } from '@opsweave/platform-client/format';
import { t } from './messages';
import { useSession, type ConsoleSession } from './session';
import { Copy, Feedback, Status } from './nodes/common';
import { at } from './nodes/model';
import { Button } from './ui/button';
import { AccessDialog } from './access-dialog';
import { allowed, accounts, publishers, publisherId, USERS, PUBLISHERS, roles, useAccessList } from './access-read';
import type { Intent, Lists, Notice } from './access-write';
import './nodes.css';
import './access.css';

const trust = [
  ['access.trust.userSession', 'access.trust.userSession.detail'],
  ['access.trust.nodeIdentity', 'access.trust.nodeIdentity.detail'],
  ['access.trust.publisherKey', 'access.trust.publisherKey.detail'],
  ['access.trust.workload', 'access.trust.workload.detail'],
] as const;

function Overview(): JSXValue {
  return (
    <div class="summary-grid">
      <section class="panel">
        <div class="panel-head"><div><h2>{t('access.roles.title')}</h2><p>{t('access.roles.description')}</p></div></div>
        <div class="role-list">
          {roles.map(role => <div><span class="role-pill">{role}</span><p>{t(
            role === 'viewer' ? 'access.roles.viewer.description' : role === 'operator'
              ? 'access.roles.operator.description' : 'access.roles.admin.description',
          )}</p></div>)}
        </div>
        <p class="callout">{t('access.sessionNote')}</p>
      </section>
      <section class="panel">
        <div class="panel-head"><div><h2>{t('access.trust.title')}</h2><p>{t('access.trust.description')}</p></div></div>
        <ul class="trust-list">{trust.map(pair => <li>
          <div><strong>{t(pair[0])}</strong><span>{t(pair[1])}</span></div>
        </li>)}</ul>
      </section>
    </div>
  );
}

type Open = (action: Intent) => void;

function Users(props: { session: ConsoleSession; source: Lists['users']; open: Open }): JSXValue {
  const source = props.source;
  const rows = () => source.data() ?? [];
  return (
    <section class="panel" data-testid="access-users">
      <div class="panel-head">
        <div><h2>{t('access.users.title')}</h2><p>{t('access.users.description')}</p></div>
        <Button testId="access-add-user" variant="secondary" label={t('access.users.add')} disabled={!source.data() || source.busy()}
          onPress={() => props.open({ kind: 'create' })} />
      </div>
      <Feedback source={source} id="access-users" />
      {source.data() ? (rows().length ?
        <table class="nd-table" data-async-state="ready">
          <thead><tr><th scope="col">{t('table.user')}</th><th scope="col">{t('table.role')}</th>
            <th scope="col">{t('table.status')}</th><th scope="col">{t('table.actions')}</th></tr></thead>
          <tbody>{rows().map(item =>
            <tr data-user={item.id}>
              <td><strong title={item.id}>{item.displayName}</strong><br /><span>{item.email}</span>
                <br /><time class="muted" datetime={item.createdAt}>{at(item.createdAt)}</time></td>
              <td data-label={t('table.role')}>{item.role}</td>
              <td data-label={t('table.status')}>
                <span class="nd-status" data-status={item.disabled ? 'DISABLED' : 'READY'}
                  data-indicator={item.disabled ? 'revoked' : 'ready'}>
                  {t(item.disabled ? 'status.disabled' : 'status.active')}
                </span>
              </td>
              <td>{!props.session.isSelf(item.id) ? <Button size="sm" testId="access-user-toggle"
                variant={item.disabled ? 'secondary' : 'danger'} label={t(item.disabled ? 'access.confirmEnable.confirm' : 'action.disable')}
                disabled={source.busy()} onPress={() => props.open({ kind: 'toggle', account: item })} /> : null}</td>
            </tr>)}</tbody>
        </table> : <p class="pad" data-async-state="empty">{t('access.users.empty')}</p>) : null}
    </section>
  );
}

function PublisherMenu(props: { item: Publisher; open: Open; admin: boolean }): JSXValue {
  const item = props.item;
  let menu: HTMLDetailsElement | null = null;
  const close = () => { if (menu) { menu.open = false; menu.querySelector('summary')?.focus(); } };
  const blur = (event: FocusEvent) => {
    if (menu && event.relatedTarget && !menu.contains(event.relatedTarget as Node)) menu.open = false;
  };
  return (
    <details class="access-menu" ref={(node: HTMLDetailsElement | null) => {
      menu?.removeEventListener('focusout', blur);
      menu = node;
      menu?.addEventListener('focusout', blur);
    }} onKeyDown={(event: KeyboardEvent) => { if (event.key === 'Escape') close(); }}>
      <summary aria-label={t('access.action.menu', { name: item.publisherId })} data-testid="access-publisher-menu">
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" fill="currentColor">
          <circle cx="3" cy="9" r="1.5" /><circle cx="9" cy="9" r="1.5" /><circle cx="15" cy="9" r="1.5" />
        </svg>
      </summary>
      <div class="nd-popover">
        <Copy testId="access-copy-identifier" text={item.fingerprint} label="table.copyIdentifier" />
        {props.admin && item.trustState === 'TRUSTED' && publisherId(item.publisherId) ?
          <Button testId="access-revoke" variant="danger" size="sm" label={t('action.revoke')} onPress={() => {
            close();
            props.open({ kind: 'revoke', publisher: item });
          }} /> : null}
      </div>
    </details>
  );
}

function Publishers(props: { source: Lists['publishers']; admin: boolean; open: Open }): JSXValue {
  const source = props.source;
  const rows = () => source.data() ?? [];
  return (
    <section class="panel access-publishers" data-testid="access-publishers">
      <div class="panel-head"><div><h2>{t('access.publishers.title')}</h2><p>{t('access.publishers.description')}</p></div></div>
      <Feedback source={source} id="access-publishers" />
      {source.data() ? (rows().length ?
        <table class="nd-table" data-async-state="ready">
          <thead><tr><th scope="col">{t('table.publisher')}</th><th scope="col">{t('table.fingerprint')}</th>
            <th scope="col">{t('table.trust')}</th><th scope="col">{t('table.note')}</th>
            <th scope="col" class="access-actions" aria-label={t('table.actions')} /></tr></thead>
          <tbody>{rows().map(item =>
            <tr data-publisher={item.publisherId}>
              <td><strong>{item.publisherId}</strong><br /><time class="muted" datetime={item.createdAt}>{at(item.createdAt)}</time></td>
              <td data-label={t('table.fingerprint')}><div class="console-actions">
                <code title={item.fingerprint}>{shortDigest(item.fingerprint, 20)}</code>
                <Copy testId="access-copy" text={item.fingerprint} label="action.copy" />
              </div></td>
              <td data-label={t('table.trust')}><Status code={item.trustState} /></td>
              <td data-label={t('table.note')}>{item.note || t('common.none')}</td>
              <td class="access-actions"><PublisherMenu item={item} admin={props.admin && !source.busy()} open={props.open} /></td>
            </tr>)}</tbody>
        </table> : <p class="pad" data-async-state="empty">{t('access.publishers.empty')}</p>) : null}
    </section>
  );
}

export function AccessPage(): JSXValue {
  const session = useSession();
  const location = useLocation();
  const lists = {
    publishers: useAccessList(session, PUBLISHERS, publishers),
    users: useAccessList(session, USERS, accounts),
  };
  const [action, setAction] = createSignal<Intent | null>(null);
  const [notice, setNotice] = createSignal<Notice | null>(null);
  const [denied, setDenied] = createSignal<number | null>(null);
  const admin = () => allowed(session, USERS);
  function complete(result?: Notice) { setAction(null); setNotice(result ?? null); }
  function open(intent: Intent) {
    if (!admin() || action() || document.visibilityState === 'hidden') return;
    const list = intent.kind === 'create' || intent.kind === 'toggle' ? lists.users : lists.publishers;
    if (!list.data() || list.busy()) return;
    setDenied(null);
    setNotice(null);
    setAction(intent);
  }
  createEffect(() => { session.state(); location(); complete(); });
  createEffect(() => { location(); setDenied(null); });
  const visibility = () => { if (document.visibilityState === 'hidden') complete(); };
  document.addEventListener('visibilitychange', visibility);
  onCleanup(() => document.removeEventListener('visibilitychange', visibility));
  const dialog = () => {
    const selected = action();
    const route = location();
    const epoch = session.state().epoch;
    const forbidden = () => {
      if (route === location() && session.state().epoch === epoch && document.visibilityState !== 'hidden') setDenied(epoch);
    };
    return selected && admin()
      ? <AccessDialog session={session} lists={lists} action={selected} complete={complete} forbidden={forbidden} /> : null;
  };
  return (
    <section class="page-stack access-page" data-testid="access-page">
      <header class="page-header" data-testid="page-header">
        <div class="page-header-copy"><h1>{t('access.title')}</h1><p class="page-description">{t('access.description')}</p></div>
        {admin() ? <Button testId="access-add-publisher" label={t('access.action.addPublisher')}
          disabled={!lists.publishers.data() || lists.publishers.busy()} onPress={() => open({ kind: 'trust' })} /> : null}
      </header>
      {admin() && denied() === session.state().epoch
        ? <p role="alert" data-testid="access-forbidden">{t('state.forbidden')}</p> : null}
      {admin() && notice() ? <div role="status" class="callout" data-testid="access-result">
        <strong>{t(notice()?.key ?? 'status.confirmed')}</strong>
        {notice()?.key === 'access.toast.publisherRevoked' ? <span>{t('access.toast.publisherRevoked.detail')}</span> : null}
        <span>{notice()?.created ? t('access.toast.userCreated.detail', {
          email: notice()?.created?.email ?? '', role: notice()?.created?.role ?? '',
        }) : t('verify.state', { state: notice()?.state ?? '' })}</span>
      </div> : null}
      <Overview />
      {admin() ? <Users session={session} source={lists.users} open={open} /> : null}
      {allowed(session, PUBLISHERS) ? <Publishers source={lists.publishers} admin={admin()} open={open} /> : null}
      {dialog()}
    </section>
  );
}
