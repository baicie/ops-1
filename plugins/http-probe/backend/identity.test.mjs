import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, randomUUID } from 'node:crypto';
import { createVerifier, readTicket, verifyClaims } from './identity.mjs';
import { fixture, issuer } from './fixtures.mjs';

const now = Date.parse(fixture.valid.Claims.issuedAt);

test('public contract vector verifies offline but documentation IPs cannot be probed', () => {
  const key = createPublicKey({ key: {
    kty: 'OKP', crv: 'Ed25519', x: Buffer.from(fixture.publicKeyHex, 'hex').toString('base64url'),
  }, format: 'jwk' });
  const ticket = readTicket(Buffer.from(JSON.stringify(fixture.valid.ProbeRequest)));
  assert.deepEqual(verifyClaims(ticket, key), fixture.valid.Claims);
  const admit = createVerifier({ ...issuer().env, OPSWEAVE_AUTOMATION_PUBLIC_KEY: fixture.publicKeyHex });
  assert.throws(() => admit(ticket, now), { code: 'PROBE_DESTINATION_DENIED' });
});

test('admission binds instance, action, plugin identity and the original signed bytes', () => {
  const { issue, env } = issuer();
  const admit = createVerifier(env);
  const ticket = issue();
  assert.deepEqual(Object.keys(admit(ticket)), ['attemptId', 'destination']);
  assert.throws(() => admit(ticket), { status: 409, code: 'PROBE_REPLAY' });
  for (const changed of [ticket.replace('owp1.', 'owa2.'), ticket.replace(/^owp1\../, 'owp1._'),
    ticket + '=', issuer().issue(), 'owp1.' + 'A'.repeat(8000)]) {
    assert.throws(() => admit(changed), { status: 401 });
  }
  for (const changes of [{ instanceId: randomUUID() }, { op: 'HTTP_GET' }, { aud: 'other' },
    { pluginVersion: '0.0.2' }, { pluginId: 'other' }]) {
    assert.throws(() => admit(issue(changes)), { status: 403, code: 'PROBE_SCOPE_DENIED' });
  }
});

test('invalid, duplicate, hidden or non-canonical claims never enter the replay cache', () => {
  const { env, issue, claims, seal } = issuer();
  const admit = createVerifier(env);
  for (const changes of [{ v: 2 }, { destination: { port: 3.5 } }, { workspaceId: 'bad' }, { clusterId: null }, { extra: 1 },
    { nodeGeneration: -1 }, { bindingGeneration: 0 }, { activationGeneration: 2 ** 53 },
    { issuedAt: '2026-02-30T00:00:00.000Z' }, { destination: { token: 'invalid' } }]) {
    assert.throws(() => admit(issue(changes)), { code: 'PROBE_TICKET_INVALID' });
  }
  const c = claims();
  const raw = JSON.stringify(c);
  for (const changed of [raw.replace('{"v":', '{"v":0,"v":'),
    raw.replace('"port":', '"p\\u006frt":80,"port":'), raw.replace('"v":1,', '"v":1.000000000000000001,'),
    Buffer.concat([Buffer.of(255), Buffer.from(raw)])]) {
    assert.throws(() => admit(seal(changed)), { code: 'PROBE_TICKET_INVALID' });
  }
  assert.equal(admit(seal(raw)).attemptId, c.attemptId);
  for (const body of ['null', '[]', '{"ticket":"abc","t\\u0069cket":"abc"}',
    '{"ticket":"abc","url":""}', '{"ticket":{}}', ' '.repeat(8193)]) {
    assert.throws(() => readTicket(Buffer.from(body)), { status: 401 });
  }
});

test('skew, remaining probe budget and five-second ticket TTL have exact boundaries', () => {
  const { issue, env } = issuer();
  const admit = createVerifier(env);
  assert.throws(() => admit(issue({}, now), now - 1001), { status: 401 });
  assert.doesNotThrow(() => admit(issue({}, now), now - 1000));
  assert.doesNotThrow(() => admit(issue({}, now), now + 2000));
  for (const age of [2001, 5000]) {
    assert.throws(() => admit(issue({}, now), now + age), { code: 'PROBE_TICKET_EXPIRED' });
  }
  const expiresAt = new Date(now + 5001).toISOString();
  assert.throws(() => admit(issue({ expiresAt }, now), now), { code: 'PROBE_TICKET_INVALID' });
});

test('replay cache refuses overflow without evicting any live nonce', () => {
  const { issue, env } = issuer();
  const admit = createVerifier(env);
  const first = issue({}, now);
  admit(first, now);
  for (let i = 1; i < 128; i++) admit(issue({}, now), now);
  assert.throws(() => admit(first, now + 10), { code: 'PROBE_REPLAY' });
  assert.throws(() => admit(issue({}, now + 5999), now + 5999), { code: 'PROBE_BUSY' });
  assert.doesNotThrow(() => admit(issue({}, now + 6000), now + 6000));
});

test('even signed destinations reject special IPs, unsafe paths and insecure TLS overrides', () => {
  const { env, issue } = issuer();
  const admit = createVerifier(env);
  const plaintext = { tls: 'TEST_PLAINTEXT' };
  for (const destination of [
    ...['127.0.0.1', '169.254.169.254', '0.0.0.0', '224.1.2.3', '255.255.255.255',
      '10.0.0.01', '100.100.100.200', '192.0.2.1', '::1'].map(ipv4 => ({ ipv4 })),
    ...['/a/../b', '//other', '/a/.', '/x?token=y', '/x#y', '/x\r\n', '/%2F'].map(path => ({ path })),
    ...['Host.invalid', 'platform.example.invalid', 'x@y', '127.0.0.1', 'a.1'].map(host => ({ host })),
    { port: 0 }, { port: 65536 }, { tls: 'INSECURE' }, plaintext,
  ]) {
    assert.throws(() => admit(issue({ destination })), { status: 403, code: 'PROBE_DESTINATION_DENIED' });
  }
  const isolated = createVerifier({ ...env, OPSWEAVE_ALLOW_INSECURE_SOURCE_ENDPOINTS: '1' });
  assert.equal(isolated(issue({ destination: plaintext })).destination.tls, plaintext.tls);
});
