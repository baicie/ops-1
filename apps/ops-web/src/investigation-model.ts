import { api } from '@opsweave/platform-client';
import type { MessageKey } from '@opsweave/platform-client/core/messages';

/**
 * G12 Phase E: the bounded read-only AI investigator, as the Web shell sees it.
 *
 * Everything here is a mapping from a closed kernel vocabulary to a message key, plus the
 * calls themselves. There is deliberately no place in this module that can produce a verdict:
 * the review vocabulary is ACCEPTED and REJECTED, and `InvestigationRun.isHumanVerdict` is
 * typed as the literal `false` so a component cannot even ask the question.
 */

export type InvestigationStatus =
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'PARTIAL'
  | 'FAILED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'BUDGET_EXHAUSTED'
  | 'STOPPED';

export type HypothesisStance = 'SUPPORTED' | 'CONTRADICTED' | 'UNCERTAIN' | 'CONFLICTED';
export type Confidence = 'HIGH' | 'MEDIUM' | 'LOW';
export type InvocationOutcome = 'OK' | 'REFUSED' | 'ERROR' | 'TIMEOUT' | 'BUDGET_EXHAUSTED';
export type ReviewDecision = 'ACCEPTED' | 'REJECTED';
export type AdapterKind = 'TEST_FIXTURE' | 'HTTP_OPENAI_COMPATIBLE';

export type ToolName =
  | 'get_incident'
  | 'list_evidence'
  | 'read_evidence'
  | 'get_incident_timeline'
  | 'get_related_context'
  | 'query_metrics';

/** The complete tool surface, in the order the kernel's own catalogue lists it. */
export const TOOL_NAMES: readonly ToolName[] = [
  'get_incident',
  'list_evidence',
  'read_evidence',
  'get_incident_timeline',
  'get_related_context',
  'query_metrics',
];

export interface InvestigationCitation {
  evidenceId: string;
  role: 'SUPPORTING' | 'CONTRADICTING';
  kind: string;
  verifiedTrust: string;
  collectedAt: string;
  contentStatus: 'STORED' | 'LEGACY_REFERENCE';
  invocationId: string | null;
}

export interface InvestigationHypothesis {
  hypothesisId: string;
  ordinal: number;
  revision: number;
  previousRevisionId: string | null;
  revisionNote: string | null;
  createdAt: string;
  statement: string;
  stance: HypothesisStance;
  confidence: Confidence;
  reasoning: string;
  uncertainty: string | null;
  gapCodes: string[];
  supportingEvidence: InvestigationCitation[];
  contradictingEvidence: InvestigationCitation[];
  isHumanVerdict: false;
}

export interface InvestigationInvocation {
  invocationId: string;
  sequence: number;
  attempt: number;
  tool: ToolName;
  arguments: Record<string, unknown>;
  outcome: InvocationOutcome;
  errorCode: string | null;
  errorDetail: string | null;
  authorizationPredicate: string | null;
  scopeActor: string | null;
  resultBytes: number | null;
  evidenceRefs: string[];
  durationMs: number;
  startedAt: string;
  finishedAt: string;
}

export interface InvestigationBudget {
  maxSteps: number;
  maxToolCalls: number;
  maxQueries: number;
  toolTimeoutMs: number;
  maxRetries: number;
  tokenBudget: number;
  deadlineSeconds: number;
}

export interface InvestigationUsage {
  steps: number;
  toolCalls: number;
  queries: number;
  transcriptEvidenceOmitted: number;
  retries: number;
  hypotheses: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costMicros: number;
  costBasis: 'NO_COST' | 'TEST_FIXTURE_NO_COST' | 'CONFIGURED_PRICE' | 'PROVIDER_REPORTED';
  tokenAccounting: 'REPORTED' | 'UNKNOWN';
}

export interface InvestigationReview {
  decision: ReviewDecision;
  note: string;
  reviewedBy: string;
  reviewedAt: string;
  isHumanVerdict: false;
}

/**
 * A provider identity the Kernel says this caller may select. Endpoint, model id and
 * credential-variable name are deliberately absent: the browser chooses an id, and the
 * Kernel resolves the rest.
 */
export interface InvestigationProvider {
  providerId: string;
  kind: AdapterKind;
  displayName: string;
  enabled: boolean;
  isDefault: boolean;
}

