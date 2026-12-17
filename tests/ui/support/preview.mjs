import { isEntryPoint } from '../../ci/lib/is-entry-point.mjs';

export function isLoopback(url) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

// Avoid native URL errors here. They can include the entire rejected secret.
export function previewOrigin(name, value = process.env[name]) {
  const invalid = () => new Error(`${name} requires an HTTPS origin (HTTP allowed on loopback)`);
  if (!/^https?:\/\/[^\s/?#@\\]+\/?$/i.test(value ?? '')) throw invalid();
  let url;
  try { url = new URL(value); } catch { throw invalid(); }
  if (url.protocol !== 'https:' && !isLoopback(url)) throw invalid();
  return url.origin;
}

function credentials(env, prefix) {
  const get = key => {
    const value = env[key];
    if (!value?.trim()) throw new Error(`${key} is required for preview login`);
    return value;
  };
  return { email: get(prefix + '_EMAIL'), password: get(prefix + '_PASSWORD') };
}

export function checkPreview(env = process.env, prefix = 'OPSWEAVE_ADMIN') {
  const origin = previewOrigin('OPSWEAVE_URL', env.OPSWEAVE_URL ?? '');
  credentials(env, prefix);
  return origin;
}

export async function reviewLogin(page, origin, env = process.env, prefix = 'OPSWEAVE_ADMIN') {
  const { email, password } = credentials(env, prefix);
  await page.goto(origin + '/login', { waitUntil: 'domcontentloaded' });
  if (new URL(page.url()).origin !== origin) throw new Error('Unexpected preview login origin');
  await page.fill('input[type=email]', email);
  await page.fill('input[type=password]', password);
  await page.click('[data-testid=login-submit]');
  await page.waitForURL(url => url.origin === origin && !/\/login$/.test(url.pathname), { timeout: 30000 });
}

if (isEntryPoint(import.meta.url)) {
  try {
    checkPreview();
    console.log('Preview origin and account configured');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
