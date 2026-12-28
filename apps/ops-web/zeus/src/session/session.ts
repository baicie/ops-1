import { returnTarget } from '../shell/destinations';
import { createSignal } from '@zeus-js/zeus';
import { extensionGateway } from '@opsweave/platform-client/core/extension-gateway';
import { ApiError, createTransport, setCsrfToken } from '@opsweave/platform-client/core/transport';
import {
  DENY_ACCESS,
  EMPTY_APPLICATIONS,
  OPS_APPLICATION_ID,
  adoptSurfaceOwner,
  canEnterSurface,
  canOpenWorkspace,
  clearSurfaceMemory,
  createApplicationRecheck,
  findApplication,
  hasApplicationPermission,
  readAccess,
  readApplications,
  releaseLoginSession,
  type AccessInfo,
  type AccessSource,
  type ApplicationsInfo,
} from '@opsweave/platform-client/core/access';
import type { User } from '@opsweave/platform-client/contracts';
import type { OutcomeInit } from '@opsweave/platform-client/core/transport';
import type { FetchLike, RequestTicket } from '../resources/observability';

/**
 * The candidate's one session controller (host contract H2).
 *
 * It owns: the startup `/auth/me` probe, the login flow (including the
 * single-flight application recheck when the login body carries no grant
 * block), logout, the 401 path, and the 60s foreground re-verification gate.
 * One sessionEpoch numbers session intent; one grantEpoch numbers permission
 * set changes, so a page can key every read scope by both without ever
 * consulting a role.
 */

export interface SessionBody {
  user?: User;
  csrfToken?: string;
  access?: unknown;
  applications?: unknown;
}

/** The HTTP surface the controller needs; tests inject a fake. */
export interface SessionHttp {
  me(): Promise<SessionBody>;
  login(email: string, password: string): Promise<SessionBody>;
  logout(csrfToken: string): Promise<void>;
}

export type SessionPhase = 'loading' | 'anonymous' | 'authenticated';

export interface SessionSnapshot {
  phase: SessionPhase;
  user: User | null;
  access: AccessInfo;
  accessSource: AccessSource;
  applications: ApplicationsInfo;
  sessionEpoch: number;
  grantEpoch: number;
  loginPending: boolean;
  loginFailed: boolean;
  rechecking: boolean;
  /** Logout closed local access but the server session was not confirmed ended. */
  logoutUnconfirmed: boolean;
  /** The startup probe did not answer (network / 5xx); the session itself is not revoked. */
  probeFailed: boolean;
  /** A foreground re-verification did not answer; the view keeps its last successful read. */
  reverifyFailed: boolean;
}

export interface LoginResult {
  ok: boolean;
  /** Path relative to the `/app` basename, for the page's single final navigation. */
  target: string;
  /** The session exists but the Ops application entry is closed. */
  denied: boolean;
}

export type GateReason = 'denied' | 'missing' | 'noGrant';

/** Why the Ops application entry is closed, from the declared application block only. */
export function gateReason(applications: ApplicationsInfo): GateReason {
  if (Array.isArray(applications.denied) && applications.denied.includes(OPS_APPLICATION_ID)) return 'denied';
  if (applications.source === 'missing') return 'missing';
  return 'noGrant';
}

export const FIRST_REVERIFY_AT = Number.NEGATIVE_INFINITY;

export interface SessionOptions {
  unconfirmed?: boolean;
  http?: SessionHttp;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** Foreground idle recheck cadence: at most one single-flight call per window (default 60s). */
  recheckIntervalMs?: number;
}

