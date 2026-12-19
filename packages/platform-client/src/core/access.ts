/**
 * Framework-free access, navigation and application-grant rules.
 *
 * Everything authority-related in this module is *consumed*, never derived:
 * `/api/v1/auth/me` (and the login body) returns `access.allowedSurfaces`,
 * `access.capabilities` and `applications`; a response without them is treated
 * as the documented denial (workspace only). A role is never turned into a
 * surface here.
 *
 * `surface.tsx` keeps the React hook and re-exports these names for existing
 * callers; nothing here may import React, React Router, Zeus or a UI root.
 */

import type { Generation } from '../auth-generation';

export type Surface = 'admin' | 'workspace';

/** Capability that gates the platform console (design pack docs/06 §2). */
const PLATFORM_ACCESS = 'platform:access';
/** Capability every authenticated user holds for the business workspace. */
const WORKSPACE_ACCESS = 'workspace:access';

export interface AccessInfo {
  allowedSurfaces: Surface[];
  capabilities: string[];
}

/**
 * The documented fallback for a response that carries no `access` at all (or carries a
 * shape this client cannot read): Admin is denied, the workspace stays available.
 */
export const DENY_ACCESS: AccessInfo = { allowedSurfaces: ['workspace'], capabilities: [WORKSPACE_ACCESS] };

const KNOWN_SURFACES: readonly Surface[] = ['admin', 'workspace'];

/**
 * Where the grant came from. "declared" means the server answered the question; "missing"
 * means the payload carried no usable declaration at all - a different operational story
 * (client and kernel out of step) from "declared, and it excludes you" (a permission gap),
 * and the only place that distinction is allowed to surface is the /403 page.
 */
export type AccessSource = 'declared' | 'missing';

export interface SurfaceGrant {
  access: AccessInfo;
  source: AccessSource;
}

/** True when the payload actually declares surfaces or capabilities. */
function declaresAccess(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const record = raw as { allowedSurfaces?: unknown; capabilities?: unknown };
  return Array.isArray(record.allowedSurfaces) || Array.isArray(record.capabilities);
}

/**
 * The single read of the wire payload: the normalized grant plus its provenance, so a
 * missing declaration can be reported as such instead of rendering as a denial.
 */
export function readAccess(raw: unknown): SurfaceGrant {
  if (!declaresAccess(raw)) return { access: { ...DENY_ACCESS }, source: 'missing' };
  return { access: normalizeAccess(raw), source: 'declared' };
}

/**
 * Narrow the wire payload to the two facts the shell uses. Unknown surface names and
 * non-string capabilities are dropped instead of forwarded, so a malformed field can only
 * ever widen the denial, never the authority.
 */
export function normalizeAccess(raw: unknown): AccessInfo {
  if (!raw || typeof raw !== 'object') return DENY_ACCESS;
  const record = raw as { allowedSurfaces?: unknown; capabilities?: unknown };
  const surfaces = Array.isArray(record.allowedSurfaces)
    ? KNOWN_SURFACES.filter((surface) => (record.allowedSurfaces as unknown[]).includes(surface))
    : [];
  const capabilities = Array.isArray(record.capabilities)
    ? (record.capabilities as unknown[]).filter((value): value is string => typeof value === 'string')
    : [];
  return {
    allowedSurfaces: surfaces.length > 0 ? [...surfaces] : [...DENY_ACCESS.allowedSurfaces],
    capabilities: capabilities.length > 0 ? capabilities : [...DENY_ACCESS.capabilities],
  };
}

/**
 * Can this user enter `surface`?
 *
 * The admin shell additionally requires `platform:access`; the two declarations must agree
 * before a single admin byte is rendered, so a server that lists the surface but forgets the
 * capability still gets a deny. The workspace only reads the surface list: a missing
 * `workspace:access` must not lock every user out of the surface that holds no privileged
 * platform data.
 */
export function canEnterSurface(access: AccessInfo, surface: Surface): boolean {
  if (!access || !Array.isArray(access.allowedSurfaces) || !access.allowedSurfaces.includes(surface)) return false;
  if (surface === 'admin') return Array.isArray(access.capabilities) && access.capabilities.includes(PLATFORM_ACCESS);
  return true;
}