export interface InvestigationProviderList {
  defaultProviderId: string;
  defaultUsable: boolean;
  items: InvestigationProvider[];
}

/**
 * TASK-62/69: a gap is what the investigation could NOT observe. It is not
 * Evidence, so the panel renders its status, never a fabricated observation.
 */
export interface InvestigationEvidenceGap {
  gapId: string;
  hypothesisId: string | null;
  requiredSignal: string;
  entityRefs: Array<Record<string, unknown>>;
  timeFrom: string | null;
  timeTo: string | null;
  reasonCode: string;
  priority: number;
  status: 'OPEN' | 'QUERYING' | 'RESOLVED' | 'UNAVAILABLE' | 'REFUSED' | 'BUDGET_EXHAUSTED';
  resolvedByEvidenceIds: string[];
  createdAt: string;
  updatedAt: string;
}

/** A verification is tied to a real tool invocation and the evidence it returned. */
export interface InvestigationVerification {
  verificationId: string;
  hypothesisId: string;
  invocationId: string;
  question: string;
  expectedObservation: string;
  actualObservation: string | null;
  actualEvidenceRefs: string[];
  result: 'SUPPORTS' | 'CONTRADICTS' | 'INCONCLUSIVE' | 'UNAVAILABLE';
  limitations: string | null;
  createdAt: string;
}

export interface HypothesisAssessment {
  hypothesisId: string;
  state: 'UNVERIFIED' | 'UNSUPPORTED' | 'CORRELATED' | 'VERIFIED';
  basis: 'NO_CITATIONS' | 'FAILED_VERIFICATION' | 'VERIFICATION_MISSING' | 'TEMPORAL_CORRELATION_ONLY' | 'DIRECT_VERIFICATION';
  supportingEvidenceCount: number;
  contradictingEvidenceCount: number;
  verifiedBy: string | null;
  limitationCode: string | null;
  limitations: string | null;
}

export interface InvestigationRun {
  runId: string;
  incidentId: string;
  status: InvestigationStatus;
  stale: boolean;
  adapter: AdapterKind;
  adapterLabel: string;
  adapterProviderId: string;
  adapterModelId: string | null;
  actualModelId: string | null;
  synthetic: boolean;
  hypothesisKind: 'AI_HYPOTHESIS';
  isHumanVerdict: false;
  idempotencyKey: string;
  idempotentReplay: boolean;
  requestedBy: string;
  scopeUserId: string;
  budget: InvestigationBudget;
  usage: InvestigationUsage;
  stopReason: string | null;
  detail: string | null;
  cancelRequestedAt: string | null;
  cancelRequestedBy: string | null;
  startedAt: string;
  finishedAt: string | null;
  deadlineAt: string;
  hypotheses: InvestigationHypothesis[];
  evidenceGaps: InvestigationEvidenceGap[];
  verifications: InvestigationVerification[];
  assessments: HypothesisAssessment[];
  mostPlausibleHypothesisId: string | null;
  rankingBasis: string;
  toolInvocations: InvestigationInvocation[];
  review: InvestigationReview | null;
}

export type ExecutionTraceKind =
  | 'HYPOTHESIS_DECLARED'
  | 'HYPOTHESIS_REVISED'
  | 'GAP_DECLARED'
  | 'GAP_UPDATED'
  | 'TOOL_INVOCATION'
  | 'VERIFICATION';

export interface ExecutionTraceRow {
  key: string;
  kind: ExecutionTraceKind;
  at: string;
  refId: string;
  status: string;
  hypothesisId: string | null;
  gapId: string | null;
  invocationId: string | null;
  revision: number | null;
}

function traceTimestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

/**
 * TASK-89: project the facts a run already recorded into one ordered trace.
 *
 * The Kernel has no model-thought stream and this function must not become
 * one. It orders hypothesis revisions, gaps, invocations and verifications by
 * the timestamp each row carries; the stable `order` field breaks ties so the
 * same replay renders identically. A gap's updated row appears only when it
 * records a state later than creation.
 */
