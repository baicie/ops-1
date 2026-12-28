import { createSignal, type JSXValue } from '@zeus-js/zeus';
import { useRouter } from '@zeus-js/router';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import type { IncidentEvidence, IncidentOwnerTransfer, IncidentVerdict, IncidentView } from '../../../../src/types.ops';
import { claimPayload, type ReleasedIncident } from '../../../../src/incident-claims';
import {
  CLAIMABLE_TRUST_CODES, EVIDENCE_KIND_CODES, RATIONALE_MIN_CHARS, VERDICT_CHOICES, closeIncidentPayload,
  closureNoteError, evidenceKindKey, evidenceTrustKey, losesAccessAfterHandover, toIsoInstant,
  toLocalInputValue, transferIncidentPayload, transferReasonError, type IncidentCapabilities,
} from '../../../../src/incident-model';
import type { WriteFailure } from '../../resources/incidents';
import { incidentPath, isEvidence, isIncident, needsReadback, type IncidentHost } from '../../resources/incidents';
import { t } from '../../i18n';
import { Button } from '../../ui/button';
import { Failure, Input, Select, number, statusText } from './controls';

export type HandoverReceipt = { toOwner: string; reason: string; at: string };

export interface Actions {
  host: IncidentHost;
  row(): IncidentView;
  capabilities(): IncidentCapabilities;
  locked(): boolean;
  refresh(): void;
  closeKey(note: string): string;
  relinquish(value: HandoverReceipt | true): void;
  success(key: MessageKey): void;
  failure(): { form: string; error: WriteFailure } | null;
  report(issue: { form: string; error: WriteFailure } | null): void;
}
type Props = { actions: Actions };

function command(actions: Actions, form: string) {
  // An authoritative GET may replace the form. Keep the reason on the page
  // until the next deliberate action rather than losing it to that readback.
  const failure = () => actions.failure()?.form === form ? actions.failure()?.error : undefined;
  const [invalid, warn] = createSignal<MessageKey | null>(null);
  const post = async <T,>(verb: string, payload: unknown, allowed: () => boolean,
    accepts: (result: T) => boolean, success: (result: T) => void, key?: string) => {
    if (actions.locked() || !allowed()) return;
    warn(null);
    actions.report(null);
    const result = await actions.host.post<T>(incidentPath(actions.row().id) + '/' + verb, payload, accepts, { key });
    if (!result) return;
    if (result.ok) success(result.value);
    else {
      actions.report({ form, error: result.error });
      if (needsReadback(result.error)) actions.refresh();
    }
  };
  return { failure, invalid, warn, post };
}
function Feedback(props: { form: string; cmd: ReturnType<typeof command> }): JSXValue {
  return (
    <div class="contents">
      {props.cmd.invalid() ? <p role="alert" data-testid={props.form + '-field-error'}>{t(props.cmd.invalid()!)}</p> : null}
      <Failure writing={true} error={props.cmd.failure()} id={props.form === 'incident-evidence' ? 'incident-evidence-write-error' : props.form + '-error'} />
    </div>
  );
}

export function Ownership(props: Props): JSXValue {
  const a = props.actions;
  const router = useRouter();
  const cmd = command(a, 'ownership');
  const claim = () => a.capabilities().canClaim;
  const submit = () => {
    const row = a.row();
    if (claim()) return cmd.post<IncidentView>('claim', claimPayload(row.revision), claim,
      answer => answer?.id === row.id && answer.owner === a.host.user.id, () => a.success('incidents.claim.success'));
    return cmd.post<ReleasedIncident>('release', claimPayload(row.revision), () => a.capabilities().canRelease,
      answer => answer?.incidentId === row.id, () => {
        a.relinquish(true);
        void router.navigate('/incidents', { replace: true });
      });
  };
  return (
    <div class="grid gap-2" data-testid="incident-ownership-action" data-claimable={claim() ? 'true' : 'false'} data-releasable={a.capabilities().canRelease ? 'true' : 'false'}>
      <p data-testid="incident-ownership-hint">{t(claim() ? 'incidents.claim.detailHint' : 'incidents.claim.releaseHint')}</p>
      <Button testId={claim() ? 'incident-claim-detail' : 'incident-release-detail'} label={t(claim() ? 'incidents.claim.action.claim' : 'incidents.claim.action.release')}
        onPress={submit} disabled={a.locked()} variant="secondary" />
      <Failure error={cmd.failure()} id="incident-ownership-error" writing={true} />
    </div>
  );
}

