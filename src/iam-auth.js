import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from './client.js';
import { readSession, saveSession, tokenExpiry } from './session.js';
import { safePath } from './trace.js';

const TRANSIENT_IAM_COOKIES = new Set(['_idp_authn_lc_key']);
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export class IamSessionExpiredError extends Error {
  constructor(message = '统一身份认证会话已失效，无法静默续签；请重新运行 tongji-agi login --qr 或 tongji-agi login') {
    super(message);
    this.name = 'IamSessionExpiredError';
    this.code = 'IAM_SESSION_EXPIRED';
    this.exitCode = 2;
  }
}

function defaultCookiePath(pathname) {
  if (!pathname || !pathname.startsWith('/')) return '/';
  if (pathname === '/') return '/';
  const idx = pathname.lastIndexOf('/');
  return idx <= 0 ? '/' : pathname.slice(0, idx);
}

function domainMatches(reqHost, cookieDomain, hostOnly) {
  const host = reqHost.toLowerCase();
  const dom = cookieDomain.toLowerCase();
  if (hostOnly) return host === dom;
  return host === dom || host.endsWith('.' + dom);
}

function pathMatches(reqPath, cookiePath) {
  if (reqPath === cookiePath) return true;
  if (cookiePath.endsWith('/')) return reqPath.startsWith(cookiePath);
  return reqPath.startsWith(cookiePath + '/');
}

export function parseSetCookie(raw, requestUrl, nowMs = Date.now()) {
  const url = new URL(requestUrl);
  const parts = String(raw)
    .split(';')
    .map(part => part.trim())
    .filter(Boolean);
  if (!parts.length) return null;
  const eqIdx = parts[0].indexOf('=');
  if (eqIdx <= 0) return null;
  const name = parts[0].slice(0, eqIdx).trim();
  const value = parts[0].slice(eqIdx + 1).trim();

  let domain = url.hostname.toLowerCase();
  let hostOnly = true;
  let path = defaultCookiePath(url.pathname);
  let expiresAt = null;
  let maxAge = null;
  let httpOnly = false;
  let secure = false;
  let sameSite = null;

  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i];
    const idx = seg.indexOf('=');
    const attrName = (idx === -1 ? seg : seg.slice(0, idx)).trim().toLowerCase();
    const attrVal = idx === -1 ? '' : seg.slice(idx + 1).trim();
    if (attrName === 'domain' && attrVal) {
      const cleaned = attrVal.replace(/^\.+/, '').toLowerCase();
      if (domainMatches(url.hostname, cleaned, false)) {
        domain = cleaned;
        hostOnly = false;
      }
    } else if (attrName === 'path' && attrVal.startsWith('/')) {
      path = attrVal;
    } else if (attrName === 'max-age') {
      const seconds = Number(attrVal);
      if (Number.isFinite(seconds)) {
        maxAge = seconds;
        expiresAt = seconds <= 0 ? 0 : nowMs + seconds * 1000;
      }
    } else if (attrName === 'expires') {
      if (maxAge === null) {
        const parsed = Date.parse(attrVal);
        if (Number.isFinite(parsed)) expiresAt = parsed;
      }
    } else if (attrName === 'httponly') {
      httpOnly = true;
    } else if (attrName === 'secure') {
      secure = true;
    } else if (attrName === 'samesite') {
      sameSite = attrVal;
    }
  }

  return {
    name,
    value,
    origin: url.origin,
    domain,
    hostOnly,
    path,
    expiresAt,
    httpOnly,
    secure,
    sameSite,
  };
}

export class CookieJar {
  constructor(entries = [], { excludeOrigins = [] } = {}) {
    this.map = new Map();
    this.excludeOrigins = new Set(excludeOrigins.filter(Boolean));
    for (const entry of entries || []) {
      if (!entry?.name || typeof entry.value !== 'string' || !entry.domain) continue;
      const normalized = {
        name: String(entry.name),
        value: String(entry.value),
        origin: entry.origin || `https://${String(entry.domain).toLowerCase()}`,
        domain: String(entry.domain).replace(/^\.+/, '').toLowerCase(),
        hostOnly: entry.hostOnly !== false,
        path: typeof entry.path === 'string' && entry.path.startsWith('/') ? entry.path : '/',
        expiresAt: Number.isFinite(entry.expiresAt) ? entry.expiresAt : null,
        httpOnly: Boolean(entry.httpOnly),
        secure: Boolean(entry.secure),
        sameSite: entry.sameSite ?? null,
      };
      this.map.set(this.key(normalized), normalized);
    }
  }

  key(cookie) {
    return `${cookie.origin}|${cookie.domain}|${cookie.path}|${cookie.name}`;
  }

