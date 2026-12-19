import type { JSXValue } from '@zeus-js/zeus';
import type {
  HistorySample,
  MetricKey,
  Series,
} from '../../../src/observability-model';
import { METRIC_LABEL_KEYS, buildSeries, maxGapFor, segmentPath } from '../../../src/observability-model';
import { t } from '../i18n';
import { utcTime } from './format';

export interface SeriesPlotProps {
  metric: MetricKey;
  series: Series;
  /** Samples the window held in total (so an all-missing metric can say so). */
  samples: number;
}

const WIDTH = 480;
const HEIGHT = 120;

/**
 * One trend plot: the polyline is broken wherever the model broke the series
 * (missing reading, silence longer than the window's gap tolerance, agent
 * generation change), one dot is drawn per plotted point so a single-sample
 * window is visible, and a text summary carries every fact the drawing shows.
 */
export function SeriesPlot(props: SeriesPlotProps): JSXValue {
  const metric = props.metric;
  const series = props.series;
  const label = t(METRIC_LABEL_KEYS[metric]);
  const plotted = series.plotted;
  const state = plotted > 0 ? 'plotted' : 'empty';
  const summary = plotted === 0
    ? (series.missing > 0
      ? t('observabilityEntity.series.allMissing', { count: series.missing })
      : t('observabilityEntity.series.noSamples'))
    : [
      t('observabilityEntity.series.summary', { plotted }),
      series.missing > 0 ? t('observabilityEntity.series.missing', { count: series.missing }) : null,
      series.gaps > 0 ? t('observabilityEntity.series.gaps', { count: series.gaps }) : null,
      series.peak ? t('observabilityEntity.series.peak', { percent: Math.round(series.peak.value * 100) }) : null,
      series.newest ? t('observabilityEntity.series.newest', { at: utcTime(series.newest.at) }) : null,
    ].filter(Boolean).join(' · ');

  return (
    <figure
      class="ow-series"
      data-series={metric}
      data-series-state={state}
      data-points={plotted}
      data-missing={series.missing}
      data-gaps={series.gaps}
      data-testid={'series-' + metric}
    >
      <figcaption class="ow-series-head">
        <span class="ow-series-label">{label}</span>
        <span class="ow-series-note" data-testid={'series-note-' + metric}>{summary}</span>
      </figcaption>
      <svg
        class="ow-series-plot"
        viewBox={'0 0 ' + WIDTH + ' ' + HEIGHT}
        role="img"
        aria-label={label + ' · ' + summary}
      >
        <line class="ow-series-grid" x1="0" y1={HEIGHT} x2={WIDTH} y2={HEIGHT} />
        {series.segments.map((segment) => (
          <path
            class="ow-series-line"
            d={segmentPath(segment, WIDTH, HEIGHT)}
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
          />
        ))}
        {series.segments.map((segment) => segment.map((point) => (
          <circle
            class="ow-series-dot"
            cx={(point.x * WIDTH).toFixed(2)}
            cy={((1 - point.y) * HEIGHT).toFixed(2)}
            r="2"
          />
        )))}
      </svg>
    </figure>
  );
}

export interface HistorySeriesProps {
  samples: HistorySample[];
  hours: 1 | 6 | 24;
  window: { fromMs: number; toMs: number };
}

/** Builds the per-metric series from one window result and draws all three. */
export function HistorySeries(props: HistorySeriesProps): JSXValue {
  const gap = maxGapFor(props.hours);
  const series = (['cpu', 'memory', 'filesystem'] as const).map((metric) =>
    buildSeries(props.samples, metric, props.window, gap));
  return (
    <div class="ow-series-stack">
      {series.map((entry) => (
        <SeriesPlot metric={entry.metric} series={entry} samples={props.samples.length} />
      ))}
    </div>
  );
}
