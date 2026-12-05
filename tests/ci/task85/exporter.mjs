// A controlled Prometheus exporter for TASK-85.
//
// It exposes real HTTP metrics with a deterministic 5-minute cycle:
//   - cpu_utilization: steady at 41% for 3 minutes, 97% for 1 minute, then 0
//     for 1 minute;
//   - request_rate: a real counter increasing once per second.
//
// The service is labelled `service="checkout"` and bound to the real
// `instance="task85-exporter:19091"` so the connector's trusted-entity matcher
// has something concrete to prove.

import http from 'node:http';

const PORT = Number(process.env.TASK85_EXPORTER_PORT || 19091);
const INSTANCE = process.env.TASK85_EXPORTER_INSTANCE || 'task85-exporter:19091';
const started = Date.now();
let requests = 0;

function cpuAt(now) {
  const phase = Math.floor((now / 1000) % 300);
  if (phase < 180) return 41;
  if (phase < 240) return 97;
  return 0;
}

const server = http.createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"status":"ok"}');
    return;
  }
  if (req.url !== '/metrics') {
    res.writeHead(404).end('not found');
    return;
  }
  requests += 1;
  const now = Date.now();
  const body = [
    '# HELP task85_cpu_utilization Controlled CPU utilisation percentage.',
    '# TYPE task85_cpu_utilization gauge',
    `task85_cpu_utilization{instance="${INSTANCE}",service="checkout"} ${cpuAt(now)}`,
    '# HELP task85_requests_total Controlled request counter.',
    '# TYPE task85_requests_total counter',
    `task85_requests_total{instance="${INSTANCE}",service="checkout"} ${requests}`,
    '# HELP task85_zero A controlled real zero.',
    '# TYPE task85_zero gauge',
    `task85_zero{instance="${INSTANCE}",service="checkout"} 0`,
    '# HELP task85_multi A controlled multi-series metric.',
    '# TYPE task85_multi gauge',
    `task85_multi{instance="${INSTANCE}",service="checkout",shard="a"} 1`,
    `task85_multi{instance="${INSTANCE}",service="checkout",shard="b"} 2`,
    '# HELP up Synthetic exporter liveness.',
    '# TYPE up gauge',
    `up{instance="${INSTANCE}",service="checkout"} 1`,
    '',
  ].join('\n');
  res.writeHead(200, {
    'content-type': 'text/plain; version=0.0.4; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`TASK85 controlled exporter on :${PORT} instance=${INSTANCE}`);
  console.log(`exporter started ${new Date(started).toISOString()}`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
