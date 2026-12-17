import { createSignal } from '@zeus-js/zeus';

/**
 * Page visibility as a signal. Hidden tabs pause polling and abort in-flight
 * reads; a tab that becomes visible again re-verifies the session before it
 * resumes reading (host contract H3). The listener lives once per document.
 */
const initial = typeof document === 'undefined' ? true : document.visibilityState !== 'hidden';
const [visible, setVisible] = createSignal(initial);

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    setVisible(document.visibilityState !== 'hidden');
  });
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => setVisible(false));
    window.addEventListener('pageshow', () => setVisible(true));
  }
}

export { visible };
