import { createEffect, createMemo, createSignal, For, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { useParams } from '@zeus-js/router';
import { useSession } from '../context';
import { t } from '../i18n';
import { createIncidentHost, identity, validId } from '../resources/incidents';
import { visible } from '../shell/visibility';
import { Button } from '../ui/button';
import { IncidentList } from './incidents/list';
import { IncidentDetail } from './incidents/detail';
import { Failure } from './incidents/controls';

function Entry(props: { detail: boolean }): JSXValue {
  const session = useSession();
  const params = useParams();
  const id = createMemo(() => props.detail ? params().incidentId ?? '' : '');
  const scope = createMemo(() => JSON.stringify([id(), identity(session)]));
  const original = document.title;
  createEffect(() => { document.title = t('page.workspaceIncidents') + ' · OpsWeave'; });
  onCleanup(() => { document.title = original; });
  const [ready, setReady] = createSignal(visible());
  let recheck = !visible();
  createEffect(() => {
    if (!visible()) {
      recheck = true;
      setReady(false);
      return;
    }
    if (!recheck) return;
    let live = true;
    onCleanup(() => { live = false; });
    queueMicrotask(async () => {
      if (live) await session.reverify(true);
      if (live) { recheck = false; setReady(true); }
    });
  });
  const allowed = createMemo(() => session.state().phase === 'authenticated' && session.canOpenOps());
  const keys = createMemo(() => visible() && ready() && allowed() && (!props.detail || validId(id())) ? [scope()] : []);
  return (
    <div class="min-w-0">
      {!allowed() ? <p role="alert" data-testid="incidents-forbidden">{t('incidents.state.forbidden')}</p> : null}
      {props.detail && !validId(id()) ? <p role="alert" data-testid="incident-not-found">{t('incidents.detail.missing.title')}</p> : null}
      <For each={keys()} by={key => key}>{key => (
        <Instance id={id()} current={() => keys()[0] === key} />
      )}</For>
    </div>
  );
}

// A -> B -> A creates a fresh host each time, including independent action locks.
function Instance(props: { id: string; current: () => boolean }): JSXValue {
  const host = createIncidentHost(useSession(), props.current);
  const id = props.id;
  return (
    <div class="contents">
      {host.blocked() ? (
        <section class="panel p-4" data-testid="incident-denied">
          <Failure error={host.blocked()} />
          <Button label={t('action.retry')} testId="incident-scope-retry" onPress={host.retry} />
        </section>
      ) : id ? <IncidentDetail host={host} id={id} /> : <IncidentList host={host} />}
    </div>
  );
}

export function IncidentsPage(): JSXValue { return <Entry detail={false} />; }
export function IncidentDetailPage(): JSXValue { return <Entry detail={true} />; }
