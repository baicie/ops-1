#!/usr/bin/env node
/**
 * TASK-58A: the registry verification adapter, against a fake registry.
 *
 * WHY A FAKE AND NOT A REAL ONE
 *
 * The brief asks for "a real isolated registry" and this suite cannot provide one on a
 * CI runner without a container. What it CAN pin is the decision: which of the seven
 * states comes back for each way a registry can answer. That is where a mistake is
 * invisible - a wrong decision still produces a well-formed receipt.
 *
 * The states are driven through `fetchImpl`, so the code under test is the real
 * `verifyRegistryReference`, not a reimplementation. Every case below is one of the
 * counterfactuals the brief lists.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STATE,
  parseBearerChallenge,
  verifyRegistryReference,
} from '../../scripts/lib/registry-verify.mjs';

/** A fetch stand-in driven by a table of `url -> response`. */
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    calls.push({ url: String(url), headers: opts.headers || {} });
    for (const [pattern, make] of routes) {
      if (String(url).includes(pattern)) return make(String(url), opts);
    }
    return new Response('not found', { status: 404 });
  };
  impl.calls = calls;
  return impl;
}

const manifestReply = (digest, body, contentType = 'application/vnd.oci.image.manifest.v1+json') =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': contentType, 'docker-content-digest': digest },
  });

const D = (n) => `sha256:${String(n).padStart(64, '0')}`;

// ---------------------------------------------------------------------------
// 1. correct digest
// ---------------------------------------------------------------------------

test('a matching platform manifest digest verifies', async () => {
  const fetchImpl = fakeFetch([
    ['/v2/opsweave/app/manifests/0.0.1', () => manifestReply(D(1), { config: { digest: D(9) } })],
  ]);
  const r = await verifyRegistryReference({
    registry: '127.0.0.1:5001', repository: 'opsweave/app', reference: '0.0.1',
    expectedDigest: D(1), fetchImpl,
  });
  assert.equal(r.state, STATE.VERIFIED);
  assert.equal(r.reasonCode, 'MATCHES_PLATFORM_MANIFEST');
  assert.equal(r.configDigest, D(9));
});

// ---------------------------------------------------------------------------
// 2. tag rewritten to different bytes
// ---------------------------------------------------------------------------

test('a tag that now points at different bytes is a MISMATCH, not a pass', async () => {
  const fetchImpl = fakeFetch([
    ['/v2/opsweave/app/manifests/0.0.1', () => manifestReply(D(2), { config: { digest: D(9) } })],
  ]);
  const r = await verifyRegistryReference({
    registry: '127.0.0.1:5001', repository: 'opsweave/app', reference: '0.0.1',
    expectedDigest: D(1), fetchImpl,
  });
  assert.equal(r.state, STATE.MISMATCH);
  assert.match(r.reason, new RegExp(D(2)));
});

// ---------------------------------------------------------------------------
// 3. manifest missing
// ---------------------------------------------------------------------------

test('a missing manifest is NOT_FOUND, not a mismatch', async () => {
  const fetchImpl = fakeFetch([['/v2/opsweave/app/manifests/', () => new Response('', { status: 404 })]]);
  const r = await verifyRegistryReference({
    registry: '127.0.0.1:5001', repository: 'opsweave/app', reference: '0.0.1',
    expectedDigest: D(1), fetchImpl,
  });
  assert.equal(r.state, STATE.NOT_FOUND);
});

// ---------------------------------------------------------------------------
// 4. registry unavailable
// ---------------------------------------------------------------------------

test('an unreachable registry is UNAVAILABLE, and says so rather than blaming a digest', async () => {
  const fetchImpl = async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:5001'); };
  const r = await verifyRegistryReference({
    registry: '127.0.0.1:5001', repository: 'opsweave/app', reference: '0.0.1',
    expectedDigest: D(1), fetchImpl,
  });
  assert.equal(r.state, STATE.UNAVAILABLE);
  assert.equal(r.reasonCode, 'TRANSPORT_FAILED');
});

