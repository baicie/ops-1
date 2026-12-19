import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api, setCsrfToken } from '@opsweave/platform-client';
import { authGeneration } from '@opsweave/platform-client/auth-generation';
import {
  DENY_ACCESS,
  EMPTY_APPLICATIONS,
  adoptSurfaceOwner,
  clearSurfaceMemory,
  createApplicationRecheck,
  needsApplicationsRecheck,
  readAccess,
  readApplications,
  type AccessInfo,
  type AccessSource,
  type ApplicationsInfo,
} from './core/access';
import type { User } from '@opsweave/platform-client/contracts';

/**
 * `/api/v1/auth/me` (and the login response) carry the server-authoritative surface grant.
 * The type stays open about `access` because an older kernel does not send it yet: the
 * normalizer turns "absent" into the documented denial instead of a guess.
 */
interface SessionResponse {
  user: User;
  csrfToken: string;
  access?: unknown;
  /** `{ applications: [...], denied: [...] }` from the kernel; absent on old kernels. */
  applications?: unknown;
}

interface AuthState {
  user: User | null;
  /** Server-authoritative surface grant; never derived from `user.role`. */
  access: AccessInfo;
  /** Whether the server declared that grant at all; UX diagnostics only, never authority. */
  accessSource: AccessSource;
  /** Normalized application grant. `source: 'missing'` closes data entry until rechecked. */
  applications: ApplicationsInfo;
  loading: boolean;
  /**
   * Sign in, and hand back the grant this session was just issued.
   *
   * The return value exists so the login page can pick the destination in the
   * same commit as the session, instead of navigating to `/` and letting the
   * entry route start a SECOND navigation. That second one is a document
   * navigation (a caller granted only the workspace is sent into the other
   * bundle), and while it is pending any navigation the user - or a test -
   * starts is cancelled by it. Returning the grant removes the intermediate
   * hub, and with it the window in which two navigations compete.
   *
   * Resolving `void` would have kept the old two-hop behaviour, so the type is
   * the contract here, not an implementation detail.
   */
  login(email: string, password: string): Promise<AccessInfo>;
  logout(): Promise<void>;
  refresh(): Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [access, setAccess] = useState<AccessInfo>(DENY_ACCESS);
  const [accessSource, setAccessSource] = useState<AccessSource>('missing');
  const [applications, setApplications] = useState<ApplicationsInfo>(EMPTY_APPLICATIONS);
  const [loading, setLoading] = useState(true);
  // Single-flight for the login recheck; keyed by the session ticket it was issued under.
  const recheck = useRef(createApplicationRecheck());

  /** Applies one session body; the single place where `access` reaches React state. */
  const applySession = useCallback((result: SessionResponse) => {
    const grant = readAccess(result.access);
    setUser(result.user);
    setAccess(grant.access);
    setAccessSource(grant.source);
    setApplications(readApplications(result.applications));
    adoptSurfaceOwner(result.user.id);
  }, []);

  const clearSession = useCallback(() => {
    setUser(null);
    setAccess(DENY_ACCESS);
    setAccessSource('missing');
    setApplications(EMPTY_APPLICATIONS);
  }, []);

