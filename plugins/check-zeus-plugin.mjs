// Run from a repository-owned web package. Only local dist outputs may be written.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Script } from 'node:vm';

const flag = process.argv[2];
assert(process.argv.length === 3 && ['--write', '--repro'].includes(flag), 'expected --write or --repro');
const plugins = dirname(fileURLToPath(import.meta.url));
const root = realpathSync(process.cwd());
const owned = ['hello-ops', 'data-catalog', 'data-integration'];
assert(owned.some(name => root === join(plugins, name, 'web')), 'unexpected plugin root');
const manifest = JSON.parse(readFileSync(resolve(root, '../manifest.template.json'), 'utf8'));
const filename = 'remoteEntry.zeus-v1.js';
assert.equal(manifest.frontend?.remoteEntry, 'frontend/' + filename, 'manifest must declare the native entry');

// Resolve Vite from the plugin's locked workspace importer.
const local = createRequire(join(root, 'package.json'));
const { build } = await import(pathToFileURL(local.resolve('vite')).href);

async function compile() {
  const result = await build({ root, logLevel: 'warn', build: { write: false } });
  const outputs = [result].flat().flatMap(bundle => bundle.output);
  assert.equal(outputs.length, 1, 'native plugin must emit exactly one file, including CSS inline');
  const [entry] = outputs;
  assert(entry.isEntry && entry.type === 'chunk' && entry.fileName === filename, 'unexpected native entry');
  assert(!entry.exports.length && !entry.imports.length && !entry.dynamicImports.length, 'not a self-contained script');
  for (const id of entry.moduleIds) {
    if (id.startsWith(join(root, 'src') + sep)) continue;
    assert(/\/node_modules\/@zeus-js\/(zeus|signal|shared|runtime-dom)\//.test(id.replaceAll('\\', '/')),
      'runtime dependency outside the plugin or native Zeus core');
  }
  assert(entry.code.includes('__OPSWEAVE_REMOTES__') && entry.code.includes(manifest.id), 'missing plugin registration');
  new Script(entry.code, { filename }); // Parse as a classic script, never evaluate the bundle here.
  return Buffer.from(entry.code);
}

const bytes = await compile();
if (flag === '--repro') {
  const second = await compile();
  assert(bytes.equals(second), 'two native builds produced different bytes');
} else {
  const out = join(root, 'dist');
  if (!existsSync(out)) mkdirSync(out);
  assert(lstatSync(out).isDirectory(), 'refusing a linked or non-directory output');
  assert(readdirSync(out).every(name => name === filename), 'unexpected output files, use a clean dist directory');
  const target = join(out, filename);
  if (existsSync(target)) {
    const stat = lstatSync(target);
    assert(stat.isFile() && stat.nlink === 1, 'refusing a linked or non-file output');
  }
  writeFileSync(target, bytes, { flag: existsSync(target) ? 'w' : 'wx' });
}
console.log(manifest.id, flag, filename, bytes.length, 'bytes', 'sha256:' + createHash('sha256').update(bytes).digest('hex'));
