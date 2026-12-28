import { lastSurfacePath, safeSurfaceReturnPath, surfacePrefix } from '@opsweave/platform-client/core/access';

const prefix = surfacePrefix('workspace');

const clusterBase = '/observability/clusters';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function clusterDestination(path: string): string | null {
  const [pathname, query] = path.split('?');
  const list = pathname === clusterBase;
  if (!list && (!pathname?.startsWith(clusterBase + '/') || !uuid.test(pathname.slice(clusterBase.length + 1)))) return null;
  if (query === undefined) return path;
  const params = new URLSearchParams(query);
  const keys = list ? ['workspaceId'] : ['workspaceId', 'targetId'];
  for (const [key, value] of params) {
    if (!keys.includes(key) || params.getAll(key).length !== 1 || !uuid.test(value)) return null;
  }
  return params.toString() === query && query && path === pathname + '?' + query ? path : null;
}

// Route memory and login callbacks share the same allowlist. Never write arbitrary
// search keys to storage or forward them as a nested login query.
export function workspaceDestination(path: string | null | undefined): string | null {
  if (!path || safeSurfaceReturnPath(prefix + path, 'workspace') !== prefix + path) return null;
  if (/^\/(?:home|resources|reports|sources)$/.test(path)) return path;
  if (/^\/(?:incidents|investigations)(?:\/[a-zA-Z0-9_-]+)?$/.test(path)) return path;
  if (/^\/observability(?:\?state=(?:all|attention|reporting|stale|unobservable))?$/.test(path)) return path;
  if (/^\/observability\/nodes\/[a-zA-Z0-9_-]+(?:\?window=(?:1|6|24)h?)?$/.test(path)) return path;
  if (path.startsWith('/ext/') && path.slice(5).split('/').every(segment =>
    /^[a-zA-Z0-9_.-]+$/.test(segment) && segment !== '.' && segment !== '..')) return path;
  return clusterDestination(path);
}

export function returnTarget(next?: string | null): string {
  return workspaceDestination(next)
    ?? workspaceDestination(lastSurfacePath('workspace')?.slice(prefix.length))
    ?? '/home';
}
