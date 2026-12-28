#!/usr/bin/env node
// CI compares source declarations, not browser behavior. A filled routing table
// cannot promote an application without separate implementation, test and review records.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = fileURLToPath(import.meta.url);
const root = resolve(dirname(here), '../..');
const inventory = 'docs/design/ops-web-zeus/migration-inventory.json';
const read = path => readFileSync(join(root, path), 'utf8');
const exists = path => existsSync(join(root, path));
const stages = ['implemented', 'tested', 'accepted'];

function parse(text, name) {
  const kind = name.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.TSX;
  const tree = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, kind);
  assert(!tree.parseDiagnostics.length, name + ': cannot parse source');
  return tree;
}

function find(tree, predicate) {
  const result = [];
  function visit(node) {
    if (predicate(node)) result.push(node);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return result;
}

function unique(items, name) {
  assert(items.length, name + ': empty scan');
  const seen = new Set();
  for (const item of items) {
    assert(item && !seen.has(item), name + ': missing or duplicate ' + item);
    seen.add(item);
  }
  return seen;
}

function table(tree, variable) {
  const definitions = find(tree, n => ts.isVariableDeclaration(n) && n.name.getText() === variable);
  assert(definitions.length === 1 && ts.isArrayLiteralExpression(definitions[0].initializer), variable + ': expected one literal table');
  return definitions[0].initializer;
}

function props(node) {
  const fields = new Map();
  for (const attr of node) {
    assert(ts.isPropertyAssignment(attr), 'dynamic or spread route field');
    assert(attr.name.text && !fields.has(attr.name.text), 'duplicate or computed route field');
    fields.set(attr.name.text, attr.initializer);
  }
  return fields;
}

function absolute(base, path) {
  if (!path) return base;
  if (path.startsWith('/')) return path;
  return (base && base !== '/' ? base + '/' : '') + path;
}

function expand(path) {
  return path.endsWith('?') ? [path.slice(0, path.lastIndexOf('/')), path.slice(0, -1)] : [path];
}

const shape = path => path.replace(/:\w+/g, ':id');

// A transparent guard is not a page. An index is the page at its parent's
// path. In particular /, /admin, /admin/* and the outer * are four leaves.
export function routes(text, basename = '') {
  const tree = parse(text, 'router.tsx');
  const leaves = [];
  function walk(nodes, parent) {
    for (const node of nodes) {
      assert(ts.isObjectLiteralExpression(node), 'unsupported Zeus route');
      const fields = props(node.properties);
      const nested = fields.get('children');
      if (nested) assert(ts.isArrayLiteralExpression(nested), 'dynamic child routes');
      const children = nested?.elements;
      const index = fields.has('index');
      const path = fields.get('path');
      const element = fields.get('element');
      if (fields.has('path')) assert(path && ts.isStringLiteral(path) && path.text, 'dynamic or empty route path');
      if (index) assert(!path && !children && fields.get('index')?.kind === ts.SyntaxKind.TrueKeyword, 'invalid index');
      const full = absolute(parent, path?.text);
      if (children) {
        assert(children.length, 'empty route subtree');
        walk(children, full);
      } else {
        assert(full && (index || path) && element, 'missing page or path');
        const view = element.getText();
        assert(view && /^[A-Za-z_]\w*$/.test(view) && view !== 'null', 'unsupported page element at ' + full);
        leaves.push({ path: full, view });
      }
    }
  }
  walk(table(tree, 'routes').elements, basename);
  if (basename === '/app' && find(tree, n => ts.isVariableDeclaration(n) && n.name.getText() === 'outerRoutes').length) {
    const used = find(tree, n => ts.isCallExpression(n) && n.expression.getText() === 'createRouter'
      && ts.isObjectLiteralExpression(n.arguments[0]) && n.arguments[0].properties.length === 1
      && props(n.arguments[0].properties).get('routes')?.getText() === 'outerRoutes');
    assert.equal(used.length, 1, 'outer workspace route table is not mounted');
    walk(table(tree, 'outerRoutes').elements, '');
  }
  unique(leaves.flatMap(row => expand(row.path).map(shape)), 'Zeus routes');
  return leaves;
}

// The existing redirects only concatenate fixed segments, encoded IDs and
// the checked extension tail. Never execute imported TS during a scan.
function destination(expr) {
  if (ts.isBlock(expr)) {
    const returns = expr.statements.filter(ts.isReturnStatement);
    assert.equal(returns.length, 1, 'ambiguous legacy target');
    return destination(returns[0].expression);
  }
  if (ts.isStringLiteral(expr)) return expr.text;
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return destination(expr.left) + destination(expr.right);
  }
  if (expr.getText() === 'id(m[1])') return ':id';
  if (expr.getText() === 'rest') return '/*';
  throw new Error('unsupported legacy target');
}

