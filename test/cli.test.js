import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, stat, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '../src/client.js';
import { buildParams, validateParams, schemaOf } from '../src/params.js';
import { normalizeOrigin, readSession, saveSession } from '../src/session.js';
import { createTrace, shape } from '../src/trace.js';
import { waitForTask, quoteSummary } from '../src/cli.js';
import { filterWorkflows, describeCapabilities } from '../src/workflows.js';
import { qrLogin, extractIamContext } from '../src/qr-login.js';

const exec = promisify(execFile);
const schema = [
  { key: 'description', semantic: 'prompt', type: 'text', required: true, max_len: 2000 },
  { key: 'duration', type: 'select', default: '5秒', map: { '5秒': [5], '10秒': [10] } },
  { key: 'seed', type: 'int', randomize: true, min: 0 },
];
const textTemplate = { code: 'test-text', name: 'Text', type: 't2v', param_schema: JSON.stringify(schema) };
const imageTemplate = { code: 'test-image', type: 'i2v', param_schema: JSON.stringify([...schema, { key: 'frame', type: 'image', required: true }]) };
const textToImageTemplate = { ...textTemplate, code: 'test-t2i', type: 't2i' };
const editImageTemplate = { ...imageTemplate, code: 'test-i2i', type: 'i2i' };
const musicTemplate = {
  code: 'test-music',
  type: 't2a',
  param_schema: JSON.stringify([
    { key: 'lyrics', semantic: 'prompt', type: 'text', input: 'lyrics', required: true },
    { key: 'tags', type: 'select', input: 'tags', options: ['preset'], default: 'preset' },
    { key: 'duration', type: 'int', min: 10, max: 240, default: 120 },
    { key: 'language', type: 'select', options: ['zh', 'en'], default: 'zh' },
  ]),
};
const textTo3DTemplate = {
  code: 'test-t23d',
  name: 'Text to 3D',
  type: 't23d',
  param_schema: JSON.stringify([
    { key: 'positive', type: 'text', semantic: 'prompt', required: true },
    { key: 'resolution', type: 'int', min: 128, max: 1024, default: 512 },
    { key: 'pbr', type: 'boolean', default: true },
  ]),
};
const imageTo3DTemplate = {
  code: 'test-i23d',
  name: 'Image to 3D',
  type: 'i23d',
  param_schema: JSON.stringify([{ key: 'front', type: 'image', required: true, image_role: 'main' }]),
};
const futureTemplate = {
  code: 'test-future',
  name: 'New server workflow',
  type: 'future_server_type',
  param_schema: JSON.stringify([{ key: 'instruction', type: 'text', required: true, semantic: 'prompt' }]),
};

test('capability discovery includes unknown server types and can search any workflow', () => {
  const capabilities = describeCapabilities([textTo3DTemplate, imageTo3DTemplate, futureTemplate]);
  assert.equal(capabilities.workflow_count, 3);
  assert.deepEqual(
    capabilities.types.map(group => group.type),
    ['t23d', 'i23d', 'future_server_type'],
  );
  assert.deepEqual(capabilities.types[1].workflows[0].required_params, ['front']);
  assert.deepEqual(filterWorkflows([textTo3DTemplate, futureTemplate], { keyword: '3d' }), [textTo3DTemplate]);
  assert.deepEqual(filterWorkflows([textTo3DTemplate, futureTemplate], { type: 'future_server_type' }), [futureTemplate]);
  assert.equal(describeCapabilities([]).workflow_count, 0);
});

