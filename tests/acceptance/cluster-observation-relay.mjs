// Disposable D1/D2 test transport. No externally configurable listener,
// destination, proxy or DNS lookup. The only control channel is the private cwd.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPlugin } from '../../plugins/http-probe/backend/server.mjs';
import { probeOnce } from '../../plugins/http-probe/backend/probe.mjs';

const { instances, token, pub } = JSON.parse(readFileSync(0, 'utf8'));
const key = readFileSync('key.pem');
const cert = readFileSync('cert.pem');
const hash = input => 'sha256:' + createHash('sha256').update(input).digest('hex');
const journal = event => appendFileSync('events', event + '\n');
const gate = () => readFileSync('gate', 'utf8');
const mode = () => readFileSync('mode', 'utf8');
async function bind(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

const targets = new Map();
for (const alias of ['orders', 'search', 'login']) {
  const host = alias + '.example.invalid';
  const port = await bind(https.createServer({ key, cert }, (req, res) => {
    if (req.method !== 'GET' || req.url !== '/health' || req.headers.host?.split(':')[0] !== host ||
        req.headers.authorization || req.headers.cookie) {
      journal('unexpected');
      return res.writeHead(400).end();
    }
    journal('hit-' + alias);
    if (alias === 'login' && mode() !== 'single') return res.writeHead(204).end();
    if (alias === 'orders') {
      switch (mode()) {
        case 'failure': return res.writeHead(503).end();
        case 'timeout': return setTimeout(() => res.destroy(), 3600);
        case 'redirect': return res.writeHead(302, { location: '/forbidden' }).end();
        case 'body': return res.writeHead(200).end('error');
        case 'headers': return res.writeHead(200, { 'x-long': 'a'.repeat(18000) }).end();
      }
    }
    res.writeHead(200).end();
  }));
  targets.set(host, port);
}

const runtimes = new Map();
for (const [index, id] of instances.entries()) {
  const version = '0.0.' + (index + 1);
  const env = {
    OPSWEAVE_INSTANCE_ID: id, OPSWEAVE_PLUGIN_ID: 'opsweave.http-probe',
    OPSWEAVE_VERSION: version, OPSWEAVE_PLUGIN_VERSION: version,
    OPSWEAVE_AUTOMATION_PUBLIC_KEY: pub, OPSWEAVE_CAPABILITY_DIGEST: hash('[]'),
    OPSWEAVE_BUILD_DIGEST: hash('local-test-' + version),
  };
  const { server } = createPlugin({ env, probe(call, { signal }) {
    const d = call.destination;
    if (!targets.has(d.host) || d.port !== 443 || d.ipv4 !== '10.80.0.3' ||
        d.path !== '/health' || d.tls !== 'VERIFY') throw Error('unexpected destination');
    // Inject only the ephemeral socket and test trust anchor, after ticket verification.
    const fault = d.host === 'orders.example.invalid' ? mode() : '';
    if (fault === 'unavailable') throw Error('simulated plugin failure');
    return probeOnce({
      ...call, destination: { ...d, ipv4: '127.0.0.1', port: targets.get(d.host) },
    }, { signal, ca: fault === 'tls' ? [] : cert });
  } });
  runtimes.set('/internal/v1/proxy/' + id + '/internal/http-probe/v1/run', await bind(server));
}

let count = 0;
async function barrier(phase, res, ordinal) {
  if (gate() !== phase) return true;
  journal(phase);
  for (let i = 0; i < 500 && !res.destroyed; i++) {
    if (gate() === 'pass' || Number(readFileSync('release', 'utf8')) >= ordinal) return true;
    await sleep(10);
  }
  journal('aborted');
  res.destroy();
  return false;
}

async function relay(req, res) {
  const port = runtimes.get(req.url);
  if (!port || req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + token) {
    journal('unexpected');
    return res.writeHead(403).end();
  }
  journal('rpc');
  const ordinal = ++count;
  if (!await barrier('before-plugin', res, ordinal)) return;
  const upstream = http.request({
    host: '127.0.0.1', port, method: 'POST', path: '/internal/http-probe/v1/run',
    headers: { 'content-type': req.headers['content-type'], 'content-length': req.headers['content-length'] },
    agent: false,
  });
  req.pipe(upstream);
  const [reply] = await once(upstream, 'response');
  const chunks = [];
  for await (const chunk of reply) chunks.push(chunk);
  const payload = Buffer.concat(chunks);
  if (mode() === 'single' && (reply.statusCode !== 200 || JSON.parse(payload).httpStatus !== 200)) {
    throw Error('plugin response');
  }
  if (!await barrier('after-plugin', res, ordinal)) return;
  res.writeHead(reply.statusCode, reply.headers).end(payload);
  journal('forwarded');
}

const port = await bind(http.createServer((req, res) => {
  relay(req, res).catch(() => { journal('unexpected'); res.destroy(); });
}));
console.log(JSON.stringify({ port, pluginPorts: [...runtimes.values()], ordersPort: targets.get('orders.example.invalid') }));