export function EvidenceForm(props: Props): JSXValue {
  const a = props.actions;
  const cmd = command(a, 'evidence');
  const [kind, setKind] = createSignal('LOG_EXCERPT');
  const [source, setSource] = createSignal('operator:' + a.host.user.email);
  const [when, setWhen] = createSignal(toLocalInputValue(new Date()));
  const [ref, setRef] = createSignal('');
  const [content, setContent] = createSignal('');
  const [type, setType] = createSignal('text/plain');
  const [trust, setTrust] = createSignal('OPERATOR_ASSERTED');
  const submit = () => {
    const collectedAt = toIsoInstant(when());
    if (!collectedAt || source().trim().length < 2 || (!content() && ref().trim().length < 2)
      || new TextEncoder().encode(content()).byteLength > 65536) return cmd.warn('incidents.error.invalidRequest');
    const id = a.row().id;
    return cmd.post<IncidentEvidence>('evidence', {
      kind: kind(), source: source().trim(), collectedAt, claimedTrust: trust(),
      ...(content() ? { content: { contentType: type(), body: content() } } : { contentRef: ref().trim() }),
    }, () => a.capabilities().canAddEvidence, answer => isEvidence(answer, id), () => {
      setContent(''); setRef(''); setWhen(toLocalInputValue(new Date()));
      a.success('incidents.evidence.add.success');
    });
  };
  return (
    <div class="grid min-w-0 gap-3" data-testid="incident-evidence-form">
      <h3>{t('incidents.evidence.add.title')}</h3>
      <p class="text-sm">{t('incidents.evidence.add.description')}</p>
      <div class="grid min-w-0 gap-3 sm:grid-cols-2">
        <Select id="incident-evidence-kind" label="table.kind" value={kind()} change={setKind}
          options={EVIDENCE_KIND_CODES.map(value => ({ value, label: t(evidenceKindKey(value)) }))} />
        <Select id="incident-evidence-claim" label="incidents.evidence.add.claimLabel" value={trust()} change={setTrust}
          options={CLAIMABLE_TRUST_CODES.map(value => ({ value, label: t(evidenceTrustKey(value)) }))} />
        <Input id="incident-evidence-source" label="table.source" value={source()} change={setSource} max={200} />
        <Input id="incident-evidence-collected-at" label="table.collectedAt" type="datetime-local" value={when()} change={setWhen} />
      </div>
      <Input id="incident-evidence-content-ref" label="table.contentRef" value={ref()} change={setRef} max={1000} />
      <Select id="incident-evidence-content-type" label="incidents.content.add.typeLabel" value={type()} change={setType}
        options={[{ value: 'text/plain', label: 'text/plain', id: 'incident-evidence-content-type-text' },
          { value: 'application/json', label: 'application/json', id: 'incident-evidence-content-type-json' }]} />
      <Input id="incident-evidence-content" label="incidents.content.add.contentLabel" value={content()} change={setContent} multiline={true} max={65536} />
      <p class="text-sm" data-testid="incident-evidence-claim-notice">{t('incidents.evidence.add.claimedNotice')}</p>
      <Feedback form="incident-evidence" cmd={cmd} />
      <Button label={t('incidents.evidence.add.submit')} testId="incident-evidence-submit" onPress={submit} disabled={a.locked()} />
    </div>
  );
}

export function VerdictForm(props: Props & { hasEvidence: boolean }): JSXValue {
  const a = props.actions;
  const cmd = command(a, 'verdict');
  const [choice, choose] = createSignal('INCONCLUSIVE');
  const [reason, explain] = createSignal('');
  const submit = () => {
    if (reason().trim().length < RATIONALE_MIN_CHARS) return cmd.warn('incidents.verdict.rationaleHint');
    const id = a.row().id;
    return cmd.post<IncidentVerdict>('verdict', { verdict: choice(), rationale: reason().trim() }, () => a.capabilities().canRecordVerdict,
      answer => answer?.incidentId === id, () => a.success('incidents.verdict.success'));
  };
  return (
    <div class="grid gap-3" data-testid="incident-verdict-form" role="group"
      aria-labelledby="incident-verdict-heading" aria-describedby="incident-verdict-warning">
      <p id="incident-verdict-warning" class="text-sm font-medium">{t('incidents.verdict.description')}</p>
      {!props.hasEvidence ? <p data-testid="incident-verdict-pending-evidence">{t('incidents.verdict.pendingEvidence')}</p> : null}
      <Select id="incident-verdict-value" label="table.verdict" value={choice()} change={choose} options={VERDICT_CHOICES.map(value =>
        ({ value, label: statusText(value), id: 'incident-verdict-option-' + value }))} />
      <Input id="incident-verdict-rationale" label="table.rationale" multiline={true} max={4000} value={reason()} change={explain} />
      <Feedback form="incident-verdict" cmd={cmd} />
      <Button testId="incident-verdict-submit" label={t('incidents.verdict.submit')} disabled={a.locked()} onPress={submit} />
    </div>
  );
}

