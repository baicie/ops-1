#!/usr/bin/env node
/**
 * TASK-58C: read the staging host's own report, not the receipt's description
 * of it. `deploy-staging.sh --status --json` is written by the host after
 * inspecting its containers and asking `/api/v1/version`; this module turns
 * that report into the `deploymentReader` the receipt decision requires.
 *
 * The host report does not yet contain a platform generation or active
 * revision. They are read from `current.generation` and
 * `current.active_revision_id` when present; absence is reported as
 * UNAVAILABLE rather than invented. That keeps STAGING_ACCEPTED unreachable
 * until the host records the facts the vocabulary names.
 */
import { readFileSync } from 'node:fs';

function text(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function normalizeBusiness(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value;
  }
  return null;
}

export function deploymentReaderFromStatus(status, { businessResult = null } = {}) {
  return async () => {
    if (!status || typeof status !== 'object') {
      return { state: 'UNAVAILABLE', reason: 'no staging status report' };
    }
    const servedCommit = text(status.served_commit?.sha);
    const current = status.current ?? {};
    const imageDigest = text(current.digest);
    const activeRevisionId = text(current.active_revision_id) || text(current.activeRevisionId);
    const generation = Number.isInteger(current.generation) && current.generation >= 1 ? current.generation : null;
    const observedBusiness = normalizeBusiness(businessResult) ?? normalizeBusiness(status.business_result);
    const missing = [];
    if (!servedCommit) missing.push('served_commit.sha');
    if (!imageDigest) missing.push('current.digest');
    if (!activeRevisionId) missing.push('current.active_revision_id');
    if (!generation) missing.push('current.generation');
    if (observedBusiness === null) missing.push('business_result');
    if (missing.length) {
      return {
        state: 'UNAVAILABLE',
        reason: `the host report does not contain ${missing.join(', ')}; absence is not acceptance`,
      };
    }
    if (status.healthy !== true) {
      return { state: 'MISMATCH', reason: 'the host reports healthy=false' };
    }
    if (status.served_commit?.state && status.served_commit.state !== 'match') {
      return { state: 'MISMATCH', reason: `the host reports served_commit.state=${status.served_commit.state}` };
    }
    return {
      state: 'VERIFIED',
      servedCommit,
      imageDigest,
      activeRevisionId,
      generation,
      businessResult: observedBusiness,
    };
  };
}

export function loadStagingStatus(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}
