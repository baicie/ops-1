#!/usr/bin/env node
/**
 * Status-vocabulary gate.
 *
 * The v5 review found one enum spelled six ways on one screen - Ready, STAGED, Staged,
 * INSTALLED, and a toast to match - because each surface decided for itself whether to print
 * the localized label or the wire code. Prose cannot enforce that; a build step can.
 *
 * What is scanned is the *copy surface* and nothing else:
 *   - the two i18n catalogs (every message the reader can be shown),
 *   - JSX text nodes (inline copy that escaped the catalogs).
 * Comments, identifiers, filter keys, test fixtures and SVG path data are not copy and are
 * not scanned: a gate that cries wolf on `// the kernel can answer READY` gets switched off.
 *
 * Four rules:
 *   1. protocol-code-in-copy - a message may not BE a wire code, and Chinese copy may not
 *      embed one. The code belongs in data-status and in tooltips.
 *   2. uppercase-in-copy - no all-caps message unless it is a real acronym. Design tags are
 *      uppercased by CSS (.tag), so the catalog carries prose.
 *   3. raw-status-field - no JSX child may interpolate a raw state/status field. That
 *      expression is how INSTALLED reached a key/value grid beside a chip saying 'Installed'.
 *   4. blacklisted-copy - internals that must never be shown to a user.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// G14.2: the surface split into two applications plus two packages. Scanning one
// of them would let a raw wire code reach the UI in the others.
const SRC_ROOTS = [
  'apps/platform-console/src',
  'apps/ops-web/src',
  'apps/ops-web/zeus/src',
  'apps/platform-console/zeus/src',
  'packages/ui/src',
  'packages/platform-client/src',
].map((dir) => path.join(ROOT, dir));
// Fail closed: `.filter(existsSync)` used to drop a renamed or moved root and
// report a clean scan of everything that remained. A missing root is a broken
// gate, never an exemption.
const MISSING_ROOTS = SRC_ROOTS.filter((dir) => !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory());
if (MISSING_ROOTS.length > 0) {
  console.error('status-vocabulary: these source roots are missing, so they were NOT scanned:');
  for (const dir of MISSING_ROOTS) console.error('  ' + path.relative(ROOT, dir));
  console.error('A new workspace package must be added to SRC_ROOTS; a removed one removed from it.');
  process.exit(1);
}

/** Real acronyms. Anything else in caps is a wire code or a design tag wearing prose. */
const ACRONYMS = new Set(['CPU','GPU','MB','GB','MIB','GIB','API','URL','URI','JSON','YAML','HTTP','HTTPS','UTC','ISO','ID','IP','DNS','TLS','SSE','OCI','RBAC','UI','UX','OK','PDF','CSV','SHA256','CLI','SDK','ZIP','CSRF','SSO']);

const BLACKLIST = [
  { text: 'local-development', why: 'internal environment name' },
  { text: 'Invalid email or password', why: 'server sentence; must be a localized error code' },
  { text: 'plugin not found', why: 'server sentence; must be a localized error code' },
  { text: 'connected', why: 'raw socket token; the catalog has a state word', exact: true, lowercaseOnly: true },
];

/**
 * Files whose whole job is to render protocol vocabulary.
 *
 * Paths are package-relative now that the surface is two applications and two
 * packages (G14.2). The list is matched against the path under whichever source
 * root the file was found in, so it stays readable and cannot silently match a
 * different file after a move.
 */
const ALLOWED_FILES = new Set([
  'status-tone.ts',
  'status-indicator.ts',
  'installation-state.ts',
  'installation-state.test.ts',
]);