export interface SessionController {
  state(): SessionSnapshot;
  ticket(): RequestTicket;
  gateway(pluginId: string, owner: AbortSignal, reviewing: () => Promise<void> | undefined): ReturnType<typeof extensionGateway>;
  /** Aborted whenever the accepted write scope changes. Contains no credentials. */
  writeScope(): AbortSignal | null;
  bootstrap(): Promise<void>;
  login(email: string, password: string, next?: string | null): Promise<LoginResult>;
  logout(): Promise<void>;
  /**
   * `reverify(true)` forces a read (route entry after a scope change, visibility restore,
   * authorization denial). `reverify(false)` is the 60s-gated foreground idle check.
   */
  reverify(force?: boolean): Promise<void>;
  onUnauthorized(ticket: { sessionEpoch: number }): void;
  canOpenOps(): boolean;
  canEnterWorkspace(): boolean;
  hasOpsPermission(permission: string): boolean;
  /** Validated return address for the current user, as a basename-relative path. */
  returnTarget(next?: string | null): string;
  dispose(): void;
}

/**
 * Default http over the shared transport's outcome API. Same-origin credentials, CSRF on
 * non-GET, stable code/requestId/message and abort propagation are the transport's rules; this
 * adapter only turns `RequestOutcome` into the SessionHttp promises the controller awaits.
 * A rejected login/me/logout surfaces as the shared `ApiError` (status 0 = offline).
 */
export function createSessionHttp(fetchImpl?: FetchLike): SessionHttp {
  const transport = fetchImpl
    ? createTransport({ fetch: fetchImpl as unknown as typeof fetch })
    : createTransport();

  async function json<T>(path: string, init: OutcomeInit<T> | undefined, allowEmpty: boolean): Promise<T> {
    const result = await transport.outcome<T>(path, init);
    if (result.kind === 'value') {
      if (result.value === undefined || result.value === null) {
        if (allowEmpty) return result.value as T;
        throw new ApiError(result.status, 'INVALID_RESPONSE', 'INVALID_RESPONSE');
      }
      return result.value;
    }
    if (result.kind === 'http') {
      throw new ApiError(result.status, result.code, result.message ?? result.code, result.requestId, result.retryable);
    }
    if (result.kind === 'invalid') {
      throw new ApiError(result.status, 'INVALID_RESPONSE', 'INVALID_RESPONSE');
    }
    throw new ApiError(0, 'OFFLINE', 'OFFLINE');
  }

  return {
    me: () => json<SessionBody>('/api/v1/auth/me', { headers: { accept: 'application/json' } }, false),
    login: (email, password) => json<SessionBody>('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    }, false),
    logout: async (csrfToken) => {
      // The captured token is sent explicitly: the session already cleared the in-memory one.
      await json<unknown>('/api/v1/auth/logout', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
        body: '{}',
      }, true);
    },
  };
}

