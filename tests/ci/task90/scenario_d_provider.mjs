// Scenario D: one bounded investigation over TWO real telemetry sources.
//
// This is a deterministic provider, not a model. It asks the Kernel for one
// evidence read, one query against the Zabbix source, one query against the
// Prometheus source, and then a FINAL answer that cites both attested evidence
// rows. The Kernel still owns identity, authorization, budgets, transport,
// attestation and Evidence writing.

import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.SCENARIO_D_PROVIDER_PORT || 18199);
const DB_URL = process.env.SCENARIO_D_DB_URL;
const ZABBIX_SOURCE = process.env.SCENARIO_D_ZABBIX_SOURCE_ID;
const ZABBIX_HOST = process.env.SCENARIO_D_ZABBIX_HOST_ID;
const ZABBIX_ITEM = process.env.SCENARIO_D_ZABBIX_ITEM_ID;
const PROM_SOURCE = process.env.SCENARIO_D_PROM_SOURCE_ID;
const PROM_HOST = process.env.SCENARIO_D_PROM_HOST_ID;
const PROM_METRIC = process.env.SCENARIO_D_PROM_METRIC || 'cpu_utilization';
if (
  !DB_URL ||
  !ZABBIX_SOURCE ||
  !ZABBIX_HOST ||
  !ZABBIX_ITEM ||
  !PROM_SOURCE ||
  !PROM_HOST
) {
  console.error(
    'SCENARIO_D_DB_URL, ZABBIX_SOURCE/HOST/ITEM and PROM_SOURCE/HOST are required',
  );
  process.exit(2);
}

function psql(sql) {
  return execFileSync('psql', [DB_URL, '-tAc', sql], { encoding: 'utf8', timeout: 10_000 }).trim();
}

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function runningRunId(incidentId) {
  return (
    psql(
      `SELECT run_id FROM kernel.investigation_runs
        WHERE incident_id=${sqlLiteral(incidentId)} AND status='RUNNING'
        ORDER BY started_at DESC LIMIT 1`,
    ) || null
  );
}

function citedEvidence(runId) {
  // The invocation ledger stores the model's validated arguments; sourceRef is
  // part of the QuerySpec, not a separate column. Read it from the arguments so
  // the provider can prove which source produced each attested Evidence row.
  const raw = psql(
    `SELECT i.arguments->>'sourceRef', ref
       FROM kernel.investigation_tool_invocations i,
            jsonb_array_elements_text(i.evidence_refs) AS ref
      WHERE i.run_id=${sqlLiteral(runId)} AND i.tool_name='query_metrics' AND i.outcome='OK'
      ORDER BY i.sequence, i.attempt`,
  );
  const out = new Map();
  for (const line of raw.split('\n').filter(Boolean)) {
    const [sourceId, ref] = line.split('|');
    if (!out.has(sourceId)) out.set(sourceId, []);
    out.get(sourceId).push(ref);
  }
  return out;
}

function boundedWindow(anchor) {
  const to = anchor ? new Date(anchor) : new Date();
  const from = new Date(to.getTime() - 30 * 60 * 1000);
  return { from: from.toISOString(), to: to.toISOString() };
}

function decisionFor(prompt) {
  const incidentId = prompt?.incident?.incidentId ?? prompt?.incident?.id ?? null;
  if (!incidentId) return { action: 'TOOL_CALL', tool: 'get_incident', arguments: {} };
  const invocations = (prompt.invocations || []).map((entry) =>
    Array.isArray(entry) ? entry[0] : entry?.tool,
  );
  const invoked = new Set(invocations);
  if (!invoked.has('list_evidence')) {
    return { action: 'TOOL_CALL', tool: 'list_evidence', arguments: { limit: 25 } };
  }
  const runId = runningRunId(incidentId);
  if (!runId) throw new Error('no RUNNING investigation for this incident');
  const window = boundedWindow(prompt?.incident?.startedAt ?? null);

  if (invocations.filter((tool) => tool === 'query_metrics').length === 0) {
    return {
      action: 'TOOL_CALL',
      tool: 'query_metrics',
      arguments: {
        incidentId,
        sourceRef: ZABBIX_SOURCE,
        signalKind: 'METRIC',
        entityRefs: [{ entityType: 'HOST', nativeId: ZABBIX_HOST }],
        metricRefs: [ZABBIX_ITEM],
        from: window.from,
        to: window.to,
        aggregation: 'RAW',
        resolutionSeconds: 60,
        maxSeries: 1,
        maxPoints: 120,
        maxBytes: 65536,
        deadlineMs: 8000,
        purpose: 'Observe the Zabbix host metric in the same bounded window',
      },
    };
  }
  if (invocations.filter((tool) => tool === 'query_metrics').length === 1) {
    return {
      action: 'TOOL_CALL',
      tool: 'query_metrics',
      arguments: {
        incidentId,
        sourceRef: PROM_SOURCE,
        signalKind: 'METRIC',
        entityRefs: [{ entityType: 'HOST', nativeId: PROM_HOST }],
        metricRefs: [PROM_METRIC],
        from: window.from,
        to: window.to,
        aggregation: 'RAW',
        resolutionSeconds: 60,
        maxSeries: 2,
        maxPoints: 300,
        maxBytes: 65536,
        deadlineMs: 8000,
        purpose: 'Observe the Prometheus instance metric in the same bounded window',
      },
    };
  }
  const evidence = citedEvidence(runId);
  const zabbixRefs = evidence.get(ZABBIX_SOURCE) || [];
  const promRefs = evidence.get(PROM_SOURCE) || [];
  if (!zabbixRefs.length || !promRefs.length) {
    throw new Error(
      `both sources must contribute attested evidence: zabbix=${zabbixRefs.length} prometheus=${promRefs.length}`,
    );
  }
  return {
    action: 'FINAL',
    hypotheses: [
      {
        statement:
          'The same bounded investigation observed both registered telemetry sources and cites the two attested query results rather than trusting one provider-specific semantic.',
        stance: 'SUPPORTED',
        confidence: 'MEDIUM',
        reasoning:
          'The provider asked the Kernel for one Zabbix query and one Prometheus query over the same incident window. Each call passed the Kernel source/entity/metric authorization, the plugin returned a canonical collection, and the Kernel wrote separate attested Evidence rows.',
        uncertainty:
          'Two isolated-source observations show the dual-source capability; they do not establish a production correlation between the two systems.',
        gapCodes: [],
        supportingEvidence: [zabbixRefs[0], promRefs[0]],
        contradictingEvidence: [],
      },
    ],
  };
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

const server = http.createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/livez') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"status":"live"}');
    return;
  }
  if (request.method !== 'POST' || !request.url.endsWith('/chat/completions')) {
    response.writeHead(404);
    response.end('{"error":"not found"}');
    return;
  }
  try {
    const body = JSON.parse(await readBody(request));
    const user = (body.messages || []).find((message) => message.role === 'user');
    const prompt = JSON.parse(user?.content || '{}');
    const decision = decisionFor(prompt);
    const answer = {
      id: `scenario-d-${randomUUID()}`,
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(decision) } }],
      usage: { prompt_tokens: 96, completion_tokens: 48, total_tokens: 144 },
    };
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(answer));
  } catch (error) {
    console.error('Scenario D provider error:', error?.stack || error);
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: String(error?.message || error) }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`scenario-d-provider listening on http://127.0.0.1:${PORT}`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
