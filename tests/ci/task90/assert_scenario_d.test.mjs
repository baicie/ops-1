import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ASSERT = new URL('./assert_scenario_d.mjs', import.meta.url).pathname;
function runFile(document) {
  const dir = mkdtempSync(join(tmpdir(), 'scenario-d-'));
  const path = join(dir, 'run.json');
  writeFileSync(path, JSON.stringify(document));
  return spawnSync(process.execPath, [ASSERT, path], { encoding: 'utf8' });
}
function validRun() {
  const zabbixEvidence = '11111111-1111-4111-8111-111111111111';
  const promEvidence = '22222222-2222-4222-8222-222222222222';
  return {
    runId: '33333333-3333-4333-8333-333333333333',
    status: 'SUCCEEDED',
    adapter: 'HTTP_OPENAI_COMPATIBLE',
    synthetic: false,
    toolInvocations: [
      { invocationId: 'a', tool: 'query_metrics', outcome: 'OK', arguments: { sourceRef: 'zbx' }, evidenceRefs: [zabbixEvidence] },
      { invocationId: 'b', tool: 'query_metrics', outcome: 'OK', arguments: { sourceRef: 'prom' }, evidenceRefs: [promEvidence] },
    ],
    hypotheses: [
      {
        stance: 'SUPPORTED',
        supportingEvidence: [{ evidenceId: zabbixEvidence }, { evidenceId: promEvidence }],
        contradictingEvidence: [],
      },
    ],
    reportSnapshot: { schemaVersion: 'opsweave.investigation-report/v1' },
  };
}
test('two distinct sources with cited Evidence pass', () => {
  const result = runFile(validRun());
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).verdict, 'DUAL_SOURCE_BOUNDED_INVESTIGATION_VERIFIED');
});
test('one source twice is rejected', () => {
  const run = validRun();
  run.toolInvocations[1].arguments.sourceRef = 'zbx';
  const result = runFile(run);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /same source/);
});
test('a final answer citing only one source is rejected', () => {
  const run = validRun();
  run.hypotheses[0].supportingEvidence = run.hypotheses[0].supportingEvidence.slice(0, 1);
  const result = runFile(run);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /cites 1 evidence|both sources/);
});
test('a synthetic adapter run is rejected', () => {
  const run = validRun();
  run.adapter = 'TEST_FIXTURE';
  assert.notEqual(runFile(run).status, 0);
});
test('a query without Evidence is rejected', () => {
  const run = validRun();
  run.toolInvocations[1].evidenceRefs = [];
  assert.notEqual(runFile(run).status, 0);
});
