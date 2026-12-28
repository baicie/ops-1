// Development Node routing fixture. Verify the Kernel ticket in the real plugin
// before connecting to the one pinned, forwarded HTTPS test service on loopback.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { createPlugin } from '../../plugins/http-probe/backend/server.mjs';
import { probeOnce } from '../../plugins/http-probe/backend/probe.mjs';

const { instances: [id], token, pub } = JSON.parse(readFileSync(0, 'utf8'));
const { port: httpsPort, ca } = JSON.parse(readFileSync('service.json', 'utf8'));
assert(Number.isInteger(httpsPort) && httpsPort >= 1024 && httpsPort <= 65535);
const hash = input => 'sha256:' + createHash('sha256').update(input).digest('hex');
const journal = event => appendFileSync('events', event + '\n');
const path = '/internal/http-probe/v1/run';
const env = {
  OPSWEAVE_INSTANCE_ID: id, OPSWEAVE_PLUGIN_ID: 'opsweave.http-probe',
  OPSWEAVE_VERSION: '0.0.1', OPSWEAVE_PLUGIN_VERSION: '0.0.1',
  OPSWEAVE_AUTOMATION_PUBLIC_KEY: pub, OPSWEAVE_CAPABILITY_DIGEST: hash('[]'),
  OPSWEAVE_BUILD_DIGEST: hash('local-test-0.0.1'),
};
async function bind(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

let sent = 0;
const { server } = createPlugin({ env, probe(call, { signal }) {
  const dest = call.destination;
  if (dest.host !== 'orders.example.invalid' || dest.port !== 443 || dest.path !== '/health' ||
      dest.ipv4 !== '10.80.0.3' || dest.tls !== 'VERIFY' || ++sent > 4) {
    journal('unexpected');
    throw new Error('Out of test scope');
  }
  journal('probe');
  return probeOnce({ ...call, destination: { ...dest, ipv4: '127.0.0.1', port: httpsPort } }, { signal, ca });
} });
const plugin = await bind(server);
const port = await bind(http.createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/internal/v1/proxy/' + id + path ||
      req.headers.authorization !== 'Bearer ' + token) {
    journal('unexpected');
    return res.writeHead(403).end();
  }
  journal('rpc');
  const upstream = http.request({
    host: '127.0.0.1', port: plugin, method: 'POST', path, agent: false, timeout: 5000,
    headers: { 'content-type': req.headers['content-type'], 'content-length': req.headers['content-length'] },
  }, reply => {
    res.writeHead(reply.statusCode, reply.headers);
    reply.pipe(res);
    reply.on('end', () => journal(reply.statusCode === 200 ? 'forwarded' : 'unexpected'));
  });
  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  upstream.on('error', () => { journal('unexpected'); res.destroy(); });
  req.pipe(upstream);
}));
console.log(JSON.stringify({ port, pluginPorts: [plugin], ordersPort: httpsPort }));
