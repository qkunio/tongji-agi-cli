import { writeFile } from 'node:fs/promises';
import jpeg from 'jpeg-js';
import jsQR from 'jsqr';
import QRCode from 'qrcode';
import { tokenLogin } from './login.js';
import { safePath } from './trace.js';

function createCookieJar() {
  const store = new Map();
  return {
    save(url, response) {
      const origin = new URL(url).origin;
      const list = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
      if (!list.length) return;
      if (!store.has(origin)) store.set(origin, new Map());
      const jar = store.get(origin);
      for (const entry of list) {
        const [pair] = entry.split(';');
        const idx = pair.indexOf('=');
        if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
      }
    },
    header(url) {
      const jar = store.get(new URL(url).origin);
      if (!jar || !jar.size) return undefined;
      return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    },
  };
}

function unescapeHtmlAttr(value) {
  return value.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
}

export function extractIamContext(html, pageUrl) {
  const url = new URL(pageUrl);
  const authnLcKey =
    html.match(/id="authnLcKey"[^>]*value=['"]([^'"]+)['"]/)?.[1] ||
    html.match(/name="authnLcKey"[^>]*value=['"]([^'"]+)['"]/)?.[1] ||
    url.searchParams.get('authnLcKey');
  const spCode12 =
    html.match(/\$\(["']#spAuthChainCode12["']\)\.val\(["']([^"']+)["']\)/)?.[1] ||
    html.match(/id="spAuthChainCode12"[^>]*value=['"]([^'"]+)['"]/)?.[1];
  const formTag = html.match(/<form[^>]*id="authen12Form"[^>]*>/s)?.[0] || '';
  const rawAction = formTag.match(/action=['"]([^'"]+)['"]/)?.[1];
  const formAction = rawAction ? new URL(unescapeHtmlAttr(rawAction), pageUrl).toString() : null;
  if (!authnLcKey || !spCode12 || !formAction) {
    throw new Error('无法从统一身份认证页面解析微信扫码登录参数，请改用桌面浏览器 login 或 --token-stdin');
  }
  return { authnLcKey, spCode12, formAction, iamOrigin: url.origin };
}

export function decodeQrPayload(imageDataUrl, fallbackUrl) {
  const base64 = String(imageDataUrl || '').replace(/^data:[^;]+;base64,/, '');
  const buffer = Buffer.from(base64, 'base64');
  let url = fallbackUrl;
  try {
    if (buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
      const raw = jpeg.decode(buffer, { useTArray: true });
      const decoded = jsQR(new Uint8ClampedArray(raw.data), raw.width, raw.height);
      if (decoded?.data) url = decoded.data;
    }
  } catch {
    /* fall back to constructed wechatConnect URL */
  }
  return { buffer, url };
}

export async function renderTerminalQr(text) {
  return QRCode.toString(text, { type: 'terminal', small: true });
}

function signalWithTimeout(signal, ms) {
  const timeout = AbortSignal.timeout(Math.max(1000, ms));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function fetchWithCookies(fetchImpl, jar, url, options = {}) {
  const headers = { ...(options.headers || {}) };
  const cookie = jar.header(url);
  if (cookie) headers.cookie = cookie;
  const response = await fetchImpl(url, { ...options, headers, redirect: 'manual' });
  jar.save(url, response);
  return response;
}

async function followRedirects(fetchImpl, jar, startUrl, { method = 'GET', headers = {}, body, signal, timeoutMs = 30000, stopOn }) {
  let url = startUrl;
  let currentMethod = method;
  let currentBody = body;
  let currentHeaders = { ...headers };
  for (let hops = 0; hops < 12; hops++) {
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
      currentMethod = 'GET';
      currentBody = undefined;
      delete currentHeaders['content-type'];
      delete currentHeaders['x-requested-with'];
      continue;
    }
    return { stopped: false, response, url };
  }
  throw new Error('登录重定向次数过多');
}

export async function qrLogin({
  origin,
  timeout = 300,
  qrOutput,
  trace = async () => {},
  signal,
  fetchImpl = fetch,
  onQr,
} = {}) {
  const jar = createCookieJar();
  const until = Date.now() + timeout * 1000;

  // 1. Discover Tongji SSO redirect URL from platform API.
  const discoverUrl = `${origin}/api/v1/auth/sso/discover?domain=tongji`;
  const discoverRes = await fetchWithCookies(fetchImpl, jar, discoverUrl, {
    method: 'GET',
    signal: signalWithTimeout(signal, 30000),
  });
  await trace({ source: 'qr-login', method: 'GET', path: safePath('/api/v1/auth/sso/discover'), query_keys: ['domain'], status: discoverRes.status });
  if (!discoverRes.ok) throw new Error(`获取统一认证入口失败（HTTP ${discoverRes.status}）`);
  const discoverJson = await discoverRes.json();
  const redirectUrl = discoverJson?.data?.redirect_url;
  if (typeof redirectUrl !== 'string' || !redirectUrl) throw new Error('统一认证入口响应缺少 redirect_url');

  // 2. Follow redirects to Tongji IAM login chain page.
  const iamLanding = await followRedirects(fetchImpl, jar, redirectUrl, { signal, timeoutMs: 30000 });
  if (!iamLanding.response.ok) throw new Error(`打开统一身份认证页面失败（HTTP ${iamLanding.response.status}）`);
  const iamHtml = await iamLanding.response.text();
  const iamPageUrl = iamLanding.url;
  const { authnLcKey, spCode12, formAction, iamOrigin } = extractIamContext(iamHtml, iamPageUrl);

  // 3. Request WeChat / WeCom QR code and long-poll until scanned or expired.
  let qrToken = '';
  let authenticated = false;

  while (Date.now() < until) {
    const qrRes = await fetchWithCookies(fetchImpl, jar, `${iamOrigin}/idp/authcenter/getWechatQrpic`, {
      method: 'POST',
      headers: { 'x-requested-with': 'XMLHttpRequest', referer: iamPageUrl },
      signal: signalWithTimeout(signal, 30000),
    });
    if (!qrRes.ok) throw new Error(`获取微信登录二维码失败（HTTP ${qrRes.status}）`);
    const qrData = await qrRes.json();
    if (!qrData?.epsessionId || !qrData?.imageEqId) throw new Error('微信登录二维码响应格式无法识别');
    qrToken = String(qrData.epsessionId);

    const fallbackUrl = `${iamOrigin}/idp/authcenter/wechatConnect?qrCodeToken=${encodeURIComponent(qrToken)}`;
    const { buffer, url: qrUrl } = decodeQrPayload(qrData.imageEqId, fallbackUrl);
    if (qrOutput) {
      await writeFile(qrOutput, buffer, { mode: 0o600 });
    }
    const ascii = await renderTerminalQr(qrUrl);
    if (onQr) {
      await onQr({ url: qrUrl, ascii, file: qrOutput || null });
    } else {
      console.error('请使用微信或企业微信扫描下方二维码完成同济统一身份认证（CLI 不读取或保存密码）：\n');
      console.error(ascii);
      console.error(`扫码链接：${qrUrl}`);
      if (qrOutput) console.error(`二维码图片已保存：${qrOutput}`);
      console.error('等待扫码确认中...');
    }

    const pollBody = new URLSearchParams({
      qrCodeToken: qrToken,
      code: '',
      state: '',
      op: 'login',
      spAuthChainCode: spCode12,
    });
    const remainingMs = until - Date.now();
    if (remainingMs <= 0) break;

    let pollRes;
    try {
      pollRes = await fetchWithCookies(
        fetchImpl,
        jar,
        `${iamOrigin}/idp/authcenter/ActionAuthChain?authnLcKey=${encodeURIComponent(authnLcKey)}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'x-requested-with': 'XMLHttpRequest',
            referer: iamPageUrl,
          },
          body: pollBody,
          signal: signalWithTimeout(signal, Math.min(remainingMs, 120000)),
        },
      );
    } catch (error) {
      if (signal?.aborted) throw new Error('已取消扫码登录');
      if (error.name === 'TimeoutError') {
        if (Date.now() < until) {
          console.error('等待扫码超时，正在刷新二维码...');
          continue;
        }
        break;
      }
      throw new Error('轮询扫码状态失败，请检查网络后重试');
    }

    let pollData;
    try {
      pollData = await pollRes.json();
    } catch {
      throw new Error(`扫码状态接口返回非 JSON 内容（HTTP ${pollRes.status}）`);
    }

    if (pollData.loginFailed === 'false' || pollData.loginFailed === false) {
      authenticated = true;
      break;
    }

    const view = pollData.view;
    if (view === 'bindWechatUid') {
      throw new Error('该微信尚未绑定同济统一身份认证账号，请先在浏览器完成绑定后再使用 --qr 登录');
    }
    if (view && /^\d+$/.test(String(view))) {
      throw new Error(`账号触发了二次认证（view=${view}），请使用桌面浏览器 tongji-agi login 完成登录`);
    }
    const tip = String(pollData.authnErrorTip || '');
    if (
      tip.startsWith('微信二维码超时') ||
      tip.startsWith('WeChat qr code timeout') ||
      tip.startsWith('融合认证等待超时')
    ) {
      if (Date.now() < until) {
        console.error('二维码已过期，正在刷新...');
        continue;
      }
      break;
    }
    throw new Error(tip ? `扫码认证未通过：${tip}` : '扫码认证未通过，请重试');
  }

  if (!authenticated) throw new Error('扫码登录超时，请重新运行 tongji-agi login --qr');

  // 4. Submit authen12Form to AuthnEngine and follow OAuth redirects to platform /sso/callback?token=...
  const submitBody = new URLSearchParams({
    qrCodeToken: qrToken,
    code: '',
    state: '',
    op: 'login',
    spAuthChainCode: spCode12,
  });

  const extractCallbackToken = nextUrl => {
    const parsed = new URL(nextUrl);
    if (parsed.origin === origin && parsed.pathname === '/sso/callback') {
      const token = parsed.searchParams.get('token');
      if (token) return token;
    }
    return undefined;
  };

  const finalStep = await followRedirects(fetchImpl, jar, formAction, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      referer: iamPageUrl,
    },
    body: submitBody,
    signal,
    timeoutMs: 30000,
    stopOn: extractCallbackToken,
  });

  let token = finalStep.stopped ? finalStep.value : undefined;
  if (!token && finalStep.url) {
    token = extractCallbackToken(finalStep.url);
  }
  if (!token) {
    throw new Error('已完成统一认证但未获取到平台回调 Token，请稍后重试或使用浏览器 login');
  }

  // 5. Verify platform token via /auth/me and persist session.
  const result = await tokenLogin({ origin, token, trace, signal, fetchImpl });
  console.error('扫码登录成功，凭证已保存到本机（仅当前用户可读）。');
  return result;
}
