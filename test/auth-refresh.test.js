import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '../src/client.js';
import {
  CookieJar,
  IamSessionExpiredError,
  convertPlaywrightCookies,
  keepaliveSession,
  parseDurationSeconds,
  silentRefresh,
} from '../src/iam-auth.js';
import { qrLogin } from '../src/qr-login.js';
import { readSession, saveSession, tokenExpiresWithin } from '../src/session.js';
import { createTrace } from '../src/trace.js';

const exec = promisify(execFile);

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

test('CookieJar, Playwright cookie conversion, duration parsing, and JWT expiry helper', () => {
  const jar = new CookieJar([], { excludeOrigins: ['http://127.0.0.1:9000'] });
  const fakeRes = headers => ({
    headers: {
      getSetCookie: () => headers,
    },
  });

  jar.save(
    'https://iam.tongji.edu.cn/idp/oauth2/authorize',
    fakeRes([
      'SESSION=s1; Path=/idp; HttpOnly; SameSite=Lax',
      '_idp_authn_lc_key=lc1; Domain=iam.tongji.edu.cn; Path=/idp; HttpOnly',
      '_idp_session=idp1; Domain=iam.tongji.edu.cn; Path=/idp',
    ]),
  );
  assert.match(jar.header('https://iam.tongji.edu.cn/idp/AuthnEngine'), /_idp_session=idp1/);
  assert.match(jar.header('https://iam.tongji.edu.cn/idp/AuthnEngine'), /SESSION=s1/);
  assert.equal(jar.header('https://iam.tongji.edu.cn/idp2/other'), undefined);
  assert.equal(jar.header('https://agi.tongji.edu.cn/callback'), undefined);

  // IAM clears _idp_authn_lc_key without Domain using Max-Age=0
  jar.save(
    'https://iam.tongji.edu.cn/idp/profile/OAUTH2/AuthorizationCode/SSO',
    fakeRes(['_idp_authn_lc_key=lc1; Path=/idp; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:10 GMT']),
  );
  assert.doesNotMatch(jar.header('https://iam.tongji.edu.cn/idp/AuthnEngine'), /_idp_authn_lc_key/);

  // Export strips transient cookies and preserves _idp_session + SESSION
  const exported = jar.exportForOrigin('https://iam.tongji.edu.cn');
  assert.deepEqual(
    exported.map(c => c.name).sort(),
    ['SESSION', '_idp_session'],
  );

  // Localhost per-port isolation
  const localJar = new CookieJar();
  localJar.save('http://127.0.0.1:4001/idp/AuthnEngine', fakeRes(['_idp_session=local-secret; Path=/idp']));
  assert.match(localJar.header('http://127.0.0.1:4001/idp/oauth2/authorize'), /_idp_session=local-secret/);
  assert.equal(localJar.header('http://127.0.0.1:4002/idp/oauth2/authorize'), undefined);

  // Playwright cookie conversion
  const pwIam = convertPlaywrightCookies(
    [
      { name: '_idp_session', value: 'pw-idp', domain: '.iam.tongji.edu.cn', path: '/idp', expires: -1, httpOnly: false, secure: false },
      { name: '_idp_authn_lc_key', value: 'transient', domain: 'iam.tongji.edu.cn', path: '/idp', expires: -1 },
      { name: 'expired', value: 'old', domain: 'iam.tongji.edu.cn', path: '/idp', expires: 1000 },
      { name: 'other', value: 'nope', domain: 'example.com', path: '/', expires: -1 },
    ],
    'https://iam.tongji.edu.cn',
  );
  assert.equal(pwIam.origin, 'https://iam.tongji.edu.cn');
  assert.deepEqual(
    pwIam.cookies.map(c => c.name),
    ['_idp_session'],
  );

  // Duration parsing
  assert.equal(parseDurationSeconds(undefined, 2700), 2700);
  assert.equal(parseDurationSeconds('45m'), 2700);
  assert.equal(parseDurationSeconds('1h'), 3600);
  assert.equal(parseDurationSeconds('120s'), 120);
  assert.equal(parseDurationSeconds('90'), 90);
  assert.throws(() => parseDurationSeconds('30s'), /保活间隔/);
  assert.throws(() => parseDurationSeconds('abc'), /格式无效/);

  // JWT expiry check
  const nowSec = Math.floor(Date.now() / 1000);
  const soonJwt = makeJwt({ iat: nowSec - 86200, exp: nowSec + 120 });
  const freshJwt = makeJwt({ iat: nowSec, exp: nowSec + 86400 });
  assert.equal(tokenExpiresWithin({ token: soonJwt }, 300), true);
  assert.equal(tokenExpiresWithin({ token: freshJwt }, 300), false);
  assert.equal(tokenExpiresWithin({ token: 'non-jwt-mock-token' }, 300), false);
});