test('music accepts custom style text, keeps language constraints and maps lyrics', async () => {
  const params = await buildParams(musicTemplate, { prompt: '[Verse]\n校园微风', param: ['tags=warm piano, gentle strings', 'duration=20'] });
  assert.equal(params.params.lyrics, '[Verse]\n校园微风');
  assert.equal(params.params.tags, 'warm piano, gentle strings');
  assert.equal(params.params.duration, 20);
  assert.equal(schemaOf(musicTemplate)[0].label, '歌词');
  await assert.rejects(buildParams(musicTemplate, { prompt: 'song', param: ['language=invalid'] }), /允许值/);
  await assert.rejects(buildParams(musicTemplate, { prompt: 'song', param: ['duration=241'] }), /最大值/);
  const mapped = { ...musicTemplate, param_schema: JSON.stringify([{ key: 'tags', type: 'select', map: { fixed: ['x'] }, default: 'fixed' }]) };
  await assert.rejects(buildParams(mapped, { param: ['tags=custom'] }), /允许值/);
});

test('dynamic schema preserves labels, semantic prompts, booleans and 64-bit seed strings', async () => {
  const result = await buildParams(textTemplate, { prompt: 'test', param: ['seed="18446744073709551615"'] });
  assert.deepEqual({ ...result.params }, { description: 'test', duration: '5秒', seed: '18446744073709551615' });
  const boolResult = await buildParams(textTo3DTemplate, { prompt: 'tree', param: ['pbr=false'] });
  assert.equal(boolResult.params.pbr, false);
  await assert.rejects(buildParams(textTo3DTemplate, { prompt: 'tree', param: ['pbr=yes'] }), /布尔值/);
  await assert.rejects(buildParams(textTemplate, { prompt: 'test', param: ['duration=5'] }), /允许值/);
  await assert.rejects(buildParams(textTemplate, { prompt: 'test', param: ['unknown=1'] }), /未知/);
  await assert.rejects(buildParams(imageTemplate, { prompt: 'test' }), /frame/);
  assert.doesNotThrow(() => validateParams([{ key: 'frame', type: 'image' }], { frame: '2533592/aigc/inputs/in_123.jpg' }));
  assert.throws(() => validateParams([{ key: 'n', type: 'int' }], { n: 1.5 }), /整数/);
});

test('locked fields and verified presets enforce workflow constraints', async () => {
  const template = { ...textTemplate, safety_required: true, safe_combinations: [{ id: 'ok', params: { duration: '10秒' } }] };
  await assert.rejects(buildParams(template, { prompt: 'test' }), /已验证/);
  const result = await buildParams(template, { prompt: 'test', preset: 'ok' });
  assert.equal(result.params.duration, '10秒');
  await assert.rejects(
    buildParams({ ...textTemplate, param_schema: JSON.stringify([{ key: 'fixed', locked: true, type: 'int', default: 2 }]) }, { param: ['fixed=3'] }),
    /锁定/,
  );
});