  save(url, response) {
    const list = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
    if (!list.length) return;
    const nowMs = Date.now();
    for (const raw of list) {
      const parsed = parseSetCookie(raw, url, nowMs);
      if (!parsed) continue;
      const deleted = parsed.expiresAt !== null && parsed.expiresAt <= nowMs;
      // Match existing cookies by origin+domain+path+name, and also delete matching
      // hostOnly/non-hostOnly entries on the same origin+path+name (IAM clears
      // _idp_authn_lc_key without Domain even when it was set with Domain=iam...).
      if (deleted) {
        for (const [k, existing] of this.map.entries()) {
          if (
            existing.origin === parsed.origin &&
            existing.path === parsed.path &&
            existing.name === parsed.name
          ) {
            this.map.delete(k);
          }
        }
      } else {
        this.map.set(this.key(parsed), parsed);
      }
    }
  }

  matching(requestUrl, nowMs = Date.now()) {
    const url = new URL(requestUrl);
    if (this.excludeOrigins.has(url.origin)) return [];
    const isLocal = LOCAL_HOSTS.has(url.hostname.toLowerCase());
    const out = [];
    for (const [k, cookie] of this.map.entries()) {
      if (cookie.expiresAt !== null && cookie.expiresAt <= nowMs) {
        this.map.delete(k);
        continue;
      }
      if (cookie.secure && url.protocol !== 'https:') continue;
      if (isLocal || cookie.hostOnly) {
        if (url.origin !== cookie.origin) continue;
      } else {
        const cookieProto = new URL(cookie.origin).protocol;
        if (url.protocol !== cookieProto) continue;
        if (!domainMatches(url.hostname, cookie.domain, false)) continue;
      }
      if (!pathMatches(url.pathname, cookie.path)) continue;
      out.push(cookie);
    }
    out.sort((a, b) => b.path.length - a.path.length);
    return out;
  }

  header(requestUrl) {
    const list = this.matching(requestUrl);
    if (!list.length) return undefined;
    return list.map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
  }

  exportForOrigin(targetOrigin, nowMs = Date.now()) {
    if (!targetOrigin) return [];
    const target = new URL(targetOrigin);
    const isLocal = LOCAL_HOSTS.has(target.hostname.toLowerCase());
    const out = [];
    for (const cookie of this.map.values()) {
      if (TRANSIENT_IAM_COOKIES.has(cookie.name)) continue;
      if (cookie.expiresAt !== null && cookie.expiresAt <= nowMs) continue;
      if (isLocal || cookie.hostOnly) {
        if (cookie.origin !== target.origin) continue;
      } else if (!domainMatches(target.hostname, cookie.domain, false)) {
        continue;
      }
      out.push({
        name: cookie.name,
        value: cookie.value,
        origin: cookie.origin,
        domain: cookie.domain,
        hostOnly: cookie.hostOnly,
        path: cookie.path,
        expiresAt: cookie.expiresAt,
        httpOnly: cookie.httpOnly,
        secure: cookie.secure,
        sameSite: cookie.sameSite,
      });
    }
    return out;
  }
}

