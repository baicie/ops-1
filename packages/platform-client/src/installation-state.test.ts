import { describe, expect, it } from 'vitest';
import { KIND_LABEL_KEYS, LABEL_KEY_BY_KIND, deriveInstallationState, readinessOf } from './installation-state';

describe('deriveInstallationState', () => {
  it('maps every install state the kernel emits to a closed kind', () => {
    expect(deriveInstallationState({ state: 'ACTIVE' }).kind).toBe('active');
    expect(deriveInstallationState({ state: 'INSTALLED' }).kind).toBe('installed');
    expect(deriveInstallationState({ state: 'STAGED' }).kind).toBe('staged');
    expect(deriveInstallationState({ state: 'FAILED' }).kind).toBe('failed');
    expect(deriveInstallationState({ state: 'REJECTED' }).kind).toBe('failed');
    expect(deriveInstallationState({ state: 'DEGRADED' }).kind).toBe('degraded');
    expect(deriveInstallationState({ state: 'DISABLED' }).kind).toBe('disabled');
    expect(deriveInstallationState({ state: 'UNINSTALLED' }).kind).toBe('notInstalled');
  });

  it('is case and whitespace insensitive, so a lowercase code is not a different state', () => {
    expect(deriveInstallationState({ state: '  staged ' }).kind).toBe('staged');
  });

  it('says which field is missing instead of guessing', () => {
    expect(deriveInstallationState({})).toEqual({ kind: 'noData', missing: ['state'] });
    expect(deriveInstallationState({ state: null })).toEqual({ kind: 'noData', missing: ['state'] });
    expect(deriveInstallationState({ state: '   ' })).toEqual({ kind: 'noData', missing: ['state'] });
  });

  it('reports an unmapped code as a gap in its own table, not as a plugin state', () => {
    const derived = deriveInstallationState({ state: 'SOMETHING_ELSE' });
    expect(derived.kind).toBe('noData');
    expect(derived.missing[0]).toContain('unmapped');
  });

  it('never lets replica readiness change the status word', () => {
    // The old failure: list read totalInstances > 0, detail read deployment_state, and one
    // plugin was "1/1 ready" on one screen and "STAGED" on the other. The derivation takes one
    // field, so readiness cannot reach it.
    expect(deriveInstallationState({ state: 'STAGED' }).kind).toBe('staged');
    expect(deriveInstallationState({ state: 'STAGED' }).kind).not.toBe('active');
  });
});

describe('readinessOf', () => {
  it('is a separate fact with its own renderer', () => {
    expect(readinessOf(1, 1)).toEqual({ ready: 1, total: 1 });
    expect(readinessOf(0, 2)).toEqual({ ready: 0, total: 2 });
  });

  it('returns null rather than zero when the field is absent', () => {
    expect(readinessOf(undefined, 2)).toBeNull();
    expect(readinessOf(1, undefined)).toBeNull();
    expect(readinessOf(null, null)).toBeNull();
  });
});

describe('KIND_LABEL_KEYS', () => {
  it('is the same table the component uses', () => {
    expect(KIND_LABEL_KEYS).toBe(LABEL_KEY_BY_KIND);
  });
});
