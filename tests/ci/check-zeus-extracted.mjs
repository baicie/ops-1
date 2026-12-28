// Compare an already-extracted /app with an independently pinned zeus-bundle
// JSON report. No archive handling, Docker access or execution of bundle code.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isEntryPoint } from './lib/is-entry-point.mjs';

const MiB = 1024 * 1024;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const asset = /^assets\/[\w-][\w.-]{0,99}-[\w-]{8,32}\.(?:js|css)$/;
const mounts = { web: 'platform-console', 'ops-web': 'ops-web' };
const defaultLock = fileURLToPath(new URL('../../pnpm-lock.yaml', import.meta.url));

class Refusal extends Error {}
function check(ok, code) {
  if (!ok) throw new Refusal(code);
}

// Reject special files before opening. Cap reads even if a file grows.
function read(path, limit, singleLink = false) {
  const before = lstatSync(path);
  check(before.isFile() && (!singleLink || before.nlink === 1), 'FILE_TYPE');
  check(before.size > 0 && before.size <= limit, 'FILE_SIZE');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.dev === before.dev && stat.ino === before.ino && stat.size === before.size, 'FILE_CHANGED');
    const bytes = Buffer.alloc(stat.size + 1);
    let n = 0;
    while (n < bytes.length) {
      const amount = readSync(fd, bytes, n, bytes.length - n, null);
      if (!amount) break;
      n += amount;
    }
    check(n === stat.size, 'FILE_CHANGED');
    return bytes.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

function expectedFiles(report, target) {
  const clean = row => Array.isArray(row?.issues) && row.issues.length === 0;
  check(clean(report), 'REPORT_ISSUES');
  // The console stage is shared. A full build can supply that subset, but
  // a console-only report cannot establish which Ops files belong in runtime.
  check(report.format === 'opsweave-zeus-bundle-v1' &&
    (report.target === 'runtime' || (report.target === 'platform' && target === 'platform')), 'REPORT_TARGET');
  const required = Object.entries(mounts).filter(([mount]) => report.target === 'runtime' || mount === 'web');
  check(Object.keys(report.apps ?? {}).length === required.length, 'REPORT_APPS');
  const expected = {};
  const entries = new Set();
  let count = 0, total = 0;
  for (const [mount, app] of required) {
    const row = report.apps[app];
    check(clean(row) && Array.isArray(row.files) && row.files.length < 256, 'REPORT_BUILD');
    const files = new Map();
    function add(path, item) {
      const size = item?.bytes?.raw;
      check(!files.has(path) && fingerprint(item?.sha256), 'REPORT_ENTRY');
      check(Number.isSafeInteger(size) && size > 0 && size <= 16 * MiB, 'REPORT_SIZE');
      total += size;
      check(++count <= 256 && total <= 64 * MiB, 'REPORT_LIMIT');
      files.set(path, { size, sha256: item.sha256 });
    }
    add('index.html', row.html);
    check(!entries.has(row.html.sha256), 'INDISTINGUISHABLE_BUILDS');
    entries.add(row.html.sha256);
    for (const file of row.files) {
      check(typeof file?.name === 'string' && asset.test(file.name), 'REPORT_PATH');
      add(file.name, file);
    }
    check(Array.isArray(row.entries) && row.entries.every(path => files.has(path) && asset.test(path))
      && row.entries.some(path => path.endsWith('.js')) && row.entries.some(path => path.endsWith('.css')),
      'REPORT_ENTRY');
    const scripts = row.files.filter(file => file.name.endsWith('.js'));
    check(row.unresolvedDynamic === 0 && scripts.every(file => file.forbidden === false) &&
      scripts.some(file => file.native === true) && scripts.some(file => file.button === true), 'REPORT_RENDERER');
    expected[mount] = files;
  }
  return expected;
}

function directory(path) {
  check(lstatSync(path).isDirectory(), 'DIRECTORY_TYPE');
}

function verifyMount(root, expected) {
  const pending = new Map(expected);
  let bytes = 0;
  function visit(dir, prefix) {
    directory(dir);
    const handle = opendirSync(dir);
    try {
      // Enumerate actual names, including hidden files. No path in the JSON
      // report is ever passed to the filesystem.
      for (let entry; (entry = handle.readSync()); ) {
        const path = join(dir, entry.name);
        if (!prefix && entry.name === 'assets') {
          visit(path, 'assets/');
          continue;
        }
        const key = prefix + entry.name;
        const file = pending.get(key);
        check(file, 'UNEXPECTED_FILE');
        const actual = read(path, file.size, true);
        check(actual.length === file.size && sha(actual) === file.sha256, 'CONTENT_MISMATCH');
        pending.delete(key);
        bytes += actual.length;
      }
    } finally {
      handle.closeSync();
    }
  }
  visit(root, '');
  check(!pending.size, 'MISSING_FILE');
  return { htmlSha256: expected.get('index.html').sha256, files: expected.size, bytes };
}

export function verifyExtracted({ report, reportSha256, lock = defaultLock, appDir, target, ...extra }) {
  check(['platform', 'runtime'].includes(target) && !Object.keys(extra).length
    && report && appDir && lock && fingerprint(reportSha256), 'ARGUMENTS');
  const bytes = read(report, 4 * MiB);
  check(sha(bytes) === reportSha256, 'REPORT_PIN');
  const data = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
  const lockSha256 = sha(read(lock, 4 * MiB));
  check(data?.lockSha256 === lockSha256, 'LOCK_MISMATCH');
  const expected = expectedFiles(data, target);
  const root = resolve(appDir);
  directory(root);
  const apps = {};
  for (const [mount, app] of Object.entries(mounts)) {
    const dir = join(root, mount);
    if (target === 'platform' && mount === 'ops-web') {
      check(!lstatSync(dir, { throwIfNoEntry: false }), 'PLATFORM_CONTAINS_OPS');
    } else {
      apps[app] = verifyMount(dir, expected[mount]);
    }
  }
  return { scope: 'extracted-ui-only', target, reportSha256, lockSha256, apps };
}

if (isEntryPoint(import.meta.url)) {
  try {
    const names = ['report', 'report-sha256', 'lock', 'app-dir', 'target'];
    const options = Object.fromEntries(names.map(name => [name, { type: 'string' }]));
    const { values, tokens } = parseArgs({ options, tokens: true });
    check(tokens.length === Object.keys(values).length, 'ARGUMENTS');
    console.log(JSON.stringify(verifyExtracted({
      target: values.target, report: values.report, lock: values.lock,
      reportSha256: values['report-sha256'], appDir: values['app-dir'],
    })));
  } catch (error) {
    // Do not copy local paths, report contents or unknown arguments into CI logs.
    console.error(JSON.stringify({ error: error instanceof Refusal ? error.message : 'INVALID_INPUT' }));
    process.exitCode = 1;
  }
}
