import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync, brotliCompressSync, constants } from 'node:zlib';
import { inspectBundle, lockedToolchain } from './zeus-bundle.mjs';

const html = '<link rel="stylesheet" href="/app/assets/style.css">' +
  '<script crossorigin src="/app/assets/main.js" type="module"></script>';
const native = 'Symbol.for("@zeus-js/signal/execution-context");({tagName:"zw-button"});';
const widget = 'export const widget = 1;';
const forbidden = 'Symbol.for("react.transitional.element");';
const entry = native + 'throw Error("must never execute"); export const load = () => import("./widget-X.js");';
const bundle = {
  'main.js': entry,
  'widget-X.js': widget,
  'style.css': 'body{font:inherit}',
};

function inspect(source = bundle, index = html, base = '/app/') {
  const assets = new Map(Object.entries(source).map(([file, content]) => ['assets/' + file, Buffer.from(content)]));
  return inspectBundle({ html: Buffer.from(index), assets, base });
}

test('uses emitted bytes, compresses files individually, and never evaluates scripts', () => {
  const source = { ...bundle, 'main.js': entry + 'import "./lib.js";', 'lib.js': 'export const t="值";' };
  const result = inspect(source);
  assert.deepEqual(result.issues, []);
  const files = [source['main.js'], source['lib.js']];
  const sum = fn => files.map(fn).reduce((a, b) => a + b);
  assert.deepEqual(result.initial.js, {
    raw: sum(text => Buffer.byteLength(text)),
    gzip: sum(text => gzipSync(text, { level: 6 }).length),
    brotli: sum(text => brotliCompressSync(text, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } }).length),
  });
  assert.equal(result.initial.css.raw, Buffer.byteLength(source['style.css']));
  assert.equal(result.dynamic.js.raw, Buffer.byteLength(widget));
  assert.equal(result.total.combined.raw, result.initial.combined.raw + result.dynamic.combined.raw);
  assert.match(result.html.sha256, /^[a-f0-9]{64}$/);
});

test('follows re-exports, CSS imports, template imports, shared chunks and cycles exactly once', () => {
  const result = inspect({
    ...bundle,
    'main.js': native + 'export * from "./common.js"; const load = () => import(`./widget-X.js`);',
    'common.js': 'import "./main.js";',
    'widget-X.js': 'import "./common.js"; import "./vendor.js";',
    'vendor.js': widget,
    'style.css': '@import url("./theme.css");',
    'theme.css': 'body{display:block}',
  }, html + '<link rel="modulepreload" href="/app/assets/common.js">');
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.files.find(f => f.name.endsWith('/main.js')).dynamic, ['assets/widget-X.js']);
  assert.equal(result.dynamic.js.raw, Buffer.byteLength(widget + 'import "./common.js"; import "./vendor.js";'));
  assert.equal(result.initial.css.raw, Buffer.byteLength('@import url("./theme.css");body{display:block}'));
});

test('requires native bootstrap and UI registration in the initial graph', () => {
  for (const code of ['/*' + native + '*/', 'Symbol.for("@zeus-js/signal/execution-context");', '({tagName:"zw-button"});']) {
    const result = inspect({ ...bundle, 'main.js': entry.replace(native, code), 'widget-X.js': native });
    assert.match(result.issues.join(), /missing initial/);
  }
});

test('eager import expressions, links and re-exports are classified as initial', () => {
  for (const rel of ['modulepreload', 'prefetch', 'preload']) {
    const link = '<link as="script" rel="' + rel + '" href="/app/assets/widget-X.js">';
    const result = inspect(bundle, html + link);
    assert.deepEqual(result.issues, []);
    assert.equal(result.dynamic.js.raw, 0);
  }
  for (const statement of [
    'import "./widget-X.js";', 'export * from "./widget-X.js";',
    'void import("./widget-X.js");', '(()=>import("./widget-X.js"))();',
  ]) {
    const result = inspect({ ...bundle, 'main.js': entry + statement });
    assert.deepEqual(result.issues, []);
    assert.equal(result.dynamic.js.raw, 0);
  }
});