/* ---------------------------------------------------------------------------
 * Application grants (host contract H2)
 *
 * `/api/v1/auth/me` answers `applications: { applications: [...], denied: [...] }`.
 * `applications[]` carries the application ids the caller may open and the
 * permissions each grant carries; `denied[]` is an explicit denial. Anything
 * missing, malformed or not in the allowed list closes the data entry rather
 * than guessing a grant from a role or a surface.
 * ------------------------------------------------------------------------- */

/** The operations application's identifier (kernel `applications::OPS_APPLICATION`). */
export const OPS_APPLICATION_ID = 'opsweave.ops';

export interface ApplicationAccess {
  applicationId: string;
  displayName?: string;
  surfacePrefix?: string;
  permissions: string[];
}

export type ApplicationsSource = 'declared' | 'missing';

export interface ApplicationsInfo {
  applications: ApplicationAccess[];
  denied: string[];
  source: ApplicationsSource;
}

/** The empty, missing declaration: no application may be opened. */
export const EMPTY_APPLICATIONS: ApplicationsInfo = Object.freeze({
  applications: [],
  denied: [],
  source: 'missing',
}) as ApplicationsInfo;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Narrow the `applications` block of a session body. Absent or malformed blocks
 * report `source: 'missing'` so the login flow knows to recheck `/auth/me`;
 * declared-but-empty is a declaration and stays a denial.
 */
export function readApplications(raw: unknown): ApplicationsInfo {
  if (!isRecord(raw)) return { applications: [], denied: [], source: 'missing' };
  const declared = Array.isArray(raw.applications) || Array.isArray(raw.denied);
  if (!declared) return { applications: [], denied: [], source: 'missing' };

  const applications: ApplicationAccess[] = [];
  if (Array.isArray(raw.applications)) {
    for (const entry of raw.applications) {
      if (!isRecord(entry)) continue;
      if (typeof entry.applicationId !== 'string' || entry.applicationId.length === 0) continue;
      const permissions = Array.isArray(entry.permissions)
        ? entry.permissions.filter((permission): permission is string => typeof permission === 'string')
        : [];
      applications.push({
        applicationId: entry.applicationId,
        ...(typeof entry.displayName === 'string' ? { displayName: entry.displayName } : {}),
        ...(typeof entry.surfacePrefix === 'string' ? { surfacePrefix: entry.surfacePrefix } : {}),
        permissions,
      });
    }
  }
  const denied = Array.isArray(raw.denied)
    ? raw.denied.filter((id): id is string => typeof id === 'string')
    : [];
  return { applications, denied, source: 'declared' };
}

/** True when a session body must be rechecked through `GET /api/v1/auth/me`. */
export function needsApplicationsRecheck(raw: unknown): boolean {
  return readApplications(raw).source === 'missing';
}

/** The grant for one application, or `null` when absent or explicitly denied. */
export function findApplication(
  applications: ApplicationsInfo,
  applicationId: string = OPS_APPLICATION_ID,
): ApplicationAccess | null {
  if (!applications || !Array.isArray(applications.applications)) return null;
  if (Array.isArray(applications.denied) && applications.denied.includes(applicationId)) return null;
  return applications.applications.find((app) => app.applicationId === applicationId) ?? null;
}

/** The caller may open the application only when an explicit grant exists and is not denied. */
export function canOpenApplication(
  applications: ApplicationsInfo,
  applicationId: string = OPS_APPLICATION_ID,
): boolean {
  return findApplication(applications, applicationId) !== null;
}

/** A verb the application grant carries; unknown or denied grants carry none. */
export function hasApplicationPermission(
  applications: ApplicationsInfo,
  permission: string,
  applicationId: string = OPS_APPLICATION_ID,
): boolean {
  if (typeof permission !== 'string' || permission.length === 0) return false;
  const grant = findApplication(applications, applicationId);
  return grant !== null && grant.permissions.includes(permission);
}

