import assert from 'node:assert/strict';
import { realpathSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * Z10 / V1 counterfactuals for the scan gates and the isolated candidate build.
 *
 * Every case runs on a COPY under the OS temp directory; the shared working tree
 * is never mutated. The failures are injected one at a time and the copy is then
 * restored to prove the same command returns 0 again.
 */
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUDGET = join(REPO, 'docs', 'design', 'ui-visual-v3', 'spec', 'ui-debt.json');
const GATE_SCRIPTS = ['check-i18n.mjs', 'check-status-vocabulary.mjs', 'check-ui-tokens.mjs'];
const SCAN_ROOTS = [
  'apps/platform-console/src',
  'apps/ops-web/src',
  'apps/ops-web/zeus/src',
  'apps/platform-console/zeus/src',
  'packages/ui/src',
  'packages/platform-client/src',
];

function copyTree(source, target, omit = []) {
  cpSync(source, target, {
    recursive: true,
    filter: (path) => !['node_modules', 'dist', ...omit].includes(basename(path)),
  });
}

function disposeFixture(dir) {
  const path = realpathSync(dir);
  const parent = dirname(path);
  const guard = spawnSync('bash', [
    join(REPO, 'scripts/ci/workspace-safety.sh'), 'check-remove', path, '--owned', path,
  ], { cwd: parent, env: { ...process.env, WORKSPACE_ROOT: parent }, encoding: 'utf8' });
  assert.equal(guard.status, 0, guard.stderr);
  rmSync(path, { recursive: true });
}

function gateFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ow-gates-'));
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  for (const script of GATE_SCRIPTS) cpSync(join(REPO, 'scripts', script), join(dir, 'scripts', script));
  for (const rel of SCAN_ROOTS) copyTree(join(REPO, rel), join(dir, rel));
  return dir;
}

function runGate(dir, script, extra = []) {
  const args = [join(dir, 'scripts', script), ...extra];
  return spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8', timeout: 120_000 });
}

function runTokens(dir) {
  return runGate(dir, 'check-ui-tokens.mjs', ['--ratchet', BUDGET]);
}

function findFile(dir, suffix) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      const nested = findFile(path, suffix);
      if (nested) return nested;
    } else if (name.endsWith(suffix) && !name.endsWith('.test' + suffix)) {
      return path;
    }
  }
  return null;
}

function withFixture(fn) {
  const dir = gateFixture();
  try {
    return fn(dir);
  } finally {
    disposeFixture(dir);
  }
}

test('the candidate root is scanned with a non-zero file count', () => {
  withFixture((dir) => {
    const i18n = runGate(dir, 'check-i18n.mjs');
    assert.equal(i18n.status, 0, i18n.stdout + i18n.stderr);
    assert.match(i18n.stdout, /apps\/ops-web\/zeus\/src \((\d+)\)/);
    assert.ok(Number(i18n.stdout.match(/apps\/ops-web\/zeus\/src \((\d+)\)/)[1]) > 0);
    assert.ok(Number(i18n.stdout.match(/apps\/platform-console\/zeus\/src \((\d+)\)/)[1]) > 0);

    const status = runGate(dir, 'check-status-vocabulary.mjs');
    assert.equal(status.status, 0, status.stdout + status.stderr);
    assert.match(status.stdout, /apps\/ops-web\/zeus\/src=(\d+)/);
    assert.ok(Number(status.stdout.match(/apps\/ops-web\/zeus\/src=(\d+)/)[1]) > 0);
    assert.ok(Number(status.stdout.match(/apps\/platform-console\/zeus\/src=(\d+)/)[1]) > 0);

    const tokens = runTokens(dir);
    assert.equal(tokens.status, 0, tokens.stdout + tokens.stderr);
    assert.match(tokens.stdout, /apps\/ops-web\/zeus\/src=(\d+)/);
    assert.ok(Number(tokens.stdout.match(/apps\/ops-web\/zeus\/src=(\d+)/)[1]) > 0);
    assert.ok(Number(tokens.stdout.match(/apps\/platform-console\/zeus\/src=(\d+)/)[1]) > 0);
    assert.match(tokens.stdout, /colour-token\s+0\s+budget 0/);
  });
});

test('a bad/missing translation key fails check-i18n, restoring the copy passes', () => {
  withFixture((dir) => {
    const catalog = join(dir, 'packages', 'platform-client', 'src', 'i18n', 'catalogs', 'en.json');
    const original = readFileSync(catalog);
    const parsed = JSON.parse(original.toString('utf8'));
    parsed['probe.missingKey'] = 'Only English has this message';
    writeFileSync(catalog, JSON.stringify(parsed, null, 2));

    const failed = runGate(dir, 'check-i18n.mjs');
    assert.notEqual(failed.status, 0, 'a key missing from zh-CN must fail the gate');
    assert.match(failed.stderr, /probe\.missingKey/);
    assert.match(failed.stderr, /not in zh-CN\.json/);
    console.log('[candidate-gates] bad translation key: exit ' + failed.status);

    writeFileSync(catalog, original);
    const restored = runGate(dir, 'check-i18n.mjs');
    console.log('[candidate-gates] bad translation key restored: exit ' + restored.status);
    assert.equal(restored.status, 0, restored.stdout + restored.stderr);
  });
});

