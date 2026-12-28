import type { PluginDetail, PluginSummary } from '@opsweave/platform-client/contracts';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { verifyAfterWrite } from '@opsweave/platform-client/verify-after-write';
import { read, type ConsoleSession } from '../session';
import { t } from '../messages';
import { canDeploy, detail, pathFor, pluginId, readyTarget } from './model';

export type Action = 'disable' | 'enable' | 'rollback' | 'uninstall' | 'deployments' | 'activations';
export type Target = PluginDetail | PluginSummary;
export interface Intent {
  action: Action;
  targets: Target[];
  version?: string;
  fromList?: boolean;
}
export interface Result { id: string; key: MessageKey; state?: string; verified?: boolean }
export interface Options { desiredReplicas: number; nodeSelector: Record<string, string> }

export function options(count: string, selector: string): Options | null {
  if (!/^\d+$/.test(count) || Number(count) > 20) return null;
  const entries = new Map<string, string>();
  for (const part of selector.trim() ? selector.split(',') : []) {
    const pair = part.split('=').map(s => s.trim());
    if (pair.length !== 2 || !pair[0] || !pair[1] || entries.has(pair[0])) return null;
    entries.set(pair[0], pair[1]);
  }
  return { desiredReplicas: Number(count), nodeSelector: Object.fromEntries(entries) };
}

export function allowed(session: ConsoleSession, action?: Action) {
  const s = session.state();
  return s.admin && s.phase === 'authenticated' && !s.pending
    && (s.role === 'admin' || (s.role === 'operator' && action !== 'uninstall'));
}

export function eligible(target: Target, action: Action, version = '') {
  if (target.isSystem || !pluginId(target.id)) return false;
  if (action === 'disable') return Boolean(target.activeVersion) && target.state !== 'DISABLED';
  if (action === 'enable') return target.state === 'DISABLED';
  if (action === 'uninstall') return target.state !== 'UNINSTALLED';
  if (!('deployments' in target) || (target.activeVersion && !target.activeRevision)) return false;
  return action === 'deployments' ? canDeploy(target, version) : readyTarget(target, version);
}

function payload(before: PluginDetail, intent: Intent, config?: Options) {
  const expectedRevision = before.activeRevision?.generation ?? 0;
  const { action, version } = intent;
  switch (action) {
    case 'deployments': return { version, ...config, maxInstancesPerNode: 1 };
    case 'activations': return { version, expectedRevision };
    case 'rollback': return { targetVersion: version, expectedRevision, desiredReplicas: intent.fromList ? 2 : undefined };
    case 'disable': return { reason: t('plugins.verb.disableReason') };
    default: return {};
  }
}

function landed(before: PluginDetail, now: PluginDetail, intent: Intent, config?: Options) {
  if (now.isSystem) return false;
  const { action, version } = intent;
  switch (action) {
    case 'deployments': {
      const prior = before.deployments.find(d => d.version === version);
      const next = now.deployments.find(d => d.version === version);
      return Boolean(next && next.desiredReplicas === config?.desiredReplicas
        && (!prior || next.generation > prior.generation)
        && ['PENDING', 'PREPARING', 'READY', 'ACTIVE'].includes(next.status));
    }
    case 'rollback':
    case 'activations': return now.activeVersion === version && now.activeRevision?.status === 'ACTIVE'
      && now.activeRevision.generation > (before.activeRevision?.generation ?? 0);
    case 'disable': return now.state === 'DISABLED' && !now.activeVersion;
    case 'enable': return now.state === 'STAGED' || now.state === 'INSTALLED';
    case 'uninstall': return now.state === 'UNINSTALLED' && !now.activeVersion;
  }
}

export async function perform(
  session: ConsoleSession, signal: AbortSignal, intent: Intent, target: Target, config?: Options,
): Promise<Result | null> {
  const { action, version } = intent;
  const { id } = target;
  const epoch = session.state().epoch;
  const live = () => !signal.aborted && session.state().epoch === epoch && allowed(session, action)
    && document.visibilityState !== 'hidden';
  if (!live() || !eligible(target, action, version) || (action === 'deployments' && !config)) return null;
  const path = pathFor(id);
  const fetchDetail = async () => {
    const reply = await read(path, signal);
    if (!live()) return null;
    if (reply.kind === 'http' && reply.status === 401) session.deny(401);
    if (reply.kind === 'http' && reply.status === 403) void session.verify();
    return reply.kind === 'value' ? detail(reply.value, path) : null;
  };

  // Re-check the displayed target before sending, never silently rebase a confirmation.
  const before = await fetchDetail();
  if (!live()) return null;
  if (!before) return { id, key: 'verify.readbackFailed' };
  if (!eligible(before, action, version) || before.state !== target.state
    || (before.activeVersion ?? null) !== (target.activeVersion ?? null)
    || ('deployments' in target && (before.activeRevision?.generation !== target.activeRevision?.generation
      || before.deployments.find(d => d.version === version)?.generation !== target.deployments.find(d => d.version === version)?.generation))) {
    return { id, key: 'state.conflict' };
  }

  const response = await session.write(path + '/' + action, signal, {
    method: 'POST', body: JSON.stringify(payload(before, intent, config)),
  });
  if (!live()) return null;
  if (response.kind === 'not-sent') return { id, key: 'verify.writeFailed' };
  if (response.kind === 'http' && response.status >= 400 && response.status < 500) {
    return { id, key: response.status === 409 ? 'state.conflict'
      : response.status === 403 ? 'web.error.forbidden'
      : response.status === 429 ? 'web.error.tryLater' : 'verify.writeFailed' };
  }
  // A dropped response is ambiguous. Reconcile with one GET, never replay a POST.
  const verified = await verifyAfterWrite({
    write: async () => response,
    read: async () => {
      const after = await fetchDetail();
      if (!after) throw new Error();
      return after;
    },
    expected: after => landed(before, after, intent, config),
    describe: after => action === 'deployments'
      ? after.deployments.find(d => d.version === version)?.status ?? 'NO_DATA' : after.state,
  });
  if (!live()) return null;
  if (verified.outcome === 'verified') return { id, key: 'verify.state', state: verified.state, verified: true };
  if (verified.outcome === 'unchanged') return { id, key: 'verify.unchanged', state: verified.state };
  return { id, key: 'verify.readbackFailed' };
}