test('a rate limit is RATE_LIMITED: the digest is unknown, not wrong', async () => {
  const fetchImpl = fakeFetch([['/v2/', () => new Response('', { status: 429 })]]);
  const r = await verifyRegistryReference({
    registry: '127.0.0.1:5001', repository: 'opsweave/app', reference: '0.0.1',
    expectedDigest: D(1), fetchImpl,
  });
  assert.equal(r.state, STATE.RATE_LIMITED);
});

// ---------------------------------------------------------------------------
// 5. authentication failure is never reported as a digest problem
// ---------------------------------------------------------------------------

test('a 401 with no usable challenge is ACCESS_DENIED, never MISMATCH', async () => {
  const fetchImpl = fakeFetch([['/v2/', () => new Response('', { status: 401 })]]);
  const r = await verifyRegistryReference({
    registry: 'ghcr.io', repository: 'baicie/opsweave', reference: 'x',
    expectedDigest: D(1), fetchImpl,
  });
  assert.equal(r.state, STATE.ACCESS_DENIED);
  assert.equal(r.reasonCode, 'NO_CHALLENGE');
});

test('a challenge with no credential is ACCESS_DENIED and names the reason', async () => {
  const fetchImpl = fakeFetch([
    ['/v2/', () => new Response('', {
      status: 401,
      headers: { 'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
    })],
  ]);
  const r = await verifyRegistryReference({
    registry: 'ghcr.io', repository: 'baicie/opsweave', reference: 'x',
    expectedDigest: D(1), fetchImpl,
  });
  assert.equal(r.state, STATE.ACCESS_DENIED);
  assert.equal(r.reasonCode, 'NO_CREDENTIAL');
});

test('a credential that the token endpoint refuses is TOKEN_REFUSED, not a mismatch', async () => {
  const fetchImpl = fakeFetch([
    ['/v2/', () => new Response('', {
      status: 401,
      headers: { 'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:baicie/opsweave:pull"' },
    })],
    ['ghcr.io/token', () => new Response('denied', { status: 403 })],
  ]);
  const r = await verifyRegistryReference({
    registry: 'ghcr.io', repository: 'baicie/opsweave', reference: 'x',
    expectedDigest: D(1), fetchImpl,
    credentialProvider: async () => ({ username: 'u', password: 'wrong' }),
  });
  assert.equal(r.state, STATE.ACCESS_DENIED);
  assert.equal(r.reasonCode, 'TOKEN_REFUSED');
  // THE POINT: TASK-36A already established that these are different answers.
  assert.doesNotMatch(r.reason, /digest/i);
});

test('a working Bearer flow authenticates and verifies', async () => {
  let seenAuth = null;
  const fetchImpl = fakeFetch([
    ['ghcr.io/token', () => new Response(JSON.stringify({ token: 'tok' }), { status: 200 })],
    ['/v2/', (url, opts) => {
      seenAuth = opts.headers.authorization;
      if (!opts.headers.authorization) {
        return new Response('', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
        });
      }
      return manifestReply(D(1), { config: { digest: D(9) } });
    }],
  ]);
  const r = await verifyRegistryReference({
    registry: 'ghcr.io', repository: 'baicie/opsweave', reference: 'x',
    expectedDigest: D(1), fetchImpl,
    credentialProvider: async () => ({ username: 'u', password: 'p' }),
  });
  assert.equal(r.state, STATE.VERIFIED);
  assert.equal(seenAuth, 'Bearer tok');
});

test('the credential never reaches a URL', async () => {
  const seen = [];
  const fetchImpl = fakeFetch([
    ['ghcr.io/token', (url) => { seen.push(url); return new Response(JSON.stringify({ token: 't' }), { status: 200 }); }],
    ['/v2/', (url, opts) => {
      seen.push(url);
      return opts.headers.authorization ? manifestReply(D(1), { config: { digest: D(9) } })
        : new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://ghcr.io/token"' } });
    }],
  ]);
  await verifyRegistryReference({
    registry: 'ghcr.io', repository: 'baicie/opsweave', reference: 'x',
    expectedDigest: D(1), fetchImpl,
    credentialProvider: async () => ({ username: 'user', password: 's3cret-token-value' }),
  });
  for (const url of seen) {
    assert.doesNotMatch(url, /s3cret-token-value/, 'the password must never appear in a URL');
  }
});