test('a non-token colour value fails check-ui-tokens in TSX and candidate CSS', () => {
  withFixture((dir) => {
    const candidateSrc = join(dir, 'apps', 'ops-web', 'zeus', 'src');
    const page = findFile(candidateSrc, '.tsx');
    assert.ok(page, 'the candidate root must contain at least one TSX source file');
    const originalPage = readFileSync(page);
    writeFileSync(page, originalPage + '\nexport const probeColourClass = "text-[#bada55]";\n');
    const failedTsx = runTokens(dir);
    assert.equal(failedTsx.status, 1, failedTsx.stdout + failedTsx.stderr);
    assert.match(failedTsx.stdout, /colour-token/);
    console.log('[candidate-gates] non-token colour (TSX utility): exit ' + failedTsx.status);
    writeFileSync(page, originalPage);
    const restoredPage = runTokens(dir);
    console.log('[candidate-gates] non-token colour TSX restored: exit ' + restoredPage.status);
    assert.equal(restoredPage.status, 0, restoredPage.stdout + restoredPage.stderr);

    const css = findFile(candidateSrc, '.css');
    assert.ok(css, 'the candidate root must contain its style entry');
    const originalCss = readFileSync(css);
    writeFileSync(css, originalCss + '\n.probe-colour { color: #bada55; }\n');
    const failedCss = runTokens(dir);
    assert.equal(failedCss.status, 1, failedCss.stdout + failedCss.stderr);
    assert.match(failedCss.stdout, /colour-token/);
    console.log('[candidate-gates] non-token colour (candidate CSS): exit ' + failedCss.status);
    writeFileSync(css, originalCss);
    const restoredCss = runTokens(dir);
    console.log('[candidate-gates] non-token colour CSS restored: exit ' + restoredCss.status);
    assert.equal(restoredCss.status, 0, restoredCss.stdout + restoredCss.stderr);
  });
});

test('a missing source root fails every gate closed, restoring the root passes', () => {
  withFixture((dir) => {
    const root = join(dir, 'apps', 'ops-web', 'zeus', 'src');
    const aside = root + '-missing';
    renameSync(root, aside);
    const results = {
      i18n: runGate(dir, 'check-i18n.mjs'),
      status: runGate(dir, 'check-status-vocabulary.mjs'),
      tokens: runTokens(dir),
    };
    for (const [name, result] of Object.entries(results)) {
      assert.notEqual(result.status, 0, name + ' must fail closed on a missing root');
      assert.match(result.stderr, /missing|zero/i, name + ': ' + result.stderr);
    }
    console.log(
      '[candidate-gates] missing root: i18n=' + results.i18n.status +
      ' status-vocabulary=' + results.status.status + ' ui-tokens=' + results.tokens.status,
    );

    renameSync(aside, root);
    const restored = {
      i18n: runGate(dir, 'check-i18n.mjs').status,
      status: runGate(dir, 'check-status-vocabulary.mjs').status,
      tokens: runTokens(dir).status,
    };
    console.log(
      '[candidate-gates] missing root restored: i18n=' + restored.i18n +
      ' status-vocabulary=' + restored.status + ' ui-tokens=' + restored.tokens,
    );
    assert.deepEqual(restored, { i18n: 0, status: 0, tokens: 0 });
  });
});

test('a renamed/invalid package name makes the fail-if-no-match filter fail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-pnpm-name-'));
  try {
    cpSync(join(REPO, 'package.json'), join(dir, 'package.json'));
    cpSync(join(REPO, 'pnpm-workspace.yaml'), join(dir, 'pnpm-workspace.yaml'));
    for (const rel of [
      'apps/ops-web/package.json',
      'apps/platform-console/package.json',
      'packages/ui/package.json',
      'packages/platform-client/package.json',
    ]) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      cpSync(join(REPO, rel), join(dir, rel));
    }
    const pnpm = (filter) => spawnSync(
      'pnpm', ['--dir', dir, '--fail-if-no-match', '--filter', filter, 'list', '--depth', '-1'],
      { encoding: 'utf8', timeout: 120_000 },
    );
    const baseline = pnpm('@opsweave/ops-web');
    assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);

    const manifest = join(dir, 'apps', 'ops-web', 'package.json');
    const original = readFileSync(manifest);
    const renamed = JSON.parse(original.toString('utf8'));
    renamed.name = '@opsweave/ops-web-broken';
    writeFileSync(manifest, JSON.stringify(renamed, null, 2));
    const invalid = pnpm('@opsweave/ops-web');
    assert.notEqual(invalid.status, 0, 'renaming the package must make --fail-if-no-match fail');
    const unknown = pnpm('@opsweave/no-such-package');
    assert.notEqual(unknown.status, 0, 'an unknown package filter must fail');
    console.log(
      '[candidate-gates] invalid package name: baseline=' + baseline.status +
      ' renamed=' + invalid.status + ' unknown=' + unknown.status,
    );

    writeFileSync(manifest, original);
    const restored = pnpm('@opsweave/ops-web');
    console.log('[candidate-gates] invalid package name restored: exit ' + restored.status);
    assert.equal(restored.status, 0, restored.stdout + restored.stderr);
  } finally {
    disposeFixture(dir);
  }
});