/**
 * The Ops Web's workspace entry decision (host contract H2): workspace surface
 * and capability, plus a real grant for the Ops application. `canEnterSurface`
 * keeps its original compatibility semantics for the React shells; this is the
 * stricter combined rule a data-carrying host checks before it allows reads.
 */
export function canOpenWorkspace(access: AccessInfo, applications: ApplicationsInfo): boolean {
  if (!canEnterSurface(access, 'workspace')) return false;
  if (!Array.isArray(access.capabilities) || !access.capabilities.includes(WORKSPACE_ACCESS)) return false;
  return findApplication(applications, OPS_APPLICATION_ID) !== null;
}

/**
 * Single-flight for the login recheck. Calls issued under the same session
 * ticket share one in-flight promise, so a login body without grants can only
 * produce one `GET /api/v1/auth/me`. A newer ticket starts its own flight; the
 * promise for an older ticket never satisfies it.
 */
export type ApplicationRecheck = <T>(ticket: Generation, fetchMe: () => Promise<T>) => Promise<T>;

export function createApplicationRecheck(): ApplicationRecheck {
  let inflight: { ticket: Generation; promise: Promise<unknown> } | null = null;
  return <T>(ticket: Generation, fetchMe: () => Promise<T>): Promise<T> => {
    if (inflight && inflight.ticket === ticket) return inflight.promise as Promise<T>;
    const tracked: Promise<T> = fetchMe().finally(() => {
      if (inflight?.promise === tracked) inflight = null;
    });
    inflight = { ticket, promise: tracked };
    return tracked;
  };
}

/**
 * The login release rule: a body that declares `applications` is complete; a
 * missing/undeclared block triggers exactly one recheck, and the rechecked body
 * is used only while its ticket still describes the session in force.
 */
export async function releaseLoginSession<T extends { applications?: unknown }>(
  body: T,
  ticket: Generation,
  accepts: (ticket: Generation) => boolean,
  recheck: ApplicationRecheck,
  fetchMe: () => Promise<T>,
): Promise<{ body: T; rechecked: boolean }> {
  if (!needsApplicationsRecheck(body.applications)) return { body, rechecked: false };
  const checked = await recheck(ticket, fetchMe);
  if (!accepts(ticket)) return { body, rechecked: false };
  return { body: checked, rechecked: true };
}

/* ---------------------------------------------------------------------------
 * Surface preference storage. Every value here is UX state written from
 * `location` by the shell; nothing in it is ever read as permission - the
 * guard always re-reads `access`. Storage being unavailable costs the memory,
 * never the navigation.
 * ------------------------------------------------------------------------- */

const SURFACE_KEY = 'opsweave-surface';
const SURFACE_OWNER_KEY = 'opsweave-surface-owner';
const PATH_KEY_PREFIX = 'opsweave-surface-path:';

function readValue(key: string): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeValue(key: string, value: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(key, value);
  } catch {
    // Blocked storage (private mode) costs the memory, never the navigation.
  }
}

function removeValue(key: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.removeItem(key);
  } catch {
    // Same as above: nothing to clean up when storage is unavailable.
  }
}

/* ---------------------------------------------------------------------------
 * Return addresses
 *
 * Only a same-origin absolute path inside the whitelist may be navigated to.
 * The rule rejects absolute external URLs, protocol-relative `//`, backslashes,
 * control characters, path escapes (`.`/`..` segments) and traversal hidden
 * behind one or more layers of percent-encoding. Anything rejected returns
 * `null`, and every caller falls back to the surface's own home path.
 * ------------------------------------------------------------------------- */

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SURFACE_PREFIXES: Record<Surface, string> = { admin: '/admin', workspace: '/app' };
const DEFAULT_RETURN_PREFIXES: readonly string[] = ['/app/', '/admin/'];

