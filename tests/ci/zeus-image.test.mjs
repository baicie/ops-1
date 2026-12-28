// Offline source and synthetic-asset tests only. Never invoke Docker or any build tool.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { imageInput, inspectImage } from './check-zeus-image.mjs';

const source = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const dockerfile = source('deployments/staging/Dockerfile');

function verifyStages(text) {
  const instructions = text.replace(/^\s*#.*$/gm, '').replace(/\\\n\s*/g, ' ')
    .split('\n').map(line => line.trim().replace(/ +/g, ' ')).filter(Boolean);
  const stages = new Map();
  let current;
  for (const instruction of instructions) {
    const stage = instruction.match(/^FROM (\S+) AS (\S+)$/);
    if (stage) {
      assert(!stages.has(stage[2]));
      current = { from: stage[1], body: [] };
      stages.set(stage[2], current);
    } else current?.body.push(instruction);
  }
  assert(!instructions.some(line => /^(ARG|ENV) .*VARIANT/.test(line)));
  const consoleStage = stages.get('webbuild-console');
  assert(!consoleStage.body.some(line => /ops-web|^COPY (?:\.|apps) |^ADD /.test(line)));
  for (const path of ['tests/ci/check-zeus-image.mjs', 'tests/ci/zeus-bundle.mjs', 'tests/ci/lib/is-entry-point.mjs']) {
    assert(consoleStage.body.some(line => line.startsWith('COPY ' + path + ' ')));
  }
  assert.equal(stages.get('webbuild').from, 'webbuild-console');
  for (const [name, app] of [['webbuild-console', 'platform-console'], ['webbuild', 'ops-web']]) {
    const { body } = stages.get(name);
    const install = body.indexOf('RUN pnpm install --frozen-lockfile');
    const copied = body.indexOf('COPY apps/' + app + ' ./apps/' + app);
    assert(copied >= 0 && install > copied);
    const build = body[install + 1];
    assert.equal(body.length, install + 2);
    assert.equal(build, [
      'RUN set -eu;',
      'test ! -e apps/' + app + '/dist;',
      'pnpm --fail-if-no-match --filter @opsweave/' + app + ' build --manifest;',
      'node tests/ci/check-zeus-image.mjs ' + app,
    ].join(' '));
  }
  for (const name of ['platform', 'runtime']) {
    const stage = stages.get(name);
    assert.match(stage.from, /^debian:/);
    assert(!stage.body.some(line => line.includes('VARIANT')));
    const copies = stage.body.filter(line => line.startsWith('COPY ') && line.includes(' /app/'));
    if (name === 'platform') {
      assert.deepEqual(copies, ['COPY --from=webbuild-console /src/verified-platform-console /app/web']);
      assert(!stage.body.some(line => /ops-web|OPSWEAVE_OPS_WEB_DIST|pipeline-worker|--from=rustbuild /.test(line)));
    } else {
      assert.deepEqual(copies, [
        'COPY --from=webbuild-console /src/verified-platform-console /app/web',
        'COPY --from=webbuild /src/verified-ops-web /app/ops-web',
      ]);
      assert(stage.body.some(line => line.includes('OPSWEAVE_OPS_WEB_DIST=/app/ops-web')));
    }
    assert(stage.body.some(line => line.includes('OPSWEAVE_WEB_DIST=/app/web')));
  }
}

test('canonical native builds, frozen installs, scoped application sources and isolated targets', () => {
  verifyStages(dockerfile);
  const exclusions = source('.dockerignore').split('\n');
  for (const path of ['**/dist', '**/node_modules', 'apps/**/.env', 'apps/**/.env.*']) assert(exclusions.includes(path));
  for (const app of ['platform-console', 'ops-web']) {
    const input = imageInput(app);
    assert.equal(input.target, 'verified-' + app);
    assert.equal(input.source, 'apps/' + app + '/dist');
    assert.equal(input.base, app === 'ops-web' ? '/app/' : '/admin/');
    const pkg = JSON.parse(source(input.source.replace(/dist$/, 'package.json')));
    assert.equal(pkg.name, '@opsweave/' + app);
    assert.equal(pkg.scripts.build, 'tsc --noEmit && vite build');
    assert(pkg.dependencies['@zeus-js/zeus'] && pkg.dependencies['@zeus-web/button']);
    assert(pkg.devDependencies['@zeus-js/vite-plugin']);
    assert.throws(() => imageInput(app, 'other'));
  }
  for (const name of ['', undefined, 'console', 'platform', '../ops-web']) assert.throws(() => imageInput(name));
});

test('counterexamples fail for added selectors, wrong packages, silent failures and platform leakage', () => {
  for (const [before, after] of [
    ['ENV CI=1', 'ARG UI_VARIANT=old\nENV CI=1'],
    ['COPY tests/ci/zeus-bundle.mjs', 'COPY tests/ci/unknown.mjs'],
    ['COPY packages ./packages', 'COPY . .'],
    ['--frozen-lockfile', '--frozen-lockfile || true'],
    ['--fail-if-no-match ', ''],
    ['ops-web build', 'other build'],
    ['--manifest;', '--manifest || true;'],
    ['--from=webbuild-console ', '--from=webbuild '],
    ['verified-ops-web /app/', 'verified-platform-console /app/'],
  ]) {
    assert(dockerfile.includes(before));
    assert.throws(() => verifyStages(dockerfile.replace(before, after)));
  }
});

function fixture(base) {
  const manifest = {
    'index.html': { isEntry: true, file: 'assets/main.js', css: ['assets/style.css'], imports: ['_shared'], dynamicImports: ['lazy'] },
    '_shared': { file: 'assets/shared.js' },
    lazy: { isDynamicEntry: true, file: 'assets/lazy.js', imports: ['_shared'], css: ['assets/lazy.css'] },
    'style.css': { file: 'assets/style.css' },
  };
  const html = '<link rel="icon" href="/favicon.svg"><script type="module" src="' + base + 'assets/main.js"></script>'
    + '<link rel="stylesheet" href="' + base + 'assets/style.css"><link rel="modulepreload" href="' + base + 'assets/shared.js">';
  const files = new Map([['index.html', Buffer.from(html)]]);
  files.set('assets/main.js', Buffer.from('import "./shared.js"; const load = () => import("./lazy.js");'));
  files.set('assets/shared.js', Buffer.from('Symbol.for("@zeus-js/signal/execution-context"); ({tagName:"zw-button"});'));
  files.set('assets/lazy.js', Buffer.from('import "./shared.js"; import "./lazy.css";'));
  files.set('assets/style.css', Buffer.from('body{}'));
  files.set('assets/lazy.css', Buffer.from('button{}'));
  return { files, manifest };
}

function inspect(base, edit = () => {}) {
  const { files, manifest } = fixture(base);
  edit(files, manifest);
  files.set('.vite/manifest.json', Buffer.from(JSON.stringify(manifest)));
  return inspectImage(files, base);
}

test('both bases retain entry, shared and lazy files with separate digests, excluding the Vite manifest', () => {
  for (const base of ['/app/', '/admin/']) {
    const { files } = fixture(base);
    const index = inspect(base);
    assert.equal(index.length, files.size);
    for (const { path, sha256 } of index) {
      assert.equal(sha256, createHash('sha256').update(files.get(path)).digest('hex'));
    }
  }
});

test('missing static or lazy assets, stale chunks, extra entry and mismatched HTML fail closed', () => {
  for (const path of fixture('/app/').files.keys()) assert.throws(() => inspect('/app/', files => files.delete(path)));
  for (const edit of [
    files => files.set('assets/main.js', Buffer.alloc(0)),
    files => files.set('assets/shared.js', Buffer.from('/* missing runtime */')),
    files => files.set('assets/lazy.js', Buffer.from('import "./lazy.css";Symbol.for("react.element");')),
    files => files.set('assets/lazy.js', Buffer.from('import "./lazy.css";const load=name=>import(name);')),
    files => files.set('assets/old.js', Buffer.from('old')),
    files => files.set('old/index.html', Buffer.from('other')),
    files => files.set('index.html', fixture('/admin/').files.get('index.html')),
    files => files.set('index.html', Buffer.from('<script type="module" src="/app/assets/main.js"></script>')),
    (_, manifest) => { delete manifest.lazy; },
    (_, manifest) => { manifest.lazy.file = '../unsafe.js'; },
    (_, manifest) => { manifest.lazy.isEntry = true; },
    (_, manifest) => { manifest['index.html'].dynamicImports = []; },
    (_, manifest) => { manifest['index.html'].file = 'assets/shared.js'; },
  ]) assert.throws(() => inspect('/app/', edit));
});