test('build isolation: breaking one entry fails only that build, then restores', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-zeus-isolation-'));
  try {
    cpSync(join(REPO, 'package.json'), join(dir, 'package.json'));
    cpSync(join(REPO, 'pnpm-workspace.yaml'), join(dir, 'pnpm-workspace.yaml'));
    cpSync(join(REPO, 'pnpm-lock.yaml'), join(dir, 'pnpm-lock.yaml'));
    // Both the model and UI suites type-check the shared wire example.
    const example = 'contracts/examples/cluster-observation-v1.json';
    mkdirSync(dirname(join(dir, example)), { recursive: true });
    cpSync(join(REPO, example), join(dir, example));
    copyTree(join(REPO, 'apps', 'ops-web'), join(dir, 'apps', 'ops-web'));
    copyTree(join(REPO, 'apps', 'platform-console'), join(dir, 'apps', 'platform-console'));
    copyTree(join(REPO, 'packages'), join(dir, 'packages'));
    // Reuse the installed dependency trees at their original relative depth.
    for (const rel of [
      'node_modules',
      'apps/ops-web/node_modules',
      'apps/platform-console/node_modules',
      'packages/ui/node_modules',
      'packages/platform-client/node_modules',
    ]) {
      if (existsSync(join(REPO, rel))) symlinkSync(join(REPO, rel), join(dir, rel), 'dir');
    }
    const build = (filter) => spawnSync(
      'pnpm', ['--dir', dir, '--fail-if-no-match', '--filter', filter, 'build'],
      { encoding: 'utf8', timeout: 240_000 },
    );
    function statusOf(filter) {
      const result = build(filter);
      if (result.status !== 0) console.log((result.stdout + result.stderr).slice(-1200));
      return result.status;
    }
    const candidateBuild = () => statusOf('@opsweave/ops-web');
    const consoleBuild = () => statusOf('@opsweave/platform-console');

    const pristine = { candidate: candidateBuild(), console: consoleBuild() };
    console.log('[candidate-gates] pristine builds: candidate=' + pristine.candidate + ' console=' + pristine.console);
    assert.deepEqual(pristine, { candidate: 0, console: 0 });

    const candidateMain = join(dir, 'apps', 'ops-web', 'zeus', 'src', 'main.tsx');
    const originalCandidate = readFileSync(candidateMain);
    writeFileSync(candidateMain, originalCandidate + "\nimport './dead-candidate-import';\n");
    const brokenCandidate = { candidate: candidateBuild(), console: consoleBuild() };
    console.log('[candidate-gates] broken candidate entry: candidate=' + brokenCandidate.candidate + ' console=' + brokenCandidate.console);
    assert.notEqual(brokenCandidate.candidate, 0, 'a dead import in the candidate entry must fail the candidate build');
    assert.equal(brokenCandidate.console, 0, 'the console build must not fail when only the candidate entry is broken');
    writeFileSync(candidateMain, originalCandidate);

    const consoleMain = join(dir, 'apps', 'platform-console', 'zeus', 'src', 'main.tsx');
    const originalConsole = readFileSync(consoleMain);
    writeFileSync(consoleMain, originalConsole + "\nimport './dead-console-import';\n");
    const brokenConsole = { candidate: candidateBuild(), console: consoleBuild() };
    console.log('[candidate-gates] broken console entry: candidate=' + brokenConsole.candidate + ' console=' + brokenConsole.console);
    assert.equal(brokenConsole.candidate, 0, 'the candidate build must not fail when only the console entry is broken');
    assert.notEqual(brokenConsole.console, 0, 'a dead import in the console entry must fail the console build');
    writeFileSync(consoleMain, originalConsole);

    const restored = { candidate: candidateBuild(), console: consoleBuild() };
    console.log('[candidate-gates] restored builds: candidate=' + restored.candidate + ' console=' + restored.console);
    assert.deepEqual(restored, { candidate: 0, console: 0 });
  } finally {
    disposeFixture(dir);
  }
});
