import { createMemo, createSignal, type JSXValue } from '@zeus-js/zeus';
import type { EvidenceText } from '@opsweave/platform-client/core/transport';
import type { IncidentEvidence } from '../../../../src/types.ops';
import {
  EVIDENCE_TRUST_CODES, contentFailurePhase, contentPanelMode, contentPhaseKeys, digestVerdict, digestVerdictKey,
  evidenceAssurance, evidenceContentStatusKey, evidenceExportFileName, evidenceKindKey, evidenceTrustKey,
  evidenceTrustTone, isKernelVerified, isKnownEvidenceTrust, kernelVerifiedCount, partitionEvidence, sha256Hex, trustMismatch,
  verificationMethodKey, type ContentReadPhase, type DigestVerdict, type EvidencePanelState,
} from '../../../../src/incident-model';
import { incidentPath, segment, transport, type IncidentHost } from '../../resources/incidents';
import type { ReadFailure } from '../../resources/read-port';
import { t } from '../../i18n';
import { Button } from '../../ui/button';
import { EvidenceForm, type Actions } from './actions';
import { Copy, Failure, button, date, number, stack, table } from './controls';
import { Collect } from './collect';

function Trust(props: { code?: string | null }): JSXValue {
  return <span class="ow-trust ow-trust-chip" data-trust={props.code} data-trust-tone={evidenceTrustTone(props.code)}
    data-trust-known={isKnownEvidenceTrust(props.code) ? 'true' : 'false'}>{t(evidenceTrustKey(props.code))}</span>;
}

function TrustSummary(props: { rows: IncidentEvidence[] }): JSXValue {
  const summary = createMemo(() => evidenceAssurance(props.rows));
  const breakdown = () => EVIDENCE_TRUST_CODES.filter(code => summary().byCode[code] > 0)
    .map(code => t(evidenceTrustKey(code)) + ' ' + number(summary().byCode[code])).join(' · ');
  return (
    <div class="ow-trust-summary" data-testid="incident-evidence-assurance" data-weakest={summary().weakest ?? ''}>
      <strong>{t('incidents.trust.weakestLabel')} <Trust code={summary().weakest} /></strong>
      <p>{t('incidents.trust.setSummary', { total: number(summary().total), breakdown: breakdown() })}</p>
      {summary().hasUnknown ? <p data-testid="incident-evidence-unknown-trust">{t('incidents.trust.unknownPresent')}</p> : null}
      <p data-testid="incident-trust-baseline">{t('incidents.trust.columnNote')}</p>
      <details data-testid="incident-trust-legend">
        <summary>{t('table.trust')}</summary>
        {EVIDENCE_TRUST_CODES.map(code => <p><Trust code={code} /> {t(code === 'SOURCE_ATTESTED'
          ? 'incidents.trust.sourceAttestedDetail' : code === 'OPERATOR_ASSERTED' ? 'incidents.trust.operatorAssertedDetail' : 'incidents.trust.unverifiedDetail')}</p>)}
      </details>
    </div>
  );
}

interface EvidenceProps {
  actions: Actions;
  state: EvidencePanelState;
  rows: IncidentEvidence[];
  failed?: ReadFailure;
  open(id: string): void;
}