export function createSessionController(options: SessionOptions = {}): SessionController {
  const http = options.http ?? createSessionHttp(options.fetchImpl);
  const now = options.now ?? (() => Date.now());
  const recheckIntervalMs = options.recheckIntervalMs ?? 60_000;

  const initial: SessionSnapshot = {
    phase: 'loading',
    user: null,
    access: DENY_ACCESS,
    accessSource: 'missing',
    applications: EMPTY_APPLICATIONS,
    sessionEpoch: 0,
    grantEpoch: 0,
    loginPending: false,
    loginFailed: false,
    rechecking: false,
    logoutUnconfirmed: false,
    probeFailed: false,
    reverifyFailed: false,
  };
  const [state, setState] = createSignal<SessionSnapshot>(initial);
  // Plain mirror so a write never has to read the signal back: `patch` can run inside an
  // effect (e.g. a visibility restore) without reading-and-writing its own dependency.
  let snapshot: SessionSnapshot = initial;

  let csrfToken = '';
  let writeOwner = new AbortController();
  function invalidateWrites() {
    writeOwner.abort();
    writeOwner = new AbortController();
  }
  let grantSignature = '';
  let bootstrapped = false;
  let disposed = false;
  let reverifyInflight: Promise<void> | null = null;
  let lastReverifyAt = FIRST_REVERIFY_AT;
  const recheck = createApplicationRecheck();

  function patch(next: Partial<SessionSnapshot>): void {
    snapshot = { ...snapshot, ...next };
    setState(snapshot);
  }

  function setCsrf(token: unknown): void {
    const next = typeof token === 'string' ? token : '';
    if (csrfToken !== next) invalidateWrites();
    csrfToken = next;
    setCsrfToken(csrfToken);
  }

  /** Apply one session body (login, /auth/me, recheck). Permission changes bump grantEpoch. */
  function applySession(body: SessionBody): void {
    const grant = readAccess(body.access);
    const applications = readApplications(body.applications);
    const signature = JSON.stringify([
      body.user?.role,
      grant.access.allowedSurfaces,
      grant.access.capabilities,
      applications.applications,
      applications.denied,
      applications.source,
    ]);
    let nextGrant = snapshot.grantEpoch;
    if (signature !== grantSignature) {
      invalidateWrites();
      grantSignature = signature;
      nextGrant += 1;
    }
    if (body.user && typeof body.user.id === 'string') adoptSurfaceOwner(body.user.id);
    patch({
      user: body.user ?? null,
      access: grant.access,
      accessSource: grant.source,
      applications,
      grantEpoch: nextGrant,
    });
  }

  /** Session intent changed (login committed, logout, 401): every older response is stale. */
  function advanceSession(): number {
    const nextSession = snapshot.sessionEpoch + 1;
    const nextGrant = snapshot.grantEpoch + 1;
    grantSignature = '';
    setCsrf('');
    patch({ sessionEpoch: nextSession, grantEpoch: nextGrant });
    return nextSession;
  }

  function endSession(): void {
    advanceSession();
    patch({
      phase: 'anonymous',
      user: null,
      access: DENY_ACCESS,
      accessSource: 'missing',
      applications: EMPTY_APPLICATIONS,
      loginPending: false,
      probeFailed: false,
    });
  }

  async function doReverify(): Promise<void> {
    const ticket = snapshot.sessionEpoch;
    try {
      const body = await http.me();
      if (disposed || ticket !== snapshot.sessionEpoch) return;
      // Another tab can establish a different user with an identical grant set.
      // Invalidate the previous owner's requests before publishing that identity.
      if (snapshot.phase === 'authenticated' && body.user?.id !== snapshot.user?.id) advanceSession();
      setCsrf(body.csrfToken);
      applySession(body);
      patch({ phase: 'authenticated', probeFailed: false, reverifyFailed: false, loginFailed: false });
    } catch (error) {
      if (disposed || ticket !== snapshot.sessionEpoch) return;
      if (error instanceof ApiError && error.status === 401) {
        endSession();
        return;
      }
      // Network / 5xx: a failed probe is not a revoked session. Only a 401 ends it.
      if (snapshot.phase === 'loading') patch({ phase: 'anonymous', probeFailed: true, reverifyFailed: false });
      else patch({ reverifyFailed: true });
    }
  }

  function reverify(force = true): Promise<void> {
    if (disposed) return Promise.resolve();
    const at = now();
    if (!force && at - lastReverifyAt < recheckIntervalMs) return Promise.resolve();
    if (reverifyInflight) return reverifyInflight;
    lastReverifyAt = at;
    patch({ rechecking: true });
    const promise = doReverify().finally(() => {
      if (reverifyInflight === promise) reverifyInflight = null;
      if (!disposed && snapshot.rechecking) patch({ rechecking: false });
    });
    reverifyInflight = promise;
    return promise;
  }

  async function bootstrap(): Promise<void> {
    if (bootstrapped || disposed) return;
    bootstrapped = true;
    if (options.unconfirmed) {
      patch({ phase: 'anonymous', logoutUnconfirmed: true });
      return;
    }
    await reverify(true);
  }

  async function login(email: string, password: string, next?: string | null): Promise<LoginResult> {
    const failed: LoginResult = { ok: false, target: '/login', denied: false };
    if (disposed || snapshot.loginPending) return failed;
    patch({ loginPending: true, loginFailed: false, logoutUnconfirmed: false });

    let body: SessionBody;
    try {
      body = await http.login(email, password);
    } catch {
      if (!disposed) patch({ loginPending: false, loginFailed: true });
      return failed;
    }
    if (disposed) return failed;

    // A committed login is the new session intent: invalidate every older response first.
    const ticket = advanceSession();
    setCsrf(body.csrfToken);
    applySession(body);

    // The login body establishes the session; when it omits the applications block, one
    // single-flight `GET /api/v1/auth/me` fills it in before data entry is released.
    let resolved = body;
    try {
      const released = await releaseLoginSession(
        body,
        ticket,
        (value) => value === snapshot.sessionEpoch,
        recheck,
        () => http.me(),
      );
      resolved = released.body;
      if (released.rechecked && ticket === snapshot.sessionEpoch) {
        setCsrf(resolved.csrfToken);
        applySession(resolved);
      }
    } catch {
      // A failed recheck does not undo the session the kernel established; the declared
      // applications stay missing, which closes data entry with a re-verify option.
    }
    if (disposed || ticket !== snapshot.sessionEpoch) {
      if (!disposed) patch({ loginPending: false });
      return failed;
    }

    patch({ phase: 'authenticated', loginPending: false, probeFailed: false, reverifyFailed: false });
    if (!canOpenOps()) return { ok: true, target: '/403', denied: true };
    return { ok: true, target: returnTarget(next), denied: false };
  }

  async function logout(): Promise<void> {
    if (disposed) return;
    const token = csrfToken;
    // Local access closes immediately; older callbacks cannot write because the epoch moved.
    advanceSession();
    clearSurfaceMemory();
    patch({
      phase: 'anonymous',
      user: null,
      access: DENY_ACCESS,
      accessSource: 'missing',
      applications: EMPTY_APPLICATIONS,
      loginPending: false,
      loginFailed: false,
      probeFailed: false,
    });
    let unconfirmed = false;
    try {
      await http.logout(token);
    } catch {
      unconfirmed = true;
    }
    if (!disposed) patch({ logoutUnconfirmed: unconfirmed });
  }

  function onUnauthorized(ticket: { sessionEpoch: number }): void {
    if (disposed || !ticket || ticket.sessionEpoch !== snapshot.sessionEpoch) return;
    endSession();
  }

  function canOpenOps(): boolean {
    // Reads the signal so a JSX binding / memo calling this tracks session changes.
    const current = state();
    return canOpenWorkspace(current.access, current.applications);
  }

  function canEnterWorkspace(): boolean {
    return canEnterSurface(state().access, 'workspace');
  }

  function hasOpsPermission(permission: string): boolean {
    return hasApplicationPermission(state().applications, permission, OPS_APPLICATION_ID);
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    setCsrf('');
    // Keep no secret once the host tears the controller down.
    patch({ user: null, access: DENY_ACCESS, applications: EMPTY_APPLICATIONS });
  }

  return {
    state,
    gateway(pluginId, owner, reviewing) {
      const { sessionEpoch, grantEpoch } = snapshot;
      return extensionGateway({
        pluginId, owner, reviewing, csrf: () => csrfToken,
        current: () => !disposed && snapshot.phase === 'authenticated' && !snapshot.rechecking && !snapshot.reverifyFailed
          && sessionEpoch === snapshot.sessionEpoch && grantEpoch === snapshot.grantEpoch && canOpenOps(),
        unauthorized: () => onUnauthorized({ sessionEpoch }),
      });
    },
    writeScope() {
      const { phase, user, reverifyFailed, loginPending } = snapshot;
      return !disposed && phase === 'authenticated' && !loginPending && !reverifyFailed
        && csrfToken && user?.id && (user.role === 'admin' || user.role === 'operator') && canOpenOps()
        ? writeOwner.signal : null;
    },
    ticket: () => ({ sessionEpoch: state().sessionEpoch, grantEpoch: state().grantEpoch }),
    bootstrap,
    login,
    logout,
    reverify,
    onUnauthorized,
    canOpenOps,
    canEnterWorkspace,
    hasOpsPermission,
    returnTarget,
    dispose,
  };
}