export function CloseForm(props: Props): JSXValue {
  const a = props.actions;
  const cmd = command(a, 'close');
  const [note, edit] = createSignal('');
  const submit = () => {
    const error = closureNoteError(note());
    if (error) return cmd.warn(error);
    const row = a.row();
    const key = a.closeKey(note());
    return cmd.post<IncidentView>('close', closeIncidentPayload(row.revision, note(), key), () => a.capabilities().canClose,
      answer => isIncident(answer) && answer.id === row.id && answer.status === 'CLOSED', () => a.success('incidents.close.success'), key);
  };
  return (
    <div class="grid gap-3" data-testid="incident-close-form" data-expected-revision={a.row().revision}
      role="group" aria-labelledby="incident-close-heading" aria-describedby="incident-close-warning">
      <p id="incident-close-warning" class="text-sm font-medium">{t('incidents.close.description')}</p>
      <p data-testid="incident-close-requirements">{t('incidents.close.requirements', { revision: number(a.row().revision) })}</p>
      <Input id="incident-close-note" label="incidents.close.noteLabel" value={note()} change={edit} multiline={true} max={1000} />
      <Feedback form="incident-close" cmd={cmd} />
      <Button testId="incident-close-submit" label={t('incidents.close.submit')} disabled={a.locked()} onPress={submit} />
    </div>
  );
}

export function TransferForm(props: Props): JSXValue {
  const a = props.actions;
  const cmd = command(a, 'transfer');
  const [target, change] = createSignal('');
  const [reason, explain] = createSignal('');
  const candidates = () => Array.from(a.host.names(), ([value, label]) => ({ value, label, id: 'incident-transfer-target-' + value }))
    .filter(entry => entry.value !== a.row().owner);
  const submit = () => {
    const error = transferReasonError(reason());
    if (!target().trim() || error) return cmd.warn(error ?? 'incidents.transfer.targetHint');
    const row = a.row();
    const payload = transferIncidentPayload(row.revision, target().trim(), reason());
    const submitted = { toOwner: payload.toOwner, reason: payload.reason, at: new Date().toISOString() };
    return cmd.post<IncidentOwnerTransfer>('owner', payload, () => a.capabilities().canTransferOwner,
      answer => answer?.incidentId === row.id && answer.owner === payload.toOwner, () => {
        if (losesAccessAfterHandover(a.host.user.role)) a.relinquish(submitted);
        else { change(''); explain(''); a.success('incidents.transfer.success'); }
      });
  };
  return (
    <div class="grid gap-3" data-testid="incident-transfer-form" data-expected-revision={a.row().revision}>
      <h3>{t('incidents.transfer.title')}</h3><p class="text-sm">{t('incidents.transfer.description')}</p>
      {candidates().length ? <Select id="incident-transfer-target" label="incidents.transfer.targetLabel" value={target()} change={change} options={candidates()} />
        : <div class="grid gap-1">
          <Input id="incident-transfer-target" label="incidents.transfer.targetLabel" value={target()} change={change} />
          <p class="text-sm">{t(a.host.directory.data() ? 'incidents.transfer.noTargets' : 'incidents.transfer.directoryUnavailable')}</p>
        </div>}
      <Input id="incident-transfer-reason" label="incidents.transfer.reasonLabel" value={reason()} change={explain} max={1000} multiline={true} />
      <Feedback form="incident-transfer" cmd={cmd} />
      <Button testId="incident-transfer-submit" label={t('incidents.transfer.submit')} disabled={a.locked()} onPress={submit} />
    </div>
  );
}