export function executionTrace(run: InvestigationRun): ExecutionTraceRow[] {
  const rows: Array<ExecutionTraceRow & { order: number }> = [];
  run.hypotheses.forEach((hypothesis, index) => {
    rows.push({
      key: `hypothesis-${hypothesis.hypothesisId}`,
      kind: hypothesis.revision > 1 ? 'HYPOTHESIS_REVISED' : 'HYPOTHESIS_DECLARED',
      at: hypothesis.createdAt,
      refId: hypothesis.previousRevisionId ?? hypothesis.hypothesisId,
      status: hypothesis.stance,
      hypothesisId: hypothesis.hypothesisId,
      gapId: null,
      invocationId: null,
      revision: hypothesis.revision,
      order: 1000 + index,
    });
  });
  run.evidenceGaps.forEach((gap, index) => {
    rows.push({
      key: `gap-created-${gap.gapId}`,
      kind: 'GAP_DECLARED',
      at: gap.createdAt,
      refId: gap.gapId,
      status: 'OPEN',
      hypothesisId: gap.hypothesisId,
      gapId: gap.gapId,
      invocationId: null,
      revision: null,
      order: 2000 + index,
    });
    if (traceTimestamp(gap.updatedAt) > traceTimestamp(gap.createdAt) || gap.status !== 'OPEN') {
      rows.push({
        key: `gap-updated-${gap.gapId}`,
        kind: 'GAP_UPDATED',
        at: gap.updatedAt,
        refId: gap.gapId,
        status: gap.status,
        hypothesisId: gap.hypothesisId,
        gapId: gap.gapId,
        invocationId: null,
        revision: null,
        order: 2000 + index,
      });
    }
  });
  run.toolInvocations.forEach((invocation, index) => {
    rows.push({
      key: `invocation-${invocation.invocationId}`,
      kind: 'TOOL_INVOCATION',
      at: invocation.startedAt,
      refId: invocation.invocationId,
      status: invocation.outcome,
      hypothesisId: null,
      gapId: null,
      invocationId: invocation.invocationId,
      revision: null,
      order: 3000 + index,
    });
  });
  run.verifications.forEach((verification, index) => {
    rows.push({
      key: `verification-${verification.verificationId}`,
      kind: 'VERIFICATION',
      at: verification.createdAt,
      refId: verification.verificationId,
      status: verification.result,
      hypothesisId: verification.hypothesisId,
      gapId: null,
      invocationId: verification.invocationId,
      revision: null,
      order: 4000 + index,
    });
  });
  rows.sort((left, right) => {
    const byTime = traceTimestamp(left.at) - traceTimestamp(right.at);
    return byTime !== 0 ? byTime : left.order - right.order;
  });
  return rows.map(({ order: _order, ...row }) => row);
}

export function executionTraceKey(kind: string): MessageKey {
  switch (kind) {
    case 'HYPOTHESIS_DECLARED': return 'investigations.trace.hypothesisDeclared';
    case 'HYPOTHESIS_REVISED': return 'investigations.trace.hypothesisRevised';
    case 'GAP_DECLARED': return 'investigations.trace.gapDeclared';
    case 'GAP_UPDATED': return 'investigations.trace.gapUpdated';
    case 'TOOL_INVOCATION': return 'investigations.trace.toolInvocation';
    case 'VERIFICATION': return 'investigations.trace.verification';
    default: return 'investigations.trace.toolInvocation';
  }
}

export interface StartInvestigationInput {
  idempotencyKey?: string;
  providerId?: string;
  scenario?: string;
  maxSteps?: number;
  maxToolCalls?: number;
  maxQueries?: number;
  toolTimeoutMs?: number;
  maxRetries?: number;
  tokenBudget?: number;
  deadlineSeconds?: number;
}

function statusKeyOf(status: InvestigationStatus): MessageKey {
  switch (status) {
    case 'RUNNING': return 'investigations.status.RUNNING';
    case 'SUCCEEDED': return 'investigations.status.SUCCEEDED';
    case 'PARTIAL': return 'investigations.status.PARTIAL';
    case 'FAILED': return 'investigations.status.FAILED';
    case 'CANCELLED': return 'investigations.status.CANCELLED';
    case 'EXPIRED': return 'investigations.status.EXPIRED';
    case 'BUDGET_EXHAUSTED': return 'investigations.status.budgetExhausted';
    case 'STOPPED': return 'investigations.status.stopped';
  }
}