  /**
   * The mount-time probe. It can still be in flight when a login commits, so its ticket is
   * read before the request goes out and both writes below are gated on it: a response that
   * describes a superseded intent must not touch the session.
   *
   * `setLoading(false)` is deliberately *not* gated. It is a one-way latch (nothing sets it
   * back to true), so a stale response cannot destroy a newer state with it - while gating it
   * would strand a splash over a session that a login established while the probe was out.
   */
  const refresh = useCallback(async () => {
    const ticket = authGeneration.ticket();
    try {
      const result = await recheck.current(ticket, () => api.get<SessionResponse>('/api/v1/auth/me'));
      if (!authGeneration.accepts(ticket)) return;
      setCsrfToken(result.csrfToken);
      applySession(result);
    } catch (error) {
      if (!authGeneration.accepts(ticket)) return;
      // A FAILED probe is not a REVOKED session. Only the kernel saying "there is
      // no such session" ends a session; a timeout, a 502 from the proxy, an
      // aborted request or a dropped connection says nothing about it.
      //
      // This used to clear the session on every throw, and on the staging link
      // (~500-830 ms TTFB, per the note on `login` below) that signed operators
      // out mid-task: each hop between /admin and /app is a full page load - two
      // separate bundles, two shells - so `refresh` runs again, and one slow or
      // failed probe was indistinguishable from an expired cookie.
      //
      // The distinction is the status. `ApiError` carries one; a network failure
      // does not, because fetch rejects rather than answering. So 401 signs out
      // and everything else leaves the session exactly as it was - the page shows
      // its own error, which is the truthful outcome: we do not know.
      const status = (error as { status?: unknown }).status;
      if (status === 401) clearSession();
    } finally {
      setLoading(false);
    }
  }, [applySession, clearSession]);

  useEffect(() => {
    void refresh();
    /**
     * `api.ts` dispatches this for every 401, including one produced by a request that went
     * out *before* the current session existed. A 401 stamped with a superseded generation is
     * not evidence about this session and is dropped; a 401 from the current generation is a
     * real expiry, so it signs the user out and invalidates everything still in flight.
     */
    const unauthorized = (event: Event) => {
      if (!authGeneration.acceptsEvent(event)) return;
      authGeneration.advance();
      clearSession();
    };
    window.addEventListener('opsweave:unauthorized', unauthorized);
    return () => window.removeEventListener('opsweave:unauthorized', unauthorized);
  }, [refresh, clearSession]);

  const login = useCallback(async (email: string, password: string) => {
    const result = await api.post<SessionResponse>('/api/v1/auth/login', { email, password });
    // A committed login *is* the new session intent: advancing here - with no await between the
    // advance and the writes - makes every response issued before this point stale, so the
    // pre-login probe can no longer clear the session it never knew about.
    authGeneration.advance();
    const ticket = authGeneration.ticket();
    setCsrfToken(result.csrfToken);
    applySession(result);

    // The login body establishes the session and is sufficient to release the
    // caller (the console's one-round-trip sign-in depends on this). When the
    // body omits the application grant block, fill it in with one single-flight
    // `/auth/me` in the background; a body that already declares `applications`
    // (even an empty or denying one) needs no second read. The missing state
    // itself closes application-gated consumers until the recheck lands.
    if (needsApplicationsRecheck(result.applications)) {
      void recheck.current(ticket, () => api.get<SessionResponse>('/api/v1/auth/me'))
        .then((checked) => {
          if (!authGeneration.accepts(ticket)) return;
          setCsrfToken(checked.csrfToken);
          applySession(checked);
        })
        .catch(() => {
          // A failed recheck does not undo a session the kernel already established.
          // The applications declaration stays missing (data entry closed) and the
          // shell can recheck again; only a 401 on the recheck ends the session,
          // through the unauthorized signal at the current generation.
        });
    }
    setLoading(false);
    // The grant, not `void`: the caller decides where this session lands, in the
    // same tick it was issued. See the interface comment.
    return readAccess(result.access).access;
  }, [applySession]);

  const logout = useCallback(async () => {
    // Signing out is a newer intent than anything already in flight, so nothing older may
    // write session state from here on - including a response that lands during the POST.
    authGeneration.advance();
    try { await api.post('/api/v1/auth/logout'); } catch { /* session may already be gone */ }
    setCsrfToken('');
    clearSurfaceMemory();
    clearSession();
  }, [clearSession]);

  const value = useMemo(
    () => ({ user, access, accessSource, applications, loading, login, logout, refresh }),
    [user, access, accessSource, applications, loading, login, logout, refresh],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside AuthProvider');
  return value;
}
