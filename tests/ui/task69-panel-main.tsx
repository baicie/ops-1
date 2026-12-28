import { InvestigationPanel } from '../../apps/ops-web/zeus/src/pages/investigations/panel';
import { mountInvestigationView } from './task69-harness';

void mountInvestigationView(() => (
  <main style={{ padding: '16px' }}>
    <InvestigationPanel incidentId="00000000-0000-4000-8000-000000000002" canOperate={true} />
  </main>
));
