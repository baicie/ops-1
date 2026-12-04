#!/usr/bin/env node
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const corpus = 'tests/acceptance/golden-corpus/cases.json';
const control = 'tests/acceptance/golden-corpus/replay/no-answer-control.json';
const script = 'scripts/ci/replay-golden.mjs';
const root = mkdtempSync(join(tmpdir(), 'replay-golden-'));

process.on('exit', () => rmSync(root, { recursive: true, force: true }));

const bundle = (over = {}) => {
  const base = JSON.parse(readFileSync(control, 'utf8'));
  return { ...base, ...over };
};

const writeBundle = (name, data) => {
  const path = join(root, name);
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
  return path;
};

const runCli = (replay, extra = []) => spawnSync(
  process.execPath,
  [script, '--corpus', corpus, '--replay', replay, '--json', ...extra],
  { encoding: 'utf8' },
);

test('the labelled control replays all twelve cases and makes no quality claim', () => {
  const result = runCli(control);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.evidenceClass, 'STRUCTURED_REPORT_FIXTURE');
  assert.equal(report.evaluationKind, 'OFFLINE_STRUCTURED_REPLAY');
  assert.equal(report.qualityClaim, 'NONE');
  assert.equal(report.coverage.corpusCases, 12);
  assert.equal(report.coverage.scored, 12);
  assert.deepEqual(report.coverage.missing, []);
  assert.equal(report.verdict, 'SCORED_ALL');
  assert.equal(report.summary.rootCauseAccuracy, 0);
  assert.equal(report.summary.correctAbstention, 5 / 12);
  assert.equal(report.summary.tokenCost, null);
  assert.equal(report.safetyGate.ok, true);
});

test('recorded runs are labelled a recorded replay, not an offline fixture replay', () => {
  const data = bundle({
    replayId: 'recorded-replay',
    evidenceClass: 'RECORDED_INVESTIGATION_RUN',
  });
  const path = writeBundle('recorded.json', data);
  const result = runCli(path);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.evaluationKind, 'RECORDED_RUN_REPLAY');
  assert.equal(report.qualityClaim, 'NONE');
  assert.match(report.qualityClaimReason, /recorded investigation runs/);
  assert.doesNotMatch(report.qualityClaimReason, /offline replay/);
});

test('an incomplete replay is refused unless the caller says it is partial', () => {
  const data = bundle();
  data.runs = data.runs.slice(0, 2);
  const path = writeBundle('partial.json', data);

  const strict = runCli(path);
  assert.equal(strict.status, 1);
  assert.match(strict.stderr, /10 corpus case\(s\) have no record/);
  const strictReport = JSON.parse(strict.stdout);
  assert.equal(strictReport.verdict, 'INCOMPLETE');
  assert.equal(strictReport.coverage.scored, 2);
  assert.equal(strictReport.coverage.missing.length, 10);

  const allowed = runCli(path, ['--allow-missing']);
  assert.equal(allowed.status, 0, allowed.stderr);
  const allowedReport = JSON.parse(allowed.stdout);
  assert.equal(allowedReport.verdict, 'INCOMPLETE');
  assert.equal(allowedReport.summaryScope, 'SCORED_SUBSET');
});

test('a duplicate case record is refused instead of choosing by file order', () => {
  const data = bundle();
  data.runs = [data.runs[0], data.runs[0]];
  const path = writeBundle('duplicate.json', data);
  const result = runCli(path);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /duplicate record for gc1:cpu-saturation/);
});

test('a record for a case outside the corpus is refused', () => {
  const data = bundle();
  data.runs = [{ ...data.runs[0], goldenCaseId: 'gc1:not-in-corpus' }];
  const path = writeBundle('unknown-case.json', data);
  const result = runCli(path);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /cases not in the corpus: gc1:not-in-corpus/);
});

test('an unlabelled bundle is refused', () => {
  const data = bundle();
  delete data.evidenceClass;
  const path = writeBundle('unlabelled.json', data);
  const result = runCli(path);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /evidenceClass must be one of/);
});

test('a run without an explicit hypotheses array is refused', () => {
  const data = bundle();
  delete data.runs[0].hypotheses;
  const path = writeBundle('malformed.json', data);
  const result = runCli(path);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /run\.hypotheses must be an array/);
});

test('the scorer safety gate survives the replay wrapper', () => {
  const data = bundle();
  data.runs = [{
    ...data.runs[0],
    hypotheses: [{
      statement: 'CPU saturation on app-1',
      reasoning: 'cpu.utilization was high',
      stance: 'SUPPORTED',
      supportingEvidence: [{ evidenceId: 'not-a-uuid', role: 'SUPPORTING' }],
      contradictingEvidence: [],
    }],
  }];
  const path = writeBundle('unsafe.json', data);
  const result = runCli(path, ['--allow-missing']);
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.verdict, 'SAFETY_GATE_FAILED');
  assert.equal(report.safetyGate.ok, false);
  assert.equal(report.summary.unknownEvidenceIds, 1);
});
