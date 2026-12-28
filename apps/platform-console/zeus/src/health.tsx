import { createContext, createMemo, createSignal, inject, onCleanup, provide, type JSXValue } from '@zeus-js/zeus';
import { useLocation } from '@zeus-js/router';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { t } from './messages';
import { number as count } from './nodes/model';
import { useNodeRead } from './nodes/read';
import { useSession } from './session';
import { validCounts, verdict } from './overview-model';

type State = ReturnType<typeof verdict> | 'FORBIDDEN' | 'UNAVAILABLE' | 'STALE';
interface Reading { state: State; critical: number }
interface Source { route: string; read(): Reading }
interface Status { current(): Source | null; publish(source: Source | null): void }
const context = createContext<Status | null>(null);
const unknown: Reading = { state: 'UNKNOWN', critical: 0 };
const labels: Record<State, MessageKey> = {
  READY: 'topbar.health.ready', ATTENTION: 'topbar.health.attention', DEGRADED: 'overview.health.degraded',
  UNKNOWN: 'topbar.health.unknown', NOT_CONFIGURED: 'topbar.health.notConfigured', FORBIDDEN: 'topbar.health.forbidden',
  UNAVAILABLE: 'topbar.health.unavailable', STALE: 'state.stale', PARTIAL: 'state.partial', NO_DATA: 'state.noData',
};

export function provideHealth() {
  const [current, publish] = createSignal<Source | null>(null);
  provide(context, { current, publish });
}

// Overview and Ops Center own their verdicts, including diagnostic failures.
// Their controls and the header therefore consume exactly the same reads.
export function reportHealth(route: string, read: () => Reading) {
  const channel = inject(context, null);
  if (!channel) return;
  const source = { route, read };
  channel.publish(source);
  onCleanup(() => { if (channel.current() === source) channel.publish(null); });
}

export function failureState(error: MessageKey | null): State {
  return !error ? 'UNKNOWN' : error === 'web.error.forbidden' || error === 'state.forbidden' ? 'FORBIDDEN' : 'UNAVAILABLE';
}

export function PlatformHealth(props: { known: (route: string) => boolean }): JSXValue {
  const session = useSession();
  const channel = inject(context, null);
  const location = useLocation();
  const route = createMemo(() => location().pathname.replace(/\/+$/, ''));
  const hasPageSource = createMemo(() => route() === '/admin/overview' || route() === '/admin/ops-center');
  const needsRead = createMemo(() => !hasPageSource() && props.known(route()));
  const fallback = useNodeRead(session, () => needsRead() ? '/api/v1/overview' : null,
    value => validCounts(value) ? value : null, 15_000);
  const latest = createMemo<Reading>(() => {
    const auth = session.state();
    if (auth.pending || !auth.admin || auth.phase !== 'authenticated') return unknown;
    if (hasPageSource()) {
      const source = channel?.current();
      return source?.route === route() ? source.read() : unknown;
    }
    const data = fallback.data();
    if (fallback.stale()) return { state: 'STALE', critical: 0 };
    if (!data || fallback.error()) return { state: failureState(fallback.error()), critical: 0 };
    return { state: verdict(data), critical: data.attention.filter(row => row.severity === 'critical').length };
  });
  const text = () => {
    const { state, critical } = latest();
    const label = t(labels[state]);
    return critical ? label + ' · ' + t('topbar.health.critical', { count: count(critical) }) : label;
  };
  return <span class="console-health" data-testid="health-pill"
    data-verdict={latest().state.toLowerCase().replaceAll('_', '-')}>{text()}</span>;
}
