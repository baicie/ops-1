import { render } from '@zeus-js/zeus';
import { CandidateRoot } from './app';
import { applyInitialLocale } from './i18n';
import { createObservabilitySource } from './resources/observability';
import { createAppRouter } from './router';
import { createSessionController } from './session/session';
import { applyInitialTheme } from './shell/document-prefs';
import './styles.css';

// Before the first paint, from the same stored preference keys as the React shell.
applyInitialTheme();
applyInitialLocale();

const session = createSessionController();
const source = createObservabilitySource();
const router = createAppRouter();
const container = document.getElementById('root');

if (container) {
  // Startup probes GET /api/v1/auth/me exactly once (single-flight inside the controller).
  void session.bootstrap();
  render(() => <CandidateRoot router={router} session={session} source={source} />, container);
}
