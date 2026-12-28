// Disposable P3 HTTPS target. The image contains this file and Node only.
// Supply one JSON line {key,cert,ip,peer} via stdin, followed by EOF.
import { X509Certificate } from 'node:crypto';
import { createServer } from 'node:https';
import { isIPv4 } from 'node:net';
import { pathToFileURL } from 'node:url';

const host = 'orders.example.invalid';
const port = 8443;
const statuses = [200, 503, null, 200];

function privateIPv4(ip) {
  if (typeof ip !== 'string' || !isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function write(event) {
  process.stdout.write(JSON.stringify(event) + '\n');
}

// Only the test harness binds the returned server to an ephemeral loopback port.
// Neither the clock nor the event sink can be selected from CLI input.
export function createTarget({ key, cert, peer }, { clock = () => performance.now(), report = write } = {}) {
  if (!new X509Certificate(cert).checkHost(host)) throw new Error('certificate identity');
  const server = createServer({
    key, cert, minVersion: 'TLSv1.2', handshakeTimeout: 2000, maxHeaderSize: 2048,
  });
  let connections = 0;
  let last = -Infinity;
  let hits = 0;
  const log = fields => report({ ...fields, at: new Date().toISOString() });
  const reject = (socket, reason) => {
    log({ event: 'rejected', reason });
    socket.destroy();
  };
  server.once('listening', () => log({ event: 'server-ready' }));
  server.prependListener('connection', socket => {
    // Bound even malformed handshakes. Stop accepting at the connection budget.
    if (++connections === 16) server.close();
    if (socket.remoteAddress !== peer) reject(socket, 'PEER');
  });
  server.on('tlsClientError', (_, socket) => reject(socket, 'TLS'));
  server.on('clientError', (_, socket) => reject(socket, 'HTTP'));
  server.setTimeout(6000, socket => reject(socket, 'IDLE'));
  server.maxRequestsPerSocket = 1;
  server.on('dropRequest', (_, socket) => reject(socket, 'DUPLICATE'));
  for (const event of ['checkContinue', 'checkExpectation', 'upgrade', 'connect']) {
    server.on(event, req => reject(req.socket, 'REQUEST'));
  }
  server.on('request', (req, res) => {
    const { socket, headersDistinct: headers } = req;
    if (socket.servername !== host) return reject(socket, 'SNI');
    if (req.method !== 'GET' || req.url !== '/health' || req.httpVersion !== '1.1') {
      return reject(socket, 'REQUEST');
    }
    if (headers.host?.length !== 1 || headers.host[0] !== host + ':' + port) return reject(socket, 'HOST');
    // The probe sends no body, credentials, cookies or custom request headers.
    if (Object.keys(headers).some(name => name !== 'host' && name !== 'connection')
        || (headers.connection && (headers.connection.length !== 1 || headers.connection[0] !== 'close'))) {
      return reject(socket, 'HEADERS');
    }
    if (hits === statuses.length) return reject(socket, 'EXTRA');
    const now = clock();
    if (now - last < 20_000) return reject(socket, 'TOO_SOON');
    last = now;
    const status = statuses[hits++];
    log({ event: 'hit', seq: hits, status });
    if (status === null) {
      // Keep silent beyond the probe's three-second deadline. Never send a 504.
      const timer = setTimeout(() => socket.destroy(), 4500);
      socket.once('close', () => clearTimeout(timer));
      return;
    }
    res.writeHead(status, { Connection: 'close', 'Content-Length': '0' }).end();
  });
  return server;
}

async function config() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 64 * 1024) throw new Error('input limit');
  }
  return parseConfig(raw);
}

export function parseConfig(raw) {
  const line = raw.replace(/\r?\n$/, '');
  if (/[\r\n]/.test(line)) throw new Error('input lines');
  const input = JSON.parse(line);
  if (Object.keys(input).sort().join(',') !== 'cert,ip,key,peer'
      || typeof input.key !== 'string' || typeof input.cert !== 'string'
      || !privateIPv4(input.ip) || !privateIPv4(input.peer) || input.ip === input.peer) {
    throw new Error('invalid input');
  }
  return input;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const stop = () => process.exit(0);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  setTimeout(stop, 12 * 60_000).unref();
  const fail = reason => {
    write({ event: 'rejected', reason, at: new Date().toISOString() });
    process.exitCode = 1;
  };
  try {
    const input = await config();
    const server = createTarget(input);
    server.on('error', () => fail('LISTEN'));
    server.listen(port, input.ip);
  } catch {
    // Never print parser errors, PEM material, peer addresses or request data.
    fail('CONFIG');
  }
}
