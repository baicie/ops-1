import { createMemo, For, type JSXValue } from '@zeus-js/zeus';
import { ApiError } from '@opsweave/platform-client/core/transport';
import {
  assertionKindKey, entityContextErrorKey, entityTypeKey, relationKindKey, sourceKindKey,
  type EntityDetailView, type MetricBindingView, type RelationView,
} from '../../../../src/entity-model';
import { t } from '../../i18n';
import { Button } from '../../ui/button';
import { utcTime } from '../../ui/format';
import { indicatorForCode, StatusChip } from '../../ui/status-chip';
import { investigationRead, readEntity } from '../../resources/investigation-read';

export function EntityContext(props: { incidentId: string; asOf: string; relatedEntity: string | null }): JSXValue {
  const query = investigationRead(
    () => JSON.stringify([props.incidentId, props.asOf, props.relatedEntity]),
    signal => readEntity(props.incidentId, props.asOf, props.relatedEntity, signal), props.incidentId,
  );
  const data = query.data;
  let version = 0;
  const linked = createMemo(() => {
    const entity = data();
    return entity && typeof entity !== 'string' ? [{ version: ++version, entity }] : [];
  });
  const error = () => {
    const state = query.state();
    if (!('error' in state)) return null;
    const failure = state.error;
    return failure.kind === 'http' ? new ApiError(failure.status, failure.code, '') : failure;
  };
  return (
    <section class="panel pad entity-context" data-testid="entity-context" aria-labelledby="entity-context-title">
      <div class="entity-context-heading">
        <div>
          <h3 id="entity-context-title">{t('investigations.entity.title')}</h3>
          <p class="muted small">{t('investigations.entity.description')}</p>
        </div>
        <span class="ow-table-meta" data-testid="entity-as-of" title={linked()[0]?.entity.asOf ?? props.asOf}>
          {t('investigations.entity.asOf', { at: utcTime(linked()[0]?.entity.asOf ?? props.asOf) })}
        </span>
      </div>
      {query.state().phase === 'loading' ? (
        <p class="muted small" data-testid="entity-context-loading" role="status">{t('investigations.entity.loading')}</p>
      ) : null}
      {error() ? (
        <div class="inline-error" role="alert" data-testid="entity-context-error">
          <strong>{t('investigations.entity.error')}</strong><p>{t(entityContextErrorKey(error()))}</p>
          <Button variant="secondary" size="sm" label={t('action.retry')} onPress={() => void query.refresh()} />
        </div>
      ) : typeof data() === 'string' ? (
        <div data-testid="entity-context-empty">
          <h4>{data() === 'unlinked' ? t('investigations.entity.unlinked') : t('investigations.entity.empty')}</h4>
          <p>{data() === 'unlinked' ? t('investigations.entity.unlinkedDescription') : t('investigations.entity.emptyDescription')}</p>
        </div>
      ) : (
        <For each={linked()} by={entry => entry.version}>{entry => <EntityFacts detail={entry.entity} />}</For>
      )}
    </section>
  );
}

