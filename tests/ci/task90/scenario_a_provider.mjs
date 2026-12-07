// Scenario A: a deterministic provider driving the complete recorded lifecycle
// against a REAL Zabbix telemetry stack.
//
// This is NOT a model. It exercises the same public HTTP provider seam a model
// uses: the Kernel builds the bounded transcript, this process returns the
// closed JSON decision protocol, and the Kernel -- not this process -- owns
// identity, authorization, budget, query transport, attestation and Evidence.
//
// Sequence:
//   DECLARE_HYPOTHESIS -> DECLARE_GAP -> query_metrics(gapId, hypothesisId)
//   -> Kernel RRESOLVES the gap from attested Evidence
//   -> REVISE_HYPOTHESIS -> FINAL.
//
// The provider only reads transcript fields and the Kernel facts it is allowed
// to read (the ids of what the Kernel already committed). It never signs
// evidence and never supplies a workspace/source/incident scope.

import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.SCENARIO_A_PROVIDER_PORT || 18193);
const DB_URL = process.env.SCENARIO_A_DB_URL;
const ITEM_ID = process.env.SCENARIO_A_ITEM_ID;
const HOST_ID = process.env.SCENARIO_A_HOST_ID;
if (!DB_URL || !ITEM_ID || !HOST_ID) {
  console.error('SCENARIO_A_DB_URL, SCENARIO_A_ITEM_ID and SCENARIO_A_HOST_ID are required');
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

function sourceIdFor(incidentId) {
  return (
    psql(
      `SELECT source_id FROM kernel.incidents
        WHERE incident_id=${sqlLiteral(incidentId)} AND source_id IS NOT NULL LIMIT 1`,
    ) || null
  );
}

function gapRows(runId) {
  const raw = psql(
    `SELECT gap_id, status, required_signal FROM kernel.investigation_evidence_gaps
      WHERE run_id=${sqlLiteral(runId)} ORDER BY created_at`,
  );
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [gapId, status, requiredSignal] = line.split('|');
      return { gapId, status, requiredSignal };
    });
}

function queryEvidenceId(runId) {
  return (
    psql(
      `SELECT ref FROM kernel.investigation_tool_invocations i,
              jsonb_array_elements_text(i.evidence_refs) AS ref
        WHERE i.run_id=${sqlLiteral(runId)} AND i.tool_name='query_metrics'
          AND i.outcome='OK' AND i.gap_id IS NOT NULL
        ORDER BY i.sequence DESC, i.attempt DESC LIMIT 1`,
    ) || null
  );
}

