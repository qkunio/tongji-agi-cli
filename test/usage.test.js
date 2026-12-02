import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '../src/client.js';
import { getUsage, summarizeUsage, selectSubscription, formatUsage, formatReset } from '../src/usage.js';

const exec = promisify(execFile);
const reset = '2026-11-03T11:34:43+08:00';
const now = Date.parse('2026-10-27T08:00:00Z');
const plan = {
  id: 10,
  plan_id: 1,
  status: 'active',
  started_at: '2026-10-27T11:34:43+08:00',
  expires_at: '2126-10-27T11:34:43+08:00',
  plan: { name: 'Free', price_points: 0 },
};
const usage = {
  billing_mode: 'points',
  points_reset_cycle: 'week',
  points_included: 1000,
  points_period_used: 9.4,
  points_period_remaining: 990.6,
  next_reset_at: reset,
  text_week_used: 0,
  text_week_limit: 100000000,
  text_week_reset_at: reset,
  text_5h_used: 0,
  text_5h_limit: -1,
  text_5h_reset_at: '2026-10-27T16:34:43+08:00',
  image_used: 4,
  image_limit: 200,
  video_used: 12,
  video_limit: 240,
  audio_used: 0,
  audio_limit: 300,
  image_5h_limit: -1,
  video_5h_limit: -1,
  audio_5h_limit: -1,
};

test('usage matches the five screenshot meters and rounded remaining percentages', () => {
  assert.throws(() => new Client({}).subscriptionUsage('../other'), /套餐 ID/);
  const result = summarizeUsage(plan, usage);
  assert.deepEqual(
    result.quotas.map(row => row.key),
    ['points', 'text', 'image', 'video', 'audio'],
  );
  assert.deepEqual(
    result.quotas.map(row => row.remaining_percent),
    [99, 100, 98, 95, 100],
  );
  assert.deepEqual(
    result.quotas.map(row => row.remaining),
    [990.6, 100000000, 196, 228, 300],
  );
  assert.ok(result.quotas.every(row => row.next_reset_at === reset));
  assert.equal(result.subscription.name, 'Free');
  const output = formatUsage(result);
  assert.match(output, /990\.6 \/ 1,000 积分/);
  assert.match(output, /图片 · 本周期/);
  assert.match(output, /语音 · 本周期/);
  assert.match(output, /2026-11-03 11:34/);
  assert.match(output, /北京时间/);
  assert.ok(!output.includes('每 5 小时'));
});

test('explicit zero points balance is authoritative and negative balances are clamped', () => {
  const zero = summarizeUsage(plan, { ...usage, points_period_remaining: 0 }).quotas[0];
  assert.equal(zero.remaining, 0);
  assert.equal(zero.remaining_percent, 0);
  const fallback = summarizeUsage(plan, { ...usage, points_period_remaining: null }).quotas[0];
  assert.equal(fallback.remaining, 990.6);
  const overused = summarizeUsage(plan, { ...usage, image_used: 250 }).quotas.find(row => row.key === 'image');
  assert.equal(overused.remaining, 0);
  assert.equal(overused.remaining_percent, 0);
});

test('unlimited and hidden quotas never appear as an exhausted allowance', () => {
  const result = summarizeUsage(plan, { ...usage, image_limit: 0, audio_limit: -1 });
  const image = result.quotas.find(row => row.key === 'image');
  assert.equal(image.unlimited, true);
  assert.equal(image.remaining, null);
  assert.equal(image.remaining_percent, null);
  assert.ok(!result.quotas.some(row => row.key === 'audio'));
  assert.match(formatUsage(result), /图片 · 本周期 +不限/);
});

test('missing usage values remain unknown and five-hour reset fields match the page', () => {
  const result = summarizeUsage(plan, { ...usage, video_used: undefined, text_5h_limit: 1000, text_5h_used: 100, image_5h_limit: 20, image_5h_used: 4 });
  const video = result.quotas.find(row => row.key === 'video');
  assert.equal(video.remaining, null);
  assert.equal(video.remaining_percent, null);
  const hourly = result.quotas.find(row => row.key === 'image_5h');
  assert.equal(hourly.remaining, 16);
  assert.equal(hourly.next_reset_at, usage.text_5h_reset_at);
  assert.equal(result.quotas.find(row => row.key === 'text_5h').remaining_percent, 90);
});