export function statusKey(status: string): MessageKey {
  return statusKeyOf(status as InvestigationStatus);
}

/** A status is terminal when nothing more will happen to the run. */
export function isTerminal(status: InvestigationStatus): boolean {
  return status !== 'RUNNING';
}

export function stopReasonKey(reason: string | null): MessageKey {
  switch (reason) {
    case 'FINAL_ANSWER': return 'investigations.stopReason.finalAnswer';
    case 'STEP_BUDGET': return 'investigations.stopReason.stepBudget';
    case 'TOOL_CALL_BUDGET': return 'investigations.stopReason.toolCallBudget';
    case 'TOKEN_BUDGET': return 'investigations.stopReason.tokenBudget';
    case 'DEADLINE': return 'investigations.stopReason.DEADLINE';
    case 'CANCELLED': return 'investigations.stopReason.CANCELLED';
    case 'PROVIDER_ERROR': return 'investigations.stopReason.providerError';
    case 'INTERNAL_ERROR': return 'investigations.stopReason.internalError';
    case 'REFUSED': return 'investigations.stopReason.REFUSED';
    case 'NO_PROGRESS': return 'investigations.stopReason.noProgress';
    default: return 'investigations.stopReason.none';
  }
}

export function gapCodeKey(code: string): MessageKey {
  switch (code) {
    case 'NO_EVIDENCE_ROWS': return 'investigations.gap.noEvidenceRows';
    case 'EVIDENCE_PREDATES_INCIDENT': return 'investigations.gap.evidencePredatesIncident';
    case 'EVIDENCE_UNVERIFIED': return 'investigations.gap.evidenceUnverified';
    case 'TOOL_REFUSED': return 'investigations.gap.toolRefused';
    case 'TOOL_FAILED': return 'investigations.gap.toolFailed';
    case 'TOOL_TIMED_OUT': return 'investigations.gap.toolTimedOut';
    case 'SOURCE_UNAVAILABLE': return 'investigations.gap.sourceUnavailable';
    case 'BUDGET_EXHAUSTED': return 'investigations.gap.budgetExhausted';
    default: return 'investigations.gap.unknown';
  }
}

export function gapStatusKey(status: string): MessageKey {
  switch (status) {
    case 'OPEN': return 'investigations.gapStatus.OPEN';
    case 'QUERYING': return 'investigations.gapStatus.QUERYING';
    case 'RESOLVED': return 'investigations.gapStatus.RESOLVED';
    case 'UNAVAILABLE': return 'investigations.gapStatus.UNAVAILABLE';
    case 'REFUSED': return 'investigations.gapStatus.REFUSED';
    case 'BUDGET_EXHAUSTED': return 'investigations.gapStatus.budgetExhausted';
    default: return 'investigations.gapStatus.OPEN';
  }
}

/**
 * UNKNOWN, NO_DATA and UNAVAILABLE are different facts and must not share a badge.
 * A resolved gap is the only positive outcome; a budget stop is a warning, not a
 * failure of the source.
 */
export function gapTone(status: string): 'neutral' | 'positive' | 'warning' | 'negative' {
  switch (status) {
    case 'RESOLVED': return 'positive';
    case 'QUERYING': return 'neutral';
    case 'OPEN': return 'warning';
    case 'BUDGET_EXHAUSTED': return 'warning';
    case 'REFUSED': return 'negative';
    case 'UNAVAILABLE': return 'negative';
    default: return 'neutral';
  }
}

export function gapReasonKey(code: string): MessageKey {
  switch (code) {
    case 'NO_EVIDENCE_ROWS': return 'investigations.gap.noEvidenceRows';
    case 'SOURCE_UNAVAILABLE': return 'investigations.gap.sourceUnavailable';
    case 'NO_DATA': return 'investigations.gapStatus.noData';
    case 'UNKNOWN': return 'investigations.gapStatus.unknown';
    case 'TIMEOUT': return 'investigations.gapStatus.timeout';
    case 'BUDGET_EXHAUSTED': return 'investigations.gap.budgetExhausted';
    default: return 'investigations.gap.unknown';
  }
}

