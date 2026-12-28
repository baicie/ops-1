import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { fixture, issuer } from './fixtures.mjs';
import { createPlugin } from './server.mjs';

const action = '/internal/http-probe/v1/run';
const health = '/_opsweave/health/';
const info = '/_opsweave/runtime/v1/info';
const headers = { 'content-type': 'application/json' };

async function setup(t, options = {}) {
  const authority = issuer();
  const env = { ...authority.env, ...options.env };
  const calls = [];
  const cancelled = [];
  const probe = async (call, { signal }) => {
    calls.push(call);
    if (options.block) await new Promise((_, reject) =>
      signal.addEventListener('abort', () => {
        cancelled.push(call.attemptId);
        reject(signal.reason);
      }, { once: true }));
    if (options.fail) throw new Error('private diagnostic');
    return { attemptId: call.attemptId, occurredAt: new Date().toISOString(), durationMs: 9,
      outcome: 'HTTP_RESPONSE', httpStatus: 503 };
  };
  const { server, drain } = createPlugin({ env, probe });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    drain();
    server.close();
    server.closeAllConnections();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  async function request(path, init) {
    const res = await fetch(base + path, { signal: AbortSignal.timeout(3000), ...init });
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const raw = await res.text();
    assert.ok(Buffer.byteLength(raw) <= 2048);
    const body = JSON.parse(raw);
    if (res.status >= 400) {
      assert.deepEqual(body, { code: body.code, message: body.code,
        requestId: res.headers.get('x-opsweave-request-id'), retryable: [429, 503].includes(res.status) });
    }
    return { status: res.status, body };
  }
  function post(ticket = authority.issue(), init) {
    return request(action, { method: 'POST', headers, body: JSON.stringify({ ticket }), ...init });
  }
  return { ...authority, calls, cancelled, env, request, post, drain };
}

test('Runtime v1 info and health stay ready when a target itself reports HTTP 503', async t => {
  const { request, post, env, issue, calls } = await setup(t);
  for (const path of ['live', 'ready', 'startup']) assert.equal((await request(health + path)).status, 200);
  assert.deepEqual((await request(info)).body, {
    pluginId: fixture.manifest.id, version: fixture.manifest.version, runtimeProtocol: 'http-json-v1',
    capabilityDigest: env.OPSWEAVE_CAPABILITY_DIGEST, buildDigest: env.OPSWEAVE_BUILD_DIGEST,
  });
  const ticket = issue();
  const { status, body } = await post(ticket);
  assert.equal(status, 200);
  assert.equal(body.httpStatus, 503);
  assert.equal(body.outcome, 'HTTP_RESPONSE');
  assert.equal(body.attemptId, calls[0].attemptId);
  assert.deepEqual(Object.keys(body).sort(), Object.keys(fixture.valid.ProbeResult).sort());
  assert.equal((await post(ticket)).status, 409);
  assert.equal(calls.length, 1);
  assert.equal((await request(health + 'ready')).status, 200);
});

test('misconfigured or overprivileged deployment never becomes ready or accepts a ticket', async t => {
  for (const env of [
    { OPSWEAVE_AUTOMATION_PUBLIC_KEY: '' }, { OPSWEAVE_INSTANCE_ID: 'invalid' },
    { OPSWEAVE_PLUGIN_SECRETS: '{}' }, { OPSWEAVE_PLUGIN_DATABASE_URL: 'forbidden' },
    { OPSWEAVE_VERSION: '0.0.2' }, { OPSWEAVE_EVIDENCE_ADAPTER_SECRET: 'forbidden' },
    { OPSWEAVE_CAPABILITY_TOKENS: '{"forbidden":true}' }, { OPSWEAVE_CAPABILITY_DIGEST: 'bad' },
    { OPSWEAVE_HTTP_PROBE_CA_SHA256: 'invalid' },
  ]) {
    const { request, post, calls } = await setup(t, { env });
    assert.equal((await request(health + 'live')).status, 200);
    for (const path of [health + 'startup', health + 'ready', info]) {
      assert.equal((await request(path)).status, 503);
    }
    assert.equal((await post()).body.code, 'PROBE_NOT_READY');
    assert.equal(calls.length, 0);
  }
  const restored = await setup(t, { env: { OPSWEAVE_CAPABILITY_TOKENS: '{}' } });
  assert.equal((await restored.post()).status, 200);
});

test('only the private route can consume a single signed request', async t => {
  const { request, post, calls, issue } = await setup(t);
  const ticket = issue();
  for (const path of ['/api/http-probe/run', '/api/http-probe' + action, action + '?extra=1', action + '/']) {
    assert.equal((await request(path, { method: 'POST', headers, body: JSON.stringify({ ticket }) })).status, 404);
  }
  assert.equal((await request(action)).status, 404);
  const body = JSON.stringify({ ticket });
  for (const change of [
    { body: '' }, { body: 'invalid' }, { body: ' '.repeat(8193) },
    { body: '{"ticket":"x",' + body.slice(1) }, { body: JSON.stringify({ ticket, path: '/' }) },
    { headers: { 'content-type': 'text/plain' } }, { headers: { ...headers, 'content-encoding': 'gzip' } },
  ]) {
    assert.equal((await post(ticket, change)).status, 401);
  }
  assert.equal((await post('invalid', { headers: { ...headers, 'x-opsweave-user-role': 'admin' } })).status, 401);
  assert.equal((await post(issue({ destination: { ipv4: '127.0.0.1' } }))).status, 403);
  assert.equal((await post(issue({ op: 'DELETE' }))).status, 403);
  assert.equal((await post(issue({}, Date.now() - 5000))).status, 401);
  assert.equal(calls.length, 0);
  assert.equal((await post(ticket)).status, 200);
  assert.equal(calls.length, 1);
});

test('transport exceptions never leak diagnostics or become a target observation', async t => {
  const { post } = await setup(t, { fail: true });
  const response = await post();
  assert.equal(response.status, 503);
  assert.equal(response.body.code, 'PROBE_NOT_READY');
  assert.equal(response.body.httpStatus, undefined);
});

async function waitUntil(check) {
  const end = Date.now() + 2000;
  while (!check()) {
    assert.ok(Date.now() < end, 'timed out waiting for server transition');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('at most four probes, no queue, disconnect cancels the call and drain refuses new work', async t => {
  const { calls, cancelled, post, drain, request } = await setup(t, { block: true });
  const controller = new AbortController();
  const first = post(undefined, { signal: controller.signal });
  await waitUntil(() => calls.length === 1);
  const remaining = [post(), post(), post()];
  await waitUntil(() => calls.length === 4);
  assert.equal((await post()).status, 429);
  assert.equal(calls.length, 4);
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  await waitUntil(() => cancelled.length === 1);
  const replacement = post();
  await waitUntil(() => calls.length === 5);
  drain();
  for (const response of await Promise.all([...remaining, replacement])) assert.equal(response.status, 503);
  assert.equal((await request(health + 'ready')).status, 503);
  assert.equal((await post()).status, 503);
  assert.equal(calls.length, 5);
  assert.equal(cancelled.length, 5);
});
