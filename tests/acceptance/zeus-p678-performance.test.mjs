import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replayAttempts, replayLifetime } from './zeus-p678-performance.mjs';

// In-memory verifier fixtures only. These rows are never written as run evidence.
function series(mode, last = 108) {
  const full = mode === 'full' || mode === 'extended';
  const diagnostic = full ? undefined : mode;
  const rounds = mode === 'extended' ? 80 : 20;
  const plugin = full || mode === 'plugin' || mode === 'mixed';
  const node = full || mode === 'node' || mode === 'mixed';
  const utc = ms => new Date(1000 + ms).toISOString();
  const sample = i => {
    const mounted = 3 + (plugin ? i : 0);
    return { utc: utc(i * 90000), usedSize: i > rounds - 5 ? last : 100, documents: 2,
      nodes: 120, jsEventListeners: 4, pending: 0, timers: 0, intervals: 1, roots: 0,
      mounted, blocked: mounted, detached: mounted, aborted: mounted, late: 0,
      activeViews: 0, reads: 2 * mounted, documentsLoaded: 1 };
  };
  const duration = rounds * 90000, growth = last / 100 - 1;
  return [
    { stage: 'warmup', version: 'test', full, diagnostic, utc: utc(-1) },
    sample(0), { stage: 'measure', rounds, duration, utc: utc(0) },
    ...Array.from({ length: rounds }, (_, i) => sample(i + 1)),
    ...(rounds === 80 ? [{ stage: 'trend', cumulative: growth, segments: [0, 0, 0, growth], utc: utc(duration) }] : []),
    { stage: 'result', switches: node ? 5 * rounds : 0, extensions: plugin ? rounds : 0,
      elapsed: duration, growth, full, diagnostic, utc: utc(duration) },
  ];
}

test('diagnostics cannot substitute for a gate or another workload', () => {
  for (const mode of ['idle', 'node', 'plugin', 'mixed', 'full', 'extended']) {
    assert.equal(replayLifetime(series(mode), mode).checkpoints, mode === 'extended' ? 80 : 20);
    for (const other of ['idle', 'node', 'plugin', 'mixed', 'full', 'extended']) {
      if (mode !== other) assert.throws(() => replayLifetime(series(mode), other));
    }
  }
});

test('rejects repeated checkpoints, short runs, late views and misreported growth', () => {
  for (const tamper of [
    rows => { rows[5].utc = rows[4].utc; },
    rows => rows.splice(7, 1),
    rows => { rows[8].activeViews = 1; },
    rows => { rows[9].pending = 1; },
    rows => { rows[11].aborted--; },
    rows => { rows.at(-1).growth = 0; },
  ]) {
    const rows = series('full');
    tamper(rows);
    assert.throws(() => replayLifetime(rows, 'full'));
  }
});

test('keeps the 5% engineering target separate from both 10% gates', () => {
  for (const mode of ['full', 'extended']) {
    assert(replayLifetime(series(mode), mode).growth > 0.05);
    assert.throws(() => replayLifetime(series(mode, 111), mode));
  }
});

test('cross-checks the recorded attempt against the full raw timeline and counters', () => {
  for (const mode of ['node', 'mixed', 'full', 'extended']) {
    const rows = series(mode);
    const result = rows.at(-1);
    const trial = { samples: rows[2].rounds, started: rows[0].utc, ended: result.utc,
      segments: mode === 'extended' ? rows.at(-2).segments : [result.growth] };
    assert.equal(replayLifetime(rows, mode, trial).end, trial.ended);
    for (const bad of [{ started: rows[1].utc }, { ended: rows[1].utc }, { segments: [0] }, { samples: 19 }]) {
      assert.throws(() => replayLifetime(rows, mode, { ...trial, ...bad }));
    }
    for (const key of ['jsEventListeners', 'documents', 'nodes', 'intervals']) {
      const copy = structuredClone(rows);
      copy[3][key] = -1;
      assert.throws(() => replayLifetime(copy, mode, trial));
    }
  }
});

test('keeps each failed diagnostic separate and rejects overlap, relabelling and hidden failures', () => {
  const attempts = [], ledger = {}, files = {};
  const raw = name => name === 'attempts.json'
    ? JSON.stringify({ scope: 'LIFETIME_ATTEMPTS', attempts }) : files[name];
  function add(mode, failed) {
    const group = ['full', 'extended'].includes(mode) ? mode : 'diagnostic-' + mode;
    const trial = attempts.filter(row => row.mode === group).length + 1;
    const name = group + '-attempt-' + trial;
    const file = (failed ? name : mode) + '.jsonl';
    const rows = series(mode);
    if (failed) {
      for (const row of rows) row.utc = new Date(Date.parse(row.utc) - 3600000).toISOString();
    }
    const folder = group + '.trial' + trial;
    const result = rows.at(-1);
    const item = { name, mode: group, trial, file, samples: rows[2].rounds, opsHtml: 'fixture',
      logSha256: '1'.repeat(64), sourceLog: folder + '/test.log', source: folder + '/data/samples.jsonl',
      started: rows[0].utc, ended: result.utc, sha256: 'fixture-' + file,
      segments: mode === 'extended' ? rows.at(-2).segments : [result.growth] };
    if (failed) {
      attempts.push({ ...item, state: 'FAILED', exit: 1, retry: 'RESTORE_TEMP_SPACE_SAME_CADENCE',
        issues: ['ENOSPC_ON_BROWSER_CLOSE'] });
    } else {
      attempts.push({ ...item, state: 'PASSED', exit: 0, issues: [] });
      ledger[mode] = { opsHtml: item.opsHtml, sha256: item.sha256 };
    }
    files[file] = rows.map(row => JSON.stringify(row)).join('\n');
  }
  add('node', true);
  for (const mode of ['idle', 'node', 'plugin', 'mixed', 'full', 'extended']) add(mode, false);
  const { memory, history } = replayAttempts(raw, ledger);
  assert.equal(history.retries.length, 1);
  assert(history.retries[0].observationOnly.end < memory.node.start);
  const original = attempts[0];
  for (const update of [
    { issues: ['HEAP_GATE_FAILED'] }, { state: 'PASSED' }, { mode: 'diagnostic-idle' },
    { trial: 2 }, { source: 'another/data/samples.jsonl' }, { retry: 'UNKNOWN' },
  ]) {
    attempts[0] = { ...original, ...update };
    assert.throws(() => replayAttempts(raw, ledger));
  }
  const node = attempts.find(row => row.file === 'node.jsonl');
  attempts[0] = { ...original, started: node.started, ended: node.ended };
  files[original.file] = files[node.file];
  assert.throws(() => replayAttempts(raw, ledger), /overlapping retry/);
});