test('rejects the retired renderer and loader in initial, lazy, shared and orphaned chunks', () => {
  for (const marker of [forbidden, 'window.__DOM_INTERNALS_DO_NOT_USE;', 'window.__reactRouterContext;',
    'export function prepareLegacyRuntime(){} export function mountLegacy(){}']) {
    for (const file of ['main.js', 'widget-X.js', 'orphan.js']) {
      assert.match(inspect({ ...bundle, [file]: (bundle[file] ?? '') + marker }).issues.join(), /forbidden renderer/);
    }
    const shared = inspect({
      ...bundle, 'main.js': entry + 'const other=()=>import("./alt.js")',
      'widget-X.js': 'import "./vendor.js";', 'alt.js': 'import "./vendor.js";', 'vendor.js': marker,
    });
    assert.match(shared.issues.join(), /forbidden renderer/);
  }
  const result = inspect({ ...bundle, 'main.js': entry + 'import "./legacy-runtime-X.js";', 'legacy-runtime-X.js': '0;' });
  assert.match(result.issues.join(), /forbidden renderer/);
});

test('rejects foreign bases, cross-app imports and external, bare or ambiguous paths', () => {
  assert.throws(() => inspect(bundle, html, '/admin/'), /escapes application/);
  assert.throws(() => inspect(bundle, html.replaceAll('/app/', '/admin/')), /escapes application/);
  assert.throws(() => inspect({ ...bundle, 'style.css': '@import "/admin/assets/theme.css";' }), /escapes application/);
  assert.throws(() => inspect({ ...bundle, 'style.css': 'body{background:url("/admin/assets/bg.svg")}' }), /escapes application/);
  for (const path of ['/admin/assets/main.js', '../../admin/assets/main.js', '//foreign.invalid/x.js',
    'https://foreign.invalid/x.js', 'bare-import', './%2e%2e/foreign.js', './main.js?x']) {
    for (const edge of ['import "' + path + '";', 'const other=()=>import("' + path + '");']) {
      assert.throws(() => inspect({ ...bundle, 'main.js': entry + edge }), /external|escapes|unresolved/);
    }
  }
});

test('never reports an empty, malformed, unreferenced or missing graph as a success', () => {
  assert.throws(() => inspect(bundle, '<!--' + html + '-->'), /no entry/);
  assert.throws(() => inspect(bundle, '<base href="/admin/">' + html), /base/);
  assert.throws(() => inspect(bundle, html + '<script>throw Error()</script>'), /inline/);
  assert.throws(() => inspect({}), /missing referenced/);
  assert.throws(() => inspect({ ...bundle, 'main.js': 'export {' }), /parse/);
  assert.throws(() => inspect({ ...bundle, 'main.js': '' }), /empty/);
  assert.match(inspect({ ...bundle, 'unused.js': '0;' }).issues.join(), /unclassified/);
  assert.match(inspect({ ...bundle, 'main.js': '0;' }).issues.join(), /missing initial/);
});

test('refuses untraceable dynamic edges in all scripts', () => {
  for (const expr of ['import(item.module)', 'import(item)', 'import(`./${item}.js`)']) {
    for (const file of ['main.js', 'widget-X.js']) {
      const source = { ...bundle, [file]: bundle[file] + 'const other = item => ' + expr };
      const result = inspect(source);
      assert.equal(result.unresolvedDynamic, 1);
      assert.match(result.issues.join(), /non-literal/);
    }
  }
});

test('requires the native importer and rejects resolved renderer dependencies including transitives', () => {
  const app = 'apps/ops-web';
  const deps = ['vite', 'typescript', '@zeus-js/zeus', '@zeus-js/vite-plugin', '@zeus-js/router', '@zeus-web/button'];
  const lock = 'importers:\n  ' + app + ':\n    dependencies:\n' + deps.map(name =>
    "      '" + name + "':\n        specifier: 1.0.0\n        version: 1.0.0\n").join('') + 'packages:\n';
  assert.deepEqual(Object.keys(lockedToolchain(lock, app)), deps);
  assert.throws(() => lockedToolchain(lock, 'apps/other'), /missing lock importer/);
  for (const name of deps) {
    assert.throws(() => lockedToolchain(lock.replace(name + "':", "missing':"), app), /missing locked/);
  }
  for (const name of ['react', 'react-dom', 'react-router-dom', '@vitejs/plugin-react', '@types/react',
    '@radix-ui/react-dialog', '@zeus-js/output-react-wrapper', '@zeus-js/output-vue-wrapper']) {
    assert.throws(() => lockedToolchain(lock + "  '" + name + "@1.0.0':\n", app), /forbidden renderer/);
  }
});
