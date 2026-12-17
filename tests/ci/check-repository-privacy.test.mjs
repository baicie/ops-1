import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectText, inspectIndex } from './check-repository-privacy.mjs';

function rules(line, terms = []) {
  return inspectText(line, terms).map(hit => hit.rule);
}

test('home directories in comments and task records are private', () => {
  for (const path of [
    ['', 'Users', 'sample', 'project'].join('/'),
    ['', 'home', 'sample', 'src'].join('/'),
    ['C:', 'Users', 'sample', 'src'].join('\\'),
  ]) assert.deepEqual(rules('worktree: ' + path), ['HOME_PATH']);
  assert.deepEqual(rules('/api/v1/users/{id} /home/runner/work/example/foo $HOME/test'), []);
});

test('external addresses, personal email and personal database roles are refused', () => {
  const address = [8, 8, 8, 8].join('.');
  assert.deepEqual(rules('https://' + address + '/admin'), ['PUBLIC_ENDPOINT']);
  assert.deepEqual(rules('host=' + address + ':443'), ['PUBLIC_ENDPOINT']);
  assert.deepEqual(rules('owner' + '@' + 'provider.com'), ['EMAIL']);
  assert.deepEqual(rules('postgres://' + 'developer@localhost/app'), ['DB_ACCOUNT']);
  assert.deepEqual(rules('http://127.0.0.1:8080 https://192.0.2.1:8000 http://172.17.0.1:9090'), []);
  assert.deepEqual(rules('postgres://postgres@localhost/db test@example.invalid user@example.com'), []);
});

test('a private list is opt-in, case and whitespace insensitive, with masked diagnostics', () => {
  const text = 'ok\n' + 'Demo Internal' + ' value';
  const hits = inspectText(text, ['demointernal']);
  assert.deepEqual(hits, [{ line: 2, rule: 'PRIVATE_TERM' }]);
  assert.deepEqual(inspectText(text), []);
});

test('empty index, missing evidence, unsupported binaries and substituted images fail closed', () => {
  assert.throws(() => inspectIndex([], () => []), /EMPTY_INDEX/);
  const row = { path: 'docs/test.md', oid: '0'.repeat(40) };
  const photo = { ...row, path: 'artifacts/ui/settings_diagnostics.png' };
  const result = inspectIndex([row, photo], () => [Buffer.from([0, 1]), Buffer.from('fake')]);
  const codes = new Set(result.problems.map(v => v.rule));
  for (const code of ['BINARY_REVIEW', 'MISSING_CAPTURE', 'CAPTURE_CHANGED']) assert.ok(codes.has(code), code);
});

test('a private file name is masked, unreadable content cannot pass', () => {
  const item = { path: 'docs/unlisted-value.md', oid: '0'.repeat(40) };
  const result = inspectIndex([item], () => [Buffer.from('ok')], ['unlisted-value']);
  assert.ok(result.problems.some(v => v.rule === 'PRIVATE_TERM'));
  assert.ok(!JSON.stringify(result.problems).includes('unlisted-value'));
  assert.throws(() => inspectIndex([item], () => []), /INCOMPLETE/);
});

test('package versions, versioned assets, screenshots and local DB examples are not email addresses', () => {
  assert.deepEqual(rules('dep@1.23.5 remote@0.0.1 overview@390.png postgres://postgres@127.0.0.1:5432/app'), []);
});
