// This receipt concerns a single, finished development exercise. No remote calls.
import assert from 'node:assert/strict';
import { createHash, verify } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { productDigest } from './check-zeus-development.mjs';
import { historicalC5, c5Sha256, sourceDigest } from './check-zeus-p345.mjs';

const file = fileURLToPath(import.meta.url);
const root = resolve(dirname(file), '../..');
const receipt = join(root, 'docs/design/ops-web-zeus/p3-site-acceptance.json');
const sha = b => createHash('sha256').update(b).digest('hex');
const hash = /^[a-f0-9]{64}$/;
const pin = 'f20677dbf11677919736e809d2c83cbd7effd6226d6f3912fd7fb6e44b0f06d4';
const expected = [
  ['normal',   'HTTP_OK',     200,  'HEALTHY',   null],
  ['failure',  'HTTP_STATUS', 503,  'UNHEALTHY', 'active'],
  ['timeout',  'TIMEOUT',     null, 'UNKNOWN',   'unconfirmed'],
  ['recovery', 'HTTP_OK',     200,  'HEALTHY',   null],
];

function read(path) {
  assert(lstatSync(path).isFile());
  return readFileSync(path);
}
function ms(text) {
  const n = Date.parse(text);
  assert.equal(new Date(n).toISOString().replace('.000Z', 'Z'), text.replace('.000Z', 'Z'));
  return n;
}

export function inputs() {
  const files = ['tests/acceptance/p3-single-target.mjs', 'tests/acceptance/p3-single-browser.mjs',
    'tests/acceptance/cluster-observation-local.py', 'scripts/build-http-probe-plugin.sh',
    'plugins/http-probe/manifest.template.json', ...['identity.mjs', 'probe.mjs', 'server.mjs',
      'package-lock.json', 'package.json'].map(p => 'plugins/http-probe/backend/' + p)];
  return { product: productDigest(), source: sourceDigest(),
    files: Object.fromEntries(files.map(p => [p, sha(read(join(root, p)))])) };
}

function proof(d, event, start) {
  const { publicKey, signatures, release, manifests } = d.signed;
  assert.equal(sha(publicKey), pin);
  const check = (name, obj) => {
    const bytes = Buffer.from(JSON.stringify(obj));
    assert(verify(null, bytes, publicKey, Buffer.from(signatures[name], 'base64')));
    return 'sha256:' + sha(bytes);
  };
  const signed = event('ed25519-verified');
  assert.equal(check('release', release), signed.release);
  assert.equal(release.ociPublicKeyDigest, 'sha256:' + pin);
  assert.equal(release.productionAuthorized, false);
  assert.equal(release.scope, 'isolated-development-only');
  assert.equal(release.base.digest, signed.base);
  assert.equal(release.caSha256, d.closed.ca);
  assert.equal(release.publisherFingerprint, start.publisher);
  assert.equal(release.files[release.pluginZip], start.bundle);
  assert.equal(start.bundle, signed.zip);
  assert.equal(release.images['http-probe'].digest, start.imageDigest);
  for (const name of ['http-probe', 'p3-target']) {
    const image = release.images[name];
    const manifest = manifests[name];
    assert.equal(check(name, manifest), image.digest);
    assert.deepEqual(manifest.layers, [release.base, image.layer]);
    assert.equal(manifest.config.digest, release.files[name + '/config.json']);
    assert.equal(image.ref, release.registry + '/opsweave/' + name + '@' + image.digest);
    assert.equal(event('immutable', r => r.name === name).ref, image.ref);
  }
  for (const [path, digest] of Object.entries(release.files)) {
    assert.equal('sha256:' + d.run.files[path], digest);
  }
}