function EntityFacts({ detail }: { detail: EntityDetailView }): JSXValue {
  return (
    <div class="entity-context-body">
      <dl class="kv-grid entity-context-facts">
        <div data-testid="entity-host">
          <dt>{t('investigations.entity.host')}</dt>
          <dd>
            <span class="mono" title={detail.entity.entityId}>{detail.entity.displayName}</span>
            <span class="muted small"> · {t('investigations.entity.sourceNativeId')} {detail.entity.nativeId}</span>
          </dd>
        </div>
        <div data-testid="entity-source">
          <dt>{t('investigations.entity.source')}</dt>
          <dd>{t(sourceKindKey(detail.entity.sourceRef))}</dd>
        </div>
        <div data-testid="entity-source-state">
          <dt>{t('investigations.entity.sourceState')}</dt>
          <dd>{detail.source.state ? <StatusChip state={indicatorForCode(detail.source.state)} /> : t('common.none')}</dd>
        </div>
        <div>
          <dt>{t('investigations.entity.metrics')}</dt>
          <dd>{t('investigations.entity.metricCount', { count: detail.metrics.length })}</dd>
        </div>
      </dl>
      <section class="entity-context-section" aria-labelledby="entity-metrics-title">
        <h4 id="entity-metrics-title">{t('investigations.entity.metrics')}</h4>
        {detail.metrics.length ? (
          <ul class="record-list" data-testid="entity-metric-list">
            {detail.metrics.map((metric) => <MetricRow metric={metric} />)}
          </ul>
        ) : (
          <p class="muted small">{t('investigations.entity.metricsEmpty')}</p>
        )}
      </section>
      <section class="entity-context-section" aria-labelledby="entity-services-title">
        <h4 id="entity-services-title">{t('investigations.entity.service')}</h4>
        {relatedServices(detail).length ? (
          <ul class="record-list" data-testid="entity-related-services">
            {relatedServices(detail).map((service) => (
              <li data-testid="entity-related-service">
                <span class="record-line">
                  <strong>{service.displayName}</strong>
                  <span class="investigation-badge" data-tone="secondary">{t('investigations.entity.service')}</span>
                </span>
                <span class="muted small">{service.sourceRef}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p class="muted small">{t('investigations.entity.servicesEmpty')}</p>
        )}
      </section>
      {detail.relatedEntities.some((entity) => entity.entityType !== 'SERVICE') ? (
        <section class="entity-context-section" aria-labelledby="entity-other-related-title">
          <h4 id="entity-other-related-title">{t('investigations.entity.otherRelated')}</h4>
          <ul class="record-list" data-testid="entity-related-other">
            {detail.relatedEntities
              .filter((entity) => entity.entityType !== 'SERVICE')
              .map((entity) => (
                <li data-testid="entity-related-other-item">
                  <span class="record-line">
                    <strong>{entity.displayName}</strong>
                    <span class="investigation-badge" data-tone="secondary">{t(entityTypeKey(entity.entityType))}</span>
                  </span>
                </li>
              ))}
          </ul>
        </section>
      ) : null}
      <section class="entity-context-section" aria-labelledby="entity-relations-title">
        <h4 id="entity-relations-title">{t('investigations.entity.relations')}</h4>
        {detail.relations.length ? (
          <ul class="record-list" data-testid="entity-relation-list">
            {detail.relations.map((relation) => <RelationRow relation={relation} />)}
          </ul>
        ) : (
          <p class="muted small" data-testid="entity-relations-empty">{t('investigations.entity.relationsEmpty')}</p>
        )}
        {detail.relationsTruncated ? (
          <p class="muted small">{t('investigations.entity.truncated')}</p>
        ) : null}
      </section>
    </div>
  );
}

function relatedServices(detail: EntityDetailView) {
  return detail.relatedEntities.filter((entity) => entity.entityType === 'SERVICE');
}

function MetricRow({ metric }: { metric: MetricBindingView }) {
  return (
    <li data-testid="entity-metric" data-queryable={metric.queryable ? 'true' : 'false'}>
      <span class="record-line">
        <strong>{metric.displayName}</strong>
        <span class="investigation-badge" data-tone={metric.queryable ? 'success' : metric.valueType === 'FLOAT' || metric.valueType === 'INTEGER' ? 'warning' : 'secondary'}>
          {metric.queryable
            ? t('investigations.entity.metricQueryable')
            : metric.valueType === 'FLOAT' || metric.valueType === 'INTEGER'
              ? t('investigations.entity.metricNotBound')
              : t('investigations.entity.metricMetadataOnly')}
        </span>
      </span>
      <span class="muted small">{metric.metricKey}</span>
      <span class="muted small">
        {metric.valueType} · {metric.unit || t('investigations.entity.noUnit')}
      </span>
    </li>
  );
}

function RelationRow({ relation }: { relation: RelationView }) {
  return (
    <li data-testid="entity-relation" data-relation-kind={relation.relationKind}>
      <span class="record-line">
        <span class="investigation-badge" data-tone="info">{t(relationKindKey(relation.relationKind))}</span>
        <span class="investigation-badge" data-tone="secondary">{t(assertionKindKey(relation.assertionKind))}</span>
      </span>
      <span class="muted small" data-testid="entity-relation-source">
        {t('investigations.entity.relationSource')}: {relation.sourceRef}
      </span>
      <span class="muted small" data-testid="entity-relation-validity" title={relation.validFrom}>
        {relation.validTo
          ? t('investigations.entity.validity', {
              from: utcTime(relation.validFrom),
              to: utcTime(relation.validTo),
            })
          : t('investigations.entity.validityOpen', { from: utcTime(relation.validFrom) })}
      </span>
    </li>
  );
}