export function verificationResultKey(result: string): MessageKey {
  switch (result) {
    case 'SUPPORTS': return 'investigations.verificationResult.SUPPORTS';
    case 'CONTRADICTS': return 'investigations.verificationResult.CONTRADICTS';
    case 'INCONCLUSIVE': return 'investigations.verificationResult.INCONCLUSIVE';
    case 'UNAVAILABLE': return 'investigations.verificationResult.UNAVAILABLE';
    default: return 'investigations.verificationResult.INCONCLUSIVE';
  }
}

export function verificationTone(result: string): 'neutral' | 'positive' | 'warning' | 'negative' {
  switch (result) {
    case 'SUPPORTS': return 'positive';
    case 'CONTRADICTS': return 'negative';
    case 'INCONCLUSIVE': return 'warning';
    case 'UNAVAILABLE': return 'warning';
    default: return 'neutral';
  }
}

export function assessmentStateKey(state: string): MessageKey {
  switch (state) {
    case 'UNVERIFIED': return 'investigations.assessment.UNVERIFIED';
    case 'UNSUPPORTED': return 'investigations.assessment.UNSUPPORTED';
    case 'CORRELATED': return 'investigations.assessment.CORRELATED';
    case 'VERIFIED': return 'investigations.assessment.VERIFIED';
    default: return 'investigations.assessment.UNVERIFIED';
  }
}

export function assessmentTone(state: string): 'neutral' | 'positive' | 'warning' | 'negative' {
  switch (state) {
    case 'VERIFIED': return 'positive';
    case 'CORRELATED': return 'warning';
    case 'UNSUPPORTED': return 'negative';
    default: return 'neutral';
  }
}

export function toolKey(tool: string): MessageKey {
  switch (tool) {
    case 'get_incident': return 'investigations.tool.getIncident';
    case 'list_evidence': return 'investigations.tool.listEvidence';
    case 'read_evidence': return 'investigations.tool.readEvidence';
    case 'get_incident_timeline': return 'investigations.tool.getIncidentTimeline';
    case 'get_related_context': return 'investigations.tool.getRelatedContext';
    case 'query_metrics': return 'investigations.tool.queryMetrics';
    default: return 'investigations.tool.unknown';
  }
}

export function outcomeKey(outcome: string): MessageKey {
  switch (outcome) {
    case 'OK': return 'investigations.outcome.OK';
    case 'REFUSED': return 'investigations.outcome.REFUSED';
    case 'ERROR': return 'investigations.outcome.ERROR';
    case 'TIMEOUT': return 'investigations.outcome.TIMEOUT';
    case 'BUDGET_EXHAUSTED': return 'investigations.outcome.budgetExhausted';
    default: return 'investigations.outcome.ERROR';
  }
}

/**
 * A kernel error code, as a message key.
 *
 * The server's own sentence is never rendered: AGENTS.md requires a stable code the client
 * localizes, and an English refusal from the kernel inside a Chinese UI is exactly the bug
 * that rule exists to prevent.
 */
export function invocationErrorKey(code: string | null): MessageKey {
  switch (code) {
    case 'INCIDENT_NOT_FOUND': return 'investigations.error.incidentNotFound';
    case 'INCIDENT_OUT_OF_SCOPE': return 'investigations.error.incidentOutOfScope';
    case 'EVIDENCE_NOT_FOUND': return 'investigations.error.evidenceNotFound';
    case 'EVIDENCE_CONTENT_NOT_STORED': return 'investigations.error.evidenceContentNotStored';
    case 'EVIDENCE_CONTENT_EXPIRED': return 'investigations.error.evidenceContentExpired';
    case 'EVIDENCE_CONTENT_INTEGRITY_FAILED': return 'investigations.error.evidenceContentIntegrityFailed';
    case 'SOURCE_UNAVAILABLE': return 'investigations.error.sourceUnavailable';
    case 'SOURCE_PREDICATE_UNKNOWN': return 'investigations.error.sourcePredicateUnknown';
    case 'TOOL_TIMEOUT': return 'investigations.error.toolTimeout';
    case 'TOOL_NOT_AVAILABLE': return 'investigations.error.toolNotAvailable';
    case 'TOOL_ARGUMENT_INVALID': return 'investigations.error.toolArgumentInvalid';
    case 'TOOL_SCOPE_UNAVAILABLE': return 'investigations.error.toolScopeUnavailable';
    case 'SCOPE_IDENTITY_UNAVAILABLE': return 'investigations.error.scopeIdentityUnavailable';
    case 'TOOL_READ_FAILED': return 'investigations.error.toolReadFailed';
    case null: return 'investigations.error.none';
    default: return 'investigations.error.unknown';
  }
}

