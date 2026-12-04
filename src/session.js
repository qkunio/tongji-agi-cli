import { mkdir, readFile, writeFile, rename, rm, lstat, chmod, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const DEFAULT_ORIGIN = 'https://agi.tongji.edu.cn';
export const configDir = () =>
  process.env.TONGJIAGI_CONFIG_DIR ||
  process.env.TONGJI_AGI_CONFIG_DIR ||
  join(homedir(), '.config', 'tongjiagi');

export function normalizeOrigin(value = DEFAULT_ORIGIN) {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  ) {
    throw new Error('服务地址必须为 HTTPS origin（本机测试可用 HTTP），不能包含路径或凭证');
  }
  return url.origin;
}

export async function privateDir(dir = configDir()) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await lstat(dir)).isSymbolicLink()) throw new Error('配置目录不能是符号链接');
  await chmod(dir, 0o700);
  return dir;
}

export async function saveSession(session, dir = configDir()) {
  await privateDir(dir);
  const temp = join(dir, `.session-${randomUUID()}`);
  try {
    await writeFile(temp, JSON.stringify(session, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temp, join(dir, 'session.json'));
  } finally {
    await rm(temp, { force: true });
  }
}

export async function readSession(origin, dir = configDir(), { ignoreEnv = false } = {}) {
  if (!ignoreEnv) {
    const envToken = process.env.TONGJIAGI_TOKEN || process.env.TONGJI_AGI_TOKEN;
    if (envToken) return { origin, token: envToken, from_env: true };
  }
  try {
    const session = JSON.parse(await readFile(join(dir, 'session.json'), 'utf8'));
    if (session.origin !== origin) throw new Error('已保存会话的站点与当前站点不同，请重新 login');
    if (!session.token) throw new Error('会话缺少凭证，请重新 login');
    return session;
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('尚未登录，请先运行 tongji-agi login');
    throw error;
  }
}

export async function logout(dir = configDir()) {
  await rm(join(dir, 'session.json'), { force: true });
}

export function tokenExpiry(token) {
  try {
    const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    return Number.isFinite(exp) ? new Date(exp * 1000).toISOString() : null;
  } catch {
    return null;
  }
}

export function tokenExpiresWithin(session, seconds = 300, nowMs = Date.now()) {
  const iso = session?.expires_at || (session?.token ? tokenExpiry(session.token) : null);
  if (!iso) return false;
  const expiresMs = Date.parse(iso);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs + seconds * 1000;
}

export async function listPendingSubmissions(origin, userId, dir = configDir()) {
  let entries;
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const results = [];
  for (const name of entries) {
    if (!/^submission-[\w-]{16,128}\.json$/.test(name)) continue;
    try {
      const data = JSON.parse(await readFile(join(dir, name), 'utf8'));
      if (data.origin === origin && data.user_id === userId && data.key) {
        results.push({
          key: data.key,
          template_code: data.payload?.template_code ?? null,
          count: data.payload?.count ?? 1,
          created_at: data.created_at ?? null,
        });
      }
    } catch {
      /* ignore unreadable or corrupted entries */
    }
  }
  return results.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
}
