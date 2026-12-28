import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { bodyLimit, createVerifier, pluginId, readTicket, Rejection } from './identity.mjs';
import { probeOnce } from './probe.mjs';

const privatePath = '/internal/http-probe/v1/run';
const noCapabilities = 'sha256:' + createHash('sha256').update('[]').digest('hex');
const concurrentLimit = 4;

function start(env) {
  // A deployment error must not turn this stateless, unprivileged probe into a
  // caller that can access another plugin or a business database.
  if (['OPSWEAVE_PLUGIN_DATABASE_URL', 'OPSWEAVE_PLUGIN_SECRETS',
    'OPSWEAVE_PLUGIN_CREDENTIAL_BINDINGS', 'OPSWEAVE_EVIDENCE_ADAPTER_SECRET',
    'OPSWEAVE_EVIDENCE_ADAPTER_ID', 'OPSWEAVE_AUTOMATION_PRIVATE_KEY'].some(k => Object.hasOwn(env, k)) ||
      (env.OPSWEAVE_CAPABILITY_TOKENS !== undefined && env.OPSWEAVE_CAPABILITY_TOKENS !== '{}') ||
      env.OPSWEAVE_CAPABILITY_DIGEST !== noCapabilities ||
      !/^sha256:[0-9a-f]{64}$/.test(env.OPSWEAVE_BUILD_DIGEST) ||
      env.OPSWEAVE_BUILD_DIGEST === 'sha256:' + '0'.repeat(64)) {
    throw new Error('invalid probe deployment');
  }
  const admit = createVerifier(env);
  const info = {
    pluginId, version: env.OPSWEAVE_VERSION, runtimeProtocol: 'http-json-v1',
    capabilityDigest: noCapabilities, buildDigest: env.OPSWEAVE_BUILD_DIGEST,
  };
  // An isolated candidate can include one public CA certificate in its image.
  // Supplying ca to https.request replaces the default roots for this call.
  let ca;
  if (env.OPSWEAVE_HTTP_PROBE_CA_SHA256 !== undefined && env.OPSWEAVE_HTTP_PROBE_CA_SHA256 !== 'none') {
    ca = readFileSync(new URL('./probe-ca.pem', import.meta.url));
    if (createHash('sha256').update(ca).digest('hex') !== env.OPSWEAVE_HTTP_PROBE_CA_SHA256 ||
        !new X509Certificate(ca).ca) throw new Error('invalid probe trust anchor');
  }
  return { admit, info, ca };
}

function send(res, status, body, id) {
  if (res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'private, no-store',
    'x-opsweave-request-id': id,
    connection: 'close',
  });
  res.end(payload);
}

async function readRequest(req) {
  const contentType = req.headersDistinct['content-type'] ?? [];
  if (contentType.length !== 1 || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(contentType[0]) ||
      req.headers['content-encoding'] !== undefined ||
      Number(req.headers['content-length']) > bodyLimit) {
    throw new Rejection(401, 'PROBE_TICKET_INVALID');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > bodyLimit) throw new Rejection(401, 'PROBE_TICKET_INVALID');
    chunks.push(chunk);
  }
  return readTicket(Buffer.concat(chunks));
}

export function createPlugin({ env = process.env, probe = probeOnce } = {}) {
  let runtime;
  try {
    runtime = start(env);
  } catch {
    // The local process can report that startup failed. Do not print keys,
    // token material, TLS errors or the environment, even on the error path.
  }
  const inFlight = new Set();
  let stopping = false;

  async function handle(req, res) {
    const id = randomUUID();
    function fail(status, code) {
      return send(res, status, {
        code, message: code, requestId: id, retryable: status === 429 || status === 503,
      }, id);
    }
    if (req.method === 'GET') {
      switch (req.url) {
        case '/_opsweave/health/live':
          return send(res, 200, { status: 'live' }, id);
        case '/_opsweave/health/startup':
          return runtime ? send(res, 200, { status: 'started' }, id) : fail(503, 'PROBE_NOT_READY');
        case '/_opsweave/health/ready':
          return runtime && !stopping ? send(res, 200, { status: 'ready' }, id) : fail(503, 'PROBE_NOT_READY');
        case '/_opsweave/runtime/v1/info':
          return runtime ? send(res, 200, runtime.info, id) : fail(503, 'PROBE_NOT_READY');
      }
    }
    // Match the original path exactly. No query, public alias or GET action.
    if (req.method !== 'POST' || req.url !== privatePath) return fail(404, 'NOT_FOUND');
    if (!runtime || stopping) return fail(503, 'PROBE_NOT_READY');
    if (inFlight.size >= concurrentLimit) return fail(429, 'PROBE_BUSY');

    const controller = new AbortController();
    inFlight.add(controller);
    const abort = () => controller.abort();
    res.once('close', abort);
    try {
      const ticket = await readRequest(req);
      if (controller.signal.aborted || stopping) return fail(503, 'PROBE_NOT_READY');
      const call = runtime.admit(ticket);
      const result = await probe(call, { signal: controller.signal, ca: runtime.ca });
      if (controller.signal.aborted) return fail(503, 'PROBE_NOT_READY');
      return send(res, 200, result, id);
    } catch (error) {
      if (error instanceof Rejection) return fail(error.status, error.code);
      return fail(503, 'PROBE_NOT_READY');
    } finally {
      res.off('close', abort);
      inFlight.delete(controller);
    }
  }

  const server = http.createServer({
    maxHeaderSize: 8192, requestTimeout: 3500, headersTimeout: 2000,
    connectionsCheckingInterval: 250, keepAliveTimeout: 1000,
  }, handle);
  server.maxConnections = 32;
  function drain() {
    stopping = true;
    for (const controller of inFlight) controller.abort();
  }
  return { server, drain };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { server, drain } = createPlugin();
  const stop = () => {
    drain();
    server.close();
    server.closeAllConnections();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  server.listen(8080, '0.0.0.0');
}