// ---------------------------------------------------------------------------
// 6. index digest vs platform manifest digest
// ---------------------------------------------------------------------------

test('a multi-arch index verifies against the INDEX digest', async () => {
  const index = {
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [
      { digest: D(2), platform: { os: 'linux', architecture: 'amd64' } },
      { digest: D(3), platform: { os: 'linux', architecture: 'arm64' } },
    ],
  };
  const fetchImpl = fakeFetch([
    ['/manifests/' + D(2), () => manifestReply(D(2), { config: { digest: D(8) } })],
    ['/v2/opsweave/app/manifests/latest', () =>
      manifestReply(D(1), index, 'application/vnd.oci.image.index.v1+json')],
  ]);
  const r = await verifyRegistryReference({
    registry: '127.0.0.1:5001', repository: 'opsweave/app', reference: 'latest',
    expectedDigest: D(1), targetPlatform: 'linux/amd64', fetchImpl,
  });
  assert.equal(r.state, STATE.VERIFIED);
  assert.equal(r.reasonCode, 'MATCHES_INDEX');
  assert.equal(r.indexDigest, D(1));
  assert.equal(r.manifestDigest, D(2), 'the amd64 manifest, not the arm64 one');
  assert.equal(r.configDigest, D(8));
});

test('a multi-arch index also verifies against the PLATFORM digest', async () => {
  // Both are legitimate expectations. Treating one as "the" digest would call this a
  // mismatch, which is the "Index 与 Platform Digest 混淆" case.
  const index = {
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [{ digest: D(2), platform: { os: 'linux', architecture: 'amd64' } }],
  };
  const fetchImpl = fakeFetch([
    ['/manifests/' + D(2), () => manifestReply(D(2), { config: { digest: D(8) } })],
    ['/v2/opsweave/app/manifests/latest', () => manifestReply(D(1), index, 'application/vnd.oci.image.index.v1+json')],
  ]);
  const r = await verifyRegistryReference({
    registry: '127.0.0.1:5001', repository: 'opsweave/app', reference: 'latest',
    expectedDigest: D(2), targetPlatform: 'linux/amd64', fetchImpl,
  });
  assert.equal(r.state, STATE.VERIFIED);
  assert.equal(r.reasonCode, 'MATCHES_PLATFORM_MANIFEST');
});

test('a private multi-arch index authenticates the platform manifest fetch too', async () => {
  // Found on the first real GHCR readback: a private package answers the index
  // request with a Bearer challenge, but the adapter then fetched the amd64
  // manifest anonymously. The state still read VERIFIED against the index digest,
  // while configDigest was null - a receipt would have lost the config identity.
  const index = {
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [{ digest: D(2), platform: { os: 'linux', architecture: 'amd64' } }],
  };
  let platformAuthorization = null;
  const fetchImpl = fakeFetch([
    ['ghcr.io/token', () => new Response(JSON.stringify({ token: 'tok' }), { status: 200 })],
    ['/manifests/' + D(2), (url, opts) => {
      platformAuthorization = (opts.headers || {}).authorization ?? null;
      return platformAuthorization === 'Bearer tok'
        ? manifestReply(D(2), { config: { digest: D(8) } })
        : new Response('', { status: 401 });
    }],
    ['/v2/opsweave/app/manifests/latest', (url, opts) =>
      (opts.headers || {}).authorization === 'Bearer tok'
        ? manifestReply(D(1), index, 'application/vnd.oci.image.index.v1+json')
        : new Response('', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
        })],
  ]);
  const r = await verifyRegistryReference({
    registry: 'ghcr.io', repository: 'opsweave/app', reference: 'latest',
    expectedDigest: D(1), targetPlatform: 'linux/amd64', fetchImpl,
    credentialProvider: async () => ({ username: 'u', password: 'p' }),
  });
  assert.equal(r.state, STATE.VERIFIED);
  assert.equal(r.configDigest, D(8), 'the platform manifest must be authenticated');
  assert.equal(platformAuthorization, 'Bearer tok');
});