test('qrLogin persists IAM cookies, silentRefresh rotates JWT/SESSION without QR, and expiry keeps existing JWT intact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tongjiagi-iam-refresh-'));
  const configDir = join(dir, 'config');
  const nowSec = Math.floor(Date.now() / 1000);
  let issuedCount = 0;
  let idpSessionValid = true;
  let agiReceivedIamCookie = false;
  let iamSessionId = 'iam-sess-1';
  const validTokens = new Set();

  let agiOrigin;
  const iamServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url, 'http://127.0.0.1');
    const cookie = req.headers.cookie || '';

    if (url.pathname === '/idp/oauth2/authorize') {
      const setCookies = ['_idp_authn_lc_key=lc-xyz; Path=/idp; HttpOnly'];
      if (!cookie.includes(`SESSION=${iamSessionId}`)) {
        setCookies.push(`SESSION=${iamSessionId}; Path=/idp; HttpOnly; SameSite=Lax`);
      }
      res.writeHead(302, {
        'set-cookie': setCookies,
        location: '/idp/AuthnEngine?authnLcKey=lc-xyz&entityId=SYS20260057',
      });
      res.end();
      return;
    }
    if (url.pathname === '/idp/AuthnEngine' && req.method === 'GET') {
      if (idpSessionValid && cookie.includes('_idp_session=valid-idp-cookie')) {
        res.writeHead(302, {
          location: '/idp/profile/OAUTH2/AuthorizationCode/SSO?authnLcKey=lc-xyz&entityId=SYS20260057',
        });
        res.end();
        return;
      }
      res.writeHead(302, {
        location: '/idp/authcenter/ActionAuthChain?entityId=SYS20260057&authnLcKey=lc-xyz',
      });
      res.end();
      return;
    }
    if (url.pathname === '/idp/authcenter/ActionAuthChain' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`
        <title>系统登录</title>
        <form method="post" id="authen12Form" action="/idp/AuthnEngine?authnLcKey=lc-xyz&amp;entityId=SYS20260057"></form>
        <input id="authnLcKey" value="lc-xyz" />
        <script>$("#spAuthChainCode12").val("chain-12");</script>
      `);
      return;
    }
    if (url.pathname === '/idp/authcenter/getWechatQrpic' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ epsessionId: 'qr-ok-1', imageEqId: 'data:image/png;base64,AAAA' }));
      return;
    }
    if (url.pathname === '/idp/authcenter/ActionAuthChain' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ loginFailed: 'false' }));
      return;
    }
    if (url.pathname === '/idp/AuthnEngine' && req.method === 'POST') {
      res.writeHead(302, {
        'set-cookie': ['_idp_session=valid-idp-cookie; Path=/idp'],
        location: '/idp/profile/OAUTH2/AuthorizationCode/SSO?authnLcKey=lc-xyz&entityId=SYS20260057',
      });
      res.end();
      return;
    }
    if (url.pathname === '/idp/profile/OAUTH2/AuthorizationCode/SSO') {
      res.writeHead(302, {
        'set-cookie': ['_idp_authn_lc_key=lc-xyz; Path=/idp; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:10 GMT'],
        location: `${agiOrigin}/callback?code=oauth-code-${++issuedCount}&state=st-${issuedCount}`,
      });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const agiServer = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if ((req.headers.cookie || '').includes('valid-idp-cookie')) agiReceivedIamCookie = true;
    if (url.pathname === '/api/v1/auth/sso/discover') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: { redirect_url: `${iamOrigin}/idp/oauth2/authorize?client_id=SYS20260057` } }));
      return;
    }
    if (url.pathname === '/callback') {
      const jwt = makeJwt({ user_id: 37070, username: '2533592', iat: nowSec + issuedCount * 60, exp: nowSec + 86400 + issuedCount * 60 });
      validTokens.add(jwt);
      res.writeHead(302, { location: `/sso/callback?token=${encodeURIComponent(jwt)}` });
      res.end();
      return;
    }
    if (url.pathname === '/api/v1/auth/me') {
      const auth = (req.headers.authorization || '').replace(/^Bearer\s+/, '');
      if (!validTokens.has(auth)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 401, message: 'token expired' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: { id: 37070, username: '2533592', real_name: '同济用户' } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await Promise.all([
    new Promise(r => iamServer.listen(0, '127.0.0.1', r)),
    new Promise(r => agiServer.listen(0, '127.0.0.1', r)),
  ]);
  const iamOrigin = `http://127.0.0.1:${iamServer.address().port}`;
  agiOrigin = `http://127.0.0.1:${agiServer.address().port}`;

  try {
    // 1. Initial QR login persists IAM cookies
    const loginRes = await qrLogin({ origin: agiOrigin, dir: configDir, timeout: 30, onQr: () => {} });
    assert.equal(loginRes.authenticated, true);
    assert.equal(loginRes.iam_session, true);
    assert.equal((await stat(join(configDir, 'session.json'))).mode & 0o777, 0o600);

    const saved1 = await readSession(agiOrigin, configDir, { ignoreEnv: true });
    assert.equal(saved1.iam.origin, iamOrigin);
    assert.deepEqual(
      saved1.iam.cookies.map(c => c.name).sort(),
      ['SESSION', '_idp_session'],
    );
    const token1 = saved1.token;

    // 2. Simulate Spring SESSION rotation on IAM while _idp_session stays valid
    iamSessionId = 'iam-sess-2';
    const traceFile = join(dir, 'refresh.trace.jsonl');
    const trace = await createTrace(traceFile);
    const refreshed = await silentRefresh({ origin: agiOrigin, dir: configDir, trace });
    assert.equal(refreshed.refreshed, true);
    assert.equal(refreshed.authenticated, true);
    assert.equal(refreshed.iam_session, true);

    const saved2 = await readSession(agiOrigin, configDir, { ignoreEnv: true });
    assert.notEqual(saved2.token, token1);
    assert.equal(saved2.iam.cookies.find(c => c.name === 'SESSION')?.value, 'iam-sess-2');
    assert.equal(saved2.iam.cookies.find(c => c.name === '_idp_session')?.value, 'valid-idp-cookie');
    assert.equal(agiReceivedIamCookie, false);

    // Trace must never leak cookies, tokens, or IAM URLs
    const traceText = await readFile(traceFile, 'utf8');
    assert.ok(!traceText.includes('valid-idp-cookie'));
    assert.ok(!traceText.includes('iam-sess-2'));
    assert.ok(!traceText.includes(saved2.token));
    assert.ok(!traceText.includes('/idp/'));

    // 3. When _idp_session expires, silentRefresh throws exitCode=2 and preserves existing JWT
    idpSessionValid = false;
    await assert.rejects(
      silentRefresh({ origin: agiOrigin, dir: configDir }),
      err => err instanceof IamSessionExpiredError && err.code === 'IAM_SESSION_EXPIRED' && err.exitCode === 2,
    );
    const savedAfterExpire = await readSession(agiOrigin, configDir, { ignoreEnv: true });
    assert.equal(savedAfterExpire.token, saved2.token);
  } finally {
    await Promise.all([
      new Promise(r => iamServer.close(r)),
      new Promise(r => agiServer.close(r)),
    ]);
    await rm(dir, { recursive: true, force: true });
  }
});

