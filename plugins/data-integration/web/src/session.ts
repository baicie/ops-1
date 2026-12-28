import { createSignal } from '@zeus-js/zeus';
import type { messages, Message } from './messages';
import {
  ROOT, RUNS, SOURCES, endpoint, json, list, mappingExample, mappings, published, record,
  report, run, sample, source, uuid, type Probe, type Report, type Run, type Source,
} from './model';

export type IntegrationHost = Readonly<{
  pluginId: string;
  version: string;
  activationRevision: number;
  renderer: 'zeus-v1';
  locale: keyof typeof messages;
  signal: AbortSignal;
  api: {
    get(path: string): Promise<unknown>;
    post(path: string, body: unknown, key: string): Promise<unknown>;
  };
}>;

function problem(cause: unknown): Message {
  if (record(cause)) {
    if (cause.status === 401 || cause.status === 403) return 'integration.denied';
    if (cause.status === 404) return 'integration.missing';
    if (cause.code === 'WORKSPACE_REQUIRED') return 'integration.workspace';
    if (cause.status === 409) return 'integration.conflict';
    if (cause.code === 'SOURCE_SSRF_BLOCKED') return 'integration.blocked';
    if (cause.code === 'TIMEOUT' || cause.code === 'CAPABILITY_TIMEOUT') return 'integration.timeout';
    if (cause.code === 'OFFLINE') return 'integration.offline';
    if (cause.code === 'CANCELLED') return 'integration.cancelled';
    if (cause.code === 'INVALID_RESPONSE') return 'integration.invalid';
  }
  return 'integration.failed';
}
function rejectsScope(key: Message) {
  return key === 'integration.denied' || key === 'integration.missing' || key === 'integration.workspace';
}
function invalid(): never {
  throw { code: 'INVALID_RESPONSE' };
}

const initialRef = 'secret://local/http-json/source-1';
type Action = Probe | Report | 'create' | 'refresh' | 'publish' | 'run';

