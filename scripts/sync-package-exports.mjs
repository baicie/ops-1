#!/usr/bin/env node
// Generate package exports from public source roots. Run with --check in CI.
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES = [
  {
    dir: 'packages/ui',
    publicRoots: ['', 'zeus'],
    // The remote loader is private to the authorized extension host.
    internal: ['zeus/remote-loader'],
    extra: { './styles': './src/styles.css' },
  },
  {
    dir: 'packages/platform-client',
    publicRoots: ['', 'core'],
    extra: {
      './i18n': './src/core/messages.ts',
      './i18n/catalogs/*': './src/i18n/catalogs/*',
      './surface': './src/core/access.ts',
    },
  },
];

function publicExports(pkg) {
  const entries = { '.': './src/index.ts', ...pkg.extra };
  const root = join(ROOT, pkg.dir);
  for (const dir of pkg.publicRoots) {
    let count = 0;
    for (const file of readdirSync(join(root, 'src', dir), { withFileTypes: true })) {
      if (!file.isFile() || !/\.tsx?$/.test(file.name) || /\.(test|d)\.tsx?$/.test(file.name)) continue;
      const rel = dir ? dir + '/' + file.name : file.name;
      const stem = rel.replace(/\.tsx?$/, '');
      if (stem === 'index' || pkg.internal?.includes(stem)) continue;
      if (Object.hasOwn(entries, './' + stem)) throw new Error('Duplicate export ' + pkg.dir + '/' + stem);
      entries['./' + stem] = './src/' + rel;
      count++;
    }
    if (!count) throw new Error('No public modules under ' + join(root, 'src', dir));
  }
  for (const target of Object.values(entries)) {
    for (const name of target.endsWith('/*') ? ['en.json', 'zh-CN.json'] : ['']) {
      const path = join(root, target.replace('*', name));
      if (!lstatSync(path).isFile()) throw new Error('Missing export target ' + path);
    }
  }
  return Object.fromEntries(Object.keys(entries).sort().map(key => [key, entries[key]]));
}

const check = process.argv.includes('--check');
for (const pkg of PACKAGES) {
  const path = join(ROOT, pkg.dir, 'package.json');
  const original = readFileSync(path, 'utf8');
  const manifest = JSON.parse(original);
  const exports = publicExports(pkg);
  const next = JSON.stringify({ ...manifest, exports }, null, 2) + '\n';
  if (check && next !== original) {
    console.error('DRIFT ' + pkg.dir + '/package.json: run node scripts/sync-package-exports.mjs');
    process.exitCode = 1;
    continue;
  }
  if (!check && next !== original) writeFileSync(path, next);
  console.log(pkg.dir, Object.keys(exports).length, 'exports', check ? 'verified' : 'synchronized');
}
