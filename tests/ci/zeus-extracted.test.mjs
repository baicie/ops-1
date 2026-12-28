// Synthetic, private directories only. Do not invoke Docker or run the sample assets.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyExtracted } from './check-zeus-extracted.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const parent = realpathSync(tmpdir());
const root = execFileSync('mktemp', ['-d', join(parent, 'ow-z-dist.XXXXXXXX')], { encoding: 'utf8' }).trim();
after(() => {
  assert.equal(dirname(realpathSync(root)), parent);
  execFileSync('bash', [join(repo, 'scripts/ci/workspace-safety.sh'), 'check-remove', root, '--owned', root],
    { cwd: parent, env: { ...process.env, WORKSPACE_ROOT: parent } });
  rmSync(root, { recursive: true });
});

const sha = value => createHash('sha256').update(value).digest('hex');
const entry = text => ({ sha256: sha(text), bytes: { raw: Buffer.byteLength(text) } });
const lock = join(root, 'lock');
writeFileSync(lock, 'synthetic lock');
const mounts = { web: 'platform-console', 'ops-web': 'ops-web' };
const lazy = 'assets/zw-button.entry-1234_678.js';
const css = 'assets/style-ABCDEFGH.css';
let serial = 0;

// Fixtures use the fields emitted by zeus-bundle.mjs. Never read a reference
// file from the directory that is being tested.
function fixture(target = 'runtime', change = {}) {
  const dir = join(root, String(++serial));
  const appDir = join(dir, 'app');
  const report = join(dir, 'audit.json');
  mkdirSync(appDir, { recursive: true });
  const data = {
    format: 'opsweave-zeus-bundle-v1', target: change.reportTarget ?? target,
    issues: [], lockSha256: sha(readFileSync(lock)), apps: {},
  };
  for (const [mount, app] of Object.entries(mounts)) {
    if (data.target === 'platform' && mount === 'ops-web') continue;
    const js = 'assets/index-12345678.js';
    const inputs = { [js]: app + ' current', [css]: 'common style', [lazy]: 'deferred ' + app };
    const html = app + ' ' + js;
    data.apps[app] = {
      issues: [], html: entry(html), entries: [js, css], unresolvedDynamic: 0,
      files: Object.entries(inputs).map(([name, text]) => ({
        name, ...entry(text), native: name === js, button: name === js, forbidden: false,
      })),
    };
    if (target === 'platform' && mount === 'ops-web') continue;
    const folder = join(appDir, mount);
    mkdirSync(join(folder, 'assets'), { recursive: true });
    if (change.stale === mount) inputs[js] = app + ' earlier';
    for (const [name, text] of Object.entries({ ...inputs, 'index.html': html })) {
      if (change.omit !== mount + '/' + name) writeFileSync(join(folder, name), text);
    }
  }
  change.edit?.(data);
  const bytes = JSON.stringify(data);
  writeFileSync(report, bytes);
  return { target, lock, appDir, report, reportSha256: sha(bytes) };
}

test('both targets verify exact entry and lazy bytes without reading unrelated paths', () => {
  for (const [target, reportTarget] of [['runtime', 'runtime'], ['platform', 'platform'], ['platform', 'runtime']]) {
    const input = fixture(target, { reportTarget });
    symlinkSync('absent', join(input.appDir, 'node-state'));
    mkdirSync(join(input.appDir, 'data'));
    writeFileSync(join(input.appDir, 'data', 'index.html'), 'not part of a UI mount');
    const result = verifyExtracted(input);
    assert.equal(result.scope, 'extracted-ui-only');
    assert.equal(result.reportSha256, input.reportSha256);
    assert.equal(Object.keys(result.apps).length, target === 'runtime' ? 2 : 1);
    for (const [app, item] of Object.entries(result.apps)) {
      assert.equal(item.files, 4);
      assert.equal(item.htmlSha256, sha(app + ' assets/index-12345678.js'));
    }
  }
});

test('wrong version, mixed applications and missing Ops fail closed', () => {
  assert.throws(() => verifyExtracted({ ...fixture(), target: 'other' }), /ARGUMENTS/);
  assert.throws(() => verifyExtracted({ ...fixture(), variant: 'other' }), /ARGUMENTS/);
  for (const mount of Object.keys(mounts)) {
    assert.throws(() => verifyExtracted(fixture('runtime', { stale: mount })), /CONTENT_MISMATCH/);
  }
  assert.throws(() => verifyExtracted({ ...fixture('platform'), target: 'runtime' }));
  for (const extra of [path => mkdirSync(path), path => symlinkSync('missing', path)]) {
    const input = fixture('platform');
    extra(join(input.appDir, 'ops-web'));
    assert.throws(() => verifyExtracted(input), /PLATFORM_CONTAINS_OPS/);
  }
});

