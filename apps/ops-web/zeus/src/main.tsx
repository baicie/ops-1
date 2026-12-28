import { consumeLogoutNotice } from '@opsweave/ui/zeus/extension-host';
import { render } from '@zeus-js/zeus';
import { WorkspaceRoot } from './app';
import { applyInitialLocale } from './i18n';
import { createObservabilitySource } from './resources/observability';
import { createAppRouter } from './router';
import { createSessionController } from './session/session';
import { applyInitialTheme } from './shell/document-prefs';
import './styles.css';

// Before the first paint, from stored preferences.
applyInitialTheme();
applyInitialLocale();

const session = createSessionController({ unconfirmed: consumeLogoutNotice('workspace') });
const source = createObservabilitySource();
const router = createAppRouter();
const container = document.getElementById('root');

if (container) {
  // Startup probes GET /api/v1/auth/me exactly once (single-flight inside the controller).
  void session.bootstrap();
  render(() => <WorkspaceRoot router={router} session={session} source={source} />, container);
}