function safePathname(value: string): boolean {
  const path = value.split(/[?#]/, 1)[0];
  if (value.startsWith('//')) return false;
  if (value.includes('\\') || CONTROL_CHARS.test(value)) return false;
  if (/\s/.test(path)) return false;
  return !path.split('/').some((segment) => segment === '..' || segment === '.');
}

/**
 * Validate a same-origin return address against an explicit prefix whitelist.
 * Returns the original string when safe, otherwise `null`.
 */
export function safeReturnPath(value: unknown, allowedPrefixes: readonly string[] = DEFAULT_RETURN_PREFIXES): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  if (value.includes('\\') || CONTROL_CHARS.test(value)) return null;
  if (!safePathname(value)) return null;
  const prefixes = allowedPrefixes.filter(
    (prefix) => typeof prefix === 'string' && prefix.startsWith('/') && !prefix.startsWith('//') && prefix.endsWith('/'),
  );
  if (!prefixes.some((prefix) => value.startsWith(prefix))) return null;
  // A malformed escape is not a return address the shell wrote.
  if (/%/.test(value.replace(/%[0-9a-fA-F]{2}/g, ''))) return null;

  // Decode repeatedly: encoded traversal, backslashes, control characters and
  // double-encoded payloads all become visible at some layer. The prefix must
  // still hold after decoding, so an encoding cannot step outside the whitelist.
  let decoded = value;
  for (let pass = 0; pass < 8; pass += 1) {
    if (!safePathname(decoded)) return null;
    if (!prefixes.some((prefix) => decoded.startsWith(prefix))) return null;
    if (!/%[0-9a-fA-F]{2}/.test(decoded)) return value;
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return null;
    }
    if (next === decoded) return value;
    decoded = next;
  }
  return null;
}

/** Return address valid for one surface's own path prefix. */
export function safeSurfaceReturnPath(value: unknown, surface: Surface): string | null {
  return safeReturnPath(value, [SURFACE_PREFIXES[surface] + '/']);
}

/** A remembered path is only ever a same-surface absolute path this shell wrote itself. */
function isSurfacePath(path: string | null | undefined, surface: Surface): path is string {
  return safeSurfaceReturnPath(path, surface) !== null;
}

export const SURFACE_HOME: Record<Surface, string> = { admin: '/admin/overview', workspace: '/app/home' };

export function surfacePrefix(surface: Surface): string {
  return SURFACE_PREFIXES[surface];
}

export function lastSurface(): Surface | null {
  const stored = readValue(SURFACE_KEY);
  return stored === 'admin' || stored === 'workspace' ? stored : null;
}

export function rememberSurface(surface: Surface): void {
  writeValue(SURFACE_KEY, surface);
}

/** Last legal path in that surface, or `null` when nothing (valid) was remembered. */
export function lastSurfacePath(surface: Surface): string | null {
  const stored = readValue(PATH_KEY_PREFIX + surface);
  return isSurfacePath(stored, surface) ? stored : null;
}

export function rememberPath(surface: Surface, path: string): void {
  if (isSurfacePath(path, surface)) writeValue(PATH_KEY_PREFIX + surface, path);
}

/** Where a switcher entry lands: the remembered path inside that surface, else its home. */
export function surfaceEntryPath(surface: Surface): string {
  return lastSurfacePath(surface) ?? SURFACE_HOME[surface];
}

/** Sign-out, or a different account: preferences belong to the previous identity. */
export function clearSurfaceMemory(): void {
  removeValue(SURFACE_KEY);
  removeValue(SURFACE_OWNER_KEY);
  removeValue(PATH_KEY_PREFIX + 'admin');
  removeValue(PATH_KEY_PREFIX + 'workspace');
}

/** A new user id on the same browser must not inherit the previous user's surface state. */
export function adoptSurfaceOwner(userId: string): void {
  const previous = readValue(SURFACE_OWNER_KEY);
  if (previous && previous !== userId) clearSurfaceMemory();
  writeValue(SURFACE_OWNER_KEY, userId);
}

/* ---------------------------------------------------------------------------
 * Legacy URL compatibility
 *
 * The SPA fallback in the kernel serves index.html for every path, so a bookmarked
 * pre-G04 URL reaches the client and is answered here with a `replace` redirect to its
 * canonical /admin path. Rules are a closed table - never a computed target - so there is
 * no open redirect and no way to bridge into a surface the guard has not cleared: the
 * target re-enters the router at /admin/*, where RequirePlatformAccess runs first.
 * Query strings survive only for the keys the destination actually reads.
 * ------------------------------------------------------------------------- */

