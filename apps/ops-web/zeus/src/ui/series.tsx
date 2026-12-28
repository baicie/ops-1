import { createMemo, type JSXValue } from '@zeus-js/zeus';
import type {
  MetricKey,
  Series,
  SeriesPoint,
} from '../../../src/observability-model';
import { METRIC_LABEL_KEYS, segmentPath } from '../../../src/observability-model';
import { t } from '../i18n';
import { percent, utcTime } from './format';

export interface SeriesPlotProps {
  metric: MetricKey;
  series: Series;
  range: () => { from: string; to: string; fromIso: string; toIso: string };
}

const WIDTH = 480;
const HEIGHT = 120;

// Top-level JSX lets Zeus parse each template once. Every mount still gets
// its own SVG elements, scope and bindings. No samples or DOM nodes are cached.
function renderLine(segment: SeriesPoint[]): JSXValue {
  return <path class="ow-series-line" d={segmentPath(segment, WIDTH, HEIGHT)} />;
}

function renderDot(segment: SeriesPoint[]): JSXValue {
  return (
    <circle
      class="ow-series-dot"
      cx={(segment[0].x * WIDTH).toFixed(2)}
      cy={((1 - segment[0].y) * HEIGHT).toFixed(2)}
      r="3"
    />
  );
}

function PlotGeometry({ segments, description }: { segments: SeriesPoint[][]; description: () => string }): JSXValue {
  return (
    <div class="ow-series-plot">
      <div class="ow-series-axis" aria-hidden="true">
        <span>{percent(1)}</span>
        <span>{percent(0.5)}</span>
        <span>{percent(0)}</span>
      </div>
      <svg
        viewBox={'0 0 ' + WIDTH + ' ' + HEIGHT}
        preserveAspectRatio="none"
        role="img"
        aria-label={description()}
      >
        <g class="ow-series-grid" aria-hidden="true">
          <line x1="0" y1="0.5" x2={WIDTH} y2="0.5" />
          <line x1="0" y1={HEIGHT / 2} x2={WIDTH} y2={HEIGHT / 2} />
          <line x1="0" y1={HEIGHT - 0.5} x2={WIDTH} y2={HEIGHT - 0.5} />
        </g>
        {segments.map(renderLine)}
        {segments.filter(segment => segment.length === 1).map(renderDot)}
      </svg>
    </div>
  );
}

/**
 * One trend plot: the polyline is broken wherever the model broke the series
 * (missing reading, silence longer than the window's gap tolerance, agent
 * generation change), isolated samples get a marker so a single-sample
 * window is visible, and a text summary carries every fact the drawing shows.
 */
export function SeriesPlot(props: SeriesPlotProps): JSXValue {
  const metric = props.metric;
  const series = props.series;
  const label = () => t(METRIC_LABEL_KEYS[metric]);
  const plotted = series.plotted;
  const state = plotted > 0 ? 'plotted' : 'empty';
  const summary = createMemo(() => plotted === 0
    ? (series.missing > 0
      ? t('observabilityEntity.series.allMissing', { count: series.missing })
      : t('observabilityEntity.series.noSamples'))
    : [
      t('observabilityEntity.series.summary', { plotted }),
      series.missing > 0 ? t('observabilityEntity.series.missing', { count: series.missing }) : null,
      series.gaps > 0 ? t('observabilityEntity.series.gaps', { count: series.gaps }) : null,
      series.peak ? t('observabilityEntity.series.peak', { percent: Math.round(series.peak.value * 100) }) : null,
      series.newest ? t('observabilityEntity.series.newest', { at: utcTime(series.newest.at) }) : null,
    ].filter(Boolean).join(' · '));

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
        <span class="ow-series-label">{label()}</span>
        <span class="ow-series-note" data-testid={'series-note-' + metric}>{summary()}</span>
      </figcaption>
      {plotted > 0 ? (
        <PlotGeometry segments={series.segments} description={() => label() + ' · ' + summary()} />
      ) : null}
      <div class="ow-series-time ow-tnum">
        <time datetime={props.range().fromIso}>{props.range().from}</time>
        <time datetime={props.range().toIso}>{props.range().to}</time>
      </div>
    </figure>
  );
}

export interface HistorySeriesProps {
  series: readonly Series[];
  window: { fromMs: number; toMs: number };
}

export function HistorySeries(props: HistorySeriesProps): JSXValue {
  const range = createMemo(() => ({
    from: utcTime(props.window.fromMs), to: utcTime(props.window.toMs),
    fromIso: new Date(props.window.fromMs).toISOString(), toIso: new Date(props.window.toMs).toISOString(),
  }));
  return (
    <div class="ow-series-stack">
      {props.series.map((entry) => (
        <SeriesPlot metric={entry.metric} series={entry} range={range} />
      ))}
    </div>
  );
}
