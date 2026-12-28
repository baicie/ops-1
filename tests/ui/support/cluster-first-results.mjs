// A1 measures a first registration. Receipts correlate this run. They do
// not grant access, attest the clock, or prove any deployment topology.
import { lstatSync, readFileSync } from 'node:fs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const windowMs = 15 * 60 * 1000;
const iso = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

export function registration(draft, created, workspaceId, clusterId, now) {
  const ids = draft?.targetIds;
  const start = Date.parse(draft?.startedAt);
  if (!iso(draft?.startedAt) || now < start || now - start > windowMs ||
      !uuid.test(clusterId) || !uuid.test(workspaceId) || draft.clusterId !== clusterId ||
      !Array.isArray(ids) || ids.length !== 3 || new Set(ids).size !== 3 ||
      ids.some(id => typeof id !== 'string' || !uuid.test(id) || id === clusterId) ||
      created?.workspaceId !== workspaceId || created.clusterId !== clusterId ||
      created.result !== 'CREATED' || created.revision !== 1) return null;
  return { ids, workspaceId, clusterId, start };
}

export function loadRegistration(env, workspace, cluster) {
  function read(file) {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 4096) throw Error();
    return JSON.parse(readFileSync(file, 'utf8'));
  }
  try {
    const run = registration(read(env.OPS_CLUSTER_TEMPLATE_RECEIPT), read(env.OPS_CLUSTER_CREATE_RECEIPT),
      workspace, cluster, Date.now());
    if (run) return run;
  } catch { /* Never expose local paths or raw content. */ }
  throw Error('Missing, expired or mismatched first-registration receipts');
}

// Return only non-identifying evidence. A historical lastHttp must never
// satisfy this check, even if it has the same status as a current sample.
export function matchFrame(run, detail, rows, now) {
  const elapsedMs = now - run.start;
  const asOf = Date.parse(detail?.asOf);
  if (elapsedMs < 0 || elapsedMs > windowMs || !iso(detail?.asOf) ||
      asOf < run.start || asOf > now + 1000 || detail.workspaceId !== run.workspaceId ||
      detail.cluster?.clusterId !== run.clusterId || detail.cluster.revision !== 1 ||
      !Array.isArray(rows) || rows.length !== 3 || !Array.isArray(detail.targets) ||
      detail.targets.length !== 3) return null;
  const samples = [];
  for (const id of run.ids) {
    const row = rows.find(item => item?.id === id);
    const t = detail.targets.find(item => item?.targetId === id);
    const a = t?.lastAttempt;
    const status = a?.httpStatus;
    const ok = status < 300;
    const reason = ok ? 'HTTP_OK' : 'HTTP_STATUS';
    if (!row || !a || !Number.isInteger(status) || status < 200 || status > 599 ||
        t.state !== (ok ? 'HEALTHY' : 'UNHEALTHY') || t.reason !== reason || a.reason !== reason ||
        t.bindingGeneration !== 1 || a.bindingGeneration !== t.bindingGeneration ||
        !iso(a.observedAt) || !iso(a.occurredAt) || Date.parse(a.occurredAt) < run.start ||
        Date.parse(a.occurredAt) > Date.parse(a.observedAt) + 1000 ||
        Date.parse(a.observedAt) < run.start || Date.parse(a.observedAt) > asOf ||
        now - Date.parse(a.observedAt) >= 90000 || asOf - Date.parse(a.observedAt) >= 90000 ||
        row.indicator !== (ok ? 'ready' : 'error') || row.http !== String(status) ||
        row.time !== a.occurredAt || !row.collector || row.collector !== t.collectorName ||
        row.collector !== a.collectorName) return null;
    samples.push({ httpStatus: status, observedAt: a.observedAt, occurredAt: a.occurredAt });
  }
  if (detail.cluster.state !== (samples.some(s => s.httpStatus >= 300) ? 'UNHEALTHY' : 'HEALTHY')) return null;
  return { startedAt: new Date(run.start).toISOString(), firstSeenAt: new Date(now).toISOString(),
    elapsedMs, samples };
}

// One synchronous DOM sample, never a mix of rows from multiple renders.
export function visibleRows() {
  function visible(element) {
    if (!element || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const b = element.getBoundingClientRect();
    return b.width > 0 && b.height > 0 && b.left >= 0 && b.top >= 0 &&
      b.right <= innerWidth + 1 && b.bottom <= innerHeight + 1;
  }
  const detail = document.querySelector('[data-testid="cluster-detail"]');
  if (!detail || detail.querySelector('[data-testid="clusters-attention"][aria-pressed="true"]')) return [];
  return [...detail.querySelectorAll('tr[data-target-id]')].map(row => {
    const status = row.querySelector('[data-testid="target-health"] [data-indicator]');
    const http = row.querySelector('[data-testid="target-http"]');
    const time = row.querySelector('time[datetime]');
    // Each stacked Zeus cell has a mobile label followed by its value.
    const collector = row.querySelector('td:last-child > span:last-child');
    if (![row.querySelector('[data-testid="target-link"]'), status, http, time, collector].every(visible)) return null;
    return { id: row.dataset.targetId, indicator: status.dataset.indicator,
      http: http.textContent.trim(), time: time.dateTime, collector: collector.textContent.trim() };
  });
}
