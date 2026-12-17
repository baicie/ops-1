#!/usr/bin/env node
/**
 * C1 cross-check: the same signed ticket verified with Node's own Ed25519
 * implementation (`node:crypto`), independent of Python's `cryptography`.
 *
 * This proves only cryptographic consistency (the signature verifies over the
 * exact ASCII bytes, the payload decodes to Claims and a wrong domain prefix is
 * rejected). Runtime authorization, time and address rules are covered by the
 * Python fixture checks and the contract document.
 *
 * Usage: node tests/contract/check_cluster_observation.mjs [--root DIR]
 * Exit: 0 pass; 1 failed/missing fixture; 2 usage/argument error.
 */
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
let root = resolve(HERE, '..', '..');
const rootFlag = argv.indexOf('--root');
if (rootFlag !== -1) {
  const value = argv[rootFlag + 1];
  if (!value || value.startsWith('--')) {
    console.error('check_cluster_observation(node): --root needs a directory');
    process.exit(2);
  }
  root = resolve(value);
}

function fail(message) {
  console.error('check_cluster_observation(node): FAILED');
  console.error('  - ' + message);
  process.exit(1);
}

let fixture;
try {
  fixture = JSON.parse(readFileSync(join(root, 'contracts', 'examples', 'cluster-observation-v1.json'), 'utf8'));
} catch (cause) {
  fail('cannot read contracts/examples/cluster-observation-v1.json: ' + cause.message);
}

try {
  assert.equal(fixture.fixtureOnly, true, 'fixtureOnly must be true');
  const ticket = fixture.valid?.ProbeRequest?.ticket;
  const claims = fixture.valid?.Claims;
  if (typeof ticket !== 'string') throw new Error('ProbeRequest.ticket is missing');
  const parts = ticket.split('.');
  assert.equal(parts.length, 3, 'ticket must have three parts');
  const [prefix, payload, signature] = parts;
  assert.equal(prefix, 'owp1', 'ticket prefix must be owp1');

  const publicKey = createPublicKey({
    format: 'jwk',
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: Buffer.from(fixture.publicKeyHex, 'hex').toString('base64url'),
    },
  });
  const signatureBytes = Buffer.from(signature, 'base64url');
  const message = Buffer.from(prefix + '.' + payload, 'utf8');
  assert.equal(verify(null, message, publicKey, signatureBytes), true, 'valid ticket did not verify');
  assert.equal(
    verify(null, Buffer.from('owa2.' + payload, 'utf8'), publicKey, signatureBytes),
    false,
    'wrong prefix (owa2) was accepted',
  );
  assert.equal(
    verify(null, Buffer.from(prefix + '.' + payload + 'x', 'utf8'), publicKey, signatureBytes),
    false,
    'tampered payload was accepted',
  );
  assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')), claims);
} catch (cause) {
  fail(cause.message);
}

console.log('Node cross-check OK: Ed25519 verified, wrong prefix rejected, tampered payload rejected, Claims decoded');
