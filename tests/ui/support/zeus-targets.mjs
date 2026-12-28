import { isLoopback, previewOrigin } from './preview.mjs';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export function approvedOrigin(name, value, env = process.env) {
  const origin = previewOrigin(name, value ?? '');
  if (isLoopback(new URL(origin))) return origin;
  const entries = (env.OPSWEAVE_AUTHORIZED_ORIGINS ?? '').split(',')
    .map(item => item.trim()).filter(Boolean)
    .map(item => previewOrigin('OPSWEAVE_AUTHORIZED_ORIGINS', item));
  if (!entries.includes(origin)) throw new Error(name + ' was not explicitly authorised');
  return origin;
}

export function liveTargets(env = process.env) {
  const main = approvedOrigin('OPSWEAVE_URL', env.OPSWEAVE_URL, env);
  if (env.OPSWEAVE_BENCH_A_URL === undefined && env.OPSWEAVE_BENCH_B_URL === undefined) {
    return { main };
  }
  const a = approvedOrigin('OPSWEAVE_BENCH_A_URL', env.OPSWEAVE_BENCH_A_URL ?? main, env);
  const b = approvedOrigin('OPSWEAVE_BENCH_B_URL', env.OPSWEAVE_BENCH_B_URL, env);
  if (a === b) throw new Error('The two benchmark builds require distinct origins');
  return { main, a, b };
}

// Resolve symlinked parents before Playwright can clean its output directory.
export function externalDirectory(root, value) {
  try {
    const path = resolve(value);
    if (!isAbsolute(value) || !lstatSync(path).isDirectory()) throw Error();
    const out = realpathSync(path);
    const repo = realpathSync(root);
    const inside = (parent, child) => {
      const rel = relative(parent, child);
      return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
    };
    if (!inside(repo, out) && !inside(out, repo)) return out;
  } catch { /* Do not expose private paths. */ }
  throw new Error('Use an existing absolute temporary directory outside the repository');
}
