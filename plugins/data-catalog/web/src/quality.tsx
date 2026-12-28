import { createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { Action, editor, Feedback } from './controls';
import { DATASETS, items, json, levels, parse, record, rule, run, templates, type Dataset, type Rule, type Run } from './model';
import { resource, type Context } from './session';

export function Quality(props: { ctx: Context; row: Dataset; ready: () => boolean }): JSXValue {
  const { ctx, row } = props;
  const { t, num, time, code } = ctx;
  const path = DATASETS + '/' + row.datasetId;
  const rulePath = path + '/quality-rules';
  const runPath = path + '/quality-runs';
  const rules = resource<Rule[]>(ctx);
  const runs = resource<Run[]>(ctx);
  const detail = resource<Run>(ctx);
  const listRules = () => rules.load(rulePath, items(rule(row.datasetId), 'ruleId', 200));
  const listRuns = () => runs.load(runPath + '?limit=50', items(run(row.datasetId), 'runId', 50));
  const enabled = () => rules.data()?.filter(item => item.enabled && item.schemaRevision === row.schemaRevision) ?? [];
  const [kind, setKind] = createSignal<keyof typeof templates>('REQUIRED_FIELD');
  const [severity, setSeverity] = createSignal('MEDIUM');
  const [polling, setPolling] = createSignal(false);
  const [pending, setPending] = createSignal(false);
  const config = editor(json(templates.REQUIRED_FIELD));
  const locked = () => !props.ready() || ctx.locked() || !rules.data() || polling();
  let target = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sequence = 0;
  onCleanup(() => { sequence++; clearTimeout(timer); });
  function change(event: Event) {
    const next = (event.currentTarget as HTMLSelectElement).value as keyof typeof templates;
    if (Object.hasOwn(templates, next)) {
      setKind(next);
      config.reset(json(templates[next]));
    }
  }
  async function save() {
    if (locked()) return;
    const parsed = parse(config.read());
    if (!record(parsed)) { ctx.setNotice('catalog.invalidConfig'); return; }
    const body = { ruleType: kind(), config: parsed, severity: severity(), schemaRevision: row.schemaRevision };
    const result = await ctx.write(rulePath, body, data => {
      const item = rule(row.datasetId)(data);
      return item && item.schemaRevision === body.schemaRevision && item.ruleType === body.ruleType
        && item.severity === body.severity ? item : null;
    });
    if (result) rules.reset([result, ...(rules.data() ?? []).filter(item => item.ruleId !== result.ruleId)]);
  }
  function close() {
    sequence++;
    clearTimeout(timer);
    setPolling(false);
    setPending(false);
    detail.reset();
  }
  function inspect(item: Run, automatic = false) {
    close();
    const key = sequence;
    target = item.runId;
    let budget = automatic ? 40 : 1;
    const query = async () => {
      if (key !== sequence || !ctx.active()) return;
      const result = await detail.load(runPath + '/' + item.runId, data => {
        const value = run(row.datasetId)(data);
        return value?.runId === item.runId && value.schemaRevision === item.schemaRevision ? value : null;
      }, true);
      if (key !== sequence || !ctx.active()) return;
      if (result) {
        runs.reset((runs.data() ?? []).map(row => row.runId === item.runId ? result : row));
        if (result.status === 'PENDING' || result.status === 'RUNNING') {
          if (--budget > 0) { timer = setTimeout(query, 250); return; }
          setPending(true);
        }
      }
      setPolling(false);
    };
    if (automatic) {
      setPolling(true);
      timer = setTimeout(query, 250);
    } else void query();
  }
  async function start() {
    if (locked() || !enabled().length || !runs.data()) return;
    close();
    const result = await ctx.write(runPath, { schemaRevision: row.schemaRevision }, data => {
      const item = run(row.datasetId)(data);
      return item?.schemaRevision === row.schemaRevision ? item : null;
    });
    if (!result) return;
    runs.reset([result, ...(runs.data() ?? []).filter(item => item.runId !== result.runId)].slice(0, 50));
    inspect(result, true);
  }
  const retry = () => {
    const item = runs.data()?.find(row => row.runId === target);
    if (item) inspect(item);
  };
  void listRules();
  void listRuns();
  return <section>
    <h3>{t['catalog.quality']}</h3>
    <div class="dc-grid">
      <div class="dc-form">
        <h4>{t['catalog.rule']}</h4>
        <label>{t['catalog.ruleType']}
          <select data-testid="quality-rule-type" value={kind()} onChange={change} disabled={locked()}>
            {Object.keys(templates).map(key => <option value={key} selected={key === kind()}>{code(key)}</option>)}
          </select>
        </label>
        <label>{t['catalog.config']}<textarea rows={4} ref={config.ref} onInput={config.input} spellcheck={false}
          data-testid="quality-rule-config" disabled={locked()} /></label>
        <label>{t['catalog.severity']}
          <select data-testid="quality-rule-severity" value={severity()} disabled={locked()}
            onChange={(event: Event) => setSeverity((event.currentTarget as HTMLSelectElement).value)}>
            {levels.map(level => <option value={level} selected={level === severity()}>{code(level)}</option>)}
          </select>
        </label>
        <div class="dc-actions">
          <Action id="quality-create-rule" label={t['catalog.save']} disabled={locked()} run={save} primary />
          <Action id="quality-start-run" label={t['catalog.start']} run={start} disabled={locked() || !enabled().length || !runs.data()} />
        </div>
      </div>
      <div class="dc-form">
        <h4>{t['catalog.enabled']}</h4>
        <Feedback ctx={ctx} source={rules} id="quality-rules" retry={listRules} />
        {rules.data() && !enabled().length ? <p>{t['catalog.noRules']}</p> : null}
        {enabled().length ? <table>
          <thead><tr><th>{t['catalog.ruleType']}</th><th>{t['catalog.severity']}</th><th>{t['catalog.version']}</th></tr></thead>
          <tbody>{enabled().map(item => <tr data-rule-id={item.ruleId}>
            <td data-label={t['catalog.ruleType']}>{code(item.ruleType)}</td>
            <td data-label={t['catalog.severity']}>{code(item.severity)}</td>
            <td data-label={t['catalog.version']}>v{num(item.version)}</td>
          </tr>)}</tbody>
        </table> : null}
      </div>
    </div>
    <h4>{t['catalog.runs']}</h4>
    <Feedback ctx={ctx} source={runs} id="quality-runs" retry={listRuns} />
    {runs.data()?.length === 0 ? <p>{t['catalog.noRuns']}</p> : null}
    {runs.data()?.length ? <table>
      <thead><tr><th>{t['catalog.status']}</th><th>{t['catalog.examined']}</th><th>{t['catalog.failed']}</th>
        <th>{t['catalog.started']}</th><th>{t['catalog.run']}</th></tr></thead>
      <tbody>{(runs.data() ?? []).map(item => <tr data-run-id={item.runId}>
        <td data-label={t['catalog.status']}>{code(item.status)}</td>
        <td data-label={t['catalog.examined']}>{num(item.recordsExamined)}</td>
        <td data-label={t['catalog.failed']}>{num(item.recordsFailed)}</td>
        <td data-label={t['catalog.started']}>{time(item.startedAt)}</td>
        <td data-label={t['catalog.run']}><button type="button" class="dc-link" title={item.runId} disabled={ctx.writing()}
          onClick={() => inspect(item)}>{item.runId.slice(0, 8)}</button></td>
      </tr>)}</tbody>
    </table> : null}
    <Feedback ctx={ctx} source={detail} id="quality-detail" retry={retry} />
    {pending() ? <p role="status">{t['catalog.pending']}</p> : null}
    {detail.data() && !detail.error() ? <section data-testid="quality-run-detail">
      <header><h4>{t['catalog.run']} · {code(detail.data()?.status ?? '')}</h4>
        <Action id="quality-close" label={t['catalog.close']} run={close} />
      </header>
      <p>{t['catalog.schema']} r{num(detail.data()!.schemaRevision)} · {t['catalog.examined']} {num(detail.data()!.recordsExamined)}
        · {t['catalog.failed']} {num(detail.data()!.recordsFailed)} · {detail.data()?.ruleSetDigest}</p>
      {(detail.data()?.results ?? []).map(result => <div>
        <strong>{code(result.status)}</strong> · <code>{result.ruleId}</code> v{num(result.ruleVersion)}
        <pre tabindex={0}>{json(result.summary)}</pre>
      </div>)}
    </section> : null}
  </section>;
}
