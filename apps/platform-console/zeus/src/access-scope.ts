// Matches the existing Access forms. Never forward role edits via the account state action.
const users = '/api/v1/users';
const publishers = '/api/v1/publishers';
const accountPath = /^\/api\/v1\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const bytes = (value: string) => new TextEncoder().encode(value).length;

function publisher(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && bytes(value) >= 3 && bytes(value) <= 96
    && !/[/?#\\]/.test(value) && !/%[0-9a-f]{2}/i.test(value) && value !== '.' && value !== '..';
}

function fields(body: RequestInit['body'], names: string[]): Record<string, unknown> | null {
  if (typeof body !== 'string') return null;
  try {
    const value = JSON.parse(body);
    return value && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)) ? value : null;
  } catch { return null; }
}

export function accessScope(path: string, { method, body }: RequestInit, isSelf: (id: string) => boolean) {
  if (method === 'POST' && path === users) {
    const row = fields(body, ['email', 'password', 'displayName', 'role']);
    return row && typeof row.email === 'string' && row.email.includes('@') && bytes(row.email.trim()) >= 5
      && typeof row.displayName === 'string' && bytes(row.displayName.trim()) >= 2
      && typeof row.password === 'string' && bytes(row.password) >= 10
      && typeof row.role === 'string' && ['admin', 'operator', 'viewer'].includes(row.role)
      ? { key: users, keyed: true } : null;
  }
  if (method === 'PATCH' && path.startsWith(users + '/')) {
    const id = accountPath.exec(path)?.[1];
    return id && !isSelf(id) && typeof fields(body, ['disabled'])?.disabled === 'boolean'
      ? { key: users, keyed: false } : null;
  }
  if (method === 'POST' && path === publishers) {
    const row = fields(body, ['publisherId', 'publicKeyHex', 'note']);
    return row && publisher(row.publisherId) && typeof row.publicKeyHex === 'string'
      && /^[0-9a-f]{64}$/i.test(row.publicKeyHex.trim()) && typeof row.note === 'string'
      ? { key: publishers, keyed: true } : null;
  }
  if (method === 'DELETE' && path.startsWith(publishers + '/') && body == null) {
    const segment = path.slice(publishers.length + 1);
    try {
      const id = decodeURIComponent(segment);
      return publisher(id) && encodeURIComponent(id) === segment ? { key: publishers, keyed: false } : null;
    } catch { return null; }
  }
  return null;
}
