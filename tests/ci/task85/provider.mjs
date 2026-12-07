// Deterministic provider for the TASK-85 real-Prometheus product path.
// It is labelled as a provider, never as a model. The Kernel still owns
// authorization, budget, plugin transport, attestation and Evidence writing.

import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.TASK85_PROVIDER_PORT || 18196);
const DB_URL = process.env.TASK85_DB_URL;
const SOURCE_ID = process.env.TASK85_SOURCE_ID;
const ENTITY_ID = process.env.TASK85_ENTITY_ID;
const WINDOW_ANCHOR = process.env.TASK85_WINDOW_ANCHOR;
const METRIC_REFS = (process.env.TASK85_METRIC_REFS || 'cpu_utilization,zero_gauge')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
if (!DB_URL || !SOURCE_ID || !ENTITY_ID || METRIC_REFS.length === 0) {
  console.error('TASK85_DB_URL, TASK85_SOURCE_ID, TASK85_ENTITY_ID and TASK85_METRIC_REFS are required');
  process.exit(2);
}

function psql(sql) {
  return execFileSync('psql', [DB_URL, '-tAc', sql], {
    encoding: 'utf8',
    timeout: 10_000,
  }).trim();
}

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function incidentIdFrom(prompt) {
  const value = prompt?.incident?.incidentId ?? prompt?.incident?.id;
  return typeof value === 'string' && value ? value : null;
}

function runningRunId(incidentId) {
  return (
    psql(
      `SELECT run_id FROM kernel.investigation_runs
        WHERE incident_id = ${sqlLiteral(incidentId)} AND status = 'RUNNING'
        ORDER BY started_at DESC LIMIT 1`,
    ) || null
  );
}

function queryEvidenceId(runId) {
  return (
    psql(
      `SELECT ref
         FROM kernel.investigation_tool_invocations i,
              jsonb_array_elements_text(i.evidence_refs) AS ref
        WHERE i.run_id = ${sqlLiteral(runId)}
          AND i.tool_name = 'query_metrics'
          AND i.outcome = 'OK'
        ORDER BY i.sequence DESC, i.attempt DESC
        LIMIT 1`,
    ) || null
  );
}

function decisionFor(prompt) {
  if (!prompt.incident) {
    return { action: 'TOOL_CALL', tool: 'get_incident', arguments: {} };
  }
  const incidentId = incidentIdFrom(prompt);
  if (!incidentId) throw new Error('the Kernel transcript has an incident without an id');
  const invoked = new Set(
    (prompt.invocations || []).map((entry) => (Array.isArray(entry) ? entry[0] : entry?.tool)),
  );
  if (!invoked.has('list_evidence')) {
    return { action: 'TOOL_CALL', tool: 'list_evidence', arguments: { limit: 25 } };
  }
  if (!invoked.has('query_metrics')) {
    const to = WINDOW_ANCHOR ? new Date(WINDOW_ANCHOR) : new Date();
    const from = new Date(to.getTime() - 10 * 60 * 1000);
    return {
      action: 'TOOL_CALL',
      tool: 'query_metrics',
      arguments: {
        incidentId,
        sourceRef: SOURCE_ID,
        signalKind: 'METRIC',
        entityRefs: [{ entityType: 'HOST', nativeId: ENTITY_ID }],
        metricRefs: METRIC_REFS,
        from: from.toISOString(),
        to: to.toISOString(),
        aggregation: 'RAW',
        resolutionSeconds: 60,
        maxSeries: 4,
        maxPoints: 300,
        maxBytes: 65536,
        deadlineMs: 10000,
        purpose: 'Read the controlled Prometheus exporter through the registered templates',
      },
    };
  }
  const runId = runningRunId(incidentId);
  const evidenceId = runId ? queryEvidenceId(runId) : null;
  if (!evidenceId) throw new Error('query_metrics completed but wrote no evidence');
  return {
    action: 'FINAL',
    hypotheses: [
      {
        statement:
          'The controlled Prometheus exporter was queried through the registered metric templates, and the resulting evidence contains a real finite zero without converting any non-finite value to zero.',
        stance: 'SUPPORTED',
        confidence: 'HIGH',
        reasoning:
          'The deterministic provider requested query_metrics after the initial evidence read. The Kernel reserved the query budget, called the OCI Prometheus connector through the Node data proxy, accepted its attested canonical collection, and wrote the evidence cited here.',
        uncertainty: null,
        gapCodes: [],
        supportingEvidence: [evidenceId],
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
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{"error":"not found"}');
    return;
  }
  try {
    const body = JSON.parse(await readBody(request));
    const user = (body.messages || []).find((message) => message.role === 'user');
    const prompt = JSON.parse(user?.content || '{}');
    const decision = decisionFor(prompt);
    const answer = {
      id: `task85-${randomUUID()}`,
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(decision) } }],
      usage: { prompt_tokens: 64, completion_tokens: 32, total_tokens: 96 },
    };
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(answer));
  } catch (error) {
    console.error('TASK85 provider error:', error?.stack || error);
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: String(error?.message || error) }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`TASK85_DETERMINISTIC_HTTP_PROVIDER listening on 127.0.0.1:${PORT}`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
