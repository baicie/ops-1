// Internal owp1 tickets only. The Kernel signs the original encoded payload.
// This component authenticates a single call. Policy and route continuity are
// checked again by the scheduler before committing the result.
import { createPublicKey, verify } from 'node:crypto';
import { isIPv4 } from 'node:net';

export const pluginId = 'opsweave.http-probe';
export const probeBudgetMs = 3000;
export const bodyLimit = 8192;
const ticketFormat = /^owp1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{86})$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const version = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const hostName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ids = ['attemptId', 'workspaceId', 'clusterId', 'targetId', 'profileId', 'collectorId', 'nodeId', 'instanceId'];
const generations = ['bindingGeneration', 'nodeGeneration', 'activationGeneration'];
const claimNames = [
  ...ids, ...generations, 'v', 'aud', 'op', 'pluginId', 'pluginVersion', 'issuedAt', 'expiresAt', 'destination',
];
const destinationNames = ['host', 'ipv4', 'port', 'path', 'tls'];
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class Rejection extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function invalid() {
  throw new Rejection(401, 'PROBE_TICKET_INVALID');
}

function exact(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

// Both wire types have closed shapes with a fixed total number of fields.
// JSON.parse collapses duplicate names. Count actual key tokens as well,
// skipping entire string values (including escapes), before trusting a shape.
function parse(bytes, fieldCount) {
  try {
    const text = utf8.decode(bytes);
    const value = JSON.parse(text, (_key, item, context) => {
      if (typeof item === 'number' && !/^\d+$/.test(context.source)) invalid();
      return item;
    });
    const fields = text.match(/"(?:[^"\\]|\\.)*"\s*:?/gu) ?? [];
    if (fields.filter(token => token.endsWith(':')).length !== fieldCount) invalid();
    return value;
  } catch {
    invalid();
  }
}

export function readTicket(bytes) {
  if (bytes.byteLength > bodyLimit) invalid();
  const request = parse(bytes, 1);
  if (!exact(request, ['ticket']) || typeof request.ticket !== 'string') invalid();
  return request.ticket;
}

function canonicalInstant(text) {
  if (typeof text !== 'string' || text.length !== 24) invalid();
  const time = Date.parse(text);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== text) invalid();
  return time;
}

function validVersion(value) {
  return typeof value === 'string' && value.length >= 5 && value.length <= 64 && version.test(value);
}

function signingKey(hex) {
  if (typeof hex !== 'string' || !/^[0-9a-f]{64}$/.test(hex) || /^0+$/.test(hex)) invalid();
  const x = Buffer.from(hex, 'hex').toString('base64url');
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
}

// Exposed separately so documentation vectors can verify the signature
// without granting network access to their reserved example addresses.
export function verifyClaims(ticket, key) {
  if (typeof ticket !== 'string' || ticket.length > 7900) invalid();
  const match = ticketFormat.exec(ticket);
  if (!match) invalid();
  const [, payload, signature] = match;
  const bytes = Buffer.from(signature, 'base64url');
  if (bytes.toString('base64url') !== signature ||
      !verify(null, Buffer.from('owp1.' + payload, 'ascii'), key, bytes)) invalid();
  const json = Buffer.from(payload, 'base64url');
  if (json.toString('base64url') !== payload) invalid();
  const claims = parse(json, claimNames.length + destinationNames.length);
  if (!exact(claims, claimNames) || !exact(claims.destination, destinationNames) ||
      claims.v !== 1 || !validVersion(claims.pluginVersion) ||
      !ids.every(name => typeof claims[name] === 'string' && uuid.test(claims[name])) ||
      !generations.every(name => Number.isSafeInteger(claims[name]) &&
        claims[name] >= (name === 'nodeGeneration' ? 0 : 1))) invalid();
  return claims;
}

// Reject non-canonical, special-purpose, metadata and diagnostic ranges.
// Exactly approved private IPv4 destinations remain subject to egress controls.
function allowedIp(ip) {
  if (typeof ip !== 'string' || !isIPv4(ip)) return false;
  const [a, b, c] = ip.split('.').map(Number);
  if (a === 0 || a === 127 || a >= 224 || (a === 169 && b === 254)) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 192 && ((b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return ip !== '168.63.129.16';
}

function allowedDestination({ host, ipv4, port, path, tls }, plaintext, kernelHost) {
  return typeof host === 'string' && host.length <= 253 && hostName.test(host) &&
    host !== kernelHost && ipv4 !== kernelHost && allowedIp(ipv4) &&
    Number.isSafeInteger(port) && port >= 1 && port <= 65535 &&
    typeof path === 'string' && path.length <= 256 && /^\/[a-zA-Z0-9._~/-]*$/.test(path) &&
    !path.includes('//') && !path.split('/').some(segment => segment === '.' || segment === '..') &&
    (tls === 'VERIFY' || (plaintext && tls === 'TEST_PLAINTEXT'));
}

export function createVerifier(env) {
  const instance = env.OPSWEAVE_INSTANCE_ID;
  const deployed = env.OPSWEAVE_VERSION;
  if (!uuid.test(instance) || env.OPSWEAVE_PLUGIN_ID !== pluginId || !validVersion(deployed) ||
      env.OPSWEAVE_PLUGIN_VERSION !== deployed) invalid();
  const key = signingKey(env.OPSWEAVE_AUTOMATION_PUBLIC_KEY);
  const kernelHost = env.OPSWEAVE_KERNEL_URL ? new URL(env.OPSWEAVE_KERNEL_URL).hostname : null;
  const plaintext = env.OPSWEAVE_ALLOW_INSECURE_SOURCE_ENDPOINTS === '1';
  const seen = new Map();

  // Admission and nonce reservation run in one tick, before any socket opens.
  return function admit(ticket, now = Date.now()) {
    const c = verifyClaims(ticket, key);
    if (c.aud !== pluginId || c.op !== 'HTTP_GET_ONCE' || c.pluginId !== pluginId ||
        c.pluginVersion !== deployed || c.instanceId !== instance) {
      throw new Rejection(403, 'PROBE_SCOPE_DENIED');
    }
    const issuedAt = canonicalInstant(c.issuedAt);
    const expiresAt = canonicalInstant(c.expiresAt);
    if (expiresAt - issuedAt !== 5000 || now < issuedAt - 1000) invalid();
    if (expiresAt - now < probeBudgetMs) throw new Rejection(401, 'PROBE_TICKET_EXPIRED');
    if (!allowedDestination(c.destination, plaintext, kernelHost)) {
      throw new Rejection(403, 'PROBE_DESTINATION_DENIED');
    }
    for (const [id, until] of seen) if (until <= now) seen.delete(id);
    if (seen.has(c.attemptId)) throw new Rejection(409, 'PROBE_REPLAY');
    if (seen.size >= 128) throw new Rejection(429, 'PROBE_BUSY');
    seen.set(c.attemptId, expiresAt + 1000);
    return { attemptId: c.attemptId, destination: c.destination };
  };
}
