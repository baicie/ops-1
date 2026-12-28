import { createSignal, type JSXValue } from '@zeus-js/zeus';
import { t } from '../../i18n';
import { investigationRead, readCitation } from '../../resources/investigation-read';
import { failureText } from '../../ui/format';
import type { InvestigationCitation, InvestigationRun } from '../../../../src/investigation-model';

type Selection = { group: string; item: InvestigationCitation };

export function createCitations(run: InvestigationRun) {
  const [selected, select] = createSignal<Selection | null>(null);
  const stored = () => selected()?.item.contentStatus === 'STORED';
  const content = investigationRead(
    () => stored() ? JSON.stringify([run.incidentId, run.runId, selected()!.group, selected()!.item.evidenceId]) : null,
    signal => readCitation(run.incidentId, selected()!.item.evidenceId, signal), run.incidentId,
  );
  const unavailable = () => {
    const result = content.state();
    return !stored() ? t('investigations.citation.referenceOnly')
      : 'error' in result ? failureText(result.error) : null;
  };
  const isOpen = (group: string, item: InvestigationCitation) =>
    selected()?.group === group && selected()?.item.evidenceId === item.evidenceId;
  function toggle(group: string, item: InvestigationCitation) {
    select(isOpen(group, item) ? null : { group, item });
  }
  return { selected, toggle, isOpen, content, unavailable, close: () => select(null) };
}

export type Citations = ReturnType<typeof createCitations>;

export function CitationList(props: {
  title: string; group: string; citations: InvestigationCitation[]; controller: Citations;
}): JSXValue {
  if (!props.citations.length) return null;
  const { selected, toggle, isOpen, content, unavailable } = props.controller;
  return (
    <div class="investigation-citations" data-testid="investigation-citations">
      <span class="muted small">{props.title}</span>
      <ul>
        {props.citations.map(citation => (
          <li>
            <button type="button" class="link-button mono small" data-testid="investigation-citation"
              data-evidence-id={citation.evidenceId} data-open={isOpen(props.group, citation) ? 'true' : 'false'}
              data-content-status={citation.contentStatus} aria-expanded={isOpen(props.group, citation) ? 'true' : 'false'}
              aria-label={t('investigations.citation.toggle', { id: citation.evidenceId })} title={citation.evidenceId}
              onClick={() => toggle(props.group, citation)}>{citation.evidenceId.slice(0, 8)}</button>
          </li>
        ))}
      </ul>
      {selected()?.group === props.group ? (
        <div class="investigation-citation-body" data-testid="investigation-citation-content" data-evidence-id={selected()?.item.evidenceId}
          data-content-state={unavailable() ? 'unavailable' : content.fresh() ? 'stored' : 'loading'}>
          {unavailable() ? <p class="muted small" role="status">{unavailable()}</p> : content.fresh()
            ? <pre class="mono small evidence-body">{content.data()}</pre>
            : <p role="status">{t('aria.loading')}</p>}
        </div>
      ) : null}
    </div>
  );
}
