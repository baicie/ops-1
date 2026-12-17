// The proposed snapshot is the Git index, including partially staged files.
// Never print matching content or shell errors that might contain the private list.
import { execFileSync } from 'node:child_process';
import { BlockList, isIPv4 } from 'node:net';
import { isUtf8 } from 'node:buffer';
import { isEntryPoint } from './lib/is-entry-point.mjs';

// These three diagnostic pages display paths from the running kernel. Update
// only after visual review of the replacement captures (docs/ui/visual-review.md).
const captures = new Map([
  ['artifacts/ui/settings_diagnostics.png', 'b3c270d6b1dde65a4f206dccffc4cf96b31ce6eb'],
  ['artifacts/ui/g08-admin-polish/state-diagnostics-stale-clock.png', '6247e1c430cce5ad2975e2fb84db77ed69b5729c'],
  ['artifacts/ui/g08-admin-polish/state-diagnostics-unknown.png', '26878b28cd433057496c3c9ab076f29b93f405e1'],
]);

const localOrExample = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16], ['192.0.2.0', 24],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['198.18.0.0', 15],
]) localOrExample.addSubnet(network, bits);

function externalEndpoint(line, path) {
  const addresses = /(?:\b(?:https?|wss?|ssh|postgres(?:ql)?):\/\/(?:[^\s/@]+@)?((?:\d{1,3}\.){3}\d{1,3})\b|\b((?:\d{1,3}\.){3}\d{1,3}):\d+\b)/gi;
  for (const match of line.matchAll(addresses)) {
    const ip = match[1] || match[2];
    if (!isIPv4(ip) || localOrExample.check(ip)) continue;
    // Public resolver literal used by the existing SSRF policy tests.
    if (path === 'plugins/zabbix-source/backend/zabbix.test.mjs' && ip === '8.8.8.8') continue;
    return true;
  }
  return false;
}

const home = /(?:\/Users\/|[a-zA-Z]:[\\/]Users[\\/]|\/home\/(?!runner\/|opsweave\/))[\w-][^\s/\\}]*[/\\]/;
const database = /\bpostgres(?:ql)?:\/\/(?!postgres[:@]|opsweave[:@]|u[:@]|nobody[:@])[\w.%+-]+(?::[^\s/@]*)?@/i;
const email = /[\w.+-]{1,64}@([a-z\d-]+(?:\.[a-z\d-]+)*\.[a-z]{2,24})\b/gi;
const exampleDomain = /(?:^|\.)(?:invalid|local|test|example|\d+\.png|example\.(?:com|net|org))$/i;
const fold = text => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

export function inspectText(text, terms = [], path = '') {
  const hits = [];
  const needles = terms.map(fold).filter(Boolean);
  for (const [i, line] of text.split('\n').entries()) {
    const hit = rule => hits.push({ line: i + 1, rule });
    if (home.test(line)) hit('HOME_PATH');
    if (database.test(line)) hit('DB_ACCOUNT');
    if (line.includes('@') && [...line.matchAll(email)].some(m => !exampleDomain.test(m[1]))) hit('EMAIL');
    if (line.includes(':') && externalEndpoint(line, path)) hit('PUBLIC_ENDPOINT');
    if (needles.length) {
      const value = fold(line);
      if (needles.some(term => value.includes(term))) hit('PRIVATE_TERM');
    }
  }
  return hits;
}

function git(args, input) {
  return execFileSync('git', args, { input, maxBuffer: 96 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
}

function blobs(batch) {
  const output = git(['cat-file', '--batch'], batch.map(e => e.oid + '\n').join(''));
  let offset = 0;
  return batch.map(({ oid }) => {
    const end = output.indexOf(10, offset);
    const [id, type, size] = output.toString('ascii', offset, end).split(' ');
    if (end < 0 || id !== oid || type !== 'blob' || !/^\d+$/.test(size)) throw new Error('READ_INDEX');
    const start = end + 1;
    offset = start + Number(size) + 1;
    if (output[offset - 1] !== 10) throw new Error('INCOMPLETE');
    return output.subarray(start, offset - 1);
  });
}

const png = Buffer.from('89504e470d0a1a0a', 'hex');
export function inspectIndex(entries, read, terms = []) {
  if (!entries.length) throw new Error('EMPTY_INDEX');
  const missing = new Set(captures.keys());
  const problems = [];
  let images = 0;
  for (let i = 0; i < entries.length; i += 64) {
    const batch = entries.slice(i, i + 64);
    const data = read(batch);
    if (batch.length !== data.length) throw new Error('INCOMPLETE');
    batch.forEach(({ path, oid }, index) => {
      const names = inspectText(path, terms);
      const label = names.length ? '[private path]' : JSON.stringify(path);
      const report = hit => problems.push({ path: label, ...hit });
      names.forEach(report);
      if (missing.delete(path) && captures.get(path) !== oid) report({ rule: 'CAPTURE_CHANGED' });
      const content = data[index];
      if (path.endsWith('.png') && content.subarray(0, png.length).equals(png)) {
        images++;
      } else if (content.includes(0) || !isUtf8(content) || path.endsWith('.png')) {
        report({ rule: 'BINARY_REVIEW' });
      } else {
        inspectText(content.toString('utf8'), terms, path).forEach(report);
      }
    });
  }
  for (const path of missing) problems.push({ path, rule: 'MISSING_CAPTURE' });
  return { files: entries.length, images, problems };
}

if (isEntryPoint(import.meta.url)) {
  try {
    const entries = git(['ls-files', '--stage', '-z']).toString().split('\0').filter(Boolean).map(row => {
      const match = /^100(?:644|755) ([a-f0-9]+) 0\t(.+)$/s.exec(row);
      if (!match) throw new Error('UNSUPPORTED_ENTRY');
      return { oid: match[1], path: match[2] };
    });
    const terms = (process.env.OPSWEAVE_PRIVATE_TERMS ?? '').split(/\r?\n/).filter(s => s.trim());
    const { files, images, problems } = inspectIndex(entries, blobs, terms);
    for (const { path, line, rule } of problems.slice(0, 30)) console.error(rule, path, line || '-');
    console.log(`Repository privacy: ${files} files, ${images} PNGs, ${captures.size} protected paths, ${terms.length} private terms, ${problems.length} findings`);
    if (problems.length) process.exitCode = 1;
  } catch {
    console.error('PRIVACY_SCAN_FAILED: cannot verify the complete index. Check for conflicts, unsupported entries or unreadable objects.');
    process.exitCode = 2;
  }
}
