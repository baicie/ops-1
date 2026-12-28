import { createEffect, type JSXValue } from '@zeus-js/zeus';
import { locale, t } from '../../i18n';
import { Button } from '../../ui/button';
import { age, utcTime } from '../../ui/format';
import { CitationList, createCitations, type Citations } from './citations';
import {
  adapterBadgeKey,
  assessmentStateKey,
  assessmentTone,
  canCancel,
  canReview,
  confidenceKey,
  executionTrace,
  executionTraceKey,
  gapCodeKey,
  gapReasonKey,
  gapStatusKey,
  gapTone,
  gateKey,
  invocationErrorKey,
  isSynthetic,
  outcomeKey,
  outcomeTone,
  stanceKey,
  stanceTone,
  statusKey,
  statusTone,
  stopReasonKey,
  toolKey,
  verificationResultKey,
  verificationTone,
  type InvestigationHypothesis,
  type InvestigationInvocation,
  type InvestigationRun,
  type ReviewDecision,
} from '../../../../src/investigation-model';

function variantFor(tone: 'neutral' | 'positive' | 'warning' | 'negative'): string {
  switch (tone) {
    case 'positive': return 'success';
    case 'warning': return 'warning';
    case 'negative': return 'destructive';
    default: return 'secondary';
  }
}

function costKey(basis: string) {
  switch (basis) {
    case 'TEST_FIXTURE_NO_COST': return 'investigations.cost.testFixtureNoCost' as const;
    case 'CONFIGURED_PRICE': return 'investigations.cost.configuredPrice' as const;
    case 'PROVIDER_REPORTED': return 'investigations.cost.providerReported' as const;
    default: return 'investigations.cost.noCost' as const;
  }
}

const duration = (value: number) => new Intl.NumberFormat(locale(), { style: 'unit', unit: 'millisecond' }).format(value);
const n = (value: number) => new Intl.NumberFormat(locale()).format(value);