test('reject same-size content substitution, missing lazy code, extra entries and nested leftovers', () => {
  for (const name of ['web/index.html', 'ops-web/' + lazy, 'web/' + css]) {
    const input = fixture();
    const file = join(input.appDir, name);
    writeFileSync(file, Buffer.alloc(readFileSync(file).length));
    assert.throws(() => verifyExtracted(input), /CONTENT_MISMATCH/);
  }
  assert.throws(() => verifyExtracted(fixture('runtime', { omit: 'web/' + lazy })), /MISSING_FILE/);
  for (const name of ['web/legacy.html', 'web/assets/old.js', 'ops-web/assets/index.map', 'ops-web/.env']) {
    const input = fixture();
    writeFileSync(join(input.appDir, name), 'extra');
    assert.throws(() => verifyExtracted(input), /UNEXPECTED_FILE/);
  }
  const input = fixture();
  mkdirSync(join(input.appDir, 'web', 'assets', 'nested'));
  assert.throws(() => verifyExtracted(input), /UNEXPECTED_FILE/);
});

test('reject linked mount and linked asset even with identical bytes', () => {
  const input = fixture('platform', { reportTarget: 'runtime' });
  symlinkSync('web', join(input.appDir, 'ops-web'));
  assert.throws(() => verifyExtracted({ ...input, target: 'runtime' }), /DIRECTORY_TYPE/);
  for (const link of [symlinkSync, linkSync]) {
    const sample = fixture('runtime', { omit: 'web/' + css });
    link(join(sample.appDir, 'ops-web', css), join(sample.appDir, 'web', css));
    assert.throws(() => verifyExtracted(sample), /FILE_TYPE/);
  }
});

test('pinned report and lock must match before examining files', () => {
  const input = fixture();
  assert.throws(() => verifyExtracted({ ...input, lock: input.report }), /LOCK_MISMATCH/);
  assert.throws(() => verifyExtracted({ ...input, reportSha256: '' }), /ARGUMENTS/);
  writeFileSync(input.report, 'not json');
  assert.throws(() => verifyExtracted(input), /REPORT_PIN/);
});

test('incomplete, ambiguous, failed, excessive and unsafe inventories are rejected', () => {
  for (const [edit, reason] of [
    [data => data.issues.push('failure'), /REPORT_ISSUES/],
    [(_, a) => a.issues.push('failure'), /REPORT_BUILD/],
    [(_, a) => { a.files[0].name = '../file'; }, /REPORT_PATH/],
    [(_, a) => a.files.push(a.files[0]), /REPORT_ENTRY/],
    [(_, a) => { a.entries = []; }, /REPORT_ENTRY/],
    [(_, a) => { a.files[0].bytes.raw = 16 * 1024 * 1024 + 1; }, /REPORT_SIZE/],
    [(_, a, b) => {
      for (const file of [...a.files, ...b.files]) file.bytes.raw = 16 * 1024 * 1024;
    }, /REPORT_LIMIT/],
    [data => { data.apps['ops-web'] = data.apps['platform-console']; }, /INDISTINGUISHABLE_BUILDS/],
    [(_, a, b) => { a.html = b.html; }, /INDISTINGUISHABLE_BUILDS/],
    [data => { data.format = 'untrusted'; }, /REPORT_TARGET/],
    [data => { data.apps.extra = {}; }, /REPORT_APPS/],
    [(_, a) => { a.unresolvedDynamic = 1; }, /REPORT_RENDERER/],
    [(_, a) => { a.files[0].native = false; }, /REPORT_RENDERER/],
    [(_, a) => { a.files[0].button = false; }, /REPORT_RENDERER/],
    [(_, a) => { a.files[2].forbidden = true; }, /REPORT_RENDERER/],
    [(_, a) => { delete a.files[2].forbidden; }, /REPORT_RENDERER/],
  ]) {
    const sample = fixture('runtime', { edit: data => {
      edit(data, data.apps['ops-web'], data.apps['platform-console']);
    } });
    assert.throws(() => verifyExtracted(sample), reason);
  }
});

test('CLI requires an unambiguous target and pin and never prints private paths', () => {
  const input = fixture();
  const args = ['--report', input.report, '--lock', input.lock, '--app-dir', input.appDir,
    '--target', 'runtime', '--report-sha256', input.reportSha256];
  const run = flags => spawnSync(process.execPath, [join(repo, 'tests/ci/check-zeus-extracted.mjs'), ...flags],
    { encoding: 'utf8', timeout: 10_000 });
  const ok = run(args);
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).apps['ops-web'].files, 4);
  assert.ok(!ok.stdout.includes(root));
  for (const flags of [args.slice(0, -2), [...args, '--target', 'runtime'], [...args, '--variant', 'other'], [...args, '--other', root]]) {
    const failure = run(flags);
    assert.equal(failure.status, 1);
    assert.ok(JSON.parse(failure.stderr).error);
    assert.ok(!failure.stderr.includes(root));
    assert.equal(failure.stdout, '');
  }
});
