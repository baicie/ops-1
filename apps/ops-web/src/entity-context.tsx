import * as React from 'react';
import { useI18n, useT } from '@opsweave/platform-client/i18n';
import { formatDate } from '@opsweave/platform-client/format';
import { Badge } from '@opsweave/ui/badge';
import { Status } from '@opsweave/ui/status';
import { EmptyState, Skeleton } from '@opsweave/ui/Ui';
import {
  assertionKindKey,
  entityContextErrorKey,
  entityTypeKey,
  loadIncidentEntityContext,
  relationKindKey,
  sourceKindKey,
  type EntityDetailView,
  type MetricBindingView,
  type RelationView,
} from './entity-model';

type LoadState = 'loading' | 'ready' | 'empty' | 'failed';

/**
 * The minimal entity context in the Investigation Workspace.
 *
 * It is deliberately read-only and incident-scoped. The panel names the instant it
 * was evaluated at, because a topology answer without a time can silently include a
 * dependency that did not exist when the incident began. A failed entity read lives
 * inside this panel: the incident's own record above it remains readable.
 */
export function EntityContext({
  incidentId,
  asOf,
  relatedEntity,
}: {
  incidentId: string;
  asOf: string;
  relatedEntity: string | null;
}) {
  const t = useT();
  const { locale } = useI18n();
  const [state, setState] = React.useState<LoadState>('loading');
  const [detail, setDetail] = React.useState<EntityDetailView | null>(null);
  const [failure, setFailure] = React.useState<unknown>(null);

  React.useEffect(() => {
    let live = true;
    setState('loading');
    setFailure(null);
    loadIncidentEntityContext(incidentId, asOf, relatedEntity)
      .then((result) => {
        if (!live) return;
        setDetail(result);
        setState(result.entity.entityId ? 'ready' : 'empty');
      })
      .catch((error: unknown) => {
        if (!live) return;
        setFailure(error);
        setState('failed');
      });
    return () => { live = false; };
  }, [incidentId, asOf, relatedEntity]);

  return (
    <section className="panel pad entity-context" data-testid="entity-context" aria-labelledby="entity-context-title">
      <div className="entity-context-heading">
        <div>
          <h3 id="entity-context-title">{t('investigations.entity.title')}</h3>
          <p className="muted small">{t('investigations.entity.description')}</p>
        </div>
        <span className="ow-table-meta" data-testid="entity-as-of" title={detail?.asOf ?? asOf}>
          {t('investigations.entity.asOf', { at: formattedTime(locale, detail?.asOf ?? asOf) })}
        </span>
      </div>
      {state === 'loading' ? (
        <div data-testid="entity-context-loading">
          <p className="muted small">{t('investigations.entity.loading')}</p>
          <Skeleton rows={2} />
        </div>
      ) : null}
      {state === 'empty' ? (
        <div data-testid="entity-context-empty">
          <EmptyState
            icon="server"
            title={t(
              detail?.linkState === 'unlinked'
                ? 'investigations.entity.unlinked'
                : 'investigations.entity.empty',
            )}
            description={t(
              detail?.linkState === 'unlinked'
                ? 'investigations.entity.unlinkedDescription'
                : 'investigations.entity.emptyDescription',
            )}
          />
        </div>
      ) : null}
      {state === 'failed' ? (
        <div className="inline-error" role="alert" data-testid="entity-context-error">
          <strong>{t('investigations.entity.error')}</strong>
          <p>{t(entityContextErrorKey(failure))}</p>
          <p className="muted small">{t('investigations.entity.errorDetail', { code: errorCode(failure) })}</p>
        </div>
      ) : null}
      {state === 'ready' && detail ? (
        <div className="entity-context-body">
          <dl className="kv-grid entity-context-facts">
            <div data-testid="entity-host">
              <dt>{t('investigations.entity.host')}</dt>
              <dd>
                <span className="mono" title={detail.entity.entityId}>{detail.entity.displayName}</span>
                <span className="muted small"> · {t('investigations.entity.sourceNativeId')} {detail.entity.nativeId}</span>
              </dd>
            </div>
            <div data-testid="entity-source">
              <dt>{t('investigations.entity.source')}</dt>
              <dd>{t(sourceKindKey(detail.entity.sourceRef))}</dd>
            </div>
            <div data-testid="entity-source-state">
              <dt>{t('investigations.entity.sourceState')}</dt>
              <dd>{detail.source.state ? <Status code={detail.source.state} /> : t('common.none')}</dd>
            </div>
            <div>
              <dt>{t('investigations.entity.metrics')}</dt>
              <dd>{t('investigations.entity.metricCount', { count: detail.metrics.length })}</dd>
            </div>
          </dl>
          <section className="entity-context-section" aria-labelledby="entity-metrics-title">
            <h4 id="entity-metrics-title">{t('investigations.entity.metrics')}</h4>
            {detail.metrics.length ? (
              <ul className="record-list" data-testid="entity-metric-list">
                {detail.metrics.map((metric) => <MetricRow key={metric.bindingId} metric={metric} />)}
              </ul>
            ) : (
              <p className="muted small">{t('investigations.entity.metricsEmpty')}</p>
            )}
          </section>
          <section className="entity-context-section" aria-labelledby="entity-services-title">
            <h4 id="entity-services-title">{t('investigations.entity.service')}</h4>
            {relatedServices(detail).length ? (
              <ul className="record-list" data-testid="entity-related-services">
                {relatedServices(detail).map((service) => (
                  <li key={service.entityId} data-testid="entity-related-service">
                    <span className="record-line">
                      <strong>{service.displayName}</strong>
                      <Badge variant="secondary">{t('investigations.entity.service')}</Badge>
                    </span>
                <span className="muted small">{service.sourceRef}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted small">{t('investigations.entity.servicesEmpty')}</p>
            )}
          </section>
          {detail.relatedEntities.some((entity) => entity.entityType !== 'SERVICE') ? (
            <section className="entity-context-section" aria-labelledby="entity-other-related-title">
              <h4 id="entity-other-related-title">{t('investigations.entity.otherRelated')}</h4>
              <ul className="record-list" data-testid="entity-related-other">
                {detail.relatedEntities
                  .filter((entity) => entity.entityType !== 'SERVICE')
                  .map((entity) => (
                    <li key={entity.entityId} data-testid="entity-related-other-item">
                      <span className="record-line">
                        <strong>{entity.displayName}</strong>
                        <Badge variant="secondary">{t(entityTypeKey(entity.entityType))}</Badge>
                      </span>
                    </li>
                  ))}
              </ul>
            </section>
          ) : null}
          <section className="entity-context-section" aria-labelledby="entity-relations-title">
            <h4 id="entity-relations-title">{t('investigations.entity.relations')}</h4>
            {detail.relations.length ? (
              <ul className="record-list" data-testid="entity-relation-list">
                {detail.relations.map((relation) => <RelationRow key={relation.relationId} relation={relation} />)}
              </ul>
            ) : (
              <p className="muted small" data-testid="entity-relations-empty">{t('investigations.entity.relationsEmpty')}</p>
            )}
            {detail.relationsTruncated ? (
              <p className="muted small">{t('investigations.entity.truncated')}</p>
            ) : null}
          </section>
        </div>
      ) : null}
    </section>
  );
}

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code) return code;
  }
  return 'NETWORK';
}