test('session is private and bound to the service origin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tongjiagi-session-'));
  try {
    await saveSession({ origin: 'https://agi.tongji.edu.cn', token: 'secret' }, dir);
    assert.equal((await stat(join(dir, 'session.json'))).mode & 0o777, 0o600);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await readSession('https://agi.tongji.edu.cn', dir)).token, 'secret');
    await assert.rejects(readSession('https://example.com', dir), /站点/);
    assert.throws(() => normalizeOrigin('http://example.com'), /HTTPS/);
    assert.throws(() => normalizeOrigin('https://agi.tongji.edu.cn/evil'), /HTTPS/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('trace omits all body values and never overwrites an existing file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tongjiagi-trace-'));
  try {
    const path = join(dir, 'trace.jsonl');
    const trace = await createTrace(path);
    await trace({ body: shape({ token: 'secret', prompt: 'private-prompt', image: 'private-path', nested: [123] }) });
    const output = await readFile(path, 'utf8');
    for (const secret of ['secret', 'private-prompt', 'private-path', '123']) assert.ok(!output.includes(secret));
    await assert.rejects(createTrace(path), /EEXIST/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('API rejects stale auth, never forwards bearer tokens on external downloads, and rejects HTML downloads', async () => {
  const headers = [];
  const client = new Client({
    origin: 'https://agi.tongji.edu.cn',
    token: 'secret',
    fetchImpl: async (url, options) => {
      headers.push(options.headers);
      return headers.length === 1
        ? new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/result' } })
        : new Response('video', { headers: { 'content-type': 'video/mp4' } });
    },
  });
  await client.request('/aigc/tasks/1/outputs/0', { binary: true });
  assert.equal(headers[0].Authorization, 'Bearer secret');
  assert.equal(headers[1].Authorization, undefined);
  const stale = new Client({ origin: client.origin, token: 'secret', fetchImpl: async () => new Response('{}', { status: 401 }) });
  await assert.rejects(stale.me(), /重新运行/);
  await assert.rejects(client.request('//external.example'), /站内/);

  const htmlDownload = new Client({
    origin: 'https://agi.tongji.edu.cn',
    token: 'secret',
    fetchImpl: async () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
  });
  await assert.rejects(htmlDownload.download(1, 0, join(tmpdir(), 'should-not-write.mp4')), /非媒体内容/);
});

test('waiting fails correctly on unsuccessful terminal states and honors cancellation', async () => {
  await assert.rejects(waitForTask({ task: async () => ({ status: 'canceled' }) }, 1), /canceled/);
  assert.equal((await waitForTask({ task: async () => ({ status: 'succeeded' }) }, 1)).status, 'succeeded');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(waitForTask({ task: async () => ({ status: 'moderating' }) }, 1, { signal: controller.signal }), /abort/i);
});

test('runtime billing with a zero quote is never described as free', () => {
  assert.match(quoteSummary({ billing_enabled: true, custom: false, total_points: 0 }), /不代表免费/);
  assert.match(quoteSummary({ billing_enabled: true, custom: true, total_points: 3 }), /3 积分/);
});

test('headless QR login completes full SSO flow with per-origin cookie isolation and auto-refresh on timeout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tongjiagi-qr-'));
  const prevConfig = process.env.TONGJIAGI_CONFIG_DIR;
  process.env.TONGJIAGI_CONFIG_DIR = join(dir, 'config');
  const seenQr = [];
  let qrCalls = 0;
  let pollCalls = 0;
  let agiReceivedIamCookie = false;

  const iamServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/idp/oauth2/authorize') {
      res.writeHead(302, {
        'set-cookie': ['SESSION=iam-session-1; Path=/idp; HttpOnly', '_idp_authn_lc_key=lc-123; Path=/idp'],
        location: '/idp/authcenter/ActionAuthChain?entityId=SYS20260057&authnLcKey=lc-123',
      });
      res.end();
      return;
    }
    if (url.pathname === '/idp/authcenter/ActionAuthChain' && req.method === 'GET') {
      assert.match(req.headers.cookie || '', /SESSION=iam-session-1/);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`
        <form method="post" id="authen12Form" action="/idp/AuthnEngine?authnLcKey=lc-123&amp;entityId=SYS20260057"></form>
        <input id="authnLcKey" value="lc-123" />
        <script>$("#spAuthChainCode12").val("chain-code-12");</script>
      `);
      return;
    }
    if (url.pathname === '/idp/authcenter/getWechatQrpic' && req.method === 'POST') {
      qrCalls++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ epsessionId: `qr-tok-${qrCalls}`, imageEqId: 'data:image/png;base64,AAAA' }));
      return;
    }
    if (url.pathname === '/idp/authcenter/ActionAuthChain' && req.method === 'POST') {
      pollCalls++;
      assert.match(body, /spAuthChainCode=chain-code-12/);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (pollCalls === 1) {
        res.end(JSON.stringify({ loginFailed: 'true', authnErrorTip: '微信二维码超时' }));
      } else {
        res.end(JSON.stringify({ loginFailed: 'false' }));
      }
      return;
    }
    if (url.pathname === '/idp/AuthnEngine' && req.method === 'POST') {
      assert.match(body, /qrCodeToken=qr-tok-2/);
      res.writeHead(302, { location: `${agiOrigin}/callback?code=oauth-code-1&state=st-1` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const agiServer = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if ((req.headers.cookie || '').includes('iam-session-1')) agiReceivedIamCookie = true;
    if (url.pathname === '/api/v1/auth/sso/discover') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: { redirect_url: `${iamOrigin}/idp/oauth2/authorize` } }));
      return;
    }
    if (url.pathname === '/callback') {
      assert.equal(url.searchParams.get('code'), 'oauth-code-1');
      res.writeHead(302, { location: '/sso/callback?token=qr-platform-jwt' });
      res.end();
      return;
    }
    if (url.pathname === '/api/v1/auth/me') {
      assert.equal(req.headers.authorization, 'Bearer qr-platform-jwt');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: { id: 42, username: '2400001', real_name: '同济用户' } }));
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
  const agiOrigin = `http://127.0.0.1:${agiServer.address().port}`;

  try {
    const qrFile = join(dir, 'qr.jpg');
    const result = await qrLogin({
      origin: agiOrigin,
      timeout: 30,
      qrOutput: qrFile,
      onQr: info => seenQr.push(info),
    });
    assert.equal(result.authenticated, true);
    assert.equal(result.user.name, '同济用户');
    assert.equal(qrCalls, 2);
    assert.equal(pollCalls, 2);
    assert.equal(seenQr.length, 2);
    assert.match(seenQr[1].url, /qrCodeToken=qr-tok-2/);
    assert.ok(seenQr[1].ascii.length > 20);
    assert.equal((await stat(qrFile)).mode & 0o777, 0o600);
    assert.equal(agiReceivedIamCookie, false);
    assert.equal((await readSession(agiOrigin, join(dir, 'config'))).token, 'qr-platform-jwt');
    assert.throws(() => extractIamContext('<html>empty</html>', 'https://iam.tongji.edu.cn/idp'), /无法从统一身份认证页面/);
  } finally {
    if (prevConfig === undefined) delete process.env.TONGJIAGI_CONFIG_DIR;
    else process.env.TONGJIAGI_CONFIG_DIR = prevConfig;
    await Promise.all([
      new Promise(r => iamServer.close(r)),
      new Promise(r => agiServer.close(r)),
    ]);
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI integration: auth, capabilities, generate, aliases, pending/retry, wait+output download', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tongjiagi-integration-'));
  const requests = [];
  let failSubmit = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://localhost');
    const json = req.headers['content-type']?.includes('application/json') ? JSON.parse(raw.toString()) : undefined;
    requests.push({ path: url.pathname, method: req.method, headers: req.headers, raw, json });
    assert.equal(req.headers.authorization, 'Bearer test-only-token');
    let data;
    if (url.pathname.endsWith('/templates')) {
      data = [textTemplate, imageTemplate, textToImageTemplate, editImageTemplate, musicTemplate, textTo3DTemplate, imageTo3DTemplate, futureTemplate];
    } else if (url.pathname.endsWith('/auth/me')) {
      data = { id: 1, username: 'test', real_name: '测试用户' };
    } else if (url.pathname.endsWith('/inputs')) {
      assert.match(req.headers['content-type'], /multipart\/form-data; boundary=/);
      assert.ok(raw.includes(Buffer.from('name="image"')));
      assert.ok(raw.includes(Buffer.from('image/png')));
      data = { path: 'aigc/inputs/test.png' };
    } else if (url.pathname.endsWith('/quote')) {
      data = { token: 'private-quote-token', total_points: 3, count: json.count };
    } else if (url.pathname.endsWith('/tasks') && req.method === 'POST') {
      if (failSubmit) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 503 }));
        return;
      }
      assert.equal(json.quote_token, 'private-quote-token');
      assert.match(json.idempotency_key, /^[\w-]{16,128}$/);
      data = { task_ids: [json.template_code === 'test-music' ? 9 : 7] };
    } else if (url.pathname.endsWith('/tasks/9/outputs/0')) {
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end('test-audio-bytes');
      return;
    } else if (url.pathname.endsWith('/outputs/0')) {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.end('test-video-bytes');
      return;
    } else if (url.pathname.endsWith('/tasks/9')) {
      data = { id: 9, status: 'succeeded', progress: 100, outputs: [{ filename: 'music.wav', mime: 'audio/wav' }] };
    } else if (url.pathname.endsWith('/tasks/7')) {
      data = { id: 7, status: 'succeeded', progress: 100, outputs: [{ filename: 'clip.mp4' }] };
    } else if (url.pathname.endsWith('/tasks')) {
      data = { total: 1, list: [{ id: 7, status: 'succeeded' }] };
    } else {
      res.writeHead(404);
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 200, data }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const configDir = join(dir, 'config');
  const run = (args, extraEnv = {}) =>
    exec(process.execPath, ['bin/tongji-agi.js', ...args, '--base-url', origin, '--json'], {
      cwd: process.cwd(),
      env: { ...process.env, TONGJIAGI_TOKEN: 'test-only-token', TONGJIAGI_CONFIG_DIR: configDir, ...extraEnv },
    });
  try {
    // Version & Help
    const ver = await exec(process.execPath, ['bin/tongji-agi.js', '--version'], { cwd: process.cwd() });
    assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);

    // Token login via stdin into isolated config dir
    const stdinConfig = join(dir, 'stdin-config');
    const loginOut = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['bin/tongji-agi.js', 'login', '--token-stdin', '--base-url', origin, '--json'], {
        cwd: process.cwd(),
        env: { ...process.env, TONGJIAGI_TOKEN: '', TONGJI_AGI_TOKEN: '', TONGJIAGI_CONFIG_DIR: stdinConfig },
      });
      let out = '';
      let err = '';
      child.stdout.on('data', chunk => (out += chunk));
      child.stderr.on('data', chunk => (err += chunk));
      child.on('close', code => (code === 0 ? resolve(out) : reject(new Error(err || `exit ${code}`))));
      child.stdin.end('Bearer test-only-token\n');
    });
    assert.equal(JSON.parse(loginOut).authenticated, true);
    assert.equal(JSON.parse(loginOut).user.name, '测试用户');
    const statusOut = await exec(process.execPath, ['bin/tongji-agi.js', 'auth', 'status', '--base-url', origin, '--json'], {
      cwd: process.cwd(),
      env: { ...process.env, TONGJIAGI_TOKEN: '', TONGJI_AGI_TOKEN: '', TONGJIAGI_CONFIG_DIR: stdinConfig },
    });
    assert.equal(JSON.parse(statusOut.stdout).authenticated, true);

    // Video text + trace + wait
    const trace = join(dir, 'requests.trace.jsonl');
    const created = await run(['video', 'text', '--workflow', 'test-text', '--prompt', 'private-text', '--param', 'duration=10秒', '--yes', '--trace', trace, '--wait']);
    assert.deepEqual(JSON.parse(created.stdout).task_ids, [7]);
    const post = requests.find(r => r.path.endsWith('/tasks') && r.method === 'POST');
    assert.equal(post.json.params.description, 'private-text');
    assert.equal(post.json.params.duration, '10秒');
    assert.ok(!(await readFile(trace, 'utf8')).includes('private-text'));

    // Image text + batch count limits
    const t2i = await run(['image', 'text', '--workflow', 'test-t2i', '--prompt', 'campus', '--yes']);
    assert.deepEqual(JSON.parse(t2i.stdout), { task_ids: [7] });
    assert.equal(requests.findLast(r => r.method === 'POST' && r.path.endsWith('/tasks')).json.template_code, 'test-t2i');
    const batch = await run(['image', 'text', '--workflow', 'test-t2i', '--prompt', 'campus', '--count', '10', '--dry-run']);
    assert.equal(JSON.parse(batch.stdout).payload.count, 10);
    await assert.rejects(run(['image', 'text', '--workflow', 'test-t2i', '--prompt', 'campus', '--count', '11', '--yes']), /整数/);
    await assert.rejects(run(['image', 'text', '--workflow', 'test-text', '--prompt', 'campus', '--yes']), /需要 t2i/);

    // Non-interactive requires --yes
    const before = requests.filter(r => r.method === 'POST' && r.path.endsWith('/tasks')).length;
    await assert.rejects(run(['video', 'text', '--workflow', 'test-text', '--prompt', 'x']), /--yes/);
    assert.equal(requests.filter(r => r.method === 'POST' && r.path.endsWith('/tasks')).length, before);

    // Image upload pre-validation & quote & i2v & i2i
    const badImage = join(dir, 'not-an-image.png');
    await writeFile(badImage, 'plain text');
    const uploadsBeforeBad = requests.filter(r => r.path.endsWith('/inputs')).length;
    await assert.rejects(run(['video', 'image', '--workflow', 'test-image', '--image', badImage, '--prompt', 'move', '--yes']), /PNG/);
    assert.equal(requests.filter(r => r.path.endsWith('/inputs')).length, uploadsBeforeBad);

    const image = join(dir, 'frame.png');
    await writeFile(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=', 'base64'));
    const quote = await run(['video', 'image', '--workflow', 'test-image', '--image', image, '--prompt', 'move', '--quote']);
    assert.equal(JSON.parse(quote.stdout).total_points, 3);
    assert.ok(!quote.stdout.includes('private-quote-token'));
    assert.equal(requests.filter(r => r.method === 'POST' && r.path.endsWith('/tasks')).length, before);
    const imageResult = await run(['video', 'image', '--workflow', 'test-image', '--image', image, '--prompt', 'move', '--yes']);
    assert.deepEqual(JSON.parse(imageResult.stdout), { task_ids: [7] });
    assert.equal(requests.findLast(r => r.method === 'POST' && r.path.endsWith('/tasks')).json.params.frame, 'aigc/inputs/test.png');

    const edited = await run(['image', 'image', '--workflow', 'test-i2i', '--image', image, '--prompt', 'rainy evening', '--yes']);
    assert.deepEqual(JSON.parse(edited.stdout), { task_ids: [7] });
    const editPost = requests.findLast(r => r.method === 'POST' && r.path.endsWith('/tasks')).json;
    assert.equal(editPost.template_code, 'test-i2i');
    assert.equal(editPost.params.frame, 'aigc/inputs/test.png');
    assert.equal(editPost.params.description, 'rainy evening');

    // Idempotent failure recovery & task pending
    failSubmit = true;
    const key = 'test-recover-key-1234';
    await assert.rejects(run(['video', 'text', '--workflow', 'test-text', '--prompt', 'retry-exactly', '--yes', '--idempotency-key', key]), /task retry/);
    const pendingList = JSON.parse((await run(['task', 'pending'])).stdout);
    assert.equal(pendingList.pending.length, 1);
    assert.equal(pendingList.pending[0].key, key);
    const pending = JSON.parse(await readFile(join(configDir, `submission-${key}.json`), 'utf8'));
    assert.equal(pending.payload.params.description, 'retry-exactly');
    failSubmit = false;
    await run(['task', 'retry', key, '--yes']);
    assert.deepEqual(await readdir(configDir), []);
    const repeated = requests.filter(r => r.json?.idempotency_key === key);
    assert.equal(repeated.length, 2);
    assert.deepEqual(repeated[0].json, repeated[1].json);

    // Download & no-clobber
    const result = join(dir, 'result.mp4');
    await run(['task', 'download', '7', '--output', result]);
    assert.equal(await readFile(result, 'utf8'), 'test-video-bytes');
    await assert.rejects(run(['task', 'download', '7', '--output', result]), /EEXIST/);
    assert.equal(await readFile(result, 'utf8'), 'test-video-bytes');
    assert.equal(JSON.parse((await run(['task', 'list'])).stdout).total, 1);

    // Music alias
    const music = await run(['music', 'generate', '--workflow', 'test-music', '--prompt', '[Verse]\n校园微风', '--param', 'tags=custom piano music', '--param', 'duration=20', '--yes', '--wait']);
    assert.deepEqual(JSON.parse(music.stdout).task_ids, [9]);
    assert.equal(JSON.parse(music.stdout).tasks[0].outputs[0].mime, 'audio/wav');
    const musicPost = requests.findLast(r => r.json?.template_code === 'test-music' && r.path.endsWith('/tasks')).json;
    assert.equal(musicPost.params.lyrics, '[Verse]\n校园微风');
    assert.equal(musicPost.params.tags, 'custom piano music');
    assert.equal(musicPost.params.duration, 20);
    await assert.rejects(run(['music', 'generate', '--workflow', 'test-text', '--prompt', 'music', '--yes']), /需要 t2a/);
    await assert.rejects(run(['music', 'generate', '--workflow', 'test-music', '--prompt', 'song', '--count', '2', '--yes']), /整数/);
    const audio = join(dir, 'result.wav');
    await run(['task', 'download', '9', '--output', audio]);
    assert.equal(await readFile(audio, 'utf8'), 'test-audio-bytes');

    // Capabilities, keyword search, generic generate (3D + future type + wait+output)
    const capabilities = JSON.parse((await run(['capabilities'])).stdout);
    assert.equal(capabilities.workflow_count, 8);
    assert.ok(capabilities.types.some(group => group.type === 'future_server_type'));
    const search = JSON.parse((await run(['workflows', 'list', '--keyword', 'New server'])).stdout);
    assert.equal(search[0].code, 'test-future');

    const autoOut = join(dir, 'auto-3d.bin');
    const generated3D = await run(['generate', '--workflow', 'test-t23d', '--prompt', 'a small tree', '--yes', '--wait', '--output', autoOut]);
    const generated3DData = JSON.parse(generated3D.stdout);
    assert.deepEqual(generated3DData.task_ids, [7]);
    assert.equal(generated3DData.saved, autoOut);
    assert.equal(await readFile(autoOut, 'utf8'), 'test-video-bytes');
    const modelPost = requests.findLast(r => r.path.endsWith('/tasks') && r.json?.template_code === 'test-t23d').json;
    assert.equal(modelPost.params.positive, 'a small tree');
    assert.equal(modelPost.params.resolution, 512);

    await run(['generate', '--workflow', 'test-i23d', '--image', image, '--yes']);
    assert.equal(requests.findLast(r => r.path.endsWith('/tasks') && r.json?.template_code === 'test-i23d').json.params.front, 'aigc/inputs/test.png');

    await run(['generate', '--workflow', 'test-future', '--prompt', 'use a new server capability', '--count', '2', '--yes']);
    const futurePost = requests.findLast(r => r.path.endsWith('/tasks') && r.json?.template_code === 'test-future').json;
    assert.equal(futurePost.params.instruction, 'use a new server capability');
    assert.equal(futurePost.count, 2);

    await assert.rejects(run(['generate', '--yes']), /--workflow/);
    await assert.rejects(run(['generate', '--workflow', 'test-t23d', '--prompt', 'model', '--param', 'resolution=2048', '--yes']), /最大值/);
    await assert.rejects(run(['generate', '--workflow', 'test-t23d', '--prompt', 'model', '--output', join(dir, 'x.bin'), '--yes']), /--wait/);
    await assert.rejects(run(['generate', '--workflow', 'test-t23d', '--prompt', 'model', '--count', '2', '--wait', '--output', join(dir, 'x.bin'), '--yes']), /单任务/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
