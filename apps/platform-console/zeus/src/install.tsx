import { createEffect, createMemo, createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { useRouter } from '@zeus-js/router';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { isSettledDeployment } from '@opsweave/platform-client/deploy-readback';
import { t } from './messages';
import { useSession } from './session';
import { number } from './nodes/model';
import { Button } from './ui/button';
import { allowed, options } from './plugins/write';
import { Problem, wizardClient } from './install/client';
import { compatible, ready, type Observation, type Package } from './install/model';
import { Readiness, Review } from './install/panels';
import './nodes.css';
import './install.css';

const labels = {
  1: 'install.step.selectPackage', 2: 'install.step.verify',
  3: 'install.step.placement', 4: 'install.step.readiness',
} as const;
type Step = keyof typeof labels;
const steps: Step[] = [1, 2, 3, 4];

export function InstallWizardPage(): JSXValue {
  const session = useSession();
  const router = useRouter();
  const [step, setStep] = createSignal<Step>(1);
  const [pkg, setPackage] = createSignal<Package | null>(null);
  const [deployment, setDeployment] = createSignal<Observation | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [stale, setStale] = createSignal(false);
  const [error, setError] = createSignal<MessageKey | null>(null);
  const [limited, setLimited] = createSignal(false);
  const [size, setSize] = createSignal(0);
  const [visible, setVisible] = createSignal(document.visibilityState !== 'hidden');
  const epoch = createMemo(() => session.state().epoch);
  const permitted = () => visible() && allowed(session);
  const operator = createMemo(() => {
    const s = session.state();
    return s.phase === 'authenticated' && s.admin && (s.role === 'admin' || s.role === 'operator');
  });
  const disabled = () => !permitted() || busy() || limited();
  const canActivate = () => !disabled() && !stale() && Boolean(deployment() && ready(deployment()!));
  let revision = 0;
  let replicas = '2';
  let selector = 'role=node';
  let owner: AbortController | undefined;
  let queued: { file: File; epoch: number } | undefined;
  let resume = false;
  let timer: ReturnType<typeof setTimeout>;
  let limitTimer: ReturnType<typeof setTimeout>;
  let picker: HTMLInputElement | null = null;
  let live = true;

  function cancel() {
    clearTimeout(timer);
    owner?.abort();
    owner = undefined;
    setBusy(false);
  }
  function go(next: Step) {
    setError(null);
    setStep(next);
    queueMicrotask(() => {
      if (live) document.querySelector<HTMLElement>('[data-testid="install-heading"]')?.focus();
    });
  }
  function reset() {
    cancel();
    clearTimeout(limitTimer);
    queued = undefined;
    resume = false;
    setLimited(false);
    setStale(false);
    setDeployment(null);
    setPackage(null);
    setSize(0);
    setStep(1);
    setError(null);
    if (picker) picker.value = '';
    revision = 0;
    replicas = '2';
    selector = 'role=node';
  }
  const visibility = () => setVisible(document.visibilityState !== 'hidden');
  document.addEventListener('visibilitychange', visibility);
  onCleanup(() => {
    live = false;
    queued = undefined;
    cancel();
    clearTimeout(limitTimer);
    document.removeEventListener('visibilitychange', visibility);
  });
  createEffect(() => {
    epoch();
    reset();
  });
  createEffect(() => {
    if (!visible()) {
      queued = undefined;
      resume = true;
      if (owner) setError('verify.readbackFailed');
      cancel();
      setStale(true);
      return;
    }
    // Closing a native file picker raises window.focus and a session check.
    // Hide privileged content during that check, but do not abort a same-user
    // upload on a periodic identity refresh. A changed epoch calls reset().
    if (!allowed(session)) { resume = true; return; }
    if (queued) {
      const choice = queued;
      queued = undefined;
      queueMicrotask(() => {
        if (live && choice.epoch === epoch() && step() === 1 && !disabled()) send(choice.file);
      });
    }
    if (resume && !owner) {
      resume = false;
      clearTimeout(timer);
      timer = setTimeout(refresh, 0);
    }
  });

  type Client = ReturnType<typeof wizardClient>;
  async function run<T>(task: (client: Client) => Promise<T>, success: (result: T) => void, observing = false) {
    if (disabled() || owner) return;
    clearTimeout(timer);
    const current = owner = new AbortController();
    const active = () => live && current === owner && !current.signal.aborted;
    setBusy(true);
    setError(null);
    try {
      const result = await task(wizardClient(session, current.signal));
      if (active()) success(result);
    } catch (cause) {
      if (!active()) return;
      const issue = cause instanceof Problem ? cause : new Problem('verify.readbackFailed');
      setError(issue.key);
      if (issue.retryAfterMs != null) {
        setLimited(true);
        limitTimer = setTimeout(() => {
          setLimited(false);
          if (live && observing) refresh();
        }, Math.min(issue.retryAfterMs, 2_147_483_647));
      }
      if (step() === 4) {
        setStale(true);
        if (observing && ['web.error.timeout', 'state.unreachable', 'error.loadTitle'].includes(issue.key)) {
          timer = setTimeout(refresh, 4_000);
        }
      }
    } finally {
      if (active()) {
        owner = undefined;
        setBusy(false);
      }
    }
  }

  function upload(files: FileList | null) {
    if (step() !== 1 || !operator() || !visible() || busy() || limited()) return;
    if (!files?.length) return;
    if (files.length !== 1) { setError('api.packageUploadFailed'); return; }
    if (session.state().pending) {
      queued = { file: files[0], epoch: epoch() };
      return;
    }
    send(files[0]);
  }
  function send(file: File) {
    setSize(file.size);
    void run(client => client.upload(file), value => {
      setPackage(value);
      go(2);
    });
  }
  function observe(d: Observation) {
    setDeployment(d);
    setStale(false);
    if (!isSettledDeployment(d.status) && d.status !== 'DISABLED') timer = setTimeout(refresh, 2_000);
  }
  function refresh() {
    const value = pkg();
    const d = deployment();
    if (value && d && step() === 4) void run(client => client.refresh(value, d), observe, true);
  }
  function deploy(e: Event) {
    e.preventDefault();
    const value = pkg();
    if (!value || step() !== 3 || disabled()) return;
    const form = e.currentTarget as HTMLFormElement;
    if (!form.reportValidity()) return;
    const fields = new FormData(form);
    replicas = String(fields.get('replicas'));
    selector = String(fields.get('selector'));
    const config = options(replicas, selector);
    if (!config) { setError('pluginDetail.deployModal.selectorHint'); return; }
    void run(client => client.deploy(value, config), result => {
      revision = result.revision;
      observe(result.deployment);
      go(4);
    });
  }
  function activate() {
    const value = pkg();
    const d = deployment();
    if (!value || !d || step() !== 4 || !canActivate()) return;
    void run(client => client.activate(value, d, revision), () => {
      setStale(true);
      void router.navigate('/admin/plugins/' + value.pluginId);
    });
  }
  return (
    <section class="page-stack nd-page iw-page" data-testid="install-page">
      <header class="page-header">
        <div><h1 data-testid="install-heading" tabindex={-1}>{t('install.title')}</h1><p>{t('install.description')}</p></div>
        <a class="text-link" href="/admin/plugins">{t('action.cancel')}</a>
      </header>
      {operator() ? <input type="file" accept=".zip,application/zip" hidden data-testid="install-file"
                ref={(el: HTMLInputElement | null) => { picker = el; }} disabled={busy() || limited()}
                onChange={(event: Event) => {
                  const input = event.currentTarget as HTMLInputElement;
                  upload(input.files);
                  input.value = '';
                }} /> : null}
      {permitted() ? (
        <div class="page-stack">
          <ol aria-label={t('install.steps.aria')} class="iw-steps">
            {steps.map(index => <li aria-current={step() === index ? 'step' : undefined}
              data-step={index} class={index < step() ? 'iw-done' : ''}>
              <span>{number(index)}</span>{t(labels[index])}
            </li>)}
          </ol>
          {error() ? <p class="callout" role="alert" data-install-error={error()}>{t(error()!)}</p> : null}
          {step() === 1 ? (
            <section class="panel panel-pad page-stack">
              <h2>{t('install.chooseBundle.title')}</h2><p>{t('install.chooseBundle.description')}</p>
              <button class="iw-drop" type="button" data-testid="install-dropzone" disabled={disabled()}
                onClick={() => picker?.click()} onDragOver={(e: DragEvent) => e.preventDefault()}
                onDrop={(e: DragEvent) => { e.preventDefault(); upload(e.dataTransfer?.files ?? null); }}>
                <strong>{t('install.dropzone.title')}</strong><span>{t('install.dropzone.hint')}</span>
              </button>
              {busy() ? <p role="status">{t('install.dropzone.uploading', { size: number(size() / 1024) })} {t('install.dropzone.verifying')}</p> : null}
              <p class="callout">{t('install.uploadNote')}</p>
            </section>
          ) : null}
          {step() === 2 && pkg() ? (
            <div class="page-stack">
              <Review pkg={pkg()!} />
              <div class="console-actions">
                <Button label={t('action.back')} variant="secondary" testId="install-reselect" onPress={reset} />
                <Button label={t('install.action.continuePlacement')} testId="install-continue"
                  disabled={disabled() || !compatible(pkg()!)} onPress={() => { if (pkg() && compatible(pkg()!)) go(3); }} />
              </div>
            </div>
          ) : null}
          {step() === 3 && pkg() ? (
            <form class="panel panel-pad page-stack" onSubmit={deploy}>
              <h2>{t('install.placement.title')}</h2>
              <code>{pkg()!.pluginId}@{pkg()!.version}</code>
              <p>{t('install.placement.description')}</p>
              <div class="nd-grid">
                <label class="field">{t('field.desiredReplicas')}
                  <input name="replicas" type="number" min={0} max={20} required value={replicas} disabled={busy()}
                    onInput={(e: Event) => { replicas = (e.currentTarget as HTMLInputElement).value; }} />
                  <span class="field-hint">{t('install.field.desiredReplicas.hint')}</span>
                </label>
                <label class="field">{t('field.nodeSelector')}
                  <input name="selector" value={selector} disabled={busy()}
                    onInput={(e: Event) => { selector = (e.currentTarget as HTMLInputElement).value; }} />
                  <span class="field-hint">{t('install.field.nodeSelector.hint')}</span>
                </label>
              </div>
              <p class="callout">{t('install.placement.note.before')} <strong>{t('status.pending')}</strong>{t('install.placement.note.after')}</p>
              <div class="console-actions">
                <Button variant="secondary" label={t('action.back')} testId="install-back" disabled={busy()} onPress={() => go(2)} />
                <Button type="submit" label={t(busy() ? 'install.deploy.creating' : 'install.action.deployToNodes')}
                  testId="install-deploy" disabled={disabled()} />
              </div>
            </form>
          ) : null}
          {step() === 4 && deployment() ? (
            <div class="page-stack">
              <Readiness deployment={deployment()!} stale={stale()} />
              <div class="console-actions">
                <Button variant="secondary" label={t('action.back')} testId="install-back" disabled={busy()}
                  onPress={() => { cancel(); go(3); setDeployment(null); }} />
                <Button variant="secondary" label={t('action.refresh')} testId="install-refresh" disabled={disabled()} onPress={refresh} />
                <Button label={t('pluginDetail.confirmActivate.confirm')} testId="install-activate" disabled={!canActivate()} onPress={activate} />
              </div>
            </div>
          ) : null}
        </div>
      ) : <p role="status">{t(session.state().pending ? 'state.loading' : 'web.error.forbidden')}</p>}
    </section>
  );
}
