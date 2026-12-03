import { open } from 'node:fs/promises';

// Record only API structure. Never record header values, query values, prompts,
// response values, SSO redirects, tokens, or file contents.
export function shape(value, depth = 0) {
  if (depth > 5) return '…';
  if (value === null) return 'null';
  if (Array.isArray(value)) return value.length ? [shape(value[0], depth + 1)] : [];
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 100)
        .map(([key, v]) => [key, shape(v, depth + 1)]),
    );
  }
  return typeof value;
}

export function safePath(path) {
  return path
    .replace(/\/(inputs|outputs)\/[^/]+/g, '/$1/:asset')
    .replace(/\/agents\/\d+/g, '/agents/:id')
    .replace(/\/sessions\/[^/]+/g, '/sessions/:id')
    .replace(/\/approvals\/[^/]+/g, '/approvals/:id')
    .replace(/\/tasks\/\d+/g, '/tasks/:id')
    .replace(/\/my-coding-plans\/\d+/g, '/my-coding-plans/:id');
}

export async function createTrace(path) {
  if (!path) return async () => {};
  const file = await open(path, 'wx', 0o600);
  await file.close();
  return async event => {
    const handle = await open(path, 'a');
    try {
      await handle.write(JSON.stringify({ time: new Date().toISOString(), ...event }) + '\n');
    } finally {
      await handle.close();
    }
  };
}