// Compare the ordered redirect patterns and query allowlists. A broad ID
// matcher before /plugins/install would otherwise hide a route regression.
export function checkLegacy(text, expected) {
  const rules = table(parse(text, 'access.ts'), 'LEGACY_ROUTES').elements;
  const observed = rules.map(rule => {
    const fields = props(rule.properties);
    const pattern = fields.get('pattern');
    const allow = fields.get('allow');
    assert(ts.isRegularExpressionLiteral(pattern) && ts.isArrayLiteralExpression(allow), 'dynamic legacy rule');
    return [pattern.getText(), allow.elements.map(item => item.text), destination(fields.get('to').body)];
  });
  unique(observed.map(([pattern]) => pattern), 'legacy');
  assert.deepEqual(observed, expected.map(({ path, query }) => [
    '/^' + path.replaceAll('/', '\\/').replace(/:\w+/g, '([^/]+)').replace('\\/*', '(\\/.*)?') + '$/', query, '/admin' + shape(path),
  ]), 'legacy rules differ from the inventory');
}

function pluginRoutes(expected) {
  const directories = readdirSync(join(root, 'plugins')).filter(d => exists('plugins/' + d + '/web'));
  assert.deepEqual(directories.sort(), expected.map(p => p.directory).sort(), 'plugin web inventory drift');
  unique(expected.map(p => p.id), 'plugin id');
  const declared = [];
  for (const entry of expected) {
    const dir = 'plugins/' + entry.directory;
    const manifest = JSON.parse(read(dir + '/manifest.template.json'));
    const pages = manifest.frontend.contributions.filter(c => c.kind.startsWith('route.page.'));
    assert.equal(manifest.id, entry.id);
    assert.deepEqual(pages, [{ kind: 'route.page.v1', id: entry.page, path: entry.path }]);
    assert.equal(manifest.frontend.remoteEntry, 'frontend/remoteEntry.zeus-v1.js');
    const file = dir + '/web/src/remoteEntry.tsx';
    assert(exists(file), 'missing owned plugin entry ' + file);
    const tree = parse(read(file), file);
    const registration = find(tree, n => ts.isFunctionDeclaration(n) && n.name?.text === 'register');
    assert(registration.length === 1 && find(registration[0], n =>
      ts.isPropertyAssignment(n) && n.name.text === entry.page).length === 1, 'missing page registration ' + file);
    assert(find(tree, n => ts.isElementAccessExpression(n) && n.argumentExpression.text === entry.id
      && n.expression.name?.text === '__OPSWEAVE_REMOTES__').length, 'missing remote ' + file);
    declared.push(entry.path);
  }
  return declared;
}

export function compare(area, expected, actual) {
  const paths = unique(expected.map(r => r.path), area + ' inventory');
  const views = new Map();
  for (const { path, view } of actual) {
    for (const key of expand(path)) {
      assert(!views.has(key), area + ': duplicate route ' + key);
      views.set(key, view);
    }
  }
  const allowed = new Set([...paths].flatMap(expand));
  for (const path of views.keys()) assert(allowed.has(path), area + ': untracked route ' + path);
  return expected.filter(({ path, view }) => expand(path).every(key => {
    if (!views.has(key)) return false;
    assert.equal(views.get(key), view, area + ': page differs at ' + key);
    return true;
  })).map(r => r.path);
}

