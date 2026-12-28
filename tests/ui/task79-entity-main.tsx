import { EntityContext } from '../../apps/ops-web/zeus/src/pages/investigations/entity';
import { mountInvestigationView } from './task69-harness';

void mountInvestigationView(() => (
  <main class="entity-harness" style={{ padding: '16px', maxWidth: '760px' }}>
    <EntityContext
      incidentId="00000000-0000-4000-8000-000000000001"
      asOf="2026-12-04T22:00:00Z"
      relatedEntity="host:10684"
    />
  </main>
));