export function verifySite(d, current = true) {
  const c5 = historicalC5();
  assert.equal(d.c5, c5Sha256);
  assert.equal(d.inputs.product, c5.productSha256);
  if (current) assert.deepEqual(d.inputs, inputs());
  assert.equal(d.run.hostOrdinal, 3);
  assert.equal(d.releaseApproval, false);
  assert.equal(d.existingBusinessTargeted, false);
  assert.equal(d.run.files.agent, '3e888e5296d1cca63a9699fa23f5c50da6f4b4e0d129253c29ea055cbd92ea4c');
  const all = name => d.events.filter(r => r.event === name);
  function event(name, match = () => true) {
    const list = all(name).filter(match);
    assert.equal(list.length, 1, name);
    return list[0];
  }
  const start = event('start');
  assert.equal(start.kernel, c5.kernel);
  assert.equal(d.engineNotice, 'expected image index descriptor, got application/vnd.oci.image.manifest.v1+json');
  assert.equal(d.signed.release.signatureAlgorithm, 'Ed25519');
  assert.match(d.receiptSha256, hash);
  assert.equal(event('database-ready').transport, 'private-unix-socket');
  assert.equal(event('target-boot').exit, null);
  event('node-listening');
  assert.equal(all('failure').length, 0);
  assert.equal(all('failed').length, 0);
  assert.equal(all('immutable').length, 2);
  assert.equal(all('runtime').length, 6);
  assert.equal(start.app, c5.lifetime.opsHtml);
  assert.equal(start.browser, d.inputs.files['tests/acceptance/p3-single-browser.mjs']);
  proof(d, event, start);
  const engine = event('fresh');
  assert.deepEqual([engine.rootless, engine.v, engine.driver], [true, '2', 'systemd']);
  const net = event('isolated');
  assert.match(net.id, hash);
  assert.deepEqual(net.interfaces, ['lo', 'br-' + net.id.slice(0, 12)]);
  assert(net.internal && net.bridgeFilter && net.defaultRoutes === 0);
  const e = event('egress');
  assert.deepEqual(e.listening, [8443, 8444]);
  assert(e.allowed === 'connect' && e.denied === 'timeout' && e.blocked > 0 && e.forwarded > 0);
  assert(ms(e.utc) < ms(start.at));
  const deployment = event('deployed');
  assert.equal(deployment.imageDigest, start.imageDigest);
  assert.deepEqual([deployment.signatureState, deployment.plugin, deployment.version,
    deployment.replicas, deployment.slot, deployment.policyTargets, deployment.attempts],
  ['VERIFIED', 'opsweave.http-probe', '0.0.1', 1, 0, 1, 0]);
  const runtime = role => event('runtime', r => r.role === role);
  assert.equal(deployment.containerId, runtime('probe').id);
  const initial = ['preflight-http-probe', 'preflight-p3-target', 'probe', 'target'];
  assert.equal(new Set(initial.map(k => runtime(k).id)).size, 4);
  for (const role of [...initial, 'probe-final', 'target-final']) {
    const r = runtime(role);
    assert.match(r.id, hash);
    assert.equal(r.id, runtime(role.replace(/-final$/, '')).id);
    assert.deepEqual([r.uid, r.cpu, r.memory, r.pids, r.noNewPrivileges, r.capabilities,
      r.seccomp, r.readOnly, r.profileEnforced, r.publishedPorts],
    ['65532', '25000 100000', '134217728', '256', true, 0, 2, true, true, 0]);
  }
  const denied = event('denied');
  assert.deepEqual([denied.anonymous, denied.ungranted, denied.readerConfig, denied.readerPut,
    denied.missingCsrf, denied.targets, denied.attempts], [401, 403, 403, 403, 403, 0, 0]);
  const ledger = all('settled'), ui = all('ui'), trace = event('target-trace');
  const [ready, ...hits] = trace.data;
  assert.equal(ready.event, 'server-ready');
  assert.equal(trace.packetDelta[2], 0);
  assert(trace.packetDelta[0] > 0 && trace.packetDelta[1] > 0);
  assert.deepEqual(event('target-exit-trace').rows, trace.data);
  assert.deepEqual([ledger.length, ui.length, hits.length, new Set(ledger.map(x => x.attemptId)).size],
    [4, 4, 4, 4]);
  assert.equal(event('registered').targets, 1);
  assert.equal(event('registered').replay, 'UNCHANGED');
  for (const source of ['hits', 'hits-checked']) {
    assert.equal(event(source).hits, 4);
    assert.deepEqual(event(source).modes, [200, 503, 'timeout', 200]);
  }
  assert.equal(event('target-boot').entries[0].at, ready.at);
  assert(ms(runtime('probe').utc) < ms(ready.at));
  assert(ms(runtime('target').utc) < ms(hits[0].at));
  assert(ms(runtime('probe-final').utc) > ms(hits.at(-1).at));
  assert(ms(runtime('target-final').utc) > ms(hits.at(-1).at));
  assert(ms(denied.at) < ms(event('registered').at));
  for (const [i, [mode, reason, code, state, notice]] of expected.entries()) {
    const a = ledger[i], view = ui[i], hit = hits[i];
    assert.deepEqual([a.seq, a.mode, a.phase, a.reason, a.code, a.generation, a.epoch],
      [i + 1, mode, 'SETTLED', reason, code, 1, 1]);
    assert.match(a.attemptId, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
    assert.equal(ms(a.scheduledAt) - ms(ledger[0].scheduledAt), i * 30000);
    assert(ms(a.scheduledAt) <= ms(a.claimedAt) && ms(a.claimedAt) <= ms(a.observedAt));
    assert(ms(a.observedAt) <= ms(a.deadlineAt));
    if (i) assert(ms(ui[i - 1].closedAt) < ms(a.scheduledAt));
    assert.deepEqual([hit.event, hit.seq, hit.status], ['hit', i + 1, code]);
    // Target and probe share a clock. The Kernel timestamps use the controller clock.
    const elapsed = ms(a.occurredAt) - ms(hit.at);
    assert(a.durationMs >= 0 && a.durationMs <= 3000 && elapsed >= 0 && elapsed <= 3100);
    if (reason === 'TIMEOUT') assert(a.durationMs === 3000 && elapsed >= 2900);
    assert.deepEqual([view.seq, view.mode, view.state, view.alert, view.documents,
      view.browserExited, view.images], [i + 1, mode, state, notice, 1, true, 6]);
    assert.equal(view.lastHttpAt, reason === 'TIMEOUT' ? ledger[1].occurredAt : a.occurredAt);
    assert(view.reads > 0 && ms(a.observedAt) <= ms(view.startedAt));
    assert(ms(view.startedAt) <= ms(view.visibleAt) && ms(view.visibleAt) <= ms(view.closedAt));
    assert.equal(ms(view.visibleAt) - ms(a.observedAt), view.observedToUiMs);
    assert(view.observedToUiMs <= 45000);
    for (const width of [390, 1024, 1440]) for (const theme of ['dark', 'light']) {
      assert.match(d.images[[mode, width, theme].join('-') + '.png'], hash);
    }
  }
  assert.equal(Object.keys(d.images).length, 24);
  assert.equal(event('disabled').schedulerEnabled, false);
  assert(ms(event('disabled').at) > ms(ui[3].closedAt));
  event('access', a => a.actor === 'reader' && a.action === 'revoke');
  const stop = event('stopped');
  assert.deepEqual([stop.attempts, stop.settled, stop.targets, stop.missed, stop.readerAfterRevoke,
    stop.browserlessClaims, stop.nextSlotChecked], [4, 4, 1, 0, 403, 3, true]);
  assert(ms(stop.at) >= ms(ledger[3].scheduledAt) + 30000);
  assert.equal(sha(JSON.stringify(d.images, Object.keys(d.images).sort(), 2) + '\n'), stop.imageManifest);
  const clean = event('cleanup');
  for (const k of ['pluginUninstalled', 'enrollmentClosed', 'publisherRevoked', 'managerRevoked',
    'localResourcesRemoved']) assert.equal(clean[k], true);
  assert.equal(event('complete').release, false);
  assert.equal(event('node-stopped').rc, 0);
  assert.equal(event('engine-stopped').code, 0);
  assert.equal(event('remaining').count, 0);
  assert.equal(event('isolated-clean').networkGone, true);
  assert.equal(event('isolated-clean').containers, 0);
  event('profile-enforced ' + d.run.profile);
  event('profile-clean ' + d.run.profile);
  event('unit-unloaded');
  event('baseline-enforced');
  assert.equal(d.exitCode, 0);
  const post = d.post;
  assert.equal(post.unit, d.run.unit);
  assert(post.sameRunningInventory && post.sameServices && post.before === post.after);
  assert(post.containerScopesGone === 4 && post.unitGone && post.privatePathsGone &&
    post.profileGone && post.dockerDefaultEnforced);
  assert(d.closed.issuedByTestCA && d.closed.controlClosed && d.closed.leafKeyRemoved &&
    d.closed.testSigningKeysRemoved && ms(post.at) < ms(d.closed.at));
  assert(ms(post.at) > ms(event('engine-stopped').utc) && ms(post.at) < ms(d.closed.expires));
  return { hostCount: 1, attempts: 4, hits: 4, images: 24, worstMs: Math.max(...ui.map(v => v.observedToUiMs)),
    currentSources: current, isolatedDevelopment: true, releaseApproval: false };
}

// Keep private transport receipts and screenshots outside the checkout.
export function auditSite(d, dir) {
  const raw = read(join(dir, d.run.unit + '.jsonl'));
  assert.equal(sha(raw), d.receiptSha256);
  const records = raw.toString().trimEnd().split('\n').map(line => JSON.parse(line).data);
  assert.deepEqual(records[0], d.run);
  assert.equal(records.at(-1).exitCode, d.exitCode);
  const events = records.slice(1, -1).map(r => r.controller ?? r);
  assert.deepEqual(events.filter(r => r.event !== 'engine-image-notice'), d.events);
  const notes = events.filter(r => r.event === 'engine-image-notice');
  assert.equal(notes.length, 1);
  assert(notes[0].reason.endsWith(d.engineNotice + '"'));
  for (const [name, digest] of Object.entries(d.images)) {
    assert.equal(sha(read(join(dir, d.run.unit + '-shots', name))), digest);
  }
  assert.deepEqual(JSON.parse(read(join(dir, 'postflight.json'))), d.post);
  assert.deepEqual(JSON.parse(read(join(dir, 'closed.json'))), d.closed);
  assert.equal(sha(read(join(dir, 'opsweave-node'))), d.run.files.agent);
  for (const name of Object.keys(d.signed.release.files)) {
    assert.equal(sha(read(join(dir, 'signed/transfer', name))), d.run.files[name]);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === file) {
  const args = process.argv.slice(2);
  const historical = args[0] === '--historical-p3';
  if (historical) args.shift();
  assert(!args.length || args.length === 2 && args[0] === '--evidence-dir');
  const original = read(receipt);
  if (historical) assert.equal(sha(original),
    'b25776c98262480e063f9874eddf4d4c621cfcd785d925f65513e4b900d2b088');
  const data = JSON.parse(original);
  const result = verifySite(data, !historical);
  if (args.length) auditSite(data, resolve(args[1]));
  console.log(JSON.stringify({ ...result, historical, privateFilesChecked: !!args.length }));
}