export function Evidence(props: EvidenceProps): JSXValue {
  const a = props.actions;
  const canAdd = createMemo(() => a.capabilities().canAddEvidence);
  const [collect, setCollect] = createSignal(false);
  const considered = createMemo(() => partitionEvidence(props.rows, a.row().humanVerdict).considered);
  return (
    <section class={stack + ' ow-incident-evidence'} data-testid="incident-evidence" data-region="evidence" data-evidence-state={props.state}>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2>{t('incidents.workspace.evidence')}</h2>
        {canAdd() ? <Button variant="secondary" testId="incident-collect-open" disabled={a.locked()}
          label={t('incidents.collect.open')} onPress={() => setCollect(true)} /> : null}
      </div>
      <p class="text-sm">{t('incidents.detail.evidence.description')}</p>
      <Failure id="incident-evidence-error" error={props.failed} />
      {props.state === 'loading' ? <p data-testid="incident-evidence-loading">{t('aria.loading')}</p>
        : props.state === 'forbidden' ? <p data-testid="incident-evidence-forbidden">{t('incidents.detail.evidence.forbidden.description')}</p>
        : props.state === 'unavailable' ? <p data-testid="incident-evidence-unavailable">{t('incidents.detail.evidence.unavailable.description')}</p>
        : props.state === 'missing' ? <p data-testid="incident-evidence-empty">{t('incidents.detail.evidence.empty.description')}</p>
        : (
          <div class="grid min-w-0 gap-3">
            <p data-testid="incident-evidence-trusted" data-kernel-verified-count={kernelVerifiedCount(props.rows)}>
              {t('incidents.evidence.trustedSummary', { verified: number(kernelVerifiedCount(props.rows)), total: number(props.rows.length) })}
            </p>
            {considered().length ? <TrustSummary rows={considered()} /> : null}
            <table class={table} data-testid="incident-evidence-table">
              <thead><tr><th>{t('table.kind')}</th><th>{t('table.trust')}</th><th>{t('table.source')}</th><th>{t('table.contentRef')}</th></tr></thead>
              <tbody>{props.rows.map(row => (
                <tr data-evidence-row={row.id} data-trust={row.verifiedTrust} data-after-verdict={row.afterVerdict ? 'true' : 'false'}>
                  <td data-evidence-kind={row.kind}>
                    <strong>{t(evidenceKindKey(row.kind))}</strong>
                    <div>{date(row.collectedAt)}</div>
                    <span data-testid="evidence-content-status" data-content-status={row.contentStatus}>{t(evidenceContentStatusKey(row.contentStatus))}</span>
                    {row.afterVerdict ? <p data-testid="evidence-after-verdict">{t('incidents.evidence.afterVerdict')}</p> : null}
                    <div class="md:hidden" data-testid="evidence-content-ref-card">{row.contentRef}</div>
                  </td>
                  <td>
                    <div data-verified-trust={row.verifiedTrust} data-claimed-trust={row.claimedTrust} data-trust-mismatch={trustMismatch(row) ? 'true' : 'false'}>
                      <Trust code={row.verifiedTrust} />
                    </div>
                    <div data-testid="evidence-claimed" data-claimed-trust={row.claimedTrust}>{t('incidents.evidence.claimed', { value: t(evidenceTrustKey(row.claimedTrust)) })}</div>
                    <div data-testid="evidence-method" data-verification-method={row.verificationMethod} data-verifier={row.verifierIdentity ?? ''}>
                      {t('incidents.trust.method', { method: t(verificationMethodKey(row.verificationMethod)) })}
                      {row.verifierIdentity ? t('incidents.evidence.verifiedBy', { adapter: row.verifierIdentity }) : null}
                    </div>
                    {isKernelVerified(row) ? <span data-testid="evidence-kernel-verified" data-kernel-verified="true">{t('incidents.evidence.kernelVerified')}</span>
                      : <span data-testid="evidence-not-kernel-verified" data-kernel-verified="false">{t('incidents.evidence.notKernelVerified')}</span>}
                    {trustMismatch(row) ? <p data-testid="incident-evidence-trust-gap" data-claimed={row.claimedTrust} data-verified={row.verifiedTrust}>
                      {t('incidents.trust.gap', { claimed: t(evidenceTrustKey(row.claimedTrust)), verified: t(evidenceTrustKey(row.verifiedTrust)) })}
                      {row.verificationNote ? ' ' + row.verificationNote : null}
                    </p> : null}
                  </td>
                  <td data-evidence-source={row.source}>{row.source}</td>
                  <td>
                    <p class="max-md:hidden" data-testid="evidence-content-ref">{row.contentRef}</p>
                    <Copy value={row.contentRef} disabled={!!props.failed} />
                    <button type="button" class={button} data-testid="evidence-open" data-evidence-id={row.id} disabled={!!props.failed}
                      onClick={() => props.open(row.id)}>{t('incidents.content.action.open')}</button>
                  </td>
                </tr>
              ))}</tbody>
            </table>
            <p class="text-sm" data-testid="incident-evidence-ref-note">{t('incidents.detail.evidence.refNote')}</p>
          </div>
        )}
      {a.row().status === 'CLOSED' ? <p data-testid="incident-evidence-sealed">{t('incidents.error.closed')}</p>
        : canAdd() ? <EvidenceForm actions={a} />
        : <p data-testid="incident-evidence-readonly">{t('incidents.permission.writeBlocked')}</p>}
      {collect() && canAdd() ? <Collect actions={a} close={() => setCollect(false)} /> : null}
    </section>
  );
}

interface Content extends EvidenceText { verdict: DigestVerdict }

