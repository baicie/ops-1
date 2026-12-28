import { consumeLogoutNotice } from '@opsweave/ui/zeus/extension-host';
import { render } from '@zeus-js/zeus';
import { ConsoleRoot, createConsoleRouter } from './router';
import { createSession } from './session';
import { locale, theme, updateLocale } from './messages';
import './styles.css';

updateLocale(locale(), false);
document.documentElement.dataset.theme = theme();

const root = document.getElementById('root');
if (root) {
  const unconfirmed = consumeLogoutNotice('admin');
  const session = createSession(unconfirmed);
  const router = createConsoleRouter();
  if (!unconfirmed) void session.verify();
  const dispose = render(() => <ConsoleRoot router={router} session={session} />, root);
  import.meta.hot?.dispose(() => {
    dispose();
    router.dispose();
  });
}
