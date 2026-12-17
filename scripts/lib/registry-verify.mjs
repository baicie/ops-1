#!/usr/bin/env node
/**
 * TASK-58A: one registry verification adapter, for real registries.
 *
 * WHAT ALREADY EXISTED, AND WHY IT WAS NOT ENOUGH
 *
 * `scripts/verify-registry-digest.mjs` answers "does this tag resolve to the digest we
 * expect" over a plain HTTP GET. It works, and its own doc explains why it does not use
 * `docker manifest inspect`. Three things it cannot do, each of which a real GHCR
 * readback needs:
 *
 *   1. HTTPS. It builds `http://${registry}` unconditionally. Against ghcr.io that is
 *      not a slow path, it is a wrong one.
 *   2. AUTHENTICATION. It sends no Authorization header, so a private package answers
 *      401 and the caller has to interpret that. TASK-36A's classification already
 *      learned that "auth failed" and "digest mismatch" are different answers; this
 *      module must not collapse them again.
 *   3. OCI INDEX vs PLATFORM MANIFEST. It returns one digest - whichever manifest the
 *      registry hands back for the Accept list. For a multi-arch image that is the
 *      INDEX digest, and comparing it to a per-platform manifest digest is comparing
 *      two different objects. The brief names this explicitly.
 *
 * WHAT THIS IS NOT
 *
 * Not a second OCI client. It does GET, one Bearer challenge, and JSON. There is no
 * upload path, no tag listing, no garbage collection. The existing script keeps its
 * job (the publish path, local registry, no credential); this one is for the readback
 * a receipt needs.
 *
 * THE FOUR DIGESTS, WHICH ARE NOT INTERCHANGEABLE
 *
 *   indexDigest     the manifest LIST: same bytes for every platform
 *   manifestDigest  the per-platform manifest this host would pull
 *   configDigest    the image config blob the manifest points at
 *   imageId         what the local daemon calls it (`sha256:` over the config)
 *
 * `imageId` and `configDigest` are equal by construction for a Docker-produced image,
 * and unequal for nothing else worth asserting. `indexDigest` equals `manifestDigest`
 * only for a single-arch image. The brief asks for them to be distinguished, so this
 * module reports all four and never compares one to another without saying which.
 */
import { execFileSync } from 'node:child_process';

/** The verification states. Verb names reused from TASK-36A where they overlap. */
export const STATE = Object.freeze({
  VERIFIED: 'VERIFIED',
  MISMATCH: 'MISMATCH',
  ACCESS_DENIED: 'ACCESS_DENIED',
  NOT_FOUND: 'NOT_FOUND',
  RATE_LIMITED: 'RATE_LIMITED',
  UNAVAILABLE: 'UNAVAILABLE',
  UNSUPPORTED: 'UNSUPPORTED',
});

const OCI_INDEX_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
];
const OCI_MANIFEST_TYPES = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
];

/**
 * Parse a `WWW-Authenticate: Bearer realm="...",service="...",scope="..."` challenge.
 *
 * Split out and tested because a challenge is the one place where a comma appears both
 * as a separator between parameters and inside a quoted value, and a naive `split(',')`
 * gets `scope="repository:x:pull,other:y:pull"` wrong. That is not hypothetical: GHCR
 * issues exactly that shape for a repository with a path component.
 */
export function parseBearerChallenge(header) {
  if (!header) return null;
  const m = /^\s*Bearer\s+(.*)$/i.exec(header);
  if (!m) return null;
  const out = {};
  const body = m[1];
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s,]/.test(body[i])) i++;
    const eq = body.indexOf('=', i);
    if (eq === -1) break;
    const key = body.slice(i, eq).trim().toLowerCase();
    let j = eq + 1;
    let value;
    if (body[j] === '"') {
      j++;
      let buf = '';
      while (j < body.length && body[j] !== '"') {
        if (body[j] === '\\' && j + 1 < body.length) { buf += body[j + 1]; j += 2; continue; }
        buf += body[j];
        j++;
      }
      value = buf;
      j++;
    } else {
      let buf = '';
      while (j < body.length && body[j] !== ',') { buf += body[j]; j++; }
      value = buf.trim();
    }
    if (key) out[key] = value;
    i = j;
  }
  return Object.keys(out).length ? out : null;
}

