import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifySite } from './check-p3-site.mjs';

// CI checks a historical exercise. The CLI also checks the current sources.
const data = JSON.parse(readFileSync(new URL('../../docs/design/ops-web-zeus/p3-site-acceptance.json', import.meta.url)));
const check = d => verifySite(d, false);
const event = (d, name, n = 0) => d.events.filter(e => e.event === name)[n];

test('one isolated site, a single deployment, four settled attempts and 24 screenshots', () => {
  const report = check(data);
  assert.equal(report.hits, 4);
  assert.equal(report.images, 24);
  assert.equal(report.releaseApproval, false);
});
for (const [reason, alter] of Object.entries({
  'wrong host': d => { d.run.hostOrdinal = 2; },
  'forged release': d => { d.signed.release.publisher = 'foreign'; },
  'substituted probe layer': d => { d.signed.manifests['http-probe'].layers.pop(); },
  'substituted target': d => { d.signed.signatures['p3-target'] = d.signed.signatures['http-probe']; },
  'changed cached repository': d => { event(d, 'immutable').ref = 'other'; },
  'unverified bundle': d => { event(d, 'deployed').signatureState = 'UNKNOWN'; },
  'system engine': d => { event(d, 'fresh').rootless = false; },
  'missing egress control': d => { event(d, 'egress').blocked = 0; },
  'untested closed port': d => { event(d, 'egress').listening.pop(); },
  'changed identity': d => { event(d, 'runtime', 4).id = '0'.repeat(64); },
  'published port': d => { event(d, 'runtime', 2).publishedPorts = 1; },
  'non-enforcing profile': d => { event(d, 'runtime', 3).profileEnforced = false; },
  'extra scheduled request on denial': d => { event(d, 'denied').attempts = 1; },
  'repeated attempt': d => { event(d, 'settled', 1).attemptId = event(d, 'settled').attemptId; },
  'clock shortcut': d => { event(d, 'settled', 2).scheduledAt = event(d, 'settled', 1).scheduledAt; },
  'browser remained open': d => { event(d, 'ui').closedAt = event(d, 'settled', 1).claimedAt; },
  'no independent service hit': d => { event(d, 'target-trace').data.pop(); },
  'extra request at shutdown': d => { event(d, 'target-exit-trace').rows.push({event:'hit'}); },
  'fake timeout': d => { event(d, 'settled', 2).reason = 'PROBE_UNAVAILABLE'; },
  'cleared on timeout': d => { event(d, 'ui', 2).alert = null; },
  'old HTTP result': d => { event(d, 'ui', 2).lastHttpAt = event(d, 'settled').occurredAt; },
  'no recovery': d => { event(d, 'ui', 3).alert = 'active'; },
  'missing screenshot': d => { delete d.images['timeout-390-dark.png']; },
  'reader retains access': d => { event(d, 'stopped').readerAfterRevoke = 200; },
  'skipped next slot': d => { event(d, 'stopped').nextSlotChecked = false; },
  'network left behind': d => { event(d, 'isolated-clean').networkGone = false; },
  'host changed': d => { d.post.sameRunningInventory = false; },
  'live signing keys': d => { d.closed.testSigningKeysRemoved = false; },
  'release sign-off': d => { d.releaseApproval = true; },
})) {
  test('rejects ' + reason, () => {
    const d = structuredClone(data);
    alter(d);
    assert.throws(() => check(d));
  });
}
