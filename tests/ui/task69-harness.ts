import { provide, render, type JSXValue } from '@zeus-js/zeus';
import { SessionContext } from '../../apps/ops-web/zeus/src/context';
import { createSessionController } from '../../apps/ops-web/zeus/src/session/session';
import { applyInitialLocale } from '../../apps/ops-web/zeus/src/i18n';
import { applyInitialTheme } from '../../apps/ops-web/zeus/src/shell/document-prefs';
import '../../apps/ops-web/zeus/src/styles.css';
import '../../apps/ops-web/zeus/src/pages/investigations/style.css';

// Use the product session and grant checks. Only the HTTP replies come from Playwright.
export async function mountInvestigationView(view: () => JSXValue) {
  applyInitialTheme();
  applyInitialLocale();
  const session = createSessionController();
  await session.bootstrap();
  const unmount = render(() => {
    provide(SessionContext, session);
    return view();
  }, document.getElementById('root')!);
  window.addEventListener('pagehide', () => {
    unmount();
    session.dispose();
  }, { once: true });
}