test('a platform manifest read failure is not an index verification', async () => {
  const index = {
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [{ digest: D(2), platform: { os: 'linux', architecture: 'amd64' } }],
  };
  const fetchImpl = fakeFetch([
    ['/manifests/' + D(2), () => new Response('', { status: 403 })],
    ['/v2/opsweave/app/manifests/latest', () =>
      manifestReply(D(1), index, 'application/vnd.oci.image.index.v1+json')],
  ]);
  const r = await verifyRegistryReference({
    registry: '127.0.0.1:5001', repository: 'opsweave/app', reference: 'latest',
    expectedDigest: D(1), targetPlatform: 'linux/amd64', fetchImpl,
  });
  assert.equal(r.state, STATE.ACCESS_DENIED);
  assert.equal(r.reasonCode, 'PLATFORM_MANIFEST_HTTP_403');
});

test('a missing config digest is incomplete evidence, not VERIFIED', async () => {
  const fetchImpl = fakeFetch([
    ['/v2/opsweave/app/manifests/0.0.1', () => manifestReply(D(1), {})],
  ]);
  const r = await verifyRegistryReference({
    registry: '127.0.0.1:5001', repository: 'opsweave/app', reference: '0.0.1',
    expectedDigest: D(1), fetchImpl,
  });
  assert.equal(r.state, STATE.UNSUPPORTED);
  assert.equal(r.reasonCode, 'PLATFORM_ARTIFACT_INCOMPLETE');
});

test('the wrong architecture in the index is UNSUPPORTED, not a mismatch', async () => {
  const index = {
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [{ digest: D(3), platform: { os: 'linux', architecture: 'arm64' } }],
  };
  const fetchImpl = fakeFetch([
    ['/v2/opsweave/app/manifests/latest', () => manifestReply(D(1), index, 'application/vnd.oci.image.index.v1+json')],
  ]);
  const r = await verifyRegistryReference({
    registry: '127.0.0.1:5001', repository: 'opsweave/app', reference: 'latest',
    expectedDigest: D(1), targetPlatform: 'linux/amd64', fetchImpl,
  });
  // The index IS the expected digest; what is missing is a manifest for this platform.
  assert.equal(r.state, STATE.UNSUPPORTED);
  assert.equal(r.reasonCode, 'PLATFORM_ABSENT_FROM_INDEX');
});

// ---------------------------------------------------------------------------
// 7. no expected digest
// ---------------------------------------------------------------------------

test('verifying nothing is refused', async () => {
  const r = await verifyRegistryReference({
    registry: '127.0.0.1:5001', repository: 'opsweave/app', reference: 'latest',
    expectedDigest: null, fetchImpl: async () => { throw new Error('should not be called'); },
  });
  assert.equal(r.state, STATE.MISMATCH);
  assert.equal(r.reasonCode, 'NO_EXPECTED_DIGEST');
});

// ---------------------------------------------------------------------------
// 8. the challenge parser
// ---------------------------------------------------------------------------

test('a scope containing a comma survives parsing', () => {
  // GHCR issues exactly this shape for a repository with a path component. A naive
  // split(',') truncates the scope and the token request is then refused.
  const parsed = parseBearerChallenge(
    'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:baicie/opsweave:pull,repository:baicie/other:pull"',
  );
  assert.equal(parsed.realm, 'https://ghcr.io/token');
  assert.equal(parsed.service, 'ghcr.io');
  assert.equal(parsed.scope, 'repository:baicie/opsweave:pull,repository:baicie/other:pull');
});

test('a non-Bearer or empty challenge yields null', () => {
  assert.equal(parseBearerChallenge(''), null);
  assert.equal(parseBearerChallenge('Basic realm="x"'), null);
  assert.equal(parseBearerChallenge(undefined), null);
});
