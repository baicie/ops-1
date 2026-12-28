// Test only on ephemeral loopback ports. No certificate files or external DNS.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:https';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTarget, parseConfig } from './p3-single-target.mjs';

const host = 'orders.example.invalid';
const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  .privateKey.export({ format: 'pem', type: 'pkcs8' });
// Both SNI names verify under this disposable cert. Only one is allowed by the server.
const cert = execFileSync('bash', ['-c',
  'openssl req -new -x509 -key <(cat) -subj "/CN=*.example.invalid" -days 1',
], { input: key, encoding: 'utf8' });

async function listen(t, peer = '127.0.0.1') {
  let now = 0;
  const events = [];
  const server = createTarget({ key, cert, peer }, { clock: () => now, report: e => events.push(e) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const port = server.address().port;
  const send = ({ headers, ...options } = {}) => new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, servername: host, ca: cert, agent: false,
      method: 'GET', path: '/health', ...options,
      headers: { Host: host + ':8443', Connection: 'close', ...headers },
    }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.setTimeout(6000, () => req.destroy(new Error('test timeout')));
    req.on('error', reject);
    req.end();
  });
  return { send, events, advance(ms = 30_000) { now += ms; } };
}

test('private address and exact input checks precede CLI bind, errors omit input', () => {
  const valid = { ip: '10.80.0.3', peer: '172.16.0.4', key, cert };
  const line = (patch = {}) => JSON.stringify({ ...valid, ...patch }) + '\n';
  assert.equal(parseConfig(line()).ip, valid.ip);
  assert.equal(parseConfig(line({ ip: '192.168.1.2' })).ip, '192.168.1.2');
  for (const ip of ['127.0.0.1', '0.0.0.0', '::1', 'localhost', '169.254.169.254', '172.32.0.1',
    '192.0.2.1', '10.00.0.1', '::ffff:10.1.2.3', '8.8.8.8', null]) {
    assert.throws(() => parseConfig(line({ ip })));
    assert.throws(() => parseConfig(line({ peer: ip })));
  }
  assert.throws(() => parseConfig(line({ peer: valid.ip })));
  assert.throws(() => parseConfig(line({ port: 443 })));
  for (const input of [line({ ip: '127.0.0.1' }), 'private-parse-error', line() + line(),
    line({ cert: 'invalid-certificate' }), 'x'.repeat(65_537)]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./p3-single-target.mjs', import.meta.url))],
      { input, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /^\{"event":"rejected","reason":"CONFIG","at":"[0-9T:.Z-]+"\}\n$/);
  }
});

test('verified TLS serves four slots, rejects fast duplicates and extra requests', async t => {
  const { send, advance, events } = await listen(t);
  assert.equal(await send(), 200);
  advance(19_999);
  await assert.rejects(send(), { code: 'ECONNRESET' });
  advance(1);
  assert.equal(await send(), 503);
  advance();
  const start = performance.now();
  await assert.rejects(send(), { code: 'ECONNRESET' });
  assert.ok(performance.now() - start > 3000);
  advance();
  assert.equal(await send(), 200);
  advance();
  await assert.rejects(send(), { code: 'ECONNRESET' });
  assert.deepEqual(events.map(({ at, ...fields }) => {
    assert.equal(new Date(at).toISOString(), at);
    return fields;
  }), [
    { event: 'server-ready' },
    { event: 'hit', seq: 1, status: 200 },
    { event: 'rejected', reason: 'TOO_SOON' },
    { event: 'hit', seq: 2, status: 503 },
    { event: 'hit', seq: 3, status: null },
    { event: 'hit', seq: 4, status: 200 },
    { event: 'rejected', reason: 'EXTRA' },
  ]);
});

test('unexpected SNI, authority, method, path and headers never advance the sequence', async t => {
  const { send, events } = await listen(t);
  for (const [options, reason] of [
    [{ servername: 'other.example.invalid' }, 'SNI'],
    [{ headers: { Host: host } }, 'HOST'],
    [{ method: 'POST' }, 'REQUEST'],
    [{ path: '/health?do-not-log' }, 'REQUEST'],
    [{ headers: { Authorization: 'do-not-log' } }, 'HEADERS'],
    [{ headers: { 'Content-Length': 1 } }, 'HEADERS'],
    [{ headers: { Expect: '100-continue' } }, 'REQUEST'],
  ]) {
    await assert.rejects(send(options), { code: 'ECONNRESET' });
    assert.equal(events.at(-1).reason, reason);
  }
  assert.equal(await send(), 200);
  assert.equal(events.at(-1).seq, 1);
  assert.ok(!JSON.stringify(events).includes('do-not-log'));
});

test('the probe closing the silent socket after three seconds leaves one hit and no refusal', async t => {
  const { send, advance, events } = await listen(t);
  assert.equal(await send(), 200);
  advance();
  assert.equal(await send(), 503);
  advance();
  await assert.rejects(send({ signal: AbortSignal.timeout(3000) }), { code: 'ABORT_ERR' });
  advance();
  assert.equal(await send(), 200);
  assert.deepEqual(events.slice(1).map(e => e.seq), [1, 2, 3, 4]);
  assert.deepEqual(events.slice(1).map(e => e.status), [200, 503, null, 200]);
});

test('wrong source never reaches HTTP, even under repeated requests', async t => {
  const { send, events } = await listen(t, '127.0.0.2');
  for (let i = 0; i < 16; ++i) await assert.rejects(send());
  await assert.rejects(send(), { code: 'ECONNREFUSED' });
  assert.equal(events.filter(e => e.reason === 'PEER').length, 16);
  assert.ok(events.every(e => e.event === 'server-ready' || e.event === 'rejected'));
});
