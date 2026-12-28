import type { AccessInfo, Surface } from '@opsweave/platform-client/core/access';
import type { ContributionRejection, Extension, ExtensionContribution } from '@opsweave/platform-client/contracts';

/* ---------------------------------------------------------------------------
 * Contribution contract v2, with v1 kept working (G06).
 *
 * The server is the authority: it validates every contribution and only ships the ones
 * this user may see. The client repeats the validation anyway, because a contribution the
 * host cannot route must never reach the router - a foreign path would either shadow a
 * shell route or throw during render, and one dropped item is the lesser failure. A
 * rejection is returned as data, with logging left to the host.
 * ------------------------------------------------------------------------- */

/** Rule 1: the only surfaces a contribution may declare. */
const CONTRIBUTION_SURFACES: readonly Surface[] = ['admin', 'workspace'];

/** Rule 5: the capability that makes one surface's contributions visible to a user. */
const SURFACE_CAPABILITY: Record<Surface, string> = { admin: 'platform:access', workspace: 'workspace:access' };

/** Rule 4: the whole capability vocabulary; an unknown name invalidates the contribution. */
export const KNOWN_CAPABILITIES: readonly string[] = ['platform:access', 'workspace:access'];

/** Rule 2: a contribution lives under its own plugin id, one prefix per surface. */
const SURFACE_NAMESPACE: Record<Surface, string> = { admin: '/admin/ext/', workspace: '/app/ext/' };

/** Rule 6: v1 contributions keep the pre-G04 path shape and are always admin. */
const LEGACY_NAMESPACE = '/ext/';

/** Rule 3: host-owned roots. Their bare form - and anything shallower - is never contributable. */
const RESERVED_ROOTS: readonly string[] = ['/admin', '/app', '/login', '/api', '/internal', '/assets', '/ext'];

/** One same-origin path: no scheme, query, fragment, whitespace or backslash. */
const PATH_SHAPE = /^\/[A-Za-z0-9._~\/:-]*$/;

/** Where a surface mounts plugin pages; a claim outside an outlet is not answerable. */
const PLUGIN_OUTLET = /^\/(?:admin|app)\/ext\/.+/;

/** A contribution the host accepted; `href` is the absolute route the shell mounts. */
export interface AcceptedContribution {
  pluginId: string;
  kind: 'navigation.item' | 'route.page';
  id: string;
  /** The declared path, unchanged: v1 keeps `/ext/...`, v2 carries its surface prefix. */
  path: string;
  /** Absolute route the shell links to and matches (`/admin/ext/...` for v1). */
  href: string;
  surface: Surface;
  version: 1 | 2;
  requiredCapabilities: string[];
}

export type RejectionCode = 'surface' | 'namespace' | 'reserved' | 'capability';

/** A contribution that was dropped; `href` only exists so a direct hit can explain itself. */
export interface RejectedContribution {
  pluginId: string;
  id: string;
  code: RejectionCode;
  path: string;
  href: string;
  /** The offending value for `surface`/`capability` rejections (a code, never copy). */
  detail: string;
}

/** Trailing slashes make the same contribution two different routes; one form wins. */
function normalizePath(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.length > 1 ? value.replace(/\/+$/, '') : value;
}

/**
 * Where a rejected contribution claimed to live, so the route that answers it can name the
 * reason. Only a well-formed absolute path yields one: a malformed claim is not a URL.
 */
function claimedHref(path: string): string {
  if (!PATH_SHAPE.test(path)) return '';
  const href = path.startsWith('/admin') || path.startsWith('/app') ? path : '/admin' + path;
  // A claim on a host route (or a bare surface root) is not something a plugin outlet may answer.
  return PLUGIN_OUTLET.test(href) ? href : '';
}

type CapabilityRead = { ok: true; capabilities: string[] } | { ok: false; detail: string };

/** Rule 4: absent means "no extra requirement"; anything outside the vocabulary is fatal. */
function readCapabilities(raw: unknown): CapabilityRead {
  if (raw === undefined || raw === null) return { ok: true, capabilities: [] };
  if (!Array.isArray(raw)) return { ok: false, detail: 'not-a-list' };
  const capabilities: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string' || !KNOWN_CAPABILITIES.includes(value)) {
      return { ok: false, detail: typeof value === 'string' ? value : 'not-a-string' };
    }
    if (!capabilities.includes(value)) capabilities.push(value);
  }
  return { ok: true, capabilities };
}

