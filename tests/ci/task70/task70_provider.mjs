// A deterministic OpenAI-compatible provider for the TASK-70 real-Zabbix run.
//
// It is deliberately labelled as a provider, not a model. Its only job is to
// drive the Kernel's real HTTP provider path and the live `query_metrics`
// transport without a model credential. The decision is computed from the
// transcript the Kernel sends, and the evidence id it cites is read from the
// Kernel database after the query has been committed.
//
// This file does not sign evidence, choose a source URL, or see a credential.
// The Kernel still owns authorization, budget reservation, plugin transport,
// attestation and content verification.

import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.TASK70_PROVIDER_PORT || 18191);
const DB_URL = process.env.TASK70_DB_URL;
const ITEM_ID = process.env.TASK70_ITEM_ID;
const HOST_ID = process.env.TASK70_HOST_ID;
if (!DB_URL || !ITEM_ID || !HOST_ID) {
  console.error('TASK70_DB_URL, TASK70_ITEM_ID and TASK70_HOST_ID are required');
  process.exit(2);
}

function psql(sql) {
  return execFileSync('psql', [DB_URL, '-tAc', sql], { encoding: 'utf8', timeout: 10_000 }).trim();
}

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function incidentIdFrom(prompt) {
  const value = prompt?.incident?.incidentId ?? prompt?.incident?.id;
  return typeof value === 'string' && value ? value : null;
}

function sourceIdFor(incidentId) {
  const value = psql(
    `SELECT source_id
       FROM kernel.incidents
      WHERE incident_id = ${sqlLiteral(incidentId)}
        AND source_id IS NOT NULL
      LIMIT 1`,
  );
  return value || null;
}

function runningRunId(incidentId) {
  const value = psql(
    `SELECT run_id
       FROM kernel.investigation_runs
      WHERE incident_id = ${sqlLiteral(incidentId)}
        AND status = 'RUNNING'
      ORDER BY started_at DESC
      LIMIT 1`,
  );
  return value || null;
}

function queryEvidenceId(runId) {
  const value = psql(
    `SELECT ref
       FROM kernel.investigation_tool_invocations i,
            jsonb_array_elements_text(i.evidence_refs) AS ref
      WHERE i.run_id = ${sqlLiteral(runId)}
        AND i.tool_name = 'query_metrics'
        AND i.outcome = 'OK'
      ORDER BY i.sequence DESC, i.attempt DESC
      LIMIT 1`,
  );
  return value || null;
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
    const sourceRef = sourceIdFor(incidentId);
    const runId = runningRunId(incidentId);
    if (!sourceRef || !runId) {
      throw new Error(`query_metrics prerequisites missing: source=${sourceRef} run=${runId}`);
    }
    const to = new Date();
    const from = new Date(to.getTime() - 30 * 60 * 1000);
    return {
      action: 'TOOL_CALL',
      tool: 'query_metrics',
      arguments: {
        investigationRunId: runId,
        queryId: randomUUID(),
        incidentId,
        sourceRef,
        signalKind: 'METRIC',
        entityRefs: [{ entityType: 'HOST', nativeId: HOST_ID }],
        metricRefs: [ITEM_ID],
        from: from.toISOString(),
        to: to.toISOString(),
        aggregation: 'RAW',
        resolutionSeconds: 60,
        maxSeries: 1,
        maxPoints: 100,
        maxBytes: 65536,
        deadlineMs: 5000,
        purpose: 'Read the real Zabbix sample that explains the saturation',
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
          'The real Zabbix history contains a controlled saturation sample above the trigger threshold; the investigation cites the attested query evidence rather than asserting the value from memory.',
        stance: 'SUPPORTED',
        confidence: 'HIGH',
        reasoning:
          'The deterministic provider requested query_metrics through the Kernel after the initial collection. The Kernel resolved the authorised source, reserved the query budget, called the Zabbix plugin, attested the result and wrote the evidence row whose id is cited here.',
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
  let prompt = null;
  try {
    const body = JSON.parse(await readBody(request));
    const user = (body.messages || []).find((message) => message.role === 'user');
    prompt = JSON.parse(user?.content || '{}');
    const decision = decisionFor(prompt);
    const answer = {
      id: `task70-${randomUUID()}`,
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(decision) } }],
      usage: { prompt_tokens: 64, completion_tokens: 32, total_tokens: 96 },
    };
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(answer));
  } catch (error) {
    console.error('TASK70 provider error:', error?.stack || error);
    console.error('TASK70 provider request:', JSON.stringify(prompt ?? null).slice(0, 4000));
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: String(error?.message || error) }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`TASK70_DETERMINISTIC_HTTP_PROVIDER listening on 127.0.0.1:${PORT}`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
