import { createContext, createSignal, inject } from '@zeus-js/zeus';
import {
  adoptSurfaceOwner, canEnterSurface, canOpenWorkspace, clearSurfaceMemory,
  lastSurface, needsApplicationsRecheck, readAccess, readApplications,
  safeSurfaceReturnPath, surfaceEntryPath, SURFACE_HOME,
} from '@opsweave/platform-client/core/access';
import { api, newIdempotencyKey, type OutcomeInit, type RequestOutcome } from '@opsweave/platform-client/core/transport';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { extensionGateway } from '@opsweave/platform-client/core/extension-gateway';
import { studioScope } from './studio/scope';
import { accessScope } from './access-scope';

interface SessionBody {
  user: { id: string; displayName: string; role?: unknown };
  csrfToken: string;
  access?: unknown;
  applications?: unknown;
}

function validSession(body: unknown): body is SessionBody {
  const raw = body as Partial<SessionBody> | null;
  return typeof raw?.user?.id === 'string' && raw.user.id.length > 0
    && typeof raw.user.displayName === 'string'
    && typeof raw.csrfToken === 'string' && raw.csrfToken.length > 0;
}

type Phase = 'loading' | 'anonymous' | 'authenticated' | 'failed' | 'leaving';
interface Snapshot {
  phase: Phase;
  epoch: number;
  name: string;
  role: string;
  admin: boolean;
  access: ReturnType<typeof readAccess>['access'];
  workspace: boolean;
  missing: boolean;
  pending: boolean;
  error?: MessageKey;
}

type Reply<T> = RequestOutcome<T> | { kind: 'timeout' | 'offline' | 'cancelled' };

const packageUpload = '/api/v1/plugins/packages';
const maxPackageBytes = 64 * 1024 * 1024;

export async function read<T>(
  path: string, owner: AbortSignal, init: OutcomeInit<T> = {},
): Promise<Reply<T>> {
  const request = new AbortController();
  const cancel = () => request.abort();
  if (owner.aborted) return { kind: 'cancelled' };
  owner.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, path === packageUpload && init.method === 'POST' ? 120_000 : 5_000);
  try {
    return await api.outcome<T>(path, {
      ...init, signal: request.signal, redirect: 'error', mode: 'same-origin', cache: 'no-store',
    });
  } catch {
    if (owner.aborted) return { kind: 'cancelled' };
    return request.signal.aborted ? { kind: 'timeout' } : { kind: 'offline' };
  } finally {
    owner.removeEventListener('abort', cancel);
    clearTimeout(timer);
  }
}

export function readError(reply: Reply<unknown>): MessageKey {
  switch (reply.kind) {
    case 'offline': return 'state.unreachable';
    case 'timeout': return 'web.error.timeout';
    case 'invalid': return 'web.error.invalid';
    case 'value': return 'state.noData';
    default: return 'error.loadTitle';
  }
}