/**
 * One wire contribution in, one acceptance decision out.
 *
 * `null` means "not a contribution this module mounts" (a `settings.section.v1`, a shape
 * without an id) rather than a rejection: only a well-formed contribution that breaks a
 * rule is recorded as rejected.
 */
export function normalizeContribution(
  pluginId: string,
  raw: unknown,
): AcceptedContribution | RejectedContribution | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const kind = typeof source.kind === 'string' ? source.kind : '';
  const family = kind === 'navigation.item.v1' || kind === 'navigation.item.v2'
    ? 'navigation.item'
    : kind === 'route.page.v1' || kind === 'route.page.v2'
      ? 'route.page'
      : null;
  if (!family) return null;
  const id = typeof source.id === 'string' ? source.id : '';
  const path = normalizePath(source.path);
  if (!id || !PATH_SHAPE.test(path)) return null;

  const version: 1 | 2 = kind.endsWith('.v2') ? 2 : 1;
  const reject = (code: RejectionCode, detail = ''): RejectedContribution => ({
    pluginId, id, code, path, href: claimedHref(path), detail,
  });

  if (RESERVED_ROOTS.includes(path)) return reject('reserved', path);

  let surface: Surface = 'admin';
  if (version === 2) {
    const declared = source.surface;
    if (typeof declared !== 'string' || !CONTRIBUTION_SURFACES.includes(declared as Surface)) {
      return reject('surface', typeof declared === 'string' ? declared : 'missing');
    }
    surface = declared as Surface;
    if (!path.startsWith(SURFACE_NAMESPACE[surface] + pluginId + '/')) return reject('namespace', path);
  } else if (!path.startsWith(LEGACY_NAMESPACE) || path.length <= LEGACY_NAMESPACE.length) {
    return reject('namespace', path);
  }

  const capabilities = readCapabilities(source.requiredCapabilities);
  if (!capabilities.ok) return reject('capability', capabilities.detail);

  return {
    pluginId,
    kind: family,
    id,
    path,
    href: version === 1 ? '/admin' + path : path,
    surface,
    version,
    requiredCapabilities: capabilities.capabilities,
  };
}

/**
 * What this user may see of `surface`. UX filtering only - the server already withheld
 * what this user may not see, and the two filters can only ever widen a deny.
 */
export function visibleContributions(
  accepted: readonly AcceptedContribution[],
  access: AccessInfo,
  surface: Surface,
): AcceptedContribution[] {
  if (!surfaceVisible(access, surface)) return [];
  return accepted.filter((contribution) =>
    contribution.surface === surface
    && contribution.requiredCapabilities.every((capability) => access.capabilities.includes(capability)));
}

function surfaceVisible(access: AccessInfo, surface: Surface): boolean {
  return access.allowedSurfaces.includes(surface) && access.capabilities.includes(SURFACE_CAPABILITY[surface]);
}

/**
 * A server rejection is authoritative: the contribution is not mounted even when a
 * server also ships it. Unauthorized contributions never appear here - the server withholds
 * them instead of rejecting them, so a rejection is a contract violation, not a permission gap.
 */
function readRejections(extension: Extension): ContributionRejection[] {
  if (!Array.isArray(extension.rejections)) return [];
  return extension.rejections.filter((entry): entry is ContributionRejection =>
    Boolean(entry)
    && typeof entry.code === 'string'
    && typeof entry.contributionId === 'string'
    && typeof entry.pluginId === 'string');
}

/** The plugin id an outlet URL points at: `/admin/ext/<pluginId>/...` or `/app/ext/<pluginId>/...`. */
function pluginIdInOutlet(pathname: string): string {
  const segments = pathname.split('/').filter(Boolean);
  return segments[0] === 'admin' || segments[0] === 'app' ? segments[2] ?? '' : '';
}

export interface ContributionCatalog {
  accepted: AcceptedContribution[];
  rejected: RejectedContribution[];
  serverRejections: ContributionRejection[];
}

