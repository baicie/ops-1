import React from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '@opsweave/platform-client/i18n';
import { EntityContext } from '../../apps/ops-web/src/entity-context';
import { applyDocumentTheme, resolveInitialTheme } from '@opsweave/ui/surface-chrome';
import '@opsweave/ui/styles';

/**
 * TASK-79 screenshot harness for the real EntityContext component.
 *
 * The fixture is served by Playwright because this machine has no Docker
 * daemon. The component, its GET requests and the catalogue are the shipped
 * code; only the Kernel response bytes are deterministic.
 */
applyDocumentTheme(resolveInitialTheme());
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <I18nProvider>
      <main className="entity-harness" style={{ padding: 16, maxWidth: 760 }}>
        <EntityContext
          incidentId="00000000-0000-4000-8000-000000000001"
          asOf="2026-12-04T22:00:00Z"
          relatedEntity="host:10684"
        />
      </main>
    </I18nProvider>
  </React.StrictMode>,
);
