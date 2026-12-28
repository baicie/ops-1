import { LoginBrand } from '@opsweave/ui/zeus/login';
import { createEffect, createSignal } from '@zeus-js/zeus';
import type { JSXValue } from '@zeus-js/zeus';
import { useLocation, useRouter } from '@zeus-js/router';
import { useSession } from '../context';
import { t } from '../i18n';
import { Button } from '../ui/button';

/** `next` from the query string: basename-relative, leading-slash only (guard-written). */
export function nextFromSearch(search: string): string | null {
  const values = new URLSearchParams(search).getAll('next');
  const value = values[0];
  return values.length === 1 && value && value.startsWith('/') && !value.startsWith('//') ? value : null;
}

/**
 * `/login` — the single sign-in form. One submit produces one login request and
 * then one final navigation (the result's return target), never a generic guard
 * redirect on top of it. A signed-in visitor on /login is sent once to the
 * validated return address instead.
 */
export function LoginPage(): JSXValue {
  const session = useSession();
  const router = useRouter();
  const location = useLocation();
  const [email, setEmail] = createSignal('');
  const [password, setPassword] = createSignal('');
  let submitting = false;
  let navigating = false;

  function go(target: string): void {
    if (navigating) return;
    navigating = true;
    queueMicrotask(() => { void router.navigate(target, { replace: true }); });
  }

  createEffect(() => {
    const snapshot = session.state();
    if (snapshot.phase !== 'authenticated' || navigating) return;
    go(session.returnTarget(nextFromSearch(location().search)));
  });

  async function submit(): Promise<void> {
    if (submitting || navigating) return;
    submitting = true;
    navigating = true;
    const next = nextFromSearch(location().search);
    const pending = session.login(email(), password(), next);
    setPassword('');
    const result = await pending;
    submitting = false;
    if (!result.ok) {
      navigating = false;
      return;
    }
    queueMicrotask(() => { void router.navigate(result.target, { replace: true }); });
  }

  return (
    <main class="login-page" data-testid="login-page">
      <LoginBrand name={t('app.brand')} eyebrow={t('login.eyebrow')} headline={t('login.headline')}
        lead={t('login.lead')} footnote={t('login.footnote')} />
      <section class="login-panel">
        <form
          class="login-form"
          data-testid="login-form"
          onSubmit={(event: Event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div class="login-form-head">
            <p class="eyebrow">{t('surface.workspace.name')}</p>
            <h2>{t('login.form.title')}</h2>
            <p>{t('login.form.lead')}</p>
          </div>
          {session.state().logoutUnconfirmed ? (
            <p role="status" data-testid="login-logout-unconfirmed">{t('web.session.logoutUnconfirmed')}</p>
          ) : null}
          {session.state().loginFailed ? (
            <p role="alert" data-testid="login-error">{t('login.error.failed')}</p>
          ) : null}
          <div class="field">
            <label class="field-label" for="login-email">{t('login.field.email')}</label>
            <input
              id="login-email"
              name="email"
              type="email"
              autocomplete="username"
              required
              data-testid="login-email"
              value={email()}
              onInput={(event: Event) => setEmail((event.target as HTMLInputElement).value)}
            />
          </div>
          <div class="field">
            <label class="field-label" for="login-password">{t('login.field.password')}</label>
            <input
              id="login-password"
              name="password"
              type="password"
              autocomplete="current-password"
              required
              data-testid="login-password"
              value={password()}
              onInput={(event: Event) => setPassword((event.target as HTMLInputElement).value)}
            />
          </div>
          <Button
            label={session.state().loginPending ? t('login.submitPending') : t('login.submit')}
            type="submit"
            testId="login-submit"
            disabled={session.state().loginPending}
          />
        </form>
      </section>
    </main>
  );
}
