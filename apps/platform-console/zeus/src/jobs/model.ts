import type { JobDiagnostics, JobList, JobResultView, JobView } from '@opsweave/platform-client/contracts';
import { locale, t } from '../messages';
import type { ConsoleSession } from '../session';

export const JOBS = '/api/v1/jobs';
export const statuses = ['ALL', 'QUEUED', 'CLAIMED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED'] as const;
export type Filter = typeof statuses[number];
export const isTerminal = (status: string) => ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(status);
export const cancellable = (status: string) => ['QUEUED', 'CLAIMED', 'RUNNING'].includes(status);
export const isUuid = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id);
export function privileged(session: ConsoleSession) {
  const s = session.state();
  return s.admin && !s.pending && s.phase === 'authenticated' && (s.role === 'admin' || s.role === 'operator');
}

export function listPath(status: Filter, cursor?: string) {
  const params = new URLSearchParams({ limit: '20' });
  if (status !== 'ALL') params.set('status', status);
  if (cursor) params.set('cursor', cursor);
  return JOBS + '?' + params.toString();
}

const object = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const text = (s: unknown): s is string => typeof s === 'string' && Boolean(s.trim());
const code = (s: unknown) => text(s) && /^[a-z0-9_.:-]{1,128}$/i.test(s);
const date = (s: unknown) => text(s) && Number.isFinite(Date.parse(s));
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

export function isJob(v: unknown, id?: string): v is JobView {
  return object(v) && isUuid(v.jobId) && (!id || id.toLowerCase() === v.jobId.toLowerCase())
    && text(v.pipelineId) && count(v.pipelineRevision) && v.pipelineRevision >= 1
    && code(v.status) && count(v.attempts) && count(v.maxAttempts) && count(v.currentFence)
    && (v.currentLeaseId == null || text(v.currentLeaseId)) && (v.lastErrorCode == null || code(v.lastErrorCode))
    && date(v.createdAt) && date(v.updatedAt) && (v.startedAt == null || date(v.startedAt))
    && (v.finishedAt == null || date(v.finishedAt));
}

export function jobList(v: unknown, path: string): JobList | null {
  const params = new URLSearchParams(path.split('?')[1]);
  const filter = params.get('status');
  if (!object(v) || !Array.isArray(v.items) || v.items.length > 20
    || !v.items.every(job => isJob(job) && (!filter || job.status === filter))
    || new Set(v.items.map(job => job.jobId.toLowerCase())).size !== v.items.length
    || (v.nextCursor != null && (!text(v.nextCursor) || v.nextCursor === params.get('cursor')))) return null;
  return { items: v.items, nextCursor: v.nextCursor };
}

// Diagnostics may include an embedded result and sensitive event details. The
// view uses only these fields; results are authorized and loaded separately.
export type Diagnostics = {
  events: Pick<JobDiagnostics['events'][number], 'eventId' | 'eventType' | 'occurredAt' | 'toStatus' | 'fencingSequence'>[];
  attempts: Pick<JobDiagnostics['attempts'][number], 'attemptNumber' | 'status' | 'fencingSequence' | 'nodeId' | 'startedAt'>[];
  checkpoints: Pick<JobDiagnostics['checkpoints'][number], 'checkpointId' | 'attemptNumber' | 'sequence' | 'stateDigest'>[];
  truncated: boolean;
};
export function timeline(v: unknown, id: string): Diagnostics | null {
  if (!object(v) || v.jobId !== id || typeof v.truncated !== 'boolean'
    || !Array.isArray(v.events) || v.events.length > 500 || !v.events.every(e =>
      object(e) && count(e.eventId) && code(e.eventType) && date(e.occurredAt)
      && (e.toStatus == null || code(e.toStatus)) && (e.fencingSequence == null || count(e.fencingSequence)))
    || !Array.isArray(v.attempts) || v.attempts.length > 50 || !v.attempts.every(a =>
      object(a) && count(a.attemptNumber) && code(a.status) && count(a.fencingSequence)
      && text(a.nodeId) && date(a.startedAt))
    || !Array.isArray(v.checkpoints) || v.checkpoints.length > 100 || !v.checkpoints.every(c =>
      object(c) && text(c.checkpointId) && count(c.sequence) && count(c.attemptNumber) && text(c.stateDigest))) return null;
  return {
    events: v.events.map(e => ({
      eventId: e.eventId, eventType: e.eventType, occurredAt: e.occurredAt,
      toStatus: e.toStatus, fencingSequence: e.fencingSequence,
    })),
    attempts: v.attempts.map(a => ({
      attemptNumber: a.attemptNumber, status: a.status, fencingSequence: a.fencingSequence, nodeId: a.nodeId, startedAt: a.startedAt,
    })),
    checkpoints: v.checkpoints.map(c => ({
      checkpointId: c.checkpointId, attemptNumber: c.attemptNumber, sequence: c.sequence, stateDigest: c.stateDigest,
    })),
    truncated: v.truncated,
  };
}

export function terminalResult(v: unknown, job: JobView): JobResultView | null {
  if (!object(v) || v.jobId !== job.jobId || !isTerminal(job.status) || v.status !== job.status
    || !object(v.output) || !date(v.completedAt) || (v.errorCode != null && !code(v.errorCode))
    || (v.resultDigest != null && !text(v.resultDigest))) return null;
  return { jobId: job.jobId, status: job.status, output: v.output,
    errorCode: v.errorCode as string | null, resultDigest: v.resultDigest, completedAt: v.completedAt as string };
}

function duration(start?: string | null, end?: string | null, running = false) {
  if (!start || (!end && !running)) return t('state.noData');
  const ms = (end ? Date.parse(end) : Date.now()) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) return t('state.noData');
  const short = ms < 1000;
  return new Intl.NumberFormat(locale(), {
    style: 'unit', unit: short ? 'millisecond' : 'second', maximumFractionDigits: short ? 0 : 1,
  }).format(short ? ms : ms / 1000);
}
export function execution(job: JobView) {
  if (job.status === 'QUEUED') return t('status.queued');
  if (job.status === 'CLAIMED') return t('status.claimed');
  return duration(job.startedAt, job.finishedAt, job.status === 'RUNNING');
}
export const queueWait = (job: JobView) => duration(job.createdAt, job.startedAt, cancellable(job.status));
export const elapsed = (job: JobView) => duration(job.createdAt, job.finishedAt, cancellable(job.status));