function relatedServices(detail: EntityDetailView) {
  return detail.relatedEntities.filter((entity) => entity.entityType === 'SERVICE');
}

function MetricRow({ metric }: { metric: MetricBindingView }) {
  const t = useT();
  return (
    <li data-testid="entity-metric" data-queryable={metric.queryable}>
      <span className="record-line">
        <strong>{metric.displayName}</strong>
        <Badge variant={metric.queryable ? 'success' : metric.valueType === 'FLOAT' || metric.valueType === 'INTEGER' ? 'warning' : 'secondary'}>
          {metric.queryable
            ? t('investigations.entity.metricQueryable')
            : metric.valueType === 'FLOAT' || metric.valueType === 'INTEGER'
              ? t('investigations.entity.metricNotBound')
              : t('investigations.entity.metricMetadataOnly')}
        </Badge>
      </span>
      <span className="muted small">{metric.metricKey}</span>
      <span className="muted small">
        {metric.valueType} · {metric.unit || t('investigations.entity.noUnit')}
      </span>
    </li>
  );
}

function RelationRow({ relation }: { relation: RelationView }) {
  const t = useT();
  return (
    <li data-testid="entity-relation" data-relation-kind={relation.relationKind}>
      <span className="record-line">
        <Badge variant="info">{t(relationKindKey(relation.relationKind))}</Badge>
        <Badge variant="secondary">{t(assertionKindKey(relation.assertionKind))}</Badge>
      </span>
      <span className="muted small" data-testid="entity-relation-source">
        {t('investigations.entity.relationSource')}: {relation.sourceRef}
      </span>
      <span className="muted small" data-testid="entity-relation-validity" title={relation.validFrom}>
        {relation.validTo
          ? t('investigations.entity.validity', {
              from: formatDate(relation.validFrom),
              to: formatDate(relation.validTo),
            })
          : t('investigations.entity.validityOpen', { from: formatDate(relation.validFrom) })}
      </span>
    </li>
  );
}

function formattedTime(locale: string, value: string): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(new Date(value));
}