export function summarize(data, declarations, validEvidence) {
  const seen = new Set();
  const report = {};
  for (const [area, declared] of Object.entries(declarations)) {
    const required = unique(data[area].map(r => r.path), area);
    const remaining = [...required].filter(path => !declared.includes(path));
    report[area] = { total: required.size, declared, remaining, implemented: [], tested: [], accepted: [] };
  }
  for (const item of data.evidence) {
    const { area, path } = item;
    const key = area + ':' + path;
    assert(!seen.has(key) && report[area]?.declared.includes(path), 'duplicate or undeclared evidence ' + key);
    seen.add(key);
    for (const [i, stage] of stages.entries()) {
      if (!Object.hasOwn(item, stage)) continue;
      assert((!i || item[stages[i - 1]]) && validEvidence(item[stage]), 'invalid ' + stage + ' evidence ' + key);
      report[area][stage].push(path);
    }
  }
  return report;
}

export function inspect() {
  const data = JSON.parse(read(inventory));
  // A simultaneous deletion in both the router and the inventory must not
  // shrink the scope silently. Retiring a baseline requires explicit review.
  for (const [area, minimum] of Object.entries({ ops: 17, console: 26, legacy: 19, plugins: 3, requiredOpsDeclarations: 17, requiredConsoleDeclarations: 26 })) {
    assert(data[area].length >= minimum, area + ': inventory below baseline');
  }
  const declarations = {};
  let redirects = false;
  for (const [area, app, base] of [['ops', 'ops-web', '/app'], ['console', 'platform-console', '']]) {
    const dir = 'apps/' + app;
    const file = dir + '/zeus/src/router.tsx';
    const source = read(file);
    const candidate = routes(source, base);
    declarations[area] = compare(area, data[area], candidate);
    if (area === 'console') {
      redirects = candidate.some(r => r.path === '*' && r.view === 'LegacyOrNotFound')
        && find(parse(source, file), n => ts.isCallExpression(n) && n.expression.getText() === 'legacyRedirect').length > 0;
    }
  }
  for (const path of unique(data.requiredOpsDeclarations, 'locked Ops candidate')) {
    assert(declarations.ops.includes(path), 'lost Ops declaration ' + path);
  }
  for (const path of unique(data.requiredConsoleDeclarations, 'locked console candidate')) {
    assert(declarations.console.includes(path), 'lost console declaration ' + path);
  }
  checkLegacy(read('packages/platform-client/src/core/access.ts'), data.legacy);
  for (const { path } of data.legacy) {
    assert(data.console.some(r => r.path === '/admin' + path), 'orphaned legacy route ' + path);
  }
  declarations.legacy = data.legacy.filter(r => redirects && declarations.console.includes('/admin' + r.path)).map(r => r.path);
  declarations.plugins = pluginRoutes(data.plugins);
  const validEvidence = path => typeof path === 'string' && /^(docs|tests|artifacts)\/[\w./-]+$/.test(path)
    && !path.includes('..') && exists(path) && statSync(join(root, path)).isFile();
  const report = summarize(data, declarations, validEvidence);
  report.console.platformRootDeclared = report.console.declared.includes('/');
  return report;
}

export function complete(report) {
  return Object.keys(report).length === 4 && Object.values(report).every(r =>
    r.total > 0 && !r.remaining.length && r.accepted.length === r.total);
}

if (process.argv[1] && resolve(process.argv[1]) === here) {
  try {
    const flags = process.argv.slice(2);
    assert(flags.every(flag => ['--require-complete', '--json'].includes(flag)), 'unknown flag');
    const report = inspect();
    if (flags.includes('--json')) console.log(JSON.stringify(report, null, 2));
    else {
      for (const [area, value] of Object.entries(report)) {
        console.log(area + ': ' + value.declared.length + '/' + value.total + ' declared, '
          + stages.map(s => value[s].length + ' ' + s).join(', '));
        if (value.declared.length) console.log('  declared: ' + value.declared.join(', '));
        if (value.remaining.length) console.log('  missing: ' + value.remaining.join(', '));
      }
      console.log('Platform root / declared: ' + report.console.platformRootDeclared);
      console.log(complete(report) ? 'All inventory evidence recorded' : 'Migration incomplete (inventory check only)');
    }
    if (flags.includes('--require-complete') && !complete(report)) process.exitCode = 1;
  } catch (error) {
    console.error('Zeus inventory error: ' + error.message);
    process.exitCode = 2;
  }
}