test('current plan selection follows page mode, expiration, recency and ID priority', () => {
  const paid = { ...plan, id: 11, started_at: '2026-10-26T00:00:00Z', plan: { name: 'Paid', price_points: 10 } };
  const expired = { ...paid, id: 12, expires_at: '2026-10-27T07:59:59Z', plan: { price_points: 999 } };
  const suspended = { ...paid, id: 13, status: 'suspended', plan: { price_points: 999 } };
  const invalid = { ...paid, id: 14, expires_at: 'invalid' };
  const plans = [paid, plan, expired, suspended, invalid];
  assert.equal(selectSubscription(plans, 'points', now).id, plan.id);
  assert.equal(selectSubscription(plans, 'subscription', now).id, paid.id);
  assert.equal(selectSubscription([plan, { ...plan, id: 15 }], 'points', now).id, 15);
  assert.equal(selectSubscription([expired, suspended], 'points', now), null);
});

test('subscription billing uses lifetime meters without inventing cycle resets', () => {
  const result = summarizeUsage(plan, { ...usage, billing_mode: 'subscription' });
  assert.ok(!result.quotas.some(row => row.key === 'points'));
  assert.equal(result.quotas.find(row => row.key === 'image').label, '图片 · 有效期');
  assert.equal(result.quotas.find(row => row.key === 'image').next_reset_at, null);
  assert.equal(result.quotas.find(row => row.key === 'text').label, '文本 · 每 7 天');
  assert.equal(formatReset('2026-11-03T03:34:43Z'), '2026-11-03 11:34');
  assert.equal(formatReset('invalid'), '—');
});

test('no active subscription returns a clear empty result without additional requests', async () => {
  const result = await getUsage({ subscriptions: async () => ({ list: [] }) }, { now });
  assert.deepEqual(result, { subscription: null, quotas: [] });
  assert.equal(formatUsage(result), '当前没有有效套餐。');
  await assert.rejects(getUsage({ subscriptions: async () => ({}) }), /列表响应/);
});

test('usage chooses the same active subscription as the site when several are present', async () => {
  let requested;
  const paid = { ...plan, id: 11, plan: { price_points: 100 }, started_at: '2026-10-26T00:00:00Z' };
  const result = await getUsage(
    {
      subscriptions: async () => ({ list: [paid, plan] }),
      billingOverview: async () => ({ mode: 'points' }),
      subscriptionUsage: async id => {
        requested = id;
        return usage;
      },
    },
    { now },
  );
  assert.equal(requested, plan.id);
  assert.equal(result.subscription.id, plan.id);
});

test('CLI usage reads only subscription endpoints and supports human and JSON output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tongjiagi-usage-test-'));
  const requests = [];
  let unauthorized = false;
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push({ method: req.method, path: url.pathname });
    assert.equal(req.method, 'GET');
    assert.equal(req.headers.authorization, 'Bearer test-usage-only');
    res.setHeader('content-type', 'application/json');
    if (unauthorized) {
      res.writeHead(401);
      res.end('{}');
      return;
    }
    let data;
    if (url.pathname === '/api/v1/my-coding-plans') {
      assert.equal(url.searchParams.get('page'), '1');
      assert.equal(url.searchParams.get('page_size'), '100');
      data = { total: 1, list: [plan] };
    } else if (url.pathname === '/api/v1/my-coding-plans/10/usage') {
      data = usage;
    } else {
      res.writeHead(404);
      res.end('{}');
      return;
    }
    res.end(JSON.stringify({ code: 200, data }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const run = flags =>
    exec(process.execPath, ['bin/tongji-agi.js', 'usage', '--base-url', origin, ...flags], {
      env: { ...process.env, TONGJIAGI_TOKEN: 'test-usage-only', TZ: 'UTC' },
    });
  try {
    const trace = join(dir, 'usage.trace.jsonl');
    const text = (await run(['--trace', trace])).stdout;
    assert.match(text, /990\.6 \/ 1,000 积分/);
    assert.match(text, /2026-11-03 11:34/);
    const events = (await readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(events[1].path, '/api/v1/my-coding-plans/:id/usage');
    const data = JSON.parse((await run(['--json'])).stdout);
    assert.equal(data.quotas[0].remaining, 990.6);
    assert.equal(data.quotas[0].next_reset_at, reset);
    assert.deepEqual(
      requests.map(row => row.path),
      ['/api/v1/my-coding-plans', '/api/v1/my-coding-plans/10/usage', '/api/v1/my-coding-plans', '/api/v1/my-coding-plans/10/usage'],
    );
    unauthorized = true;
    await assert.rejects(run(['--json']), /登录已失效/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