export function createView(host: IntegrationHost, active: () => boolean) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<Message | null>(null);
  const [sources, setSources] = createSignal<Source[] | null>(null);
  const [runs, setRuns] = createSignal<Run[] | null>(null);
  const [selectedId, setSelected] = createSignal('');
  const [name, setName] = createSignal('');
  const [address, setAddress] = createSignal('');
  const [ref, setRef] = createSignal(initialRef);
  const [dataset, setDataset] = createSignal('');
  const [mapping, setMapping] = createSignal(mappingExample);
  const [spec, setSpec] = createSignal('');
  const [discovery, setDiscovery] = createSignal('');
  const [fields, setFields] = createSignal<number | undefined>(undefined);
  const [preview, setPreview] = createSignal('');
  const [quality, setQuality] = createSignal('');
  const [lineage, setLineage] = createSignal('');
  const [uncertain, setUncertain] = createSignal(false);
  const [pendingId, setPendingId] = createSignal('');
  const selected = () => sources()?.find(item => item.sourceId === selectedId());
  const suspended = () => !!spec() && (pendingId() === spec()
    || !!runs()?.some(row => row.specId === spec() && ['UNKNOWN', 'RUNNING', 'QUEUED'].includes(row.status)));

  function clearSamples() {
    setDiscovery('');
    setFields(undefined);
    setPreview('');
  }

  function select(id: string) {
    if (id === selectedId()) return;
    setSelected(id);
    clearSamples();
    setDataset('');
    setMapping(mappingExample);
    setSpec('');
  }

  function clear() {
    select('');
    setName('');
    setAddress('');
    setRef(initialRef);
    setSources(null);
    setRuns(null);
    setQuality('');
    setLineage('');
  }

  // Lists have independent availability. A denial invalidates both immediately.
  let checkedLists = false;
  async function reload() {
    checkedLists = true;
    setQuality('');
    setLineage('');
    async function read(path: string) {
      try {
        return { status: 'fulfilled', value: await host.api.get(path) } as const;
      } catch (reason) {
        if (rejectsScope(problem(reason))) throw reason;
        return { status: 'rejected', reason } as const;
      }
    }
    const [s, r] = await Promise.all([read(SOURCES), read(RUNS)]);
    if (!active()) return;
    const sourceRows = s.status === 'fulfilled' ? list(s.value, source, 'sourceId') : null;
    const runRows = r.status === 'fulfilled' ? list(r.value, run, 'runId') : null;
    setSources(sourceRows);
    setRuns(runRows);
    if (!selected()) select('');
    if (s.status === 'rejected') throw s.reason;
    if (r.status === 'rejected') throw r.reason;
    if (!sourceRows || !runRows) invalid();
  }

  async function perform(action: Action, work: () => Promise<void>) {
    if (!active() || busy()) return;
    checkedLists = false;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (cause) {
      if (!active()) return;
      const key = problem(cause);
      setError(key);
      if (rejectsScope(key)) { clear(); return; }
      // No spec lookup exists. For ambiguous mutations only inspect history, never replay.
      const ambiguous = ['create', 'publish', 'run'].includes(action)
        && !(record(cause) && typeof cause.status === 'number' && cause.status >= 400 && cause.status < 500);
      if (ambiguous) {
        setUncertain(true);
        if (action === 'run') setPendingId(spec());
      }
      // The backend can record DEGRADED/FAILED before rejecting a test or run.
      if (!checkedLists && (ambiguous || action === 'test' || action === 'run')) {
        try { await reload(); } catch (readError) {
          if (active() && rejectsScope(problem(readError))) { clear(); setError(problem(readError)); }
        }
      }
    } finally {
      if (active()) setBusy(false);
    }
  }

  function post(path: string, body: object) {
    return host.api.post(path, body, crypto.randomUUID());
  }

  const refresh = () => perform('refresh', async () => {
    clearSamples();
    await reload();
    if (active()) setUncertain(false);
  });

  const create = () => perform('create', async () => {
    if (!sources() || uncertain()) return;
    const label = name().trim();
    const url = address().trim();
    const credentialRef = ref().trim();
    if (!label || label.length > 128 || !endpoint(url) || !/^secret:\/\/[a-z0-9][a-z0-9/_-]{2,120}$/.test(credentialRef)) {
      setError('integration.badSource');
      return;
    }
    const result = await post(SOURCES, { name: label, endpoint: url, connectorType: 'http-json',
      credential: { credentialRef, kind: 'none', maskedHint: 'local' } });
    if (!active()) return;
    if (!source(result) || result.name !== label || result.endpoint !== url) invalid();
    setName('');
    await reload();
    if (!active()) return;
    if (!sources()?.some(row => row.sourceId === result.sourceId && row.endpoint === url && row.name === label)) invalid();
    select(result.sourceId);
  });

  const probe = (kind: Probe) => perform(kind, async () => {
    const row = selected();
    if (!row) return;
    if (kind === 'discover') { setDiscovery(''); setFields(undefined); }
    else setPreview('');
    const result = await post(SOURCES + '/' + row.sourceId + '/' + kind, kind === 'preview' ? { path: '/', limit: 5 } : {});
    if (!active()) return;
    const value = sample(kind, row.sourceId, result);
    if (!value) invalid();
    if (value.fields) { setDiscovery(json(value)); setFields(value.fields.length); }
    else setPreview(json(value));
    if (kind === 'test') await reload();
  });

  const publish = () => perform('publish', async () => {
    const row = selected();
    if (!row || uncertain() || spec()) return;
    const target = dataset().trim().toLowerCase();
    if (!uuid(target)) { setError('integration.badDataset'); return; }
    const rows = mappings(mapping());
    if (!rows) { setError('integration.badMapping'); return; }
    const result = await post(SOURCES + '/' + row.sourceId + '/ingestion-specs', {
      sourceRevision: 1, schemaRevision: 1, targetDatasetId: target, mappings: rows,
    });
    if (!active()) return;
    const id = published(result, row.sourceId, target, rows);
    if (!id) invalid();
    setSpec(id);
    await reload();
  });

  const runOnce = () => perform('run', async () => {
    if (!selected() || !runs() || !spec() || suspended() || uncertain()) return;
    const id = spec();
    setQuality('');
    setLineage('');
    const result = await post(ROOT + '/ingestion-specs/' + id + '/runs', {});
    if (!active()) return;
    if (!run(result) || result.specId !== id) invalid();
    await reload();
    if (active() && !runs()?.some(row => row.runId === result.runId && row.specId === id
      && row.sourceBatchKey === result.sourceBatchKey)) invalid();
  });

  const inspect = (kind: Report, row: Run) => perform(kind, async () => {
    if (!runs()?.some(current => current.runId === row.runId && current.sourceBatchKey === row.sourceBatchKey)) return;
    const update = kind === 'lineage' ? setLineage : setQuality;
    update('');
    const result = await host.api.get(RUNS + '/' + row.runId + '/' + kind);
    if (!active()) return;
    const output = report(kind, row, result);
    if (!output) invalid();
    update(json(output));
  });

  return {
    busy, error, uncertain, sources, runs, selected, name, address, ref, dataset, mapping, spec,
    discovery, fields, preview, quality, lineage, suspended, setName, setAddress, setRef,
    editDataset(value: string) { if (!busy()) { setDataset(value); setSpec(''); } },
    editMapping(value: string) { if (!busy()) { setMapping(value); setSpec(''); } },
    choose(id: string) { if (!busy() && active()) select(id); },
    refresh, create, probe, publish, runOnce, inspect,
  };
}