/** True for a registry host that must not be contacted over plain HTTP. */
function requiresTls(registry) {
  // A loopback or RFC1918-ish test registry may legitimately be HTTP; the brief allows
  // that explicitly for local testing and forbids turning TLS verification off.
  const host = registry.split(':')[0].replace(/^\[|\]$/g, '');
  return !(
    host === 'localhost'
    || host === '127.0.0.1'
    || host === '::1'
    || host.startsWith('127.')
    || /^10\./.test(host)
    || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  );
}

function schemeFor(registry, { allowInsecureHttp = false } = {}) {
  if (!requiresTls(registry)) return 'http';
  if (allowInsecureHttp) return 'http';
  return 'https';
}

/**
 * Ask a registry what a reference resolves to, distinguishing every way that can fail.
 *
 * Returns a result object rather than throwing, because the caller has to publish the
 * reason into a receipt and an exception loses the distinction between "denied" and
 * "missing" the moment it is stringified.
 */
export async function verifyRegistryReference({
  registry,
  repository,
  reference,
  expectedDigest = null,
  targetPlatform = 'linux/amd64',
  credentialProvider = null,
  deadlineMs = 20_000,
  allowInsecureHttp = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = `${schemeFor(registry, { allowInsecureHttp })}://${registry}`;
  const result = {
    registry,
    repository,
    reference,
    expectedDigest,
    targetPlatform,
    indexDigest: null,
    manifestDigest: null,
    configDigest: null,
    observedPlatform: null,
    observedMediaType: null,
    state: STATE.UNAVAILABLE,
    reasonCode: 'NOT_ATTEMPTED',
    reason: '',
  };

  if (!registry || !repository || !reference) {
    result.state = STATE.UNSUPPORTED;
    result.reasonCode = 'MISSING_INPUT';
    result.reason = 'registry, repository and reference are all required';
    return result;
  }
  if (!expectedDigest) {
    // The brief makes this a required counterfactual: verifying "nothing" must not pass.
    result.state = STATE.MISMATCH;
    result.reasonCode = 'NO_EXPECTED_DIGEST';
    result.reason = 'no expected digest was supplied, so there is nothing to verify against';
    return result;
  }

  const deadline = AbortSignal.timeout(deadlineMs);
  // The bearer token obtained from the challenge below has to survive into the
  // SECOND request for a private multi-arch image. The first version scoped it to
  // the index request only, so a private GHCR index verified against the index
  // digest while `configDigest` silently became null: the platform manifest fetch
  // was anonymous and got 401. A fake registry that serves every request does not
  // notice; a real private package does. Found by the first real GHCR readback.
  let bearer = null;
  const accepts = [...OCI_INDEX_TYPES, ...OCI_MANIFEST_TYPES].join(', ');

  const get = async (url, headers) => fetchImpl(url, {
    method: 'GET', headers, signal: deadline, redirect: 'follow',
  });

  try {
    // ---- 1. the manifest, unauthenticated or authenticated ----
    let response = await get(`${base}/v2/${repository}/manifests/${reference}`, { accept: accepts });

    // ---- 2. one Bearer challenge, if that is what came back ----
    if (response.status === 401) {
      const challenge = parseBearerChallenge(response.headers.get('www-authenticate'));
      if (!challenge || !challenge.realm) {
        result.state = STATE.ACCESS_DENIED;
        result.reasonCode = 'NO_CHALLENGE';
        result.reason = 'the registry answered 401 without a usable Bearer challenge';
        return result;
      }
      let credential = null;
      if (credentialProvider) {
        try {
          credential = await credentialProvider({ registry, repository, challenge });
        } catch (error) {
          result.state = STATE.ACCESS_DENIED;
          result.reasonCode = 'CREDENTIAL_PROVIDER_FAILED';
          result.reason = `no credential could be obtained: ${String(error.message || error)}`;
          return result;
        }
      }
      if (!credential) {
        result.state = STATE.ACCESS_DENIED;
        result.reasonCode = 'NO_CREDENTIAL';
        result.reason = 'the registry requires authentication and no credential was available';
        return result;
      }

      const tokenUrl = new URL(challenge.realm);
      if (challenge.service) tokenUrl.searchParams.set('service', challenge.service);
      tokenUrl.searchParams.set('scope', challenge.scope || `repository:${repository}:pull`);
      // Basic auth for the token endpoint. The credential never appears in a URL.
      const basic = Buffer.from(`${credential.username}:${credential.password}`).toString('base64');
      const tokenResponse = await get(tokenUrl.toString(), { authorization: `Basic ${basic}` });
      if (tokenResponse.status === 401 || tokenResponse.status === 403) {
        result.state = STATE.ACCESS_DENIED;
        result.reasonCode = 'TOKEN_REFUSED';
        result.reason = `the token endpoint answered ${tokenResponse.status}; the credential is not permitted to read this repository`;
        return result;
      }
      if (!tokenResponse.ok) {
        result.state = STATE.UNAVAILABLE;
        result.reasonCode = 'TOKEN_ENDPOINT_FAILED';
        result.reason = `the token endpoint answered ${tokenResponse.status}`;
        return result;
      }
      const tokenBody = await tokenResponse.json().catch(() => ({}));
      const token = tokenBody.token || tokenBody.access_token;
      if (!token) {
        result.state = STATE.ACCESS_DENIED;
        result.reasonCode = 'NO_TOKEN';
        result.reason = 'the token endpoint answered 200 without a token';
        return result;
      }
      bearer = token;
      response = await get(`${base}/v2/${repository}/manifests/${reference}`, {
        accept: accepts, authorization: `Bearer ${token}`,
      });
    }

    // ---- 3. every failure has its own state ----
    if (response.status === 401 || response.status === 403) {
      result.state = STATE.ACCESS_DENIED;
      result.reasonCode = `HTTP_${response.status}`;
      result.reason = 'the registry refused the read; this is a permission, not a digest problem';
      return result;
    }
    if (response.status === 404) {
      result.state = STATE.NOT_FOUND;
      result.reasonCode = 'MANIFEST_NOT_FOUND';
      result.reason = `the registry has no manifest for ${repository}:${reference}`;
      return result;
    }
    if (response.status === 429) {
      result.state = STATE.RATE_LIMITED;
      result.reasonCode = 'HTTP_429';
      result.reason = 'the registry rate-limited the read; the digest is unknown, not wrong';
      return result;
    }
    if (!response.ok) {
      result.state = STATE.UNAVAILABLE;
      result.reasonCode = `HTTP_${response.status}`;
      result.reason = `the registry answered ${response.status}`;
      return result;
    }

    const mediaType = (response.headers.get('content-type') || '').split(';')[0].trim();
    result.observedMediaType = mediaType || null;
    const headerDigest = response.headers.get('docker-content-digest');
    const body = await response.json().catch(() => null);
    if (!body) {
      result.state = STATE.UNSUPPORTED;
      result.reasonCode = 'MANIFEST_NOT_JSON';
      result.reason = 'the manifest response was not JSON';
      return result;
    }

    // ---- 4. index, or platform manifest ----
    const isIndex = OCI_INDEX_TYPES.includes(mediaType) || Array.isArray(body.manifests);
    if (isIndex) {
      result.indexDigest = headerDigest;
      const wantArch = targetPlatform.split('/')[1] || 'amd64';
      const wantOs = targetPlatform.split('/')[0] || 'linux';
      const entry = (body.manifests || []).find((m) => {
        const p = m.platform || {};
        return (p.os || '') === wantOs && (p.architecture || '') === wantArch;
      });
      if (!entry) {
        // A multi-arch index with no entry for the target platform means the image this
        // host would run does not exist. That is UNSUPPORTED, not MISMATCH: the index
        // may well be exactly the expected digest.
        result.state = STATE.UNSUPPORTED;
        result.reasonCode = 'PLATFORM_ABSENT_FROM_INDEX';
        result.reason = `the index has no manifest for ${targetPlatform}`;
        return result;
      }
      result.manifestDigest = entry.digest;
      result.observedPlatform = `${entry.platform.os}/${entry.platform.architecture}`;
      // The config digest lives in the PLATFORM manifest, so one more fetch.
      const platformHeaders = { accept: OCI_MANIFEST_TYPES.join(', ') };
      if (bearer) platformHeaders.authorization = `Bearer ${bearer}`;
      const platformResponse = await get(`${base}/v2/${repository}/manifests/${entry.digest}`, platformHeaders);
      if (!platformResponse.ok) {
        result.state = platformResponse.status === 401 || platformResponse.status === 403
          ? STATE.ACCESS_DENIED
          : platformResponse.status === 404
            ? STATE.NOT_FOUND
            : platformResponse.status === 429
              ? STATE.RATE_LIMITED
              : STATE.UNAVAILABLE;
        result.reasonCode = `PLATFORM_MANIFEST_HTTP_${platformResponse.status}`;
        result.reason = `the registry could not read the ${targetPlatform} platform manifest`;
        return result;
      }
      const platformBody = await platformResponse.json().catch(() => null);
      result.configDigest = platformBody?.config?.digest || null;
    } else {
      result.manifestDigest = headerDigest;
      result.observedPlatform = targetPlatform;
      result.configDigest = body.config?.digest || null;
      // For a single-arch image the index and the manifest are the same object. Saying
      // so explicitly is better than leaving the reader to infer it from two equal
      // strings.
      result.indexDigest = headerDigest;
    }

    if (!result.manifestDigest || !result.configDigest || !result.observedPlatform) {
      result.state = STATE.UNSUPPORTED;
      result.reasonCode = 'PLATFORM_ARTIFACT_INCOMPLETE';
      result.reason = `the registry response omitted a manifest, config or platform for ${targetPlatform}`;
      return result;
    }

    // ---- 5. the comparison, and WHICH digest was compared ----
    //
    // `expectedDigest` may legitimately name either. Comparing one to the other and
    // calling a mismatch would be the "Index 与 Platform Digest 混淆" case the brief
    // lists, so both are accepted and the answer records which matched.
    // THE PLATFORM MANIFEST IS CHECKED FIRST, AND THE ORDER MATTERS.
    //
    // For a single-arch image index and manifest are the same digest, so checking the
    // index first reports MATCHES_INDEX and hides the more specific fact - this host's
    // manifest, for this platform, is the expected one. The test for the single-arch
    // case is what caught it: it expects MATCHES_PLATFORM_MANIFEST and got
    // MATCHES_INDEX, which is true but less informative, and a receipt reader
    // comparing platforms would be left wondering whether an index was consulted.
    if (expectedDigest === result.manifestDigest) {
      result.state = STATE.VERIFIED;
      result.reasonCode = 'MATCHES_PLATFORM_MANIFEST';
      result.reason = `the expected digest is the ${result.observedPlatform} manifest digest`;
      return result;
    }
    if (expectedDigest === result.indexDigest) {
      result.state = STATE.VERIFIED;
      result.reasonCode = 'MATCHES_INDEX';
      result.reason = 'the expected digest is the index digest the registry reports';
      return result;
    }
    result.state = STATE.MISMATCH;
    result.reasonCode = 'DIGEST_DIFFERS';
    result.reason = result.indexDigest && result.indexDigest !== result.manifestDigest
      ? `expected ${expectedDigest}; the registry reports index ${result.indexDigest} and ${result.observedPlatform} manifest ${result.manifestDigest}`
      : `expected ${expectedDigest}; the registry reports ${result.manifestDigest}`;
    return result;
  } catch (error) {
    const message = String(error?.message || error);
    if (/abort|timeout/i.test(message)) {
      result.state = STATE.UNAVAILABLE;
      result.reasonCode = 'DEADLINE_EXCEEDED';
      result.reason = `the registry did not answer within ${deadlineMs} ms`;
      return result;
    }
    result.state = STATE.UNAVAILABLE;
    result.reasonCode = 'TRANSPORT_FAILED';
    result.reason = message.split('\n')[0];
    return result;
  }
}

/** What the local daemon calls this image, if it has it. */
export function localImageId(ref, run = execFileSync) {
  try {
    return String(run('docker', ['inspect', '--format', '{{.Id}}', ref], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    })).trim() || null;
  } catch {
    return null;
  }
}
