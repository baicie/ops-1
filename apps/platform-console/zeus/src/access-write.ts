import type { Publisher } from '@opsweave/platform-client/contracts';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { verifyAfterWrite } from '@opsweave/platform-client/verify-after-write';
import {
  userCreatedLanded, userStateLanded, describeUserRole, describeUserState,
  describePublisherTrust, publisherTrustedLanded,
} from '@opsweave/platform-client/verified-writes';
import type { ConsoleSession } from './session';
import {
  allowed, fingerprint, publisherId, userId, roles, PUBLISHERS, USERS,
  type Account, type useAccessList,
} from './access-read';

export type Lists = {
  users: ReturnType<typeof useAccessList<Account>>;
  publishers: ReturnType<typeof useAccessList<Publisher>>;
};
export type Intent = { kind: 'create' } | { kind: 'trust' } |
  { kind: 'toggle'; account: Account } | { kind: 'revoke'; publisher: Publisher };
export type Notice = {
  outcome: 'verified' | 'rejected' | 'not-sent' | 'unconfirmed' | 'unchanged';
  key: MessageKey;
  state?: string;
  code?: string;
  created?: { email: string; role: string };
};

const blocked: Notice = { outcome: 'not-sent', key: 'status.cancelled' };
const unknown: Notice = { outcome: 'unconfirmed', key: 'verify.readbackFailed' };
const field = (fields: FormData, name: string) => String(fields.get(name) ?? '').trim();

// The Kernel fingerprints the 32 public bytes. Never compare a digest of
// the hex text, nor infer a successful rotation from TRUSTED alone.
async function expectedFingerprint(hex: string) {
  try {
    const bytes = Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16));
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return 'sha256:' + Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  } catch { return null; }
}