export function adminPath(path: unknown): string | null {
  const safe = safeSurfaceReturnPath(path, 'admin');
  if (!safe) return null;
  // Reject recursive destinations even when the router decodes an encoded path.
  let decoded = safe.split(/[?#]/, 1)[0];
  for (let pass = 0; pass < 8 && decoded.includes('%'); ++pass) {
    try { decoded = decodeURIComponent(decoded); } catch { return null; }
  }
  return /^\/admin\/(?:login|403)\/?(?:[?#]|$)/i.test(decoded) ? null : safe;
}

export function entryTarget(snapshot: Snapshot, next: unknown = null): string {
  const requested = adminPath(next);
  if (requested) return snapshot.admin ? requested : '/admin/403';
  if (snapshot.workspace && (!snapshot.admin || lastSurface() === 'workspace')) {
    return surfaceEntryPath('workspace');
  }
  if (!snapshot.admin) return '/admin/403';
  return adminPath(surfaceEntryPath('admin')) ?? SURFACE_HOME.admin;
}

const idle = {
  name: '', role: '', admin: false, access: { allowedSurfaces: [], capabilities: [] }, workspace: false, missing: false, pending: false,
};

const ME = '/api/v1/auth/me';
const revokeNode = /^\/api\/v1\/nodes\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function nodeMutation(path: string, method?: string) {
  return (method === 'POST' && path === '/api/v1/nodes/enrollment-tokens')
    || (method === 'DELETE' && revokeNode.test(path) && path.startsWith('/api/v1/nodes/'));
}

const pluginAction = /^\/api\/v1\/plugins\/([a-zA-Z0-9][a-zA-Z0-9._-]*)\/(deployments|activations|disable|enable|rollback|uninstall)$/;
const cancelJob = /^\/api\/v1\/jobs\/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\/cancel$/i;
const submitJob = '/api/v1/jobs';

function validSubmission(body: string): boolean {
  try {
    const row = JSON.parse(body);
    return row !== null && typeof row === 'object' && Object.keys(row).length === 4
      && typeof row.pipelineId === 'string' && /^[a-z][a-z0-9-]{2,63}$/.test(row.pipelineId)
      && Number.isInteger(row.pipelineRevision) && row.pipelineRevision > 0 && row.pipelineRevision <= 0xffffffff
      && typeof row.workspaceId === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(row.workspaceId)
      && row.input !== null && typeof row.input === 'object' && !Array.isArray(row.input)
      && Object.keys(row.input).length <= 32;
  } catch { return false; }
}

function mutationScope(role: string, path: string, { method, body }: RequestInit) {
  if (role !== 'admin' && role !== 'operator') return null;
  if (path === packageUpload) {
    return method === 'POST' && body instanceof File && body.size > 0 && body.size <= maxPackageBytes
      ? { key: packageUpload, keyed: true } : null;
  }
  if (body != null && typeof body !== 'string') return null;
  if (method === 'POST' && path === submitJob && body && validSubmission(body)) {
    return { key: submitJob, keyed: true };
  }
  if (method === 'POST' && path.startsWith('/api/v1/jobs/') && path.endsWith('/cancel') && cancelJob.test(path) && body === '{}') {
    return { key: path.toLowerCase(), keyed: true };
  }
  if (role === 'admin' && nodeMutation(path, method)) return { key: path.toLowerCase(), keyed: false };
  const match = method === 'POST' && pluginAction.exec(path);
  if (!match || (match[2] === 'uninstall' && role !== 'admin')) return null;
  return { key: 'plugin/' + match[1], keyed: true };
}

export function createSession(unconfirmed = false) {
  const [state, setState] = createSignal<Snapshot>({
    ...idle, phase: unconfirmed ? 'anonymous' : 'loading', epoch: 0,
    error: unconfirmed ? 'web.session.logoutUnconfirmed' : undefined,
  });
  let epoch = 0;
  let identity = '';
  let account = '';
  const isSelf = (id: string) => Boolean(account) && id.toLowerCase() === account;
  let csrf = '';
  let active: AbortController | undefined;
  const writes = new Map<string, AbortController>();
  let disposed = false;
  let lastChecked = 0;

  function invalidate() {
    ++epoch;
    for (const controller of writes.values()) controller.abort();
    writes.clear();
  }

  function clear(phase: Phase, error?: MessageKey) {
    invalidate();
    active?.abort();
    active = undefined;
    csrf = identity = account = '';
    setState({ ...idle, epoch, phase, error });
  }

  function deny(status: 401 | 403) {
    if (status === 401) {
      clearSurfaceMemory();
      clear('anonymous');
    } else {
      invalidate();
      active?.abort();
      active = undefined;
      identity = account = '';
      lastChecked = Date.now();
      setState({ ...idle, epoch, phase: 'authenticated' });
    }
  }

  function accept(body: SessionBody) {
    const { access, source } = readAccess(body.access);
    const apps = readApplications(body.applications);
    // The historical fallback for missing workspace grants is navigational only.
    const raw = body.access as { allowedSurfaces?: unknown; capabilities?: unknown } | undefined;
    const workspace = Array.isArray(raw?.allowedSurfaces) && raw.allowedSurfaces.includes('workspace')
      && Array.isArray(raw.capabilities) && raw.capabilities.includes('workspace:access')
      && canOpenWorkspace(access, apps);
    const role = body.user.role === 'admin' || body.user.role === 'operator' || body.user.role === 'viewer'
      ? body.user.role : '';
    const signature = JSON.stringify([body.user.id, role, access, source, workspace, apps]);
    if (signature !== identity || csrf !== body.csrfToken) invalidate();
    identity = signature;
    account = body.user.id.toLowerCase();
    csrf = body.csrfToken;
    adoptSurfaceOwner(body.user.id);
    lastChecked = Date.now();
    setState({
      phase: 'authenticated', epoch, name: body.user.displayName, role,
      admin: canEnterSurface(access, 'admin'), access,
      workspace,
      missing: source === 'missing', pending: false,
    });
  }

  async function verify(credentials?: { email: string; password: string }) {
    if (disposed || active || state().phase === 'leaving') return;
    if (credentials && state().phase !== 'anonymous') return;
    const controller = active = new AbortController();
    const { signal } = controller;
    setState({ ...state(), pending: true, error: undefined });
    const me = () => read<SessionBody>(ME, signal, { validate: validSession });
    let reply = credentials
      ? await read<SessionBody>('/api/v1/auth/login', signal, {
          method: 'POST', body: JSON.stringify(credentials), validate: validSession,
        })
      : await me();
    if (signal.aborted) return;
    if (credentials && reply.kind === 'http' && reply.status >= 400 && reply.status < 500) {
      clear('anonymous', 'login.error.failed');
      return;
    }
    // A lost write response is ambiguous. Establish the actual session with one read,
    // exactly as for a login from a Kernel without an application declaration.
    if (credentials && (reply.kind !== 'value' || !reply.value || needsApplicationsRecheck(reply.value.applications))) {
      reply = await me();
    }
    if (signal.aborted) return;
    active = undefined;
    if (reply.kind === 'value' && reply.value) accept(reply.value);
    else if (credentials && reply.kind === 'http' && reply.status === 401) clear('anonymous', 'login.error.failed');
    else if (reply.kind === 'http' && (reply.status === 401 || reply.status === 403)) deny(reply.status);
    else clear('failed', readError(reply));
  }

  function checkDue(force = false) {
    if (state().phase !== 'authenticated' || document.visibilityState === 'hidden') return;
    if (force || Date.now() - lastChecked >= 60_000) void verify();
  }

  // Only internal pages can submit mutations. Never return the CSRF secret.
  // Once sent, an abort is not proof that the server rejected the operation.
  async function write<T>(path: string, owner: AbortSignal, init: OutcomeInit<T> & { draftVersion?: number }): Promise<Reply<T> | { kind: 'not-sent' }> {
    const current = state();
    const scope = (current.role === 'admin' || current.role === 'operator' ? studioScope(path, init) : null)
      ?? mutationScope(current.role, path, init)
      ?? (current.role === 'admin' ? accessScope(path, init, isSelf) : null);
    if (disposed || owner.aborted || current.phase !== 'authenticated' || current.pending ||
        !csrf || !current.admin || !scope || writes.has(scope.key)) return { kind: 'not-sent' };
    const { key, keyed } = scope;
    const request = new AbortController();
    const cancel = () => request.abort();
    owner.addEventListener('abort', cancel, { once: true });
    writes.set(key, request);
    try {
      const reply = await read<T>(path, request.signal, {
        method: init.method, body: init.body, validate: init.validate,
        headers: {
          'x-csrf-token': csrf,
          ...('ifMatch' in scope ? { 'if-match': String(scope.ifMatch) } : {}),
          ...(keyed ? { 'idempotency-key': newIdempotencyKey() } : {}),
          ...(key === packageUpload ? { 'content-type': 'application/octet-stream' } : {}),
        },
      });
      if (request.signal.aborted || current.epoch !== epoch) return { kind: 'cancelled' };
      if (reply.kind === 'http') {
        if (reply.status === 401) deny(401);
        if (reply.status === 403) void verify();
      }
      return reply;
    } finally {
      if (writes.get(key) === request) writes.delete(key);
      owner.removeEventListener('abort', cancel);
    }
  }

  async function logout() {
    if (disposed || state().phase !== 'authenticated') return;
    const token = csrf;
    clearSurfaceMemory();
    clear('leaving');
    const controller = active = new AbortController();
    const reply = token ? await read('/api/v1/auth/logout', controller.signal, {
      method: 'POST', headers: { 'x-csrf-token': token }, body: '{}',
    }) : null;
    if (controller.signal.aborted) return;
    clear('anonymous', reply?.kind === 'value' ? undefined : 'web.session.logoutUnconfirmed');
  }

  function dispose() {
    disposed = true;
    clear('loading');
  }

  function gateway(pluginId: string, owner: AbortSignal, reviewing: () => Promise<void> | undefined) {
    const bound = epoch;
    return extensionGateway({
      pluginId, owner, reviewing, csrf: () => csrf,
      current: () => !disposed && bound === epoch && state().phase === 'authenticated' && !state().pending && state().admin,
      unauthorized: () => deny(401),
    });
  }

  return { state, verify, checkDue, write, isSelf, deny, logout, dispose, gateway };
}

export type ConsoleSession = ReturnType<typeof createSession>;
export const SessionContext = createContext<ConsoleSession | null>(null);

export function useSession() {
  const session = inject(SessionContext, null);
  if (!session) throw new Error('Missing console session');
  return session;
}
