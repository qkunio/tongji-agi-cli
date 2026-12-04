import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from './client.js';
import { convertPlaywrightCookies } from './iam-auth.js';
import { saveSession, tokenExpiry } from './session.js';
import { safePath, shape } from './trace.js';

export async function tokenLogin({ origin, token, iam, dir, trace, signal, fetchImpl }) {
  const cleaned = String(token || '').trim().replace(/^Bearer\s+/i, '');
  if (!cleaned) throw new Error('Token 不能为空');
  const client = new Client({ origin, token: cleaned, trace, signal, fetchImpl });
  const user = await client.me();
  const profile = { id: user.id, username: user.username, name: user.real_name || user.name };
  const expires_at = tokenExpiry(cleaned);
  const record = { origin, token: cleaned, user: profile, expires_at, saved_at: new Date().toISOString() };
  if (iam?.cookies?.length) record.iam = iam;
  await saveSession(record, dir);
  return {
    authenticated: true,
    user: profile,
    expires_at,
    ...(record.iam ? { iam_session: true } : {}),
  };
}

export async function browserLogin({ origin, browser = 'chrome', timeout = 300, observe = 0, trace, signal }) {
  const { chromium } = await import('playwright-core');
  let instance;
  try {
    const launchOptions = { headless: false, chromiumSandbox: true, timeout: 30000 };
    if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
      launchOptions.executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    } else if (browser !== 'chromium') {
      launchOptions.channel = browser;
    }
    instance = await chromium.launch(launchOptions);
  } catch {
    throw new Error(`无法启动 ${browser}。请安装 Google Chrome，或使用 --browser msedge / --browser chromium；无图形界面请使用 --qr（微信/企业微信扫码）或 --token-stdin。`);
  }
  let token;
  let iamOrigin;
  const pending = new Set();
  const record = promise => {
    pending.add(promise);
    promise.catch(() => {}).finally(() => pending.delete(promise));
  };
  try {
    const context = await instance.newContext();
    // Observe only this site's API. SSO passwords, cookies and external requests
    // never enter the trace. The ephemeral profile is deleted when Chrome closes.
    context.on('request', request => {
      const url = new URL(request.url());
      if (!iamOrigin && url.origin !== origin && url.pathname.startsWith('/idp/')) {
        iamOrigin = url.origin;
      }
      if (url.origin !== origin || !url.pathname.startsWith('/api/v1/')) return;
      const auth = request.headers().authorization;
      if (auth?.startsWith('Bearer ')) token = auth.slice(7);
    });
    context.on('response', response => {
      record(
        (async () => {
          const url = new URL(response.url());
          if (url.origin !== origin || !url.pathname.startsWith('/api/v1/')) return;
          const request = response.request();
          let requestShape;
          try {
            requestShape = shape(request.postDataJSON());
          } catch {
            requestShape = 'multipart-or-binary';
          }
          let responseShape;
          if ((response.headers()['content-type'] || '').includes('application/json')) {
            try {
              responseShape = shape(await response.json());
            } catch {
              /* canceled response */
            }
          }
          await trace({
            source: 'browser',
            method: request.method(),
            path: safePath(url.pathname),
            query_keys: [...url.searchParams.keys()],
            status: response.status(),
            request_shape: requestShape,
            response_shape: responseShape,
          });
        })(),
      );
    });
    const page = await context.newPage();
    console.error('已打开独立登录窗口，请完成同济统一身份认证。CLI 不读取或保存密码。');
    await page.goto(`${origin}/login?redirect=/aigc/video`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    // Clicking the site's normal SSO button is equivalent to the website flow.
    const button = page.getByRole('button', { name: '统一身份认证登录', exact: true });
    if (await button.isVisible()) await button.click();
    const until = Date.now() + timeout * 1000;
    while (!token && Date.now() < until) {
      if (!instance.isConnected()) throw new Error('登录窗口已关闭');
      for (const current of context.pages()) {
        try {
          if (new URL(current.url()).origin === origin) {
            token = (await current.evaluate(() => sessionStorage.getItem('access_token'))) || token;
          }
        } catch {
          /* a normal SSO navigation may destroy the page context */
        }
      }
      if (!token) await sleep(500, undefined, { signal });
    }
    if (!token) throw new Error('登录超时，请重新运行 tongji-agi login');
    let iam;
    if (iamOrigin) {
      try {
        iam = convertPlaywrightCookies(await context.cookies(iamOrigin), iamOrigin);
      } catch {
        /* browser closed or cookies unavailable; fall back to platform token only */
      }
    }
    const result = await tokenLogin({ origin, token, iam, trace, signal });
    console.error(
      iam
        ? '登录成功，平台凭证与统一认证会话已保存到本机（仅当前用户可读）。'
        : '登录成功，凭证已保存到本机（仅当前用户可读）。',
    );
    if (observe) {
      console.error(`继续观察 ${observe} 秒；可在该窗口切换工作流、查看历史。仅记录脱敏接口结构。`);
      await sleep(observe * 1000, undefined, { signal });
    }
    return result;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('已停止登录/观察');
    // Playwright errors may contain callback URLs containing bearer tokens.
    if (error.name === 'TimeoutError' || error.message?.includes('page.') || error.message?.includes('browserContext.')) {
      throw new Error('登录窗口未完成加载，请检查网络后重试');
    }
    throw error;
  } finally {
    await instance.close().catch(() => {});
    await Promise.allSettled([...pending]);
  }
}
