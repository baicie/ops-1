import { createEffect, createRoot } from '@zeus-js/zeus';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { verifyDeployAfterWrite } from '@opsweave/platform-client/deploy-readback';
import { verifyAfterWrite } from '@opsweave/platform-client/verify-after-write';
import { read, readError, type ConsoleSession } from '../session';
import { validId } from '../nodes/model';
import { PLUGINS, pathFor, detail } from '../plugins/model';
import { allowed, type Options } from '../plugins/write';
import {
  UPLOAD, compatible, matchesVersion, observations, packageReview, ready, samePlacement, uploadable,
  type Package, type Observation,
} from './model';

export class Problem extends Error {
  constructor(readonly key: MessageKey, readonly retryAfterMs?: number) { super(key); }
}

export function wizardClient(session: ConsoleSession, signal: AbortSignal) {
  const epoch = session.state().epoch;
  let sent = false;
  let reviewBudget = 5_000;
  function ensure() {
    if (signal.aborted || !allowed(session) || epoch !== session.state().epoch || document.visibilityState === 'hidden') {
      throw new Problem('web.error.forbidden');
    }
  }

  // Pause only the receipt and its readback. A preflight or a new POST still
  // requires an already verified session. Share one wait budget per operation.
  async function checkReceipt() {
    if (sent && !signal.aborted && session.state().pending && session.state().epoch === epoch) {
      if (reviewBudget <= 0) throw new Problem('verify.readbackFailed');
      const started = Date.now();
      await new Promise<void>(resolve => createRoot(dispose => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          dispose();
          resolve();
        };
        const timer = setTimeout(finish, reviewBudget);
        signal.addEventListener('abort', finish, { once: true });
        createEffect(() => {
          const state = session.state();
          if (!state.pending || state.epoch !== epoch) finish();
        });
      }));
      reviewBudget -= Math.max(0, Date.now() - started);
      if (reviewBudget <= 0 || session.state().pending) throw new Problem('verify.readbackFailed');
    }
    ensure();
  }

  async function get(path: string) {
    if (sent && session.state().pending) await checkReceipt();
    ensure();
    const reply = await read<unknown>(path, signal);
    await checkReceipt();
    if (reply.kind === 'value') return reply.value;
    if (reply.kind === 'http') {
      if (reply.status === 401) session.deny(401);
      if (reply.status === 403) void session.verify();
      if (reply.status === 403 || reply.status === 404) throw new Problem('web.error.forbidden');
      if (reply.status === 429) throw new Problem('web.error.tryLater', reply.retryAfterMs ?? 5_000);
    }
    throw new Problem(readError(reply));
  }

  async function post(path: string, body: File | string) {
    ensure();
    const reply = await session.write<unknown>(path, signal, { method: 'POST', body });
    if (reply.kind === 'not-sent') throw new Problem('verify.writeFailed');
    sent = true;
    if (reply.kind === 'http' && reply.status >= 400 && reply.status < 500) {
      if (reply.status === 409) throw new Problem('state.conflict');
      if (reply.status === 403) throw new Problem('web.error.forbidden');
      if (reply.status === 429) throw new Problem('web.error.tryLater', reply.retryAfterMs ?? 5_000);
      throw new Problem(path === UPLOAD ? 'api.packageUploadFailed' : 'verify.writeFailed');
    }
    await checkReceipt();
    return reply.kind === 'value' ? reply.value : null;
  }

  async function upload(file: File) {
    if (!uploadable(file)) throw new Problem('api.packageUploadFailed');
    const pkg = packageReview(await post(UPLOAD, file));
    if (!pkg) {
      // The upload response is the only trusted source of the plugin id.
      // A list alone cannot attribute any package to the attempted upload.
      await get(PLUGINS);
      throw new Problem('verify.readbackFailed');
    }
    const versions = await get(pathFor(pkg.pluginId) + '/packages');
    if (!matchesVersion(pkg, versions)) throw new Problem('verify.readbackFailed');
    return pkg;
  }

  async function plugin(pkg: Package) {
    const path = pathFor(pkg.pluginId);
    const current = detail(await get(path), path);
    if (!current || current.isSystem) throw new Problem('verify.readbackFailed');
    return current;
  }

  async function list(pkg: Package) {
    const rows = observations(await get(pathFor(pkg.pluginId) + '/deployments'), pkg.pluginId);
    if (!rows) throw new Problem('web.error.invalid');
    return rows.filter(row => row.version === pkg.version);
  }

  async function refresh(pkg: Package, previous: Observation) {
    const rows = await list(pkg);
    const current = rows[0];
    if (rows.length !== 1 || current.id !== previous.id || current.generation !== previous.generation
      || current.desiredReplicas !== previous.desiredReplicas) throw new Problem('state.conflict');
    return current;
  }

  function delay(ms: number) {
    return new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
      if (signal.aborted) done();
    });
  }

  async function deploy(pkg: Package, config: Options) {
    if (!compatible(pkg)) throw new Problem('state.conflict');
    const before = await plugin(pkg);
    if (!matchesVersion(pkg, before.packageVersions) || before.activeVersion === pkg.version) throw new Problem('state.conflict');
    const prior = before.deployments.find(d => d.version === pkg.version);
    const path = pathFor(pkg.pluginId) + '/deployments';
    const raw = await post(path, JSON.stringify({ version: pkg.version, ...config, maxInstancesPerNode: 1 }));
    const id = raw && typeof raw === 'object' && 'id' in raw && validId(raw.id) ? raw.id : null;
    if (!id) {
      // Even if the version is visible, only the POST can identify the created
      // deployment. A concurrent user's action must not unlock activation.
      await list(pkg);
      throw new Problem('install.toast.deployUnconfirmed');
    }
    const result = await verifyDeployAfterWrite<Observation>({
      write: async () => ({ id }),
      read: async () => {
        const rows = await list(pkg);
        if (rows.length > 1) throw new Problem('state.conflict');
        const d = rows[0];
        if (d && (d.id !== id || !samePlacement(d, config) || (prior && (d.id !== prior.id
          || d.generation !== prior.generation + (['READY', 'PENDING', 'PREPARING'].includes(prior.status) ? 0 : 1))))) {
          throw new Problem('state.conflict');
        }
        return rows;
      },
      idOf: d => d.id,
      statusOf: d => d.status,
      expected: state => state === 'READY' || state === 'ACTIVE',
      sleep: delay,
    });
    await checkReceipt();
    if (result.error instanceof Problem) throw result.error;
    if (!result.deployment) throw new Problem('install.toast.deployUnconfirmed');
    return { deployment: result.deployment, revision: before.activeRevision?.generation ?? 0 };
  }

  async function activate(pkg: Package, target: Observation, revision: number) {
    if (!compatible(pkg) || !ready(target)) throw new Problem('install.blocked.note');
    const before = await plugin(pkg);
    const rows = observations(before.deployments, pkg.pluginId);
    const current = rows?.find(d => d.id === target.id);
    if (!current || current.version !== pkg.version || current.generation !== target.generation
      || current.desiredReplicas !== target.desiredReplicas || !ready(current)
      || !matchesVersion(pkg, before.packageVersions) || (before.activeRevision?.generation ?? 0) !== revision
      || before.activeVersion === pkg.version) throw new Problem('state.conflict');
    const raw = await post(pathFor(pkg.pluginId) + '/activations',
      JSON.stringify({ version: pkg.version, expectedRevision: revision }));
    const result = await verifyAfterWrite({
      write: async () => raw, read: () => plugin(pkg),
      expected: after => after.state === 'INSTALLED' && after.activeVersion === pkg.version
        && after.activeRevision?.status === 'ACTIVE' && after.activeRevision.generation > revision,
      describe: after => after.state,
    });
    await checkReceipt();
    if (result.outcome !== 'verified') throw new Problem(result.outcome === 'unchanged'
      ? 'install.toast.activationFailed' : 'verify.readbackFailed');
  }
  return { upload, deploy, refresh, activate };
}