/**
 * The authorization gate a tool invocation was decided by, as a message key (G12 H, P2).
 *
 * The kernel records this for refusals as well as for successes, so the panel can say which
 * layer decided a call instead of only that it failed. The values are a closed vocabulary
 * (migration 0023 refuses anything else), and each one is a fact rather than a label: the
 * layers that stop a call before any rule runs are named as such, because claiming a rule
 * refused a call that never reached one would be the invented predicate this column must
 * not carry.
 */
export function gateKey(gate: string | null): MessageKey {
  switch (gate) {
    case 'INCIDENT_READ_PREDICATE': return 'investigations.gate.incidentReadPredicate';
    case 'EVIDENCE_CONTENT_FIXITY_CHECK': return 'investigations.gate.evidenceContentFixity';
    case 'RUN_INCIDENT_SCOPE_PREDICATE': return 'investigations.gate.runIncidentScope';
    case 'PRE_PREDICATE_TOOL_ALLOWLIST': return 'investigations.gate.preToolAllowlist';
    case 'PRE_PREDICATE_ARGUMENT': return 'investigations.gate.preArgument';
    case 'PRE_PREDICATE_SCOPE_IDENTITY': return 'investigations.gate.preScopeIdentity';
    case 'DEPLOYMENT_SOURCE_CONFIGURATION': return 'investigations.gate.sourceConfiguration';
    case 'UNREACHED_TOOL_INTERRUPTED': return 'investigations.gate.toolInterrupted';
    default: return 'investigations.gate.unknown';
  }
}

export function stanceKey(stance: string): MessageKey {
  switch (stance) {
    case 'SUPPORTED': return 'investigations.stance.SUPPORTED';
    case 'CONTRADICTED': return 'investigations.stance.CONTRADICTED';
    case 'UNCERTAIN': return 'investigations.stance.UNCERTAIN';
    case 'CONFLICTED': return 'investigations.stance.CONFLICTED';
    default: return 'investigations.stance.UNCERTAIN';
  }
}

/** The tone a stance paints with, so a conflict never looks like an agreement. */
export function stanceTone(stance: string): 'neutral' | 'positive' | 'warning' | 'negative' {
  switch (stance) {
    case 'SUPPORTED': return 'positive';
    case 'CONTRADICTED': return 'negative';
    case 'CONFLICTED': return 'warning';
    default: return 'neutral';
  }
}

export function confidenceKey(confidence: string): MessageKey {
  switch (confidence) {
    case 'HIGH': return 'investigations.confidence.HIGH';
    case 'MEDIUM': return 'investigations.confidence.MEDIUM';
    case 'LOW': return 'investigations.confidence.LOW';
    default: return 'investigations.confidence.LOW';
  }
}

export function outcomeTone(outcome: string): 'neutral' | 'positive' | 'warning' | 'negative' {
  switch (outcome) {
    case 'OK': return 'positive';
    case 'REFUSED': return 'warning';
    case 'TIMEOUT': return 'warning';
    case 'BUDGET_EXHAUSTED': return 'warning';
    default: return 'negative';
  }
}

export function statusTone(status: string): 'neutral' | 'positive' | 'warning' | 'negative' {
  switch (status) {
    case 'SUCCEEDED': return 'positive';
    case 'PARTIAL': return 'warning';
    case 'BUDGET_EXHAUSTED': return 'warning';
    case 'CANCELLED': return 'warning';
    case 'EXPIRED': return 'warning';
    case 'FAILED': return 'negative';
    default: return 'neutral';
  }
}

/**
 * True exactly when the deterministic test adapter answered.
 *
 * Both fields are checked and they must agree: `adapter` is what the run document says and
 * `synthetic` is the boolean form of the same fact, so a disagreement is rendered as
 * "unknown" rather than quietly picking one. The UI never infers this from a label.
 */
export function isSynthetic(run: Pick<InvestigationRun, 'adapter' | 'synthetic'>): boolean {
  return run.adapter === 'TEST_FIXTURE' && run.synthetic === true;
}

