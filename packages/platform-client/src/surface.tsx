import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { rememberPath, rememberSurface, type Surface } from './core/access';

/**
 * React compatibility entry for the dual-surface contract (G04).
 *
 * The pure rules live in `core/access.ts` so a framework-free host can consume
 * the same access, return-address, preference and application-grant decisions
 * without loading React. This module keeps the existing exports (and the
 * `useRememberSurface` hook) source-compatible for the current shells.
 */
export {
  DENY_ACCESS,
  EMPTY_APPLICATIONS,
  OPS_APPLICATION_ID,
  SURFACE_HOME,
  adoptSurfaceOwner,
  canEnterSurface,
  canOpenApplication,
  canOpenWorkspace,
  clearSurfaceMemory,
  createApplicationRecheck,
  findApplication,
  hasApplicationPermission,
  lastSurface,
  lastSurfacePath,
  legacyRedirect,
  needsApplicationsRecheck,
  normalizeAccess,
  readAccess,
  readApplications,
  releaseLoginSession,
  rememberPath,
  rememberSurface,
  safeReturnPath,
  safeSurfaceReturnPath,
  surfaceEntryPath,
  surfacePrefix,
} from './core/access';
export type {
  AccessInfo,
  AccessSource,
  ApplicationAccess,
  ApplicationsInfo,
  ApplicationsSource,
  ApplicationRecheck,
  Surface,
  SurfaceGrant,
} from './core/access';

/**
 * Records the current location for `surface`. Mounted *inside* the guard, so only paths the
 * user was actually allowed to render can become a remembered entry.
 */
export function useRememberSurface(surface: Surface): void {
  const { pathname, search } = useLocation();
  useEffect(() => {
    rememberSurface(surface);
    rememberPath(surface, pathname + search);
  }, [surface, pathname, search]);
}
