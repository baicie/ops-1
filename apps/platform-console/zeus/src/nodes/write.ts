import type { NodeView } from '@opsweave/platform-client/contracts';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { verifyAfterWrite } from '@opsweave/platform-client/verify-after-write';
import { nodeRevokedLanded, describeNodeState } from '@opsweave/platform-client/verified-writes';
import { read, type ConsoleSession } from '../session';
import { NODES, nodeDetail, validId } from './model';

export type Notice = { key: MessageKey; state?: string };
export type Enrollment = { token: string; expiresAt: string };

export function mayWrite(session: ConsoleSession) {
  const snapshot = session.state();
  return snapshot.admin && snapshot.role === 'admin' && !snapshot.pending && snapshot.phase === 'authenticated';
}

function stillCurrent(session: ConsoleSession, signal: AbortSignal, epoch: number) {
  return !signal.aborted && session.state().epoch === epoch && mayWrite(session);
}

export async function enroll(
  session: ConsoleSession, signal: AbortSignal, label: string, ttlMinutes: number,
): Promise<Enrollment | Notice | null> {
  const { epoch } = session.state();
  if (!stillCurrent(session, signal, epoch)) return null;
  if (!Number.isInteger(ttlMinutes) || ttlMinutes < 5 || ttlMinutes > 1440) return { key: 'verify.writeFailed' };
  const result = await session.write<Enrollment>(NODES + '/enrollment-tokens', signal, {
    method: 'POST',
    body: JSON.stringify({ label, ttlMinutes }),
  });
  if (signal.aborted || session.state().epoch !== epoch) return null;
  if (result.kind === 'not-sent') return { key: 'verify.writeFailed' };
  if (result.kind === 'http' && result.status >= 400 && result.status < 500) {
    return { key: result.status === 403 ? 'web.error.forbidden' : 'verify.writeFailed' };
  }
  if (result.kind === 'value' && typeof result.value?.token === 'string' && result.value.token.length
    && typeof result.value.expiresAt === 'string' && Date.parse(result.value.expiresAt) > Date.now()) {
    return stillCurrent(session, signal, epoch)
      ? { token: result.value.token, expiresAt: result.value.expiresAt } : null;
  }
  // Only an audit entry can be read after issuance. It cannot recover a token
  // or prove that a row with a similar label belongs to this particular POST.
  if (stillCurrent(session, signal, epoch)) {
    const audit = await read('/api/v1/audit?subjectType=enrollment_token&limit=20', signal);
    if (stillCurrent(session, signal, epoch) && audit.kind === 'http' && audit.status === 401) session.deny(401);
  }
  return { key: 'verify.readbackFailed' };
}

export async function revoke(
  session: ConsoleSession, signal: AbortSignal, id: string,
): Promise<Notice | null> {
  const { epoch } = session.state();
  if (!validId(id) || !stillCurrent(session, signal, epoch)) return null;
  const path = NODES + '/' + id;
  const result = await session.write(path, signal, { method: 'DELETE' });
  if (signal.aborted || session.state().epoch !== epoch) return null;
  if (result.kind === 'not-sent') return { key: 'verify.writeFailed' };
  if (result.kind === 'http' && result.status >= 400 && result.status < 500) {
    return { key: result.status === 403 ? 'web.error.forbidden' : 'verify.writeFailed' };
  }
  if (!stillCurrent(session, signal, epoch)) return null;
  // A missing resource cannot prove the credential was revoked (ADR-050).
  let missing = false;
  const checked = await verifyAfterWrite<NodeView>({
    write: async () => result,
    read: async () => {
      const reply = await read(path, signal);
      if (!stillCurrent(session, signal, epoch)) throw new Error();
      if (reply.kind === 'http') {
        if (reply.status === 401) session.deny(401);
        missing = reply.status === 404;
        throw new Error();
      }
      const node = reply.kind === 'value' ? nodeDetail(reply.value, path) : null;
      if (!node) throw new Error();
      return node;
    },
    expected: nodeRevokedLanded,
    describe: describeNodeState,
  });
  if (!stillCurrent(session, signal, epoch)) return null;
  if (missing) return { key: 'notFound.title' };
  if (checked.outcome === 'verified') return { key: 'nodeDetail.revoked.title', state: checked.state };
  if (checked.outcome === 'unchanged') return { key: 'verify.unchanged', state: checked.state };
  return { key: 'verify.readbackFailed' };
}