export function Viewer(props: { host: IncidentHost; id: string; row: IncidentEvidence; close(): void }): JSXValue {
  const row = props.row;
  const mode = contentPanelMode(row.contentStatus);
  const url = mode === 'stored' ? incidentPath(props.id) + '/evidence/' + segment(row.id) + '/content' : null;
  const read = props.host.read<Content>('incident.content', () => url, result => typeof result.text === 'string', async (path, signal) => {
    const result = await transport.text(path, signal);
    if (new TextEncoder().encode(result.text).byteLength > 65536) return { kind: 'invalid' };
    const digest = await sha256Hex(result.text);
    signal.throwIfAborted();
    return { kind: 'value', value: { ...result, verdict: digestVerdict(digest, result.digest) } };
  });
  const phase = (): ContentReadPhase => mode === 'legacy' ? 'unavailable' : contentFailurePhase(read.error())
    ?? (read.busy() ? 'loading' : read.data() ? 'ready' : 'failed');
  // A failed refresh of private bytes must never leave a downloadable cached body.
  const body = () => phase() === 'ready' ? read.data() : undefined;
  const contentType = () => {
    const value = body()?.contentType ?? row.contentType;
    return value === 'application/json' || value === 'text/plain' ? value : null;
  };
  const expires = row.contentRetentionExpiresAt && Number.isFinite(Date.parse(row.contentRetentionExpiresAt))
    ? new Date(row.contentRetentionExpiresAt).toISOString() : null;
  const code = () => { const failure = read.error(); return failure?.kind === 'http' ? failure : undefined; };
  const download = () => {
    const value = body();
    if (!props.host.current() || !value || value.verdict === 'mismatch') return;
    const type = contentType() ?? 'text/plain';
    const uri = URL.createObjectURL(new Blob([value.text], { type: type + ';charset=utf-8' }));
    try {
      const anchor = document.createElement('a');
      anchor.href = uri;
      anchor.download = evidenceExportFileName({ id: row.id, contentType: type });
      anchor.rel = 'noopener';
      anchor.click();
    } finally { URL.revokeObjectURL(uri); }
  };
  return (
    <section class={stack} data-testid="evidence-content-panel" data-content-state={phase()} data-content-mode={mode}
      data-evidence-id={row.id} data-content-type={contentType() ?? ''} data-digest-verdict={body()?.verdict ?? ''}>
      <h2>{t('incidents.content.title')}</h2>
      <span data-testid="evidence-content-status" data-content-status={row.contentStatus}>{t(evidenceContentStatusKey(row.contentStatus))}</span>
      <div class="flex flex-wrap gap-2">
        <Button testId="evidence-content-refresh" label={t('action.refresh')} disabled={!url || read.busy()} variant="secondary" onPress={read.refresh} />
        <Button testId="evidence-content-close" label={t('incidents.content.action.close')} variant="ghost" onPress={props.close} />
      </div>
      <p data-testid="evidence-content-source">{t('table.source')} · {row.source}</p>
      <p data-testid="evidence-content-collected-at">{t('incidents.content.collectedAt')} · {date(row.collectedAt)}</p>
      <p data-testid="evidence-content-captured-at">{t('incidents.content.capturedAt')} · {date(row.contentCapturedAt)}</p>
      <p data-testid="evidence-content-type">{t('incidents.content.type')} · {contentType() ?? t('common.none')}</p>
      <p data-testid="evidence-content-retention">{t('incidents.content.retentionExpiresAt')} · {expires
        ? <time datetime={expires}>{date(expires)}</time> : t('common.none')}</p>
      <p data-testid="evidence-content-bytes">{t('incidents.content.bytes')} · {(body()?.bytes ?? row.contentBytes) == null ? t('state.unknown') : number((body()?.bytes ?? row.contentBytes)!)}</p>
      <p data-testid="evidence-content-digest" data-server-digest={body()?.digest ?? row.contentSha256 ?? ''}>
        {t('incidents.content.digest.label')} <code>{body()?.digest ?? row.contentSha256 ?? t('state.unknown')}</code>
      </p>
      {phase() === 'loading' ? <p data-testid="evidence-content-loading">{t('incidents.content.phase.loading')}</p>
        : body() ? <div class="grid min-w-0 gap-2">
          <strong data-testid="evidence-digest-verdict" data-digest-verdict={body()!.verdict}>{t(digestVerdictKey(body()!.verdict))}</strong>
          <p data-testid="evidence-content-untrusted">{t('incidents.content.untrustedNote')}</p>
          <pre data-testid="evidence-content-text" class="evidence-content whitespace-pre-wrap [overflow-wrap:anywhere]">{body()!.text}</pre>
          <Copy id="evidence-content-copy" value={body()!.text} disabled={body()!.verdict === 'mismatch'} />
          <Button testId="evidence-content-export" label={t('incidents.content.action.export')} disabled={body()!.verdict === 'mismatch'} onPress={download} />
        </div> : <div role="status" data-testid="evidence-content-notice" data-content-state={phase()}>
          <h3>{t(contentPhaseKeys(phase())?.title ?? 'incidents.content.phase.failed.title')}</h3>
          <p>{t(contentPhaseKeys(phase())?.description ?? 'incidents.content.phase.failed.description')}</p>
          {code() ? <span><code data-testid="evidence-content-code">{code()!.code}</code>
            <span data-testid="evidence-content-status-code">{number(code()!.status)}</span></span> : null}
        </div>}
    </section>
  );
}
