// Validate the native Vite build before copying anything into a new
// staging directory. No imports of emitted JavaScript, browser or network I/O.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { inspectBundle, lockedToolchain } from './zeus-bundle.mjs';
import { isEntryPoint } from './lib/is-entry-point.mjs';

const { JSDOM } = createRequire(new URL('../../packages/ui/package.json', import.meta.url))('jsdom');
const manifestPath = '.vite/manifest.json';
const assetName = /^assets\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/;

export function imageInput(app) {
  assert.equal(arguments.length, 1, 'expected only the application name');
  assert(app === 'platform-console' || app === 'ops-web', 'unknown application');
  return {
    source: 'apps/' + app + '/dist',
    target: 'verified-' + app,
    base: app === 'platform-console' ? '/admin/' : '/app/',
  };
}

// Start with an inventory from disk. Neither HTML nor the manifest supplies
// paths to the filesystem. Reject symlinks, extra entries and partial assets.
function inventory(source) {
  let path = '.';
  for (const part of source.split('/')) {
    path = join(path, part);
    assert(lstatSync(path).isDirectory(), 'missing or linked output directory');
  }
  const files = new Map();
  function visit(prefix) {
    for (const entry of readdirSync(join(source, prefix), { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory() && (name === '.vite' || name === 'assets')) visit(name + '/');
      else {
        assert(entry.isFile(), 'unexpected directory, symlink or special file');
        files.set(name, readFileSync(join(source, name)));
      }
    }
  }
  visit('');
  return files;
}

export function inspectImage(files, base) {
  for (const [name, bytes] of files) {
    assert(name === 'index.html' || name === manifestPath || assetName.test(name), 'unknown output path');
    assert(bytes.length, 'empty output file');
  }
  assert(files.has('index.html') && files.has(manifestPath), 'missing HTML entry or Vite manifest');
  const manifest = JSON.parse(files.get(manifestPath).toString('utf8'));
  const entry = manifest['index.html'];
  assert(entry?.isEntry === true && /\.m?js$/.test(entry.file), 'missing Vite HTML entry module');

  // Follow both static and lazy imports. Some CSS assets also appear as
  // standalone manifest rows, but must be reachable through the entry graph.
  const keys = new Set(['index.html']);
  const assets = new Set();
  for (const key of keys) {
    assert(Object.hasOwn(manifest, key), 'unresolved Vite import');
    const row = manifest[key];
    assert(key === 'index.html' || !row.isEntry, 'multiple Vite entries');
    for (const field of ['imports', 'dynamicImports', 'css', 'assets']) {
      assert(row[field] === undefined || Array.isArray(row[field]), 'invalid Vite asset list');
    }
    for (const next of [...(row.imports ?? []), ...(row.dynamicImports ?? [])]) keys.add(next);
    for (const file of [row.file, ...(row.css ?? []), ...(row.assets ?? [])]) {
      assert(assetName.test(file) && files.has(file), 'missing or unsafe Vite asset');
      assets.add(file);
    }
  }
  for (const row of Object.values(manifest)) assert(assets.has(row.file), 'unreachable manifest row');
  assert.equal(files.size, assets.size + 2, 'unlisted or mixed assets');

  const doc = JSDOM.fragment(files.get('index.html').toString('utf8'));
  const scripts = doc.querySelectorAll('script');
  assert(!doc.querySelector('base,style') && scripts.length === 1, 'unexpected HTML entry');
  assert(scripts[0].type === 'module' && scripts[0].getAttribute('src') === base + entry.file, 'wrong module entry');
  const styles = new Set();
  for (const link of doc.querySelectorAll('link')) {
    const href = link.getAttribute('href');
    if (link.rel === 'icon' && href === '/favicon.svg') continue; // Existing site-level icon, outside the app bundle.
    assert(href?.startsWith(base) && assets.has(href.slice(base.length)), 'unlisted or cross-application link');
    if (link.rel === 'stylesheet' && href.endsWith('.css')) styles.add(href.slice(base.length));
  }
  assert(styles.size && (entry.css ?? []).every(file => styles.has(file)), 'missing entry stylesheet');
  // A valid Vite manifest alone does not establish the renderer or the contents
  // of deferred chunks. Audit the exact bytes we will copy to the image.
  const graph = inspectBundle({
    html: files.get('index.html'), base,
    assets: new Map([...assets].map(name => [name, files.get(name)])),
  });
  assert(!graph.issues.length, graph.issues.join(', '));
  return ['index.html', ...[...assets].sort()].map(path => ({
    path, sha256: createHash('sha256').update(files.get(path)).digest('hex'),
  }));
}

if (isEntryPoint(import.meta.url)) {
  const app = process.argv[2];
  const { source, target, base } = imageInput(...process.argv.slice(2));
  lockedToolchain(readFileSync('pnpm-lock.yaml', 'utf8'), 'apps/' + app);
  const files = inventory(source);
  const index = inspectImage(files, base);
  mkdirSync(target); // Refuse even an empty pre-existing directory.
  mkdirSync(join(target, 'assets'));
  for (const { path } of index) writeFileSync(join(target, path), files.get(path), { flag: 'wx' });
  console.log(JSON.stringify({ app, files: index }));
}
