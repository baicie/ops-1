// Synthetic data only. No private key is persisted. Not included in the image.
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const fixture = JSON.parse(readFileSync(
  new URL('../../../contracts/examples/cluster-observation-v1.json', import.meta.url), 'utf8',
));

export function issuer() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const hex = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  const env = {
    OPSWEAVE_AUTOMATION_PUBLIC_KEY: hex,
    OPSWEAVE_INSTANCE_ID: fixture.valid.Claims.instanceId,
    OPSWEAVE_PLUGIN_ID: fixture.manifest.id,
    OPSWEAVE_VERSION: fixture.manifest.version,
    OPSWEAVE_PLUGIN_VERSION: fixture.manifest.version,
    OPSWEAVE_CAPABILITY_DIGEST: 'sha256:' + createHash('sha256').update('[]').digest('hex'),
    OPSWEAVE_BUILD_DIGEST: 'sha256:' + '1'.repeat(64),
    OPSWEAVE_KERNEL_URL: 'https://platform.example.invalid',
  };

  function seal(text) {
    const contents = 'owp1.' + Buffer.from(text).toString('base64url');
    return contents + '.' + sign(null, Buffer.from(contents), privateKey).toString('base64url');
  }

  function claims(changes = {}, now = Date.now()) {
    return {
      ...fixture.valid.Claims,
      attemptId: randomUUID(),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 5000).toISOString(),
      ...changes,
      // Always intercept the transport in verifier/server tests. This synthetic
      // private address is never used as an actual socket destination.
      destination: { ...fixture.valid.Claims.destination, ipv4: '10.77.3.8', ...changes.destination },
    };
  }
  return { env, seal, claims, issue: (changes, now) => seal(JSON.stringify(claims(changes, now))) };
}