function decisionFor(prompt) {
  const incidentId = prompt?.incident?.incidentId ?? prompt?.incident?.id ?? null;
  if (!incidentId) return { action: 'TOOL_CALL', tool: 'get_incident', arguments: {} };
  const invokedList = (prompt.invocations || []).map((entry) =>
    Array.isArray(entry) ? entry[0] : entry?.tool,
  );
  const invoked = new Set(invokedList);
  if (!invoked.has('list_evidence')) {
    return { action: 'TOOL_CALL', tool: 'list_evidence', arguments: { limit: 25 } };
  }
  const runId = runningRunId(incidentId);
  if (!runId) throw new Error('no RUNNING investigation for this incident');

  const hypotheses = prompt.hypotheses || [];
  // The Kernel's transcript only records a gap after it has written it; after
  // a restart the first list_evidence call may be the only tool this turn. A
  // gap already RESOLVED with a revision means the run is past the query.
  const transcriptGaps = prompt.evidenceGaps || [];
  if (!hypotheses.length) {
    return {
      action: 'DECLARE_HYPOTHESIS',
      hypothesis: {
        statement:
          'The incident may be explained by the controlled saturation in the real metric series, but this run has not yet observed it.',
        stance: 'UNCERTAIN',
        confidence: 'LOW',
        reasoning:
          'The initial incident record and evidence list are present, but the specific metric observation has not been queried in this run.',
        uncertainty: 'The metric observation that would confirm or refute saturation is missing.',
        gapCodes: ['NO_EVIDENCE_ROWS'],
        supportingEvidence: [],
        contradictingEvidence: [],
      },
    };
  }

  const dbGaps = gapRows(runId);
  const gaps = dbGaps.length ? dbGaps : transcriptGaps.map((gap) => ({
    gapId: gap.gapId,
    status: gap.status,
    requiredSignal: gap.requiredSignal,
  }));
  if (!gaps.length) {
    const startedAt = prompt?.incident?.startedAt ?? null;
    return {
      action: 'DECLARE_GAP',
      gap: {
        hypothesisId: hypotheses[0]?.hypothesisId ?? null,
        requiredSignal: 'METRIC',
        entityRefs: [{ entityType: 'HOST', nativeId: HOST_ID }],
        timeFrom: startedAt,
        timeTo: new Date().toISOString(),
        reasonCode: 'CPU_SATURATION_OBSERVATION',
        priority: 1,
      },
    };
  }

  const open = gaps.find((gap) => gap.status === 'OPEN' || gap.status === 'QUERYING');
  // A tool may legitimately be called once per hypothesis revision. The bound
  // here is "at most one successful query per gap", not "query ever seen", so a
  // refused query can be retried and a later revision can still fill a new gap.
  const queryCount = invokedList.filter((tool) => tool === 'query_metrics').length;
  if (open && queryCount < 2) {
    const sourceRef = sourceIdFor(incidentId);
    if (!sourceRef) throw new Error('no source for incident');
    const to = new Date();
    const from = new Date(to.getTime() - 30 * 60 * 1000);
    return {
      action: 'TOOL_CALL',
      tool: 'query_metrics',
      arguments: {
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
        gapId: open.gapId,
        purpose: 'Observe whether the real metric crossed the saturation threshold',
      },
    };
  }

  const evidenceId = queryEvidenceId(runId);
  const first = hypotheses[0];
  // A revised hypothesis keeps one successor per revision. The next revision
  // must point at the LATEST revision, never at revision 1 again.
  const latest = [...hypotheses].sort((a, b) => (b.revision ?? 0) - (a.revision ?? 0))[0] ?? first;
  if (evidenceId && gaps.every((gap) => gap.status === 'RESOLVED')) {
    if ((latest?.revision ?? 1) === 1) {
      return {
        action: 'REVISE_HYPOTHESIS',
        previousHypothesisId: latest.hypothesisId,
        revisionNote: 'The attested query evidence filled the declared observation gap.',
        hypothesis: {
          statement:
            'The real telemetry shows a controlled saturation sample above the trigger threshold, and the attested evidence supports the operational explanation.',
          stance: 'SUPPORTED',
          confidence: 'MEDIUM',
          reasoning:
            'The Kernel resolved the declared gap with a source-attested QUERY_RESULT; the observation is cited, not recalled.',
          uncertainty: 'A single-source observation does not establish a physical fault or causality by itself.',
          gapCodes: [],
          supportingEvidence: [evidenceId],
          contradictingEvidence: [],
        },
      };
    }
    return {
      action: 'FINAL',
      hypotheses: [
        {
          statement: latest.statement,
          stance: latest.stance,
          confidence: latest.confidence,
          reasoning: latest.reasoning,
          uncertainty: latest.uncertainty,
          gapCodes: latest.gapCodes ?? [],
          supportingEvidence: [evidenceId],
          contradictingEvidence: [],
        },
      ],
    };
  }

  return {
    action: 'FINAL',
    hypotheses: [
      {
        statement:
          'The declared observation gap was not resolved by the query, so the investigation cannot claim the saturation fact.',
        stance: 'UNCERTAIN',
        confidence: 'LOW',
        reasoning:
          'The run recorded a gap and a query attempt, but the gap is not RESOLVED with attested evidence.',
        uncertainty: 'The query did not produce a trusted observation covering the declared window.',
        gapCodes: ['NO_EVIDENCE_ROWS'],
        supportingEvidence: [],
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
  let prompt = null;
  try {
    const body = JSON.parse(await readBody(request));
    const user = (body.messages || []).find((message) => message.role === 'user');
    prompt = JSON.parse(user?.content || '{}');
    const decision = decisionFor(prompt);
    const answer = {
      id: `scenario-a-${randomUUID()}`,
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(decision) } }],
      usage: { prompt_tokens: 96, completion_tokens: 48, total_tokens: 144 },
    };
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(answer));
  } catch (error) {
    console.error('Scenario A provider error:', error?.stack || error);
    console.error('Scenario A prompt:', JSON.stringify(prompt ?? null).slice(0, 4000));
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'provider failed' }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`scenario-a-provider listening on http://127.0.0.1:${PORT}`);
});
