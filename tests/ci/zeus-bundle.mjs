#!/usr/bin/env node
// Static evidence only. Never import, execute, serve or fetch an application artifact.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import ts from 'typescript';
import { isEntryPoint } from './lib/is-entry-point.mjs';

// Use the shared UI package's locked HTML parser. JSDOM.fragment has no browsing context.
const { JSDOM } = createRequire(new URL('../../packages/ui/package.json', import.meta.url))('jsdom');
const apps = { 'ops-web': '/app/', 'platform-console': '/admin/' };
const formats = ['raw', 'gzip', 'brotli'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const codeFile = /\.(?:m?js|css)$/;
const size = bytes => ({
  raw: bytes.length,
  gzip: gzipSync(bytes, { level: 6 }).length,
  brotli: brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } }).length,
});

// Paths come from the inventory. Never open a path supplied by a bundle.
function asset(base, from, source) {
  assert(source && /^[A-Za-z0-9_./-]+$/.test(source) && !source.includes('//') && codeFile.test(source),
    from + ': unsupported or external asset');
  if (/\.m?js$/.test(from)) assert(/^(?:\.{1,2})?\//.test(source), from + ': unresolved bare import');
  const path = posix.resolve(base, posix.dirname(from), source);
  assert(path.startsWith(base), from + ': asset escapes application base');
  return path.slice(base.length);
}

function roots(html, base) {
  const doc = JSDOM.fragment(html);
  assert(!doc.querySelector('base, style, script:not([src])'), 'unsupported base or inline content');
  const scripts = [...doc.querySelectorAll('script[src]')];
  assert(scripts.length, 'no entry scripts');
  const entries = new Set();
  for (const script of scripts) {
    const path = asset(base, 'index.html', script.getAttribute('src'));
    assert(path.endsWith('.js') || path.endsWith('.mjs'), 'invalid script type');
    entries.add(path);
  }
  for (const link of doc.querySelectorAll('link')) {
    const rel = link.getAttribute('rel')?.toLowerCase().split(/\s+/) ?? [];
    const href = link.getAttribute('href');
    if (rel.some(r => r === 'stylesheet' || r === 'modulepreload') ||
        (rel.some(r => r === 'preload' || r === 'prefetch') &&
          (['style', 'script'].includes(link.getAttribute('as')) || /\.(?:m?js|css)\b/.test(href)))) {
      const path = asset(base, 'index.html', href);
      if (rel.includes('stylesheet')) assert(path.endsWith('.css'), 'invalid stylesheet type');
      entries.add(path);
    }
  }
  return [...entries];
}

function scanJS(name, text, add) {
  const tree = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  assert(!tree.parseDiagnostics.length, name + ': JavaScript parse failure');
  const exported = new Set();
  let native = false, button = false, forbidden = false;
  let unresolvedDynamic = 0;
  function visit(node, deferred) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) add(node.moduleSpecifier.text, false);
    }
    if (ts.isExportSpecifier(node)) exported.add(node.name.text);
    if (ts.isFunctionDeclaration(node) && node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      exported.add(node.name?.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const target = node.arguments[0];
      if (target && ts.isStringLiteralLike(target)) add(target.text, deferred);
      else unresolvedDynamic++;
    }
    // Markers from the pinned Zeus runtime and custom element registry. Check
    // syntax nodes so commented-out bootstrap code cannot satisfy the gate.
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'Symbol' &&
        node.expression.name.text === 'for' && node.arguments.length === 1 &&
        ts.isStringLiteralLike(node.arguments[0]) && node.arguments[0].text === '@zeus-js/signal/execution-context') native = true;
    if (ts.isPropertyAssignment(node) && node.name.text === 'tagName' &&
        ts.isStringLiteralLike(node.initializer) && node.initializer.text === 'zw-button') button = true;
    if (ts.isStringLiteralLike(node) && /^react\.(?:transitional\.element|element|fragment|memo)$/.test(node.text)) forbidden = true;
    // A direct top-level import() or immediately invoked function is an eager dependency.
    let nested = deferred;
    if (!nested && ts.isFunctionLike(node)) {
      let owner = node;
      while (ts.isParenthesizedExpression(owner.parent)) owner = owner.parent;
      nested = !(ts.isCallExpression(owner.parent) && owner.parent.expression === owner);
    }
    ts.forEachChild(node, child => visit(child, nested));
  }
  visit(tree, false);
  return {
    unresolvedDynamic, native, button,
    forbidden: forbidden || /\b(?:__CLIENT_INTERNALS_DO_NOT_USE|__DOM_INTERNALS_DO_NOT_USE|__reactRouterContext)|react\.dev\/errors\//.test(text)
      || /(?:^|\/)legacy-runtime(?:-[\w-]+)?\.m?js$/.test(name)
      || exported.has('mountLegacy') && exported.has('prepareLegacyRuntime'),
  };
}