/** Resolve a package-relative path against the roots, first hit wins. */
function resolveSource(relPath) {
  for (const root of SRC_ROOTS) {
    const candidate = path.join(root, relPath);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const violations = [];

function fail(message) {
  violations.push({ where: 'status-vocabulary', rule: 'missing-source', detail: message });
}

function readCodes() {
  const statusMap = resolveSource('status-tone.ts');
  if (!statusMap) fail('status-tone.ts is missing from every source root');
  const text = fs.readFileSync(statusMap, 'utf8');
  const start = text.indexOf('export const STATUS_MAP');
  const end = text.indexOf('/** Lookup that never throws');
  const block = text.slice(start, end === -1 ? undefined : end);
  const codes = new Set();
  for (const m of block.matchAll(/^\s{2}([A-Z][A-Z0-9_]*)\s*:/gm)) codes.add(m[1]);
  codes.add('NO_DATA');
  return codes;
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const CODES = readCodes();
const rel = (file) => {
  for (const root of SRC_ROOTS) {
    if (file.startsWith(root + path.sep)) {
      return path.relative(root, file).split(path.sep).join('/');
    }
  }
  return path.basename(file);
};
const isAllowed = (relPath) => ALLOWED_FILES.has(relPath) || /\.test\.(ts|tsx)$/.test(relPath);

function flag(where, rule, detail) { violations.push({ where, rule, detail }); }

function checkCopy(where, text) {
  const trimmed = text.trim();
  if (!trimmed) return;
  const hasCjk = /[\u3400-\u9fff]/.test(trimmed);
  if (hasCjk) {
    for (const token of trimmed.match(/[A-Z][A-Z0-9_]{2,}/g) || []) {
      if (ACRONYMS.has(token) || !CODES.has(token)) continue;
      flag(where, 'protocol-code-in-copy', '"' + token + '" is an English wire code inside localized copy; use the state word.');
    }
  } else {
    const bare = trimmed.replace(/[^A-Za-z0-9_]/g, '');
    const allCaps = bare.length > 0 && /[A-Z]/.test(bare) && bare === bare.toUpperCase();
    if (allCaps && !ACRONYMS.has(bare)) {
      const isCode = CODES.has(bare);
      flag(where, isCode ? 'protocol-code-in-copy' : 'uppercase-in-copy', isCode
        ? '"' + bare + '" is a wire code rendered as copy; use <Status> so it is localized.'
        : '"' + bare + '" is all-caps copy; write prose and let CSS uppercase .tag.');
    }
  }
  for (const entry of BLACKLIST) {
    const escaped = entry.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = entry.exact
      ? new RegExp('^' + escaped + '$', entry.lowercaseOnly ? '' : 'i')
      : new RegExp(escaped);
    if (pattern.test(trimmed)) flag(where, 'blacklisted-copy', '"' + entry.text + '" (' + entry.why + ')');
  }
}

for (const locale of ['en', 'zh-CN']) {
  const file = 'i18n/catalogs/' + locale + '.json';
  const catalog = resolveSource(file);
  if (!catalog) fail('catalog ' + file + ' is missing from every source root');
  const json = JSON.parse(fs.readFileSync(catalog, 'utf8'));
  for (const [key, value] of Object.entries(json)) {
    if (typeof value === 'string') checkCopy(file + ' [' + key + ']', value);
  }
}

const perRoot = SRC_ROOTS.map((root) => ({
  root,
  files: walk(root).filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file)),
}));
// Zero scanned files under an existing root means the walk or the extension
// filter stopped matching - not that the package has no copy to check.
const emptyRoots = perRoot.filter(({ files }) => files.length === 0);
if (emptyRoots.length > 0) {
  console.error('status-vocabulary: these source roots expanded to zero TypeScript files:');
  for (const { root } of emptyRoots) console.error('  ' + path.relative(ROOT, root));
  process.exit(1);
}
for (const { root, files } of perRoot) for (const file of files) {
  const relPath = rel(file);
  if (isAllowed(relPath)) continue;
  // <code>, <pre> and <kbd> hold identifiers, not copy: an error code or a key cap is
  // protocol detail and is allowed to stay verbatim. HTML entities (`&#8984;K`) are a
  // glyph, not a token. Both are blanked to spaces so line numbers stay true.
  const raw = fs
    .readFileSync(file, 'utf8')
    .replace(/<(code|pre|kbd)\b[^>]*>[\s\S]*?<\/\1>/g, (match) => match.replace(/[^\n]/g, ' '))
    .replace(/&#\d+;|&#x[0-9a-fA-F]+;|&[a-zA-Z]+;/g, ' ');
  const rows = raw.split('\n');
  let inBlockComment = false;
  for (let i = 0; i < rows.length; i += 1) {
    let line = rows[i];
    const where = relPath + ':' + (i + 1);
    if (inBlockComment) {
      const end = line.indexOf('*/');
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlockComment = false;
    }
    line = line.replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '').replace(/\/\/.*$/, '');
    const blockStart = line.indexOf('/*');
    if (blockStart !== -1 && line.indexOf('*/', blockStart) === -1) {
      line = line.slice(0, blockStart);
      inBlockComment = true;
    }
    // Rule 3: a raw state/status field printed as a JSX child.
    // The lookbehind is the whole point: `status={job.status}` passes a prop, while
    // `{data.state}` renders text. Only the second one is the defect.
    if (/(?<![=\w])\{\s*[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*\.(?:state|status)\s*\}/.test(line)) {
      flag(where, 'raw-status-field', 'a state/status field is interpolated as text; use <Status> or deriveInstallationState().');
    }
    // Rules 1, 2 and 4 on inline JSX text.
    for (const m of line.matchAll(/>([^<>{}]+)</g)) checkCopy(where, m[1]);
  }
}

if (violations.length) {
  console.error('status-vocabulary: ' + violations.length + ' violation(s)');
  console.error('');
  for (const v of violations) console.error('  ' + v.rule + '  ' + v.where + '\n      ' + v.detail);
  console.error('');
  console.error('One vocabulary, one renderer: packages/platform-client/src/installation-state.ts and packages/ui/src/status-tone.ts.');
  process.exit(1);
}

const scanned = perRoot.reduce((count, entry) => count + entry.files.length, 0);
console.log(
  'status-vocabulary: clean (' + CODES.size + ' protocol codes; catalogs + ' + scanned +
  ' TypeScript files scanned: ' + perRoot.map(({ root, files }) => path.relative(ROOT, root) + '=' + files.length).join(', ') + ')',
);