export function signalWithTimeout(signal, ms) {
  const timeout = AbortSignal.timeout(Math.max(1000, ms));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function fetchWithCookies(fetchImpl, jar, url, options = {}) {
  const headers = { ...(options.headers || {}) };
  const cookie = jar.header(url);
  if (cookie) headers.cookie = cookie;
  const response = await fetchImpl(url, { ...options, headers, redirect: 'manual' });
  jar.save(url, response);
  return response;
}

export async function followRedirects(
  fetchImpl,
  jar,
  startUrl,
  { method = 'GET', headers = {}, body, signal, timeoutMs = 30000, maxHops = 20, stopOn } = {},
) {
  let url = startUrl;
  let currentMethod = method;
  let currentBody = body;
  let currentHeaders = { ...headers };
  for (let hops = 0; hops < maxHops; hops++) {
    const response = await fetchWithCookies(fetchImpl, jar, url, {
      method: currentMethod,
      headers: currentHeaders,
      body: currentBody,
      signal: signalWithTimeout(signal, timeoutMs),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error('登录重定向缺少目标地址');
      const next = new URL(location, url).toString();
      await response.body?.cancel();
      if (stopOn) {
        const matched = stopOn(next);
        if (matched !== undefined) return { stopped: true, value: matched, url: next };
      }
      url = next;
      if (response.status !== 307 && response.status !== 308) {
        currentMethod = 'GET';
        currentBody = undefined;
        delete currentHeaders['content-type'];
        delete currentHeaders['x-requested-with'];
      }
      continue;
    }
    return { stopped: false, response, url };
  }
  throw new Error('登录重定向次数过多');
}

export function createCallbackTokenExtractor(origin) {
  return nextUrl => {
    const parsed = new URL(nextUrl);
    if (parsed.origin === origin && parsed.pathname === '/sso/callback') {
      const token = parsed.searchParams.get('token');
      if (token) return token;
    }
    return undefined;
  };
}

export async function discoverSsoRedirect({ origin, jar, trace = async () => {}, source = 'auth', signal, fetchImpl = fetch }) {
  const discoverUrl = `${origin}/api/v1/auth/sso/discover?domain=tongji`;
  const discoverRes = jar
    ? await fetchWithCookies(fetchImpl, jar, discoverUrl, {
        method: 'GET',
        signal: signalWithTimeout(signal, 30000),
      })
    : await fetchImpl(discoverUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: signalWithTimeout(signal, 30000),
      });
  await trace({
    source,
    method: 'GET',
    path: safePath('/api/v1/auth/sso/discover'),
    query_keys: ['domain'],
    status: discoverRes.status,
  });
  if (!discoverRes.ok) throw new Error(`获取统一认证入口失败（HTTP ${discoverRes.status}）`);
  const discoverJson = await discoverRes.json();
  const redirectUrl = discoverJson?.data?.redirect_url;
  if (typeof redirectUrl !== 'string' || !redirectUrl) throw new Error('统一认证入口响应缺少 redirect_url');
  return redirectUrl;
}

export function buildIamSessionRecord(iamOrigin, jar, { savedAt } = {}) {
  const cookies = jar.exportForOrigin(iamOrigin);
  if (!cookies.length) return undefined;
  const now = new Date().toISOString();
  return {
    origin: iamOrigin,
    saved_at: savedAt || now,
    last_refresh_at: now,
    cookies,
  };
}

export function convertPlaywrightCookies(cookies, iamOrigin) {
  if (!iamOrigin || !Array.isArray(cookies)) return undefined;
  const target = new URL(iamOrigin);
  const isLocal = LOCAL_HOSTS.has(target.hostname.toLowerCase());
  const nowMs = Date.now();
  const out = [];
  for (const cookie of cookies) {
    if (!cookie?.name || typeof cookie.value !== 'string' || !cookie.domain) continue;
    if (TRANSIENT_IAM_COOKIES.has(cookie.name)) continue;
    const rawDomain = String(cookie.domain);
    const hostOnly = !rawDomain.startsWith('.');
    const domain = rawDomain.replace(/^\.+/, '').toLowerCase();
    const expiresAt = Number.isFinite(cookie.expires) && cookie.expires > 0 ? Math.round(cookie.expires * 1000) : null;
    if (expiresAt !== null && expiresAt <= nowMs) continue;
    if (isLocal) {
      if (domain !== target.hostname.toLowerCase()) continue;
    } else if (!domainMatches(target.hostname, domain, hostOnly)) {
      continue;
    }
    out.push({
      name: String(cookie.name),
      value: String(cookie.value),
      origin: target.origin,
      domain,
      hostOnly,
      path: typeof cookie.path === 'string' && cookie.path.startsWith('/') ? cookie.path : '/',
      expiresAt,
      httpOnly: Boolean(cookie.httpOnly),
      secure: Boolean(cookie.secure),
      sameSite: cookie.sameSite ?? null,
    });
  }
  if (!out.length) return undefined;
  const now = new Date().toISOString();
  return {
    origin: target.origin,
    saved_at: now,
    last_refresh_at: now,
    cookies: out,
  };
}

export async function silentRefresh({
  origin,
  dir,
  trace = async () => {},
  signal,
  fetchImpl = fetch,
  timeoutMs = 30000,
} = {}) {
  let session;
  try {
    session = await readSession(origin, dir, { ignoreEnv: true });
  } catch (error) {
    if (/尚未登录/.test(error.message)) {
      throw new IamSessionExpiredError('尚未登录，无法静默续签；请先运行 tongji-agi login --qr 或 tongji-agi login');
    }
    throw error;
  }
  const iamCookies = session.iam?.cookies;
  if (!Array.isArray(iamCookies) || !iamCookies.length) {
    throw new IamSessionExpiredError(
      '当前本机未保存统一身份认证会话，无法静默续签；请先运行 tongji-agi login --qr 或 tongji-agi login',
    );
  }

  let redirectUrl;
  try {
    redirectUrl = await discoverSsoRedirect({
      origin,
      trace,
      source: 'auth-refresh',
      signal,
      fetchImpl,
    });
  } catch (error) {
    if (signal?.aborted || error.name === 'AbortError') throw error;
    const wrapped = new Error(error.message || '获取统一认证入口失败，请检查网络连接');
    wrapped.retryable = true;
    throw wrapped;
  }

  const iamOrigin = session.iam?.origin || new URL(redirectUrl).origin;
  const jar = new CookieJar(iamCookies, { excludeOrigins: [origin] });

  let step;
  try {
    step = await followRedirects(fetchImpl, jar, redirectUrl, {
      method: 'GET',
      signal,
      timeoutMs,
      stopOn: createCallbackTokenExtractor(origin),
    });
  } catch (error) {
    if (signal?.aborted || error.name === 'AbortError') throw error;
    const wrapped = new Error(
      error.name === 'TimeoutError' ? '统一身份认证静默续签请求超时，请检查网络连接' : `统一身份认证静默续签网络异常：${error.message}`,
    );
    wrapped.retryable = true;
    throw wrapped;
  }

  let token = step.stopped ? step.value : undefined;
  if (!token && step.url) {
    token = createCallbackTokenExtractor(origin)(step.url);
  }

  if (!token) {
    const status = step.response?.status;
    await step.response?.body?.cancel?.();
    if (status && status >= 500) {
      const error = new Error(`统一身份认证服务暂时不可用（HTTP ${status}）`);
      error.retryable = true;
      throw error;
    }
    throw new IamSessionExpiredError();
  }

  const updatedIam = buildIamSessionRecord(iamOrigin, jar, { savedAt: session.iam?.saved_at }) || {
    ...session.iam,
    last_refresh_at: new Date().toISOString(),
  };
  const client = new Client({ origin, token, trace, signal, fetchImpl });
  const user = await client.me();
  const profile = { id: user.id, username: user.username, name: user.real_name || user.name };
  const expires_at = tokenExpiry(token);
  await saveSession(
    {
      origin,
      token,
      user: profile,
      expires_at,
      saved_at: new Date().toISOString(),
      iam: updatedIam,
    },
    dir,
  );

  return {
    refreshed: true,
    authenticated: true,
    user: profile,
    expires_at,
    iam_session: true,
    iam_last_refresh_at: updatedIam.last_refresh_at ?? null,
  };
}

export function parseDurationSeconds(value, fallbackSec = 2700, { minSec = 60, maxSec = 86400 } = {}) {
  if (value === undefined || value === null || value === '') return fallbackSec;
  const raw = String(value).trim().toLowerCase();
  const match = raw.match(/^(\d+)(s|m|h)?$/);
  if (!match) {
    throw new Error('时间间隔格式无效，请使用如 45m、30m、1h 或 2700s');
  }
  const amount = Number(match[1]);
  const unit = match[2] || 's';
  const multiplier = unit === 'h' ? 3600 : unit === 'm' ? 60 : 1;
  const seconds = amount * multiplier;
  if (!Number.isSafeInteger(seconds) || seconds < minSec || seconds > maxSec) {
    throw new Error(`保活间隔必须在 ${minSec} 秒～${maxSec} 秒之间（推荐 30m～45m）`);
  }
  return seconds;
}

export async function keepaliveSession({
  origin,
  dir,
  intervalMs = 45 * 60 * 1000,
  retries = 3,
  retryBackoffMs = [15000, 45000, 120000],
  maxRuns = Infinity,
  fallbackQr = false,
  onFallbackQr,
  onRefresh = () => {},
  onRetry = () => {},
  trace = async () => {},
  signal,
  fetchImpl = fetch,
} = {}) {
  let runs = 0;
  let lastResult = null;
  while (runs < maxRuns) {
    if (signal?.aborted) break;
    let attempt = 0;
    let result = null;
    while (true) {
      try {
        result = await silentRefresh({ origin, dir, trace, signal, fetchImpl });
        break;
      } catch (error) {
        if (signal?.aborted || error.name === 'AbortError') return { runs, stopped: true, last: lastResult };
        if (error instanceof IamSessionExpiredError || error.code === 'IAM_SESSION_EXPIRED') {
          if (fallbackQr && onFallbackQr) {
            result = await onFallbackQr(error);
            break;
          }
          throw error;
        }
        if (attempt >= retries) throw error;
        const delayMs = retryBackoffMs[Math.min(attempt, retryBackoffMs.length - 1)] ?? 15000;
        attempt++;
        onRetry({ attempt, retries, delayMs, error });
        try {
          await sleep(delayMs, undefined, { signal });
        } catch (sleepError) {
          if (signal?.aborted || sleepError.name === 'AbortError') {
            return { runs, stopped: true, last: lastResult };
          }
          throw sleepError;
        }
      }
    }
    runs++;
    lastResult = result;
    onRefresh({ run: runs, result });
    if (runs >= maxRuns) break;
    try {
      await sleep(intervalMs, undefined, { signal });
    } catch (error) {
      if (signal?.aborted || error.name === 'AbortError') {
        return { runs, stopped: true, last: lastResult };
      }
      throw error;
    }
  }
  return { runs, stopped: Boolean(signal?.aborted), last: lastResult };
}
