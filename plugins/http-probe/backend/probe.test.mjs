// Transport tests bind only ephemeral loopback listeners. Production tickets
// for loopback are refused by identity.mjs before this transport is called.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { test } from 'node:test';
import { probeOnce } from './probe.mjs';

const host = 'service.example.invalid';

test('transport cannot resolve a hostname or silently downgrade an unknown TLS mode', () => {
  for (const destination of [{ ipv4: host, tls: 'VERIFY' }, { ipv4: '127.0.0.1', tls: 'off' }]) {
    assert.throws(() => probeOnce({ destination }), TypeError);
  }
});

async function listen(t, server, tls = 'TEST_PLAINTEXT') {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return {
    attemptId: randomUUID(),
    destination: { host, ipv4: '127.0.0.1', port: server.address().port, path: '/health', tls },
  };
}

function resultCheck(result, call, outcome, status = null) {
  assert.deepEqual(result, {
    attemptId: call.attemptId,
    occurredAt: new Date(result.occurredAt).toISOString(),
    durationMs: result.durationMs,
    outcome,
    httpStatus: status,
  });
  assert.ok(Number.isInteger(result.durationMs) && result.durationMs >= 0 && result.durationMs <= 3000);
}

test('one GET per attempt, no redirect, body wait, cookies, credentials or status rewriting', async t => {
  const requests = [];
  const statuses = [200, 204, 302, 503];
  const call = await listen(t, http.createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, headers: req.headers });
    const status = statuses[requests.length - 1];
    res.writeHead(status, { Location: '/must-not-follow', 'Set-Cookie': 'ignored' });
    if (status === 200) res.write('application error in body');
    res.flushHeaders(); // Intentionally never complete the body.
  }));
  for (const code of statuses) resultCheck(await probeOnce(call), call, 'HTTP_RESPONSE', code);
  assert.equal(requests.length, statuses.length);
  for (const request of requests) {
    assert.deepEqual(request, {
      method: 'GET', path: '/health',
      headers: { host: host + ':' + call.destination.port, connection: 'close' },
    });
  }
});

test('TLS pins peer, certificate name and SNI, rejecting wrong hosts and untrusted roots', async t => {
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .privateKey.export({ format: 'pem', type: 'pkcs8' });
  // Use a pipe to avoid reopening a Node child-process socket as a file on Linux.
  const cert = execFileSync('bash', ['-c',
    'openssl req -new -x509 -key <(cat) -subj "/CN=$1" -days 1', 'req', host], { input: key });
  const seen = [];
  const call = await listen(t, https.createServer({ key, cert }, (req, res) => {
    seen.push(req.socket.servername);
    res.writeHead(503).end();
  }), 'VERIFY');
  resultCheck(await probeOnce(call), call, 'TLS_ERROR');
  resultCheck(await probeOnce(call, { ca: cert }), call, 'HTTP_RESPONSE', 503);
  call.destination.host = 'other.example.invalid';
  resultCheck(await probeOnce(call, { ca: cert }), call, 'TLS_ERROR');
  assert.deepEqual(seen, [host]);
});

test('timeouts cover idle headers and the separate TLS-handshake budget without retry', async t => {
  let connections = 0;
  const call = await listen(t, net.createServer(() => { connections++; }));
  const tlsCall = { ...call, destination: { ...call.destination, tls: 'VERIFY' } };
  const [a, b] = await Promise.all([probeOnce(call), probeOnce(tlsCall)]);
  resultCheck(a, call, 'TIMEOUT');
  resultCheck(b, tlsCall, 'TIMEOUT');
  assert.ok(a.durationMs >= 2900);
  assert.ok(b.durationMs < 2000);
  assert.equal(connections, 2);
});

test('connection refused has no HTTP status', async t => {
  const server = net.createServer();
  const call = await listen(t, server);
  server.close();
  await once(server, 'close');
  resultCheck(await probeOnce(call), call, 'CONNECT_ERROR');
});

test('bounds exact header bytes, including interim blocks, and rejects malformed/upgraded responses', async t => {
  const prefix = 'HTTP/1.1 200 OK\r\nX-Limit: ';
  const bounded = prefix + 'a'.repeat(16384 - prefix.length - 4) + '\r\n\r\n';
  const cases = [
    [bounded + 'body', 'HTTP_RESPONSE', 200],
    [bounded.replace('OK', 'OK!'), 'PROTOCOL_ERROR'],
    ['HTTP/1.1 103 Early Hints\r\n\r\n' + bounded, 'PROTOCOL_ERROR'],
    ['HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 204 OK\r\n\r\n', 'HTTP_RESPONSE', 204],
    ['HTTP/1.1 101 Switching\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n', 'PROTOCOL_ERROR'],
    ['HTTP/1.1 600 Bogus\r\n\r\n', 'PROTOCOL_ERROR'],
    ['not a response\r\n\r\n', 'PROTOCOL_ERROR'],
  ];
  for (const [wire, outcome, status] of cases) {
    const call = await listen(t, net.createServer(socket => {
      socket.once('data', () => socket.end(wire));
    }));
    resultCheck(await probeOnce(call), call, outcome, status);
  }
});

test('cancellation closes a live socket and does not open another', async t => {
  const controller = new AbortController();
  const server = net.createServer();
  const call = await listen(t, server);
  const connected = once(server, 'connection');
  const probing = probeOnce(call, { signal: controller.signal });
  const [socket] = await connected;
  const closed = once(socket, 'close');
  socket.resume();
  controller.abort();
  await assert.rejects(probing, { name: 'AbortError' });
  await closed;
  assert.throws(() => probeOnce(call, { signal: controller.signal }), { name: 'AbortError' });
});