export function RunReport(props: {
  run: InvestigationRun;
  writable: boolean;
  stale: boolean;
  busy: 'start' | 'cancel' | 'review' | null;
  note: string;
  updateNote: (value: string) => void;
  cancel: () => void;
  review: (decision: ReviewDecision) => void;
}): JSXValue {
  const current = props.run;
  const citations = createCitations(current);
  const trace = executionTrace(current);
  createEffect(() => { if (props.stale) citations.close(); });
  return (
    <div class="pad" data-testid="investigation-run" data-run-status={current.status} data-adapter={current.adapter} data-stale={props.stale ? 'true' : 'false'}>
      <div class="investigation-run-head">
        <div class="inline-actions" data-testid="investigation-adapter">
          <span class="investigation-badge" data-tone={variantFor(isSynthetic(current) ? 'warning' : 'neutral')} data-testid="investigation-adapter-badge">
            {t(adapterBadgeKey(current.adapter))}
          </span>
          <span class="investigation-badge" data-tone={variantFor(statusTone(current.status))} data-testid="investigation-status">{t(statusKey(current.status))}</span>
          {current.stale ? <span class="investigation-badge" data-tone="warning" data-testid="investigation-stale">{t('investigations.stale')}</span> : null}
          <span class="muted small" data-testid="investigation-stop-reason">{t(stopReasonKey(current.stopReason))}</span>
        </div>
        {props.writable && canCancel(current) ? (
          <Button variant="secondary" testId="investigation-cancel" disabled={props.busy !== null} onPress={props.cancel}
            label={props.busy === 'cancel' ? t('investigations.action.cancelling') : t('investigations.action.cancel')} />
        ) : null}
      </div>
      {isSynthetic(current) ? (
        <p class="notice-bar" role="note" data-testid="investigation-fixture-notice">{t('investigations.adapter.fixtureNotice')}</p>
      ) : null}
      <dl class="investigation-meta" data-testid="investigation-meta">
        <div><dt>{t('investigations.metric.steps')}</dt><dd class="mono">{n(current.usage.steps)} / {n(current.budget.maxSteps)}</dd></div>
        <div><dt>{t('investigations.metric.calls')}</dt><dd class="mono">{n(current.usage.toolCalls)} / {n(current.budget.maxToolCalls)}</dd></div>
        <div><dt>{t('investigations.metric.queries')}</dt><dd class="mono">{n(current.usage.queries)} / {n(current.budget.maxQueries)}</dd></div>
        {current.usage.transcriptEvidenceOmitted > 0 ? (
          <div><dt>{t('investigations.metric.omittedEvidence')}</dt><dd class="mono" data-testid="investigation-omitted-evidence">{n(current.usage.transcriptEvidenceOmitted)}</dd></div>
        ) : null}
        <div><dt>{t('investigations.metric.tokens')}</dt><dd class="mono">{current.usage.tokenAccounting === 'UNKNOWN'
          ? t('investigations.metric.tokensUnknown', { budget: current.budget.tokenBudget })
          : `${n(current.usage.totalTokens)} / ${n(current.budget.tokenBudget)}`}</dd></div>
        <div><dt>{t('investigations.metric.cost')}</dt><dd>{t(current.usage.tokenAccounting === 'UNKNOWN'
          ? 'investigations.cost.usageUnknown' : costKey(current.usage.costBasis))}</dd></div>
        <div><dt>{t('investigations.field.deadline')}</dt><dd><span title={current.deadlineAt}>{age(current.deadlineAt)}</span></dd></div>
        <div><dt>{t('investigations.field.retries')}</dt><dd class="mono">{n(current.usage.retries)} / {n(current.budget.maxRetries)}</dd></div>
        <div><dt>{t('investigations.field.toolTimeout')}</dt><dd class="mono">{n(current.budget.toolTimeoutMs)}</dd></div>
        <div><dt>{t('investigations.field.provider')}</dt><dd class="mono">{current.adapterProviderId}</dd></div>
        <div><dt>{t('investigations.field.modelAlias')}</dt><dd class="mono" data-testid="investigation-model-alias">{current.adapterModelId ?? t('investigations.value.notRecorded')}</dd></div>
        <div><dt>{t('investigations.field.actualModel')}</dt><dd class="mono" data-testid="investigation-actual-model">{current.actualModelId ?? t('investigations.value.notReported')}</dd></div>
      </dl>

      <h3>{t('investigations.trace.title')}</h3>
      <p class="muted small" data-testid="investigation-trace-note">{t('investigations.trace.note')}</p>
      {trace.length === 0 ? (
        <p class="muted small" data-testid="investigation-trace-empty">{t('investigations.trace.empty')}</p>
      ) : (
        <ol class="record-list investigation-trace" data-testid="investigation-trace-list">
          {trace.map((row) => (
            <li
              data-trace-kind={row.kind}
              data-trace-status={row.status}
              data-testid="investigation-trace-row"
            >
              <div class="record-line">
                <strong>{t(executionTraceKey(row.kind))}</strong>
                <span class="muted small">{utcTime(row.at)}</span>
                <span class="mono small">{row.refId.slice(0, 8)}</span>
                <span class="investigation-badge"
                  data-tone={variantFor(
                    row.kind === 'GAP_DECLARED' || row.kind === 'GAP_UPDATED'
                      ? gapTone(row.status)
                      : row.kind === 'HYPOTHESIS_DECLARED' || row.kind === 'HYPOTHESIS_REVISED'
                        ? stanceTone(row.status)
                        : row.kind === 'TOOL_INVOCATION'
                          ? outcomeTone(row.status as InvestigationInvocation['outcome'])
                          : verificationTone(row.status),
                  )}
                  data-trace-status-label={row.status}
                >
                  {t(
                    row.kind === 'GAP_DECLARED' || row.kind === 'GAP_UPDATED'
                      ? gapStatusKey(row.status)
                      : row.kind === 'HYPOTHESIS_DECLARED' || row.kind === 'HYPOTHESIS_REVISED'
                        ? stanceKey(row.status)
                        : row.kind === 'TOOL_INVOCATION'
                          ? outcomeKey(row.status)
                          : verificationResultKey(row.status),
                  )}
                </span>
                {row.revision !== null ? (
                  <span class="muted small">
                    {t('investigations.trace.revision', { revision: row.revision })}
                  </span>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
      )}

      <h3>{t('investigations.hypotheses.title')}</h3>
      {current.hypotheses.length === 0 ? (
        <p class="muted small" data-testid="investigation-hypotheses-empty">{t('investigations.hypotheses.empty')}</p>
      ) : (
        <ul class="record-list" data-testid="investigation-hypotheses">
          {current.hypotheses.map((hypothesis) => (
            <Hypothesis hypothesis={hypothesis} citations={citations} />
          ))}
        </ul>
      )}

      <h3>{t('investigations.tools.title')}</h3>
      {current.toolInvocations.length === 0 ? (
        <p class="muted small" data-testid="investigation-tools-empty">{t('investigations.tools.empty')}</p>
      ) : (
        <ul class="record-list" data-testid="investigation-tools">
          {current.toolInvocations.map((invocation) => (
            <li data-tool={invocation.tool} data-outcome={invocation.outcome}>
              <div class="record-line">
                <span class="investigation-badge" data-tone={variantFor(outcomeTone(invocation.outcome))}>{t(outcomeKey(invocation.outcome))}</span>
                <strong>{t(toolKey(invocation.tool))}</strong>
                <span class="muted small">· {duration(invocation.durationMs)}</span>
                <span class="muted small">· {t('investigations.tools.attempt', { attempt: invocation.attempt })}</span>
                {invocation.authorizationPredicate ? (
                  // G12 H (P2). The column now names the layer that decided the call for
                  // refusals as well as for successes, so this row answers "which layer"
                  // and not only "which code". The label is localized; the raw token stays
                  // in data-gate so no test depends on the copy.
                  <span
                    class="mono small"
                    data-testid="investigation-predicate"
                    data-gate={invocation.authorizationPredicate}
                  >
                    · {t('investigations.gate.decidedBy', { gate: t(gateKey(invocation.authorizationPredicate)) })}
                  </span>
                ) : null}
              </div>
              {invocation.errorCode ? (
                <div class="muted small" data-testid="investigation-tool-error">
                  {t(invocationErrorKey(invocation.errorCode))}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <h3>{t('investigations.gaps.title')}</h3>
      {current.evidenceGaps.length === 0 ? (
        <p class="muted small" data-testid="investigation-gaps-empty">{t('investigations.gaps.empty')}</p>
      ) : (
        <ul class="record-list" data-testid="investigation-gaps-list">
          {current.evidenceGaps.map((gap) => (
            <li
              data-gap-status={gap.status}
              data-testid="investigation-gap"
            >
              <div class="record-line">
                <span class="investigation-badge" data-tone={variantFor(gapTone(gap.status))} data-testid="investigation-gap-status">
                  {t(gapStatusKey(gap.status))}
                </span>
                <strong class="mono">{gap.requiredSignal}</strong>
                <span class="muted small" data-testid="investigation-gap-reason" data-reason-code={gap.reasonCode}>
                  · {t(gapReasonKey(gap.reasonCode))}
                </span>
                <span class="muted small">· {t('investigations.gaps.priority', { priority: gap.priority })}</span>
              </div>
              {gap.resolvedByEvidenceIds.length > 0 ? (
                <p class="muted small" data-testid="investigation-gap-resolved">
                  {t('investigations.gaps.resolvedBy', { count: gap.resolvedByEvidenceIds.length })}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <h3>{t('investigations.assessment.title')}</h3>
      {current.assessments.length === 0 ? (
        <p class="muted small" data-testid="investigation-assessments-empty">{t('investigations.assessment.empty')}</p>
      ) : (
        <ul class="record-list" data-testid="investigation-assessments">
          {current.assessments.map((assessment) => (
              <li data-state={assessment.state} data-testid="investigation-assessment">
                <div class="record-line">
                  <span class="investigation-badge" data-tone={variantFor(assessmentTone(assessment.state))} data-testid="investigation-assessment-state">
                    {t(assessmentStateKey(assessment.state))}
                  </span>
                  <strong>{current.hypotheses.find(item => item.hypothesisId === assessment.hypothesisId)?.statement ?? assessment.hypothesisId}</strong>
                </div>
                {assessment.limitations ? (
                  <p class="investigation-caveat" data-testid="investigation-assessment-limitation">{assessment.limitations}</p>
                ) : null}
                <p class="muted small" data-testid="investigation-assessment-basis">
                  {t('investigations.assessment.rankingBasis', { basis: current.rankingBasis })}
                </p>
              </li>
          ))}
        </ul>
      )}

      <h3>{t('investigations.verifications.title')}</h3>
      {current.verifications.length === 0 ? (
        <p class="muted small" data-testid="investigation-verifications-empty">{t('investigations.verifications.empty')}</p>
      ) : (
        <ul class="record-list" data-testid="investigation-verifications-list">
          {current.verifications.map((verification) => (
            <li
              data-result={verification.result}
              data-testid="investigation-verification"
            >
              <div class="record-line">
                <span class="investigation-badge" data-tone={variantFor(verificationTone(verification.result))} data-testid="investigation-verification-result">
                  {t(verificationResultKey(verification.result))}
                </span>
                <strong>{verification.question}</strong>
              </div>
              <p class="muted small">{t('investigations.verifications.expected', { observation: verification.expectedObservation })}</p>
              {verification.actualObservation ? (
                <p class="muted small" data-testid="investigation-verification-actual">
                  {t('investigations.verifications.actual', { observation: verification.actualObservation })}
                </p>
              ) : null}
              <p class="muted small" data-testid="investigation-verification-evidence">
                {t('investigations.verifications.cited', { count: verification.actualEvidenceRefs.length })}
              </p>
              {verification.limitations ? (
                <p class="investigation-caveat">{verification.limitations}</p>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <h3>{t('investigations.review.title')}</h3>
      {current.review ? (
        <div data-testid="investigation-review" data-decision={current.review.decision}>
          <span class="investigation-badge" data-tone={current.review.decision === 'ACCEPTED' ? 'success' : 'destructive'}>
            {t(current.review.decision === 'ACCEPTED' ? 'investigations.review.ACCEPTED' : 'investigations.review.REJECTED')}
          </span>
          <span class="muted small"> · {age(current.review.reviewedAt)}</span>
          <p class="muted small">{current.review.note}</p>
        </div>

      ) : props.writable && canReview(current) ? (
        <div data-testid="investigation-review-form">
          <p class="muted small">{t('investigations.review.prompt')}</p>
          <textarea class="input" data-testid="investigation-review-note" value={props.note}
            maxlength={2000} minlength={10} disabled={props.busy !== null}
            onInput={(event: Event) => props.updateNote((event.currentTarget as HTMLTextAreaElement).value)}
            aria-label={t('investigations.review.noteAria')} />
          <div class="inline-actions">
            <Button testId="investigation-review-accept" disabled={props.busy !== null} onPress={() => props.review('ACCEPTED')}
              label={t('investigations.review.accept')} />
            <Button variant="secondary" testId="investigation-review-reject" disabled={props.busy !== null}
              onPress={() => props.review('REJECTED')} label={t('investigations.review.reject')} />
          </div>
        </div>
      ) : (
        <p class="muted small" data-testid="investigation-review-waiting">
          {t(current.status === 'RUNNING' ? 'investigations.review.notFinished' : 'investigations.review.readOnly')}
        </p>
      )}
    </div>
  );
}

function Hypothesis({ hypothesis, citations }: { hypothesis: InvestigationHypothesis; citations: Citations }): JSXValue {
  return (
    <li data-stance={hypothesis.stance} data-hypothesis-id={hypothesis.hypothesisId}>
      <div class="record-line">
        <span class="investigation-badge" data-tone="outline" data-testid="investigation-hypothesis-kind" data-hypothesis-kind="AI_HYPOTHESIS">
          {t('investigations.hypotheses.kind')}
        </span>
        <span class="investigation-badge" data-tone={variantFor(stanceTone(hypothesis.stance))} data-testid="investigation-stance">
          {t(stanceKey(hypothesis.stance))}
        </span>
        <span class="muted small" data-testid="investigation-confidence">
          {t(confidenceKey(hypothesis.confidence))}
        </span>
      </div>
      <p class="investigation-statement" data-testid="investigation-statement">{hypothesis.statement}</p>
      {hypothesis.revision > 1 ? (
        <p class="inline-actions" data-testid="investigation-revision">
          <span class="investigation-badge" data-tone="outline">{t('investigations.hypotheses.revision', { revision: hypothesis.revision })}</span>
          {hypothesis.revisionNote ? (
            <span class="muted small">
              {t('investigations.hypotheses.revisionNote', { note: hypothesis.revisionNote })}
            </span>
          ) : null}
        </p>
      ) : null}
      <p class="muted small" data-testid="investigation-reasoning">{hypothesis.reasoning}</p>
      {hypothesis.uncertainty ? (
        <p class="investigation-caveat" data-testid="investigation-uncertainty">{hypothesis.uncertainty}</p>
      ) : null}
      {hypothesis.gapCodes.length > 0 ? (
        <p class="inline-actions" data-testid="investigation-gaps">
          {hypothesis.gapCodes.map((code) => (
            <span class="investigation-badge" data-tone="warning">{t(gapCodeKey(code))}</span>
          ))}
        </p>
      ) : null}

      <CitationList title={t('investigations.hypotheses.supporting')} group={hypothesis.hypothesisId + '-support'}
        citations={hypothesis.supportingEvidence} controller={citations} />
      <CitationList title={t('investigations.hypotheses.contradicting')} group={hypothesis.hypothesisId + '-against'}
        citations={hypothesis.contradictingEvidence} controller={citations} />
    </li>
  );
}
