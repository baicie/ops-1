import { auditEmptyKind, parseAuditList, type AuditList } from '@opsweave/platform-client/audit-scope';
import type { AuditEvent } from '@opsweave/platform-client/contracts';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { safeSurfaceReturnPath } from '@opsweave/platform-client/core/access';
import { actorName, presentEvents } from '../../src/activity-facts';

export const WINDOW = 200;
export const PAGE_SIZE = 25;
export const ranges = [
  ['all', 0, 'activity.filter.range.all'], ['1h', 1, 'activity.filter.range.1h'],
  ['24h', 24, 'activity.filter.range.24h'], ['7d', 168, 'activity.filter.range.7d'],
] as const;

export const subjects = [
  ['', 'activity.filter.allSubjects'], ['plugin', 'activity.filter.plugin'],
  ['deployment', 'activity.filter.deployment'], ['node', 'activity.filter.node'],
  ['publisher', 'activity.filter.publisher'], ['enrollment_token', 'activity.filter.enrollmentToken'],
] as const satisfies readonly (readonly [string, MessageKey])[];

export function subjectFromSearch(search: string) {
  const values = new URLSearchParams(search).getAll('subjectType');
  return values.length === 1 && subjects.some(([type]) => type === values[0]) ? values[0] : '';
}

export function activityPath(subject: string) {
  return '/admin/activity' + (subject ? '?subjectType=' + encodeURIComponent(subject) : '');
}

export function auditPath(subject: string) {
  return '/api/v1/audit?limit=' + WINDOW + (subject ? '&subjectType=' + encodeURIComponent(subject) : '');
}

export function subjectLink(kind: string, id: unknown) {
  if (typeof id !== 'string' || !id || /[\\/]|%[a-f0-9]{2}/i.test(id)) return null;
  const prefix = new Map([
    ['plugin', 'plugins'], ['node', 'nodes'], ['job', 'jobs'], ['pipeline', 'pipelines'],
  ]).get(kind);
  if (!prefix) return null;
  try {
    return safeSurfaceReturnPath('/admin/' + prefix + '/' + encodeURIComponent(id), 'admin');
  } catch { return null; }
}

export function parseAudit(body: unknown, subject: string): AuditList | null {
  return parseAuditList(body, subject, WINDOW);
}

export const initialFilters = { range: 'all', eventType: '', actor: '', result: '', query: '' };
export type Filters = typeof initialFilters;
export const actorLabel = (event: AuditEvent) => event.actorType + ' ' + actorName(event.actorId);

export function summarize(list: AuditList, filters: Filters, subject: string, now: number) {
  const hours = ranges.find(([id]) => id === filters.range)?.[1] ?? 0;
  const needle = filters.query.trim().toLowerCase();
  const events = list.events.filter(event => {
    if (hours && Date.parse(event.occurredAt) < now - hours * 3600_000) return false;
    if (filters.eventType && filters.eventType !== event.eventType) return false;
    if (filters.actor && filters.actor !== actorLabel(event)) return false;
    if (filters.result && filters.result !== event.result) return false;
    if (!needle) return true;
    return [event.eventType, event.action, event.subjectId, event.actorId, event.result, JSON.stringify(event.details)]
      .join(' ').toLowerCase().includes(needle);
  });
  const active = [hours, filters.eventType, filters.actor, filters.result, subject].filter(Boolean).length;
  const narrowed = Boolean(active || needle);
  const rows = presentEvents(events);
  const emptyKind = auditEmptyKind({
    scope: list.scope, subjectType: subject || null, narrowed, spansSubjectTypes: !subject,
  });
  return { active, narrowed, rows, emptyKind, shown: events.length, pages: Math.max(1, Math.ceil(rows.length / PAGE_SIZE)) };
}
