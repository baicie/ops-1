import { createEffect, createSignal, onCleanup } from '@zeus-js/zeus';
import type { PluginDetail, PluginSummary } from '@opsweave/platform-client/contracts';
import { createFactsLedger } from '@opsweave/platform-client/facts-ledger';
import { read, type ConsoleSession } from '../session';
import { detail, pathFor } from './model';

function key(p: PluginSummary) {
  return p.id + '@' + JSON.stringify([p.latestVersion, p.activeVersion, p.state, p.updatedAt,
    p.desiredReplicas, p.readyInstances, p.totalInstances, p.signatureState]);
}

// Keep ownership of in-flight requests across unchanged list polls. A change
// of identity, version or visibility disowns the old result before aborting it.
export function useFacts(session: ConsoleSession, list: () => PluginSummary[] | null) {
  const [facts, setFacts] = createSignal(new Map<string, PluginDetail>());
  const ledger = createFactsLedger<PluginDetail | null>();
  const versions = new Map<string, string>();
  const expires = new Map<string, number>();
  const running = new Map<string, AbortController>();
  let queue: PluginSummary[] = [];
  let retryAt = 0;

  function pump() {
    while (queue.length && running.size < 3 && Date.now() >= retryAt) {
      const row = queue.shift()!;
      const id = row.id;
      const version = key(row);
      if (!ledger.needs(version)) continue;
      const owner = new AbortController();
      const epoch = session.state().epoch;
      const live = () => !owner.signal.aborted && session.state().epoch === epoch && versions.get(id) === version;
      running.set(id, owner);
      void ledger.load({
        id, key: version, missing: null,
        read: async () => {
          const path = pathFor(id);
          const reply = await read(path, owner.signal);
          if (!live()) throw new Error();
          if (reply.kind === 'http' && reply.status === 401) session.deny(401);
          if (reply.kind === 'http' && reply.status === 429) retryAt = Date.now() + (reply.retryAfterMs ?? 8_000);
          const value = reply.kind === 'value' ? detail(reply.value, path) : null;
          if (!value || value.isSystem || value.state !== row.state || value.activeVersion !== row.activeVersion
            || value.packageVersions[0]?.version !== row.latestVersion) throw new Error();
          return value;
        },
      }).then(answer => {
        if (!live()) return;
        running.delete(id);
        const value = answer?.value;
        if (value) {
          expires.set(id, Date.now() + 30_000);
          setFacts(old => new Map(old).set(id, value));
        }
        pump();
      });
    }
  }

  function forget(id: string) {
    ledger.forget(id);
    versions.delete(id);
    expires.delete(id);
    running.get(id)?.abort();
    running.delete(id);
  }
  createEffect(() => {
    const rows = (list() ?? []).filter(row => !row.isSystem);
    const next = new Map(rows.map(row => [row.id, key(row)]));
    // Summary updatedAt belongs to the package. Deployment state can move
    // independently, so age detail-only facts even if that timestamp is stable.
    const now = Date.now();
    const expired = [...versions.keys()].filter(id => versions.get(id) !== next.get(id)
      || (expires.get(id) ?? Infinity) <= now);
    for (const id of expired) forget(id);
    if (expired.length) setFacts(old => new Map([...old].filter(([id]) => versions.has(id))));
    for (const row of rows) versions.set(row.id, key(row));
    queue = rows.filter(row => ledger.needs(key(row))).slice(0, 40);
    pump();
  });
  onCleanup(() => {
    queue = [];
    for (const id of versions.keys()) forget(id);
  });
  return (id: string) => facts().get(id);
}
