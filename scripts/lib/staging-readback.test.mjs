#!/usr/bin/env node
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deploymentReaderFromStatus } from './staging-readback.mjs';

const SHA = 'a'.repeat(40);
const D = (n) => `sha256:${String(n).padStart(64, '0')}`;

const status = (over = {}) => ({
  healthy: true,
  served_commit: { sha: SHA, state: 'match' },
  current: {
    sha: SHA,
    digest: D(1),
    active_revision_id: 'rev-1',
    generation: 2,
  },
  business_result: '{"ok":true}',
  ...over,
});

test('TASK-58C a complete host report yields the observed deployment facts', async () => {
  const read = await deploymentReaderFromStatus(status())();
  assert.equal(read.state, 'VERIFIED');
  assert.equal(read.servedCommit, SHA);
  assert.equal(read.imageDigest, D(1));
  assert.equal(read.activeRevisionId, 'rev-1');
  assert.equal(read.generation, 2);
  assert.equal(read.businessResult, '{"ok":true}');
});

test('TASK-58C missing generation or active revision is UNAVAILABLE, not invented', async () => {
  const read = await deploymentReaderFromStatus(status({
    current: { sha: SHA, digest: D(1) },
  }))();
  assert.equal(read.state, 'UNAVAILABLE');
  assert.match(read.reason, /active_revision_id.*generation|generation.*active_revision_id/);
});

test('TASK-58C healthy=false is a MISMATCH, not an acceptance', async () => {
  const read = await deploymentReaderFromStatus(status({ healthy: false }))();
  assert.equal(read.state, 'MISMATCH');
  assert.match(read.reason, /healthy=false/);
});

test('TASK-58C a served-commit state other than match is a MISMATCH', async () => {
  const read = await deploymentReaderFromStatus(status({
    served_commit: { sha: SHA, state: 'mismatch' },
  }))();
  assert.equal(read.state, 'MISMATCH');
  assert.match(read.reason, /served_commit.state=mismatch/);
});

test('P1-1/2 empty business_result and zero generation are UNAVAILABLE, and object business_result is preserved', async () => {
  const emptyBiz = await deploymentReaderFromStatus(status({ business_result: '' }))();
  assert.equal(emptyBiz.state, 'UNAVAILABLE');
  assert.match(emptyBiz.reason, /business_result/);

  const zeroGen = await deploymentReaderFromStatus(status({
    current: { sha: SHA, digest: D(1), active_revision_id: 'rev-1', generation: 0 },
  }))();
  assert.equal(zeroGen.state, 'UNAVAILABLE');
  assert.match(zeroGen.reason, /current\.generation/);

  const objBiz = { caseId: 'staging-platform-readyz-v1', statusCode: 200, body: { status: 'ready', database: 'connected' } };
  const okRead = await deploymentReaderFromStatus(status({ business_result: objBiz }))();
  assert.equal(okRead.state, 'VERIFIED');
  assert.deepEqual(okRead.businessResult, objBiz);
});