function scanCSS(name, text, add, base) {
  // Vite flattens @import today. Support literal local imports; don't report unknown syntax as zero.
  const css = text.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const item of css.matchAll(/@import\b([^;]*)/gi)) {
    const path = /^\s*(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^'"()\s]+)\s*\))/.exec(item[1]);
    assert(path, name + ': unsupported CSS import');
    add(path[1] || path[2] || path[3], false);
  }
  for (const item of css.matchAll(/\burl\(\s*['"]?([^'")\s]+)/gi)) {
    if (/^\/(?:app|admin)\//.test(item[1])) {
      assert(posix.normalize(item[1]).startsWith(base), name + ': CSS asset escapes application base');
    }
  }
}

function reachable(files, entries, include) {
  const seen = new Set(entries);
  for (const name of seen) {
    const file = files.get(name);
    assert(file, 'missing referenced asset ' + name);
    for (const path of file.static) seen.add(path);
    for (const path of file.dynamic) if (include(path)) seen.add(path);
  }
  return seen;
}

function totals(files) {
  const sum = rows => Object.fromEntries(formats.map(key => [key, rows.reduce((n, f) => n + f.bytes[key], 0)]));
  return { js: sum(files.filter(f => f.type === 'js')), css: sum(files.filter(f => f.type === 'css')), combined: sum(files) };
}

/** Inputs are bytes of the emitted index and every JS/CSS file, never executable modules. */
export function inspectBundle({ html, assets, base }) {
  const entries = roots(html.toString('utf8'), base);
  const files = new Map();
  for (const [name, bytes] of assets) {
    assert(bytes.length && codeFile.test(name), 'empty or unknown asset ' + name);
    const type = name.endsWith('.css') ? 'css' : 'js';
    const edges = { static: new Set(), dynamic: new Set() };
    const add = (source, dynamic) => edges[dynamic ? 'dynamic' : 'static'].add(asset(base, name, source));
    const analysis = (type === 'js' ? scanJS : scanCSS)(name, bytes.toString('utf8'), add, base);
    files.set(name, {
      name, type, sha256: digest(bytes), bytes: size(bytes), static: [...edges.static], dynamic: [...edges.dynamic], ...analysis,
    });
  }
  const initial = reachable(files, entries, () => false);
  const all = reachable(files, entries, () => true);
  const rows = [...files.values()];
  const issues = [];
  const orphaned = rows.filter(f => !all.has(f.name));
  if (orphaned.length) issues.push('unclassified JS/CSS: ' + orphaned.map(f => f.name).join(', '));
  const first = rows.filter(f => initial.has(f.name));
  const lazy = rows.filter(f => all.has(f.name) && !initial.has(f.name));
  const unresolvedDynamic = rows.reduce((n, f) => n + (f.unresolvedDynamic || 0), 0);
  if (unresolvedDynamic) issues.push('unsupported non-literal dynamic import');
  if (!first.some(f => f.native)) issues.push('missing initial Zeus Native runtime');
  if (!first.some(f => f.button)) issues.push('missing initial Zeus UI registration');
  for (const file of rows) if (file.forbidden) issues.push('forbidden renderer or bridge: ' + file.name);
  return {
    html: { sha256: digest(html), bytes: size(html) }, entries, files: rows, unresolvedDynamic, issues,
    initial: totals(first), dynamic: totals(lazy), unclassified: totals(orphaned), total: totals(rows),
  };
}

function localFile(root, path) {
  const file = join(root, path);
  assert(lstatSync(file, { throwIfNoEntry: false })?.isFile(), 'missing or non-regular file ' + path);
  const bytes = readFileSync(file);
  assert(bytes.length, 'empty file ' + path);
  return bytes;
}

function readDist(root, relative) {
  let dir = root;
  for (const part of relative.split('/')) {
    dir = join(dir, part);
    assert(lstatSync(dir, { throwIfNoEntry: false })?.isDirectory(), 'missing or linked directory ' + relative);
  }
  const assets = new Map();
  function visit(prefix) {
    const entries = readdirSync(join(dir, prefix), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const name = prefix + entry.name;
      assert(!entry.isSymbolicLink(), 'linked asset in ' + relative);
      if (entry.isDirectory()) visit(name + '/');
      else if (codeFile.test(name)) assets.set(name, localFile(dir, name));
      else assert(name === 'index.html' || name === '.vite/manifest.json', 'unexpected bundle asset ' + name);
    }
  }
  visit('');
  return { assets, html: localFile(dir, 'index.html') };
}

export function lockedToolchain(lock, app) {
  // Reject actual package records, not optional peer declarations in upstream metadata.
  const retired = /^(?:react(?:-[\w-]+)?|@types\/react(?:-dom)?|@vitejs\/plugin-react(?:-swc)?|@xyflow\/react|@radix-ui\/react-[\w-]+|@zeus-js\/output-(?:react|vue)-wrapper)$/;
  for (const [, name] of lock.matchAll(/^  ['"]?((?:@[\w.-]+\/)?[\w.-]+)@/gm)) {
    assert(!retired.test(name), 'forbidden renderer in lockfile');
  }
  // Read only this importer. Nested peer versions are not direct versions.
  const importer = lock.split('\n  ' + app + ':\n')[1]?.split(/\n  \S/)[0];
  assert(importer, 'missing lock importer ' + app);
  const versions = {};
  for (const match of importer.matchAll(/^      '?([\w@./-]+)'?:\n        specifier: [^\n]+\n        version: ([\w.-]+)/gm)) {
    if (/^(?:vite|typescript|@zeus-(?:js|web)\/.*)$/.test(match[1])) versions[match[1]] = match[2];
  }
  for (const name of ['vite', 'typescript', '@zeus-js/zeus', '@zeus-js/vite-plugin', '@zeus-js/router', '@zeus-web/button']) {
    assert(versions[name], 'missing locked ' + name + ' version ' + app);
  }
  return versions;
}

export function auditBundles(root, target = 'runtime') {
  assert(['platform', 'runtime'].includes(target), 'unsupported product target');
  const lock = localFile(root, 'pnpm-lock.yaml');
  const report = {
    format: 'opsweave-zeus-bundle-v1', target, node: process.version, lockSha256: digest(lock), gzipLevel: 6, brotliQuality: 6,
    browserBudget: 'NOT_RUN', apps: {}, issues: [],
  };
  for (const [name, base] of Object.entries(apps)) {
    if (target === 'platform' && name === 'ops-web') continue;
    const app = 'apps/' + name;
    try {
      const locked = lockedToolchain(lock.toString('utf8'), app);
      const result = inspectBundle({ ...readDist(root, app + '/dist'), base });
      report.apps[name] = { locked, ...result };
      report.issues.push(...result.issues.map(message => app + ': ' + message));
    } catch (error) {
      report.issues.push(app + ': ' + (error instanceof assert.AssertionError ? error.message : 'cannot read or parse bundle'));
    }
  }
  return report;
}

function printReport(report) {
  console.log('Node ' + report.node + ' | lock SHA-256 ' + report.lockSha256);
  console.log('Bytes per file, summed: raw / gzip-6 / brotli-6. Dynamic = reachable only after import().');
  const triples = row => formats.map(key => row[key]).join('/');
  for (const [app, result] of Object.entries(report.apps)) {
    console.log(app, result.files.length + ' files, Vite ' + result.locked.vite +
      ', unresolved dynamic imports ' + result.unresolvedDynamic);
    for (const scope of ['initial', 'dynamic', 'total']) {
      const row = result[scope];
      console.log('  ' + scope + ' JS ' + triples(row.js) + ' CSS ' + triples(row.css));
    }
  }
  console.log('V8 browser transfer budget: NOT_RUN. Static sizes are not route measurements.');
  for (const issue of report.issues) console.error(issue);
}

if (isEntryPoint(import.meta.url)) {
  try {
    const { values, tokens } = parseArgs({ tokens: true, options: {
      json: { type: 'boolean' }, root: { type: 'string' }, target: { type: 'string' },
    } });
    assert(tokens.length === Object.keys(values).length, 'duplicate option');
    const root = resolve(values.root ?? fileURLToPath(new URL('../../', import.meta.url)));
    const report = auditBundles(root, values.target);
    if (values.json) console.log(JSON.stringify(report, null, 2));
    else printReport(report);
    if (report.issues.length) process.exitCode = 1;
  } catch (error) {
    const issue = error instanceof assert.AssertionError ? error.message : 'Bundle audit failed; check arguments and local inputs.';
    if (process.argv.includes('--json')) console.log(JSON.stringify({ issues: [issue], browserBudget: 'NOT_RUN' }));
    else console.error(issue);
    process.exitCode = 1;
  }
}