test('Client deduplicates concurrent 401 auto-refresh and stops after one retry', async () => {
  let refreshCalls = 0;
  const authHeaders = [];
  const client = new Client({
    origin: 'https://agi.tongji.edu.cn',
    token: 'stale-token',
    onUnauthorized: async () => {
      refreshCalls++;
      await new Promise(r => setTimeout(r, 20));
      return 'fresh-token';
    },
    fetchImpl: async (url, options) => {
      authHeaders.push(options.headers.Authorization);
      if (options.headers.Authorization === 'Bearer stale-token') {
        return new Response(JSON.stringify({ code: 401 }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ code: 200, data: { ok: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const [a, b] = await Promise.all([client.me(), client.quota()]);
  assert.deepEqual(a, { ok: true });
  assert.deepEqual(b, { ok: true });
  assert.equal(refreshCalls, 1);
  assert.equal(client.token, 'fresh-token');
  assert.equal(authHeaders.filter(h => h === 'Bearer fresh-token').length, 2);

  // If refreshed token still returns 401, fail cleanly without looping
  let badRefreshCalls = 0;
  const loopingClient = new Client({
    origin: 'https://agi.tongji.edu.cn',
    token: 'stale-token',
    onUnauthorized: async () => {
      badRefreshCalls++;
      return 'still-bad-token';
    },
    fetchImpl: async () => new Response('{}', { status: 401 }),
  });
  await assert.rejects(loopingClient.me(), /登录已失效/);
  assert.equal(badRefreshCalls, 1);
});

test('keepaliveSession retries transient 5xx, recovers via fallbackQr, and honors AbortSignal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tongjiagi-keepalive-unit-'));
  const configDir = join(dir, 'config');
  const origin = 'https://agi.tongji.edu.cn';
  const iamOrigin = 'https://iam.tongji.edu.cn';
  await saveSession(
    {
      origin,
      token: 'tok-0',
      iam: {
        origin: iamOrigin,
        saved_at: new Date().toISOString(),
        cookies: [{ name: '_idp_session', value: 'v1', origin: iamOrigin, domain: 'iam.tongji.edu.cn', hostOnly: false, path: '/idp' }],
      },
    },
    configDir,
  );

  let discoverCalls = 0;
  let expireOnCall = 3;
  let fallbackCalled = 0;
  const retriesSeen = [];
  const refreshesSeen = [];

  const fetchImpl = async url => {
    const u = new URL(url);
    if (u.pathname === '/api/v1/auth/sso/discover') {
      discoverCalls++;
      if (discoverCalls === 1) {
        return new Response('upstream error', { status: 503 });
      }
      return new Response(JSON.stringify({ code: 200, data: { redirect_url: `${iamOrigin}/idp/oauth2/authorize` } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.pathname === '/idp/oauth2/authorize') {
      if (discoverCalls === expireOnCall) {
        return new Response('<html><title>系统登录</title></html>', { status: 200 });
      }
      return new Response(null, { status: 302, headers: { location: `${origin}/sso/callback?token=tok-${discoverCalls}` } });
    }
    if (u.pathname === '/api/v1/auth/me') {
      return new Response(JSON.stringify({ code: 200, data: { id: 1, username: 'u', real_name: '测试' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  try {
    const controller = new AbortController();
    const res = await keepaliveSession({
      origin,
      dir: configDir,
      intervalMs: 25,
      retries: 2,
      retryBackoffMs: [10, 10],
      maxRuns: 3,
      fallbackQr: true,
      fetchImpl,
      signal: controller.signal,
      onRetry: info => retriesSeen.push(info.attempt),
      onRefresh: info => {
        refreshesSeen.push(info.run);
        if (info.run === 2) controller.abort();
      },
      onFallbackQr: async () => {
        fallbackCalled++;
        return { authenticated: true, user: { id: 1, username: 'u', name: '测试' }, expires_at: null };
      },
    });
    assert.deepEqual(retriesSeen, [1]);
    assert.equal(fallbackCalled, 1);
    assert.deepEqual(refreshesSeen, [1, 2]);
    assert.equal(res.stopped, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI integration: auth status, auth refresh, transparent 401 auto-refresh, auth keepalive, and expired exit code 2', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tongjiagi-auth-cli-'));
  const configDir = join(dir, 'config');
  let idpValid = true;
  let tokenSeq = 0;
  let activeToken = 'initial-expired-jwt';
  let agiOrigin;

  const iamServer = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const cookie = req.headers.cookie || '';
    if (url.pathname === '/idp/oauth2/authorize') {
      if (idpValid && cookie.includes('_idp_session=cli-idp-cookie')) {
        res.writeHead(302, { location: `${agiOrigin}/callback?code=c-${++tokenSeq}` });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><title>系统登录</title></html>');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const agiServer = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/v1/auth/sso/discover') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: { redirect_url: `${iamOrigin}/idp/oauth2/authorize` } }));
      return;
    }
    if (url.pathname === '/callback') {
      const nowSec = Math.floor(Date.now() / 1000);
      activeToken = makeJwt({ user_id: 7, username: '2533592', iat: nowSec, exp: nowSec + 86400 });
      res.writeHead(302, { location: `/sso/callback?token=${encodeURIComponent(activeToken)}` });
      res.end();
      return;
    }
    const auth = (req.headers.authorization || '').replace(/^Bearer\s+/, '');
    if (auth !== activeToken || auth === 'initial-expired-jwt') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 401, message: 'expired' }));
      return;
    }
    if (url.pathname === '/api/v1/auth/me') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: { id: 7, username: '2533592', real_name: '同济用户' } }));
      return;
    }
    if (url.pathname === '/api/v1/aigc/resource-quota') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: { remaining: 99 } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await Promise.all([
    new Promise(r => iamServer.listen(0, '127.0.0.1', r)),
    new Promise(r => agiServer.listen(0, '127.0.0.1', r)),
  ]);
  const iamOrigin = `http://127.0.0.1:${iamServer.address().port}`;
  agiOrigin = `http://127.0.0.1:${agiServer.address().port}`;

  const env = { ...process.env, TONGJIAGI_TOKEN: '', TONGJI_AGI_TOKEN: '', TONGJIAGI_CONFIG_DIR: configDir };
  const runCli = args => exec(process.execPath, ['bin/tongji-agi.js', ...args, '--base-url', agiOrigin], { cwd: process.cwd(), env });

  try {
    await saveSession(
      {
        origin: agiOrigin,
        token: 'initial-expired-jwt',
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        iam: {
          origin: iamOrigin,
          saved_at: new Date().toISOString(),
          last_refresh_at: new Date().toISOString(),
          cookies: [{ name: '_idp_session', value: 'cli-idp-cookie', origin: iamOrigin, domain: '127.0.0.1', hostOnly: true, path: '/idp' }],
        },
      },
      configDir,
    );

    // 1. Ordinary command (`quota`) hits 401, transparently refreshes via IAM, and succeeds
    const quotaRes = await runCli(['quota', '--json']);
    assert.deepEqual(JSON.parse(quotaRes.stdout), { remaining: 99 });
    assert.match(quotaRes.stderr, /自动静默续签/);

    // 1b. Proactive refresh when stored JWT expires within 5 minutes (before any 401)
    const beforeProactive = await readSession(agiOrigin, configDir, { ignoreEnv: true });
    const prevSeq = tokenSeq;
    await saveSession(
      {
        ...beforeProactive,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
      configDir,
    );
    const proactiveStatus = await runCli(['auth', 'status', '--json']);
    assert.equal(JSON.parse(proactiveStatus.stdout).authenticated, true);
    assert.equal(tokenSeq, prevSeq + 1);
    assert.match(proactiveStatus.stderr, /自动静默续签/);

    // 2. `auth status` reports iam_session: true
    const statusRes = await runCli(['auth', 'status', '--json']);
    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(statusJson.authenticated, true);
    assert.equal(statusJson.iam_session, true);
    assert.ok(statusJson.iam_last_refresh_at);

    // 3. `auth refresh` succeeds via pure HTTP
    const refreshRes = await runCli(['auth', 'refresh', '--json']);
    const refreshJson = JSON.parse(refreshRes.stdout);
    assert.equal(refreshJson.refreshed, true);
    assert.equal(refreshJson.iam_session, true);

    // 4. `auth keepalive --interval 1s --max-runs 2 --json` emits 2 NDJSON lines
    const kaRes = await runCli(['auth', 'keepalive', '--interval', '1s', '--max-runs', '2', '--json']);
    const lines = kaRes.stdout.trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].run, 1);
    assert.equal(lines[1].run, 2);
    assert.equal(lines[1].refreshed, true);

    // 5. Expired IAM session returns distinct exit code 2
    idpValid = false;
    await assert.rejects(runCli(['auth', 'refresh']), err => err.code === 2 && /统一身份认证会话已失效/.test(err.stderr));

    // 6. Logout clears session including IAM cookies; unauthenticated auth refresh exits 2
    await runCli(['logout']);
    await assert.rejects(readSession(agiOrigin, configDir, { ignoreEnv: true }), /尚未登录/);
    await assert.rejects(runCli(['auth', 'refresh']), err => err.code === 2 && /尚未登录/.test(err.stderr));
  } finally {
    await Promise.all([
      new Promise(r => iamServer.close(r)),
      new Promise(r => agiServer.close(r)),
    ]);
    await rm(dir, { recursive: true, force: true });
  }
});