export function adapterBadgeKey(adapter: string): MessageKey {
  switch (adapter) {
    case 'TEST_FIXTURE': return 'investigations.adapter.fixture';
    case 'HTTP_OPENAI_COMPATIBLE': return 'investigations.adapter.model';
    default: return 'investigations.adapter.unknown';
  }
}

/** A run may be reviewed once it has finished and has no review yet. */
export function canReview(run: InvestigationRun): boolean {
  return isTerminal(run.status) && run.review === null;
}

/** A run may be cancelled while it is still running and nothing was requested yet. */
export function canCancel(run: InvestigationRun): boolean {
  return run.status === 'RUNNING' && run.cancelRequestedAt === null;
}

/**
 * The one sentence the panel exists to make unmissable.
 *
 * It is a single key rather than an inline string so the guarantee can be audited: the panel
 * cannot say anything different, and the tests assert this key is what it renders.
 */
export const VERDICT_SAFETY_KEY: MessageKey = 'investigations.verdictUntouched';

/** Every citation of a hypothesis, in one list, for the "evidence used" section. */
export function citationsOf(hypotheses: InvestigationHypothesis[]): InvestigationCitation[] {
  const seen = new Set<string>();
  const out: InvestigationCitation[] = [];
  for (const hypothesis of hypotheses) {
    for (const citation of [...hypothesis.supportingEvidence, ...hypothesis.contradictingEvidence]) {
      const key = citation.evidenceId + ':' + citation.role;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(citation);
    }
  }
  return out;
}

/** How many of the cited rows the Kernel stored bytes for, so the count can be trusted. */
export function storedCitationCount(hypotheses: InvestigationHypothesis[]): number {
  return citationsOf(hypotheses).filter((citation) => citation.contentStatus === 'STORED').length;
}

export function listInvestigations(incidentId: string): Promise<InvestigationRun[]> {
  return api.get<InvestigationRun[]>(
    '/api/v1/incidents/' + encodeURIComponent(incidentId) + '/investigations',
  );
}

export function listInvestigationProviders(): Promise<InvestigationProviderList> {
  return api.get<InvestigationProviderList>('/api/v1/investigation-providers');
}

export function getInvestigation(incidentId: string, runId: string): Promise<InvestigationRun> {
  return api.get<InvestigationRun>(
    '/api/v1/incidents/' +
      encodeURIComponent(incidentId) +
      '/investigations/' +
      encodeURIComponent(runId),
  );
}

export function startInvestigation(
  incidentId: string,
  input: StartInvestigationInput = {},
): Promise<InvestigationRun> {
  const body: Record<string, unknown> = { idempotencyKey: input.idempotencyKey };
  const optional = [
    'providerId',
    'scenario',
    'maxSteps',
    'maxToolCalls',
    'maxQueries',
    'toolTimeoutMs',
    'maxRetries',
    'tokenBudget',
    'deadlineSeconds',
  ] as const;
  for (const field of optional) {
    if (input[field] !== undefined) body[field] = input[field];
  }
  return api.post<InvestigationRun>(
    '/api/v1/incidents/' + encodeURIComponent(incidentId) + '/investigations',
    body,
    input.idempotencyKey,
  );
}

export function cancelInvestigation(incidentId: string, runId: string): Promise<InvestigationRun> {
  return api.post<InvestigationRun>(
    '/api/v1/incidents/' +
      encodeURIComponent(incidentId) +
      '/investigations/' +
      encodeURIComponent(runId) +
      '/cancel',
    {},
  );
}

/**
 * Review an investigation.
 *
 * The signature accepts only the two decisions this system has for a review. There is no
 * overload, no free string and no CONFIRMED: a caller that wants to conclude the incident has
 * to go to the verdict endpoint, which is a different act by a different person at a different
 * time.
 */
export function reviewInvestigation(
  incidentId: string,
  runId: string,
  decision: ReviewDecision,
  note: string,
): Promise<InvestigationRun> {
  return api.post<InvestigationRun>(
    '/api/v1/incidents/' +
      encodeURIComponent(incidentId) +
      '/investigations/' +
      encodeURIComponent(runId) +
      '/review',
    { decision, note },
  );
}