export type ExtensionRouteResult =
  | { kind: 'match'; contribution: AcceptedContribution }
  | { kind: 'conflict' }
  | { kind: 'rejected'; claim: RejectedContribution }
  | { kind: 'server-rejected'; rejections: ContributionRejection[] }
  | { kind: 'not-found' };

function safePath(path: string): boolean {
  return PATH_SHAPE.test(path) && !path.includes('//') && !path.split('/').some(part => part === '.' || part === '..');
}

/** The delivered v1 surface may be stamped by the server. Its path need not include the plugin id. */
function validDeclaration(item: AcceptedContribution, raw: ExtensionContribution): boolean {
  if (!safePath(raw.path) || !/^[A-Za-z0-9._-]+$/.test(item.pluginId)) return false;
  if (item.version === 1) return (raw.surface === undefined || raw.surface === 'admin') && !item.path.includes('~');
  return /^[A-Za-z0-9._/-]+$/.test(item.path);
}

/** Input is the verified session's extension list. Never reuse it across activations. */
export function collectContributions(extensions: readonly Extension[]): ContributionCatalog {
  const accepted: AcceptedContribution[] = [];
  const rejected: RejectedContribution[] = [];
  const serverRejections: ContributionRejection[] = [];
  const entries: readonly Extension[] = Array.isArray(extensions) ? extensions : [];
  for (const extension of entries) {
    const refusals = readRejections(extension);
    // An incomplete or misattributed refusal list cannot establish that a page is clear to run.
    if (extension.rejections !== undefined && (
      !Array.isArray(extension.rejections) || refusals.length !== extension.rejections.length
      || refusals.some(item => item.pluginId !== extension.pluginId)
    )) continue;
    serverRejections.push(...refusals);
    const refused = new Set(refusals.map(entry => entry.contributionId));
    const contributions = Array.isArray(extension.contributions) ? extension.contributions : [];
    for (const contribution of contributions) {
      // A refusal applies to this plugin's contribution id even if the payload includes it too.
      if (refused.has(String(contribution?.id))) continue;
      const item = normalizeContribution(extension.pluginId, contribution);
      if (!item) continue;
      if ('code' in item) rejected.push(item);
      else if (validDeclaration(item, contribution)) accepted.push(item);
    }
  }
  return { accepted, rejected, serverRejections };
}

/** A complete path segment must separate the declared route and any nested plugin routes. */
function deepest<T extends { href: string }>(items: readonly T[], pathname: string): T[] {
  const matches: T[] = [];
  let longest = 0;
  for (const item of items) {
    const { href } = item;
    if (!href || href.length < longest || (pathname !== href && !pathname.startsWith(href + '/'))) continue;
    if (href.length > longest) matches.length = 0;
    longest = href.length;
    matches.push(item);
  }
  return matches;
}

/** Only a unique visible page can win. This decision grants no asset or Gateway authority. */
export function resolveExtensionRoute(
  catalog: ContributionCatalog, access: AccessInfo, surface: Surface, pathname: string,
): ExtensionRouteResult {
  if (!surfaceVisible(access, surface)
    || !pathname.startsWith(SURFACE_NAMESPACE[surface]) || !safePath(pathname)) return { kind: 'not-found' };

  const pages = visibleContributions(catalog.accepted, access, surface).filter(item => item.kind === 'route.page');
  const matches = deepest(pages, pathname);
  if (matches.length > 1) return { kind: 'conflict' };
  if (matches.length) return { kind: 'match', contribution: matches[0] };

  // Only contract violations have diagnostics. A withheld page must stay indistinguishable from absence.
  const pluginId = pluginIdInOutlet(pathname);
  const claims = catalog.rejected.filter(item => item.pluginId === pluginId);
  const [claim] = deepest(claims, pathname);
  if (claim) return { kind: 'rejected', claim };
  const rejections = catalog.serverRejections.filter(item => item.pluginId === pluginId
    && (surface === 'admin' || item.kind === 'route.page.v2' || item.kind === 'navigation.item.v2'));
  return rejections.length ? { kind: 'server-rejected', rejections } : { kind: 'not-found' };
}