interface LegacyRoute {
  pattern: RegExp;
  /** Query keys carried over; every other parameter is dropped, `next`/`redirect` included. */
  allow: readonly string[];
  to: (match: RegExpMatchArray) => string | null;
}

/** Re-encode a captured segment; a malformed escape must not throw during render. */
const id = (value: string) => {
  try {
    return encodeURIComponent(decodeURIComponent(value));
  } catch {
    return encodeURIComponent(value);
  }
};

const LEGACY_ROUTES: readonly LegacyRoute[] = [
  { pattern: /^\/plugins$/, allow: [], to: () => '/admin/plugins' },
  { pattern: /^\/plugins\/install$/, allow: [], to: () => '/admin/plugins/install' },
  { pattern: /^\/plugins\/([^/]+)$/, allow: ['tab'], to: (m) => '/admin/plugins/' + id(m[1]) },
  { pattern: /^\/nodes$/, allow: ['filter'], to: () => '/admin/nodes' },
  { pattern: /^\/nodes\/([^/]+)$/, allow: ['tab'], to: (m) => '/admin/nodes/' + id(m[1]) },
  { pattern: /^\/pipelines$/, allow: ['filter'], to: () => '/admin/pipelines' },
  { pattern: /^\/pipelines\/([^/]+)$/, allow: ['tab'], to: (m) => '/admin/pipelines/' + id(m[1]) },
  { pattern: /^\/pipelines\/([^/]+)\/editor$/, allow: ['draft', 'node'], to: (m) => '/admin/pipelines/' + id(m[1]) + '/editor' },
  { pattern: /^\/pipelines\/([^/]+)\/run$/, allow: [], to: (m) => '/admin/pipelines/' + id(m[1]) + '/run' },
  { pattern: /^\/jobs$/, allow: ['filter'], to: () => '/admin/jobs' },
  { pattern: /^\/jobs\/([^/]+)$/, allow: [], to: (m) => '/admin/jobs/' + id(m[1]) },
  { pattern: /^\/governance$/, allow: [], to: () => '/admin/governance' },
  { pattern: /^\/activity$/, allow: [], to: () => '/admin/activity' },
  { pattern: /^\/access$/, allow: [], to: () => '/admin/access' },
  { pattern: /^\/settings$/, allow: [], to: () => '/admin/settings' },
  { pattern: /^\/settings\/diagnostics$/, allow: [], to: () => '/admin/settings/diagnostics' },
  { pattern: /^\/ops-center$/, allow: [], to: () => '/admin/ops-center' },
  { pattern: /^\/instances\/([^/]+)\/logs$/, allow: [], to: (m) => '/admin/instances/' + id(m[1]) + '/logs' },
  {
    pattern: /^\/ext(\/.*)?$/,
    allow: ['tab'],
    to: (m) => {
      const rest = m[1] ?? '';
      // The plugin namespace is a plain path remainder; anything else is not a legacy URL.
      if (rest && (!/^\/[A-Za-z0-9._~\/-]*$/.test(rest) || rest.includes('..'))) return null;
      return '/admin/ext' + rest;
    },
  },
];

function allowlistedSearch(search: string, allow: readonly string[]): string {
  if (!search || allow.length === 0) return '';
  const source = new URLSearchParams(search);
  const kept = new URLSearchParams();
  for (const key of allow) {
    for (const value of source.getAll(key)) kept.append(key, value);
  }
  const text = kept.toString();
  return text ? '?' + text : '';
}

/** The canonical /admin destination for a pre-G04 path, or `null` when it is not one. */
export function legacyRedirect(pathname: string, search = ''): string | null {
  for (const route of LEGACY_ROUTES) {
    const match = route.pattern.exec(pathname);
    if (!match) continue;
    const target = route.to(match);
    return target ? target + allowlistedSearch(search, route.allow) : null;
  }
  return null;
}
