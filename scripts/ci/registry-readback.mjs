#!/usr/bin/env node
/**
 * TASK-58A: run the registry adapter against a REAL registry and print the
 * unified result the brief asks for.
 *
 * The library (`scripts/lib/registry-verify.mjs`) is the implementation; this is
 * the operator/CI entry point that supplies a credential without ever putting it
 * on a command line. Credentials are read from the environment:
 *
 *   GHCR_USERNAME / GHCR_TOKEN        preferred, used by the workflow
 *   REGISTRY_USERNAME / REGISTRY_PASSWORD   generic fallback for another registry
 *
 * Output is JSON on stdout (and optionally `--out FILE`), with exactly the fields
 * the brief names: observedIndexDigest, observedManifestDigest, observedPlatform,
 * observedMediaType, verificationState, reasonCode. The image config digest and
 * local image id are included separately, because they are different objects.
 *
 * Exit codes are deliberate, so a caller can branch without parsing prose:
 *   0 VERIFIED   1 MISMATCH   2 ACCESS_DENIED   3 NOT_FOUND
 *   4 RATE_LIMITED   5 UNAVAILABLE   6 UNSUPPORTED   64 usage error
 */
import { writeFileSync } from 'node:fs';
import { verifyRegistryReference } from '../lib/registry-verify.mjs';

const EXIT = Object.freeze({
  VERIFIED: 0,
  MISMATCH: 1,
  ACCESS_DENIED: 2,
  NOT_FOUND: 3,
  RATE_LIMITED: 4,
  UNAVAILABLE: 5,
  UNSUPPORTED: 6,
});

function arg(argv, name, fallback = null) {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  return argv[i + 1] ?? fallback;
}

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(`usage: registry-readback.mjs --reference REF --expected-digest sha256:... [options]

options:
  --registry HOST              default ghcr.io
  --repository OWNER/NAME      default baicie/opsweave
  --target-platform OS/ARCH    default linux/amd64
  --allow-insecure-http        only for an explicit local test registry
  --out FILE                   also write the JSON result here

credentials (environment only, never argv):
  GHCR_USERNAME / GHCR_TOKEN
  REGISTRY_USERNAME / REGISTRY_PASSWORD
`);
  process.exit(0);
}

const registry = arg(argv, 'registry', 'ghcr.io');
const repository = arg(argv, 'repository', 'baicie/opsweave');
const reference = arg(argv, 'reference');
const expectedDigest = arg(argv, 'expected-digest');
const targetPlatform = arg(argv, 'target-platform', 'linux/amd64');
const allowInsecureHttp = argv.includes('--allow-insecure-http');
const out = arg(argv, 'out');

if (!reference) {
  process.stderr.write('usage: --reference is required (a tag or a digest)\n');
  process.exit(64);
}
if (!expectedDigest || !/^sha256:[0-9a-f]{64}$/.test(expectedDigest)) {
  process.stderr.write(`--expected-digest must be a lowercase sha256 digest, got ${JSON.stringify(expectedDigest)}\n`);
  process.exit(64);
}
if (!/^[A-Za-z0-9._:-]+$/.test(reference)) {
  process.stderr.write('--reference contains characters a registry reference cannot carry\n');
  process.exit(64);
}

const username = process.env.GHCR_USERNAME || process.env.REGISTRY_USERNAME || null;
const password = process.env.GHCR_TOKEN || process.env.REGISTRY_PASSWORD || null;
const credentialSource = username && password
  ? (process.env.GHCR_TOKEN ? 'env:GHCR_TOKEN' : 'env:REGISTRY_PASSWORD')
  : null;

const result = await verifyRegistryReference({
  registry,
  repository,
  reference,
  expectedDigest,
  targetPlatform,
  allowInsecureHttp,
  credentialProvider: credentialSource
    ? async () => ({ username, password })
    : null,
});

const output = {
  registry: result.registry,
  repository: result.repository,
  reference: result.reference,
  expectedDigest: result.expectedDigest,
  targetPlatform: result.targetPlatform,
  observedIndexDigest: result.indexDigest,
  observedManifestDigest: result.manifestDigest,
  observedPlatform: result.observedPlatform,
  observedMediaType: result.observedMediaType,
  observedConfigDigest: result.configDigest,
  verificationState: result.state,
  reasonCode: result.reasonCode,
  reason: result.reason,
  credentialSource,
  checkedAt: new Date().toISOString(),
};
const json = `${JSON.stringify(output, null, 2)}\n`;
if (out) writeFileSync(out, json);
process.stdout.write(json);
process.exit(EXIT[result.state] ?? 5);