export async function applyAccess(
  session: ConsoleSession, lists: Lists, owner: AbortSignal, action: Intent, fields: FormData,
): Promise<Notice | null> {
  const epoch = session.state().epoch;
  const active = () => !owner.aborted && session.state().epoch === epoch && allowed(session, USERS);
  const users = lists.users.data();
  const publishers = lists.publishers.data();
  const accountAction = action.kind === 'create' || action.kind === 'toggle';
  if (!active() || (accountAction ? !users || lists.users.busy() : !publishers || lists.publishers.busy())) return blocked;

  let path: string;
  let method: 'POST' | 'PATCH' | 'DELETE';
  let body: string | undefined;
  let expected: string | null = null;
  const email = field(fields, 'email');
  const role = field(fields, 'role');
  // Publisher IDs identify upsert targets. Never silently change the identifier.
  const publisher = String(fields.get('publisherId') ?? '');
  switch (action.kind) {
    case 'create': {
      const password = String(fields.get('password') ?? '');
      const displayName = field(fields, 'displayName');
      if (!roles.some(item => item === role) || new TextEncoder().encode(displayName).length < 2 || password.length < 10
        || email.length < 5 || !/^[^@\s]+@[^@\s]+$/.test(email)) return blocked;
      if (users!.some(row => row.email.trim().toLowerCase() === email.toLowerCase())) {
        return { outcome: 'not-sent', key: 'state.conflict' };
      }
      path = USERS;
      method = 'POST';
      body = JSON.stringify({ email, displayName, password, role });
      fields.delete('password');
      break;
    }
    case 'toggle': {
      const { id, disabled } = action.account;
      if (!userId(id) || session.isSelf(id) || !users!.includes(action.account)) return blocked;
      path = USERS + '/' + id;
      method = 'PATCH';
      body = JSON.stringify({ disabled: !disabled });
      break;
    }
    case 'trust': {
      const publicKeyHex = field(fields, 'publicKeyHex');
      if (!publisherId(publisher) || !/^[a-f0-9]{64}$/i.test(publicKeyHex)) return blocked;
      path = PUBLISHERS;
      method = 'POST';
      body = JSON.stringify({ publisherId: publisher, publicKeyHex, note: String(fields.get('note') ?? '') });
      expected = await expectedFingerprint(publicKeyHex);
      if (!active()) return null;
      break;
    }
    case 'revoke': {
      const item = action.publisher;
      if (!publisherId(item.publisherId) || item.trustState !== 'TRUSTED' || !publishers!.includes(item)) return blocked;
      path = PUBLISHERS + '/' + encodeURIComponent(item.publisherId);
      method = 'DELETE';
      break;
    }
  }
  const result = await session.write<Partial<Publisher>>(path, owner, body === undefined ? { method } : { method, body });
  // A forbidden response starts the host's grant recheck immediately. Its
  // dialog has been disposed. Only the generic denial may survive in this epoch.
  if (result.kind === 'http' && result.status === 403 && session.state().epoch === epoch) {
    return { outcome: 'rejected', key: 'state.forbidden' };
  }
  if (!active()) return null;
  if (result.kind === 'not-sent') return blocked;
  if (result.kind === 'http' && result.status >= 400 && result.status < 500) {
    const key = result.status === 409 ? 'state.conflict' :
      result.status === 429 ? 'ui.error.rateLimited' : 'ui.error.rejected';
    if (result.status === 429) (accountAction ? lists.users : lists.publishers).pause(result.retryAfterMs ?? 5_000);
    return { outcome: 'rejected', key, code: /^[A-Z][A-Z0-9_]{0,63}$/.test(result.code) ? result.code : undefined };
  }

  // A lost response may follow a committed write. Read once, never replay.
  async function confirm<T>(
    readback: () => Promise<T[] | null>, test: (rows: T[]) => boolean, describe: (rows: T[]) => string, key: MessageKey,
  ): Promise<Notice | null> {
    const checked = await verifyAfterWrite<T[]>({
      write: async () => result,
      read: async () => {
        const rows = await readback();
        if (!active() || !rows) throw new Error();
        return rows;
      },
      expected: test, describe,
    });
    if (!active()) return null;
    if (checked.outcome === 'verified') return { outcome: 'verified', key, state: checked.state,
      created: action.kind === 'create' ? { email, role } : undefined };
    if (checked.outcome === 'unchanged') return { outcome: 'unchanged', key: 'verify.unchanged', state: checked.state };
    return unknown;
  }

  switch (action.kind) {
    case 'create':
      return confirm(lists.users.readback, rows => userCreatedLanded(rows, email, role)
        && rows.some(row => !row.disabled && row.email.trim().toLowerCase() === email.toLowerCase()),
      rows => describeUserRole(rows, email), 'access.toast.userCreated');
    case 'toggle': {
      const { id, disabled } = action.account;
      return confirm(lists.users.readback, rows => userStateLanded(rows, id, !disabled),
        rows => describeUserState(rows, id), disabled ? 'access.toast.userEnabled' : 'access.toast.userDisabled');
    }
    case 'trust': {
      const response = result.kind === 'value' ? result.value : null;
      if (!expected && response?.publisherId === publisher && response.trustState === 'TRUSTED'
          && fingerprint(response.fingerprint)) expected = response.fingerprint;
      const notice = await confirm(lists.publishers.readback, rows => publisherTrustedLanded(rows, publisher)
        && rows.some(row => row.publisherId === publisher && row.fingerprint === expected),
      rows => describePublisherTrust(rows, publisher), 'access.toast.publisherTrusted');
      return !expected && notice?.state === 'TRUSTED' ? { outcome: 'unconfirmed', key: 'ui.unknown.detail' } : notice;
    }
    case 'revoke': {
      const id = action.publisher.publisherId;
      return confirm(lists.publishers.readback, rows => {
        const row = rows.find(item => item.publisherId === id);
        return !row || row.trustState === 'REVOKED';
      }, rows => describePublisherTrust(rows, id), 'access.toast.publisherRevoked');
    }
  }
}
