import React from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '@opsweave/platform-client/i18n';
import { ToastProvider } from '@opsweave/ui/Ui';
import { InvestigationPanel } from '../../apps/ops-web/src/investigation-panel';
import { applyDocumentTheme, resolveInitialTheme } from '@opsweave/ui/surface-chrome';
import '@opsweave/ui/styles';

/**
 * TASK-69 screenshot harness.
 *
 * This mounts the REAL InvestigationPanel (same component, same providers,
 * same stylesheet) and lets Playwright serve the two API responses. It exists
 * because this machine has no Docker daemon, so the full kernel-seeded harness
 * cannot run; the screenshots it produces are of the real component, not a
 * redrawn mock. The fixture JSON is supplied by the spec.
 */
applyDocumentTheme(resolveInitialTheme());
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <I18nProvider>
      <ToastProvider>
        <main style={{ padding: 16 }}>
          <InvestigationPanel incidentId="00000000-0000-4000-8000-000000000002" canOperate />
        </main>
      </ToastProvider>
    </I18nProvider>
  </React.StrictMode>,
);
