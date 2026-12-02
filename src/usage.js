// These are the same meters and reset fields used by MySubscriptions. A -1
// limit hides a meter; 0 means unlimited. Values are never inferred as free
// when an API field is missing.
function numeric(value) {
  if (!['number', 'string'].includes(typeof value) || (typeof value === 'string' && !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function timestamp(value) {
  if (typeof value !== 'string' || !value || !Number.isFinite(Date.parse(value))) return null;
  return value;
}

export function selectSubscription(plans, mode, now = Date.now()) {
  const active = plans.filter(plan => plan.status === 'active' && timestamp(plan.expires_at) && Date.parse(plan.expires_at) > now);
  const price = plan => numeric(plan.plan?.price_points ?? plan.points_cost) ?? 0;
  const started = plan => Date.parse(plan.started_at) || 0;
  return (
    active.sort((a, b) => (mode === 'points' ? 0 : price(b) - price(a)) || started(b) - started(a) || Number(b.id) - Number(a.id))[0] ||
    null
  );
}

export function summarizeUsage(subscription, usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) throw new Error('套餐用量响应格式无法识别');
  const points = usage.billing_mode === 'points';
  const period = points ? '本周期' : '有效期';
  const reset = points ? usage.next_reset_at : null;
  const meters = [];
  if (points && numeric(usage.points_included) > 0) {
    meters.push({
      key: 'points',
      label: '积分 · 本周期',
      unit: '积分',
      used: usage.points_period_used,
      limit: usage.points_included,
      remaining: usage.points_period_remaining,
      reset: usage.next_reset_at,
    });
  }
  meters.push(
    { key: 'text_5h', label: '文本 · 每 5 小时', unit: 'token', used: usage.text_5h_used, limit: usage.text_5h_limit, reset: usage.text_5h_reset_at },
    {
      key: 'text',
      label: points && usage.points_reset_cycle === 'week' ? '文本 · 本周期' : '文本 · 每 7 天',
      unit: 'token',
      used: usage.text_week_used,
      limit: usage.text_week_limit,
      reset: usage.text_week_reset_at,
    },
    { key: 'image', label: `图片 · ${period}`, unit: '张', used: usage.image_used, limit: usage.image_limit, reset },
    { key: 'video', label: `视频 · ${period}`, unit: '秒', used: usage.video_used, limit: usage.video_limit, reset },
    { key: 'audio', label: `语音 · ${period}`, unit: '秒', used: usage.audio_used, limit: usage.audio_limit, reset },
    { key: 'image_5h', label: '图片 · 每 5 小时', unit: '张', used: usage.image_5h_used, limit: usage.image_5h_limit, reset: usage.text_5h_reset_at },
    { key: 'video_5h', label: '视频 · 每 5 小时', unit: '秒', used: usage.video_5h_used, limit: usage.video_5h_limit, reset: usage.text_5h_reset_at },
    { key: 'audio_5h', label: '语音 · 每 5 小时', unit: '秒', used: usage.audio_5h_used, limit: usage.audio_5h_limit, reset: usage.text_5h_reset_at },
  );
  const quotas = meters
    .filter(meter => numeric(meter.limit) !== null && numeric(meter.limit) >= 0)
    .map(meter => {
      const limit = numeric(meter.limit);
      const used = numeric(meter.used);
      const unlimited = limit === 0;
      const explicit = meter.key === 'points' ? numeric(meter.remaining) : null;
      const remaining = unlimited ? null : explicit !== null ? Math.max(0, explicit) : used === null ? null : Math.max(0, limit - used);
      return {
        key: meter.key,
        label: meter.label,
        unit: meter.unit,
        used,
        limit,
        remaining,
        unlimited,
        remaining_percent: unlimited || remaining === null ? null : Math.min(100, Math.max(0, Math.round((remaining / limit) * 100))),
        next_reset_at: timestamp(meter.reset),
      };
    });
  return {
    subscription: {
      id: subscription.id,
      plan_id: subscription.plan_id,
      name: subscription.plan?.name || `套餐#${subscription.plan_id}`,
      status: subscription.status,
      billing_mode: usage.billing_mode,
      started_at: subscription.started_at,
      expires_at: subscription.expires_at,
      reset_cycle: usage.points_reset_cycle || null,
      next_reset_at: timestamp(usage.next_reset_at),
    },
    quotas,
  };
}

export async function getUsage(client, { now = Date.now() } = {}) {
  // Match the page's active-plan selection, including price priority when the
  // site uses subscription billing and recency when it uses points billing.
  const plans = await client.subscriptions();
  if (!Array.isArray(plans?.list)) throw new Error('套餐列表响应格式无法识别');
  const active = plans.list.filter(plan => plan.status === 'active' && timestamp(plan.expires_at) && Date.parse(plan.expires_at) > now);
  if (!active.length) return { subscription: null, quotas: [] };
  const mode = active.length > 1 ? (await client.billingOverview()).mode : undefined;
  const subscription = selectSubscription(active, mode, now);
  return summarizeUsage(subscription, await client.subscriptionUsage(subscription.id));
}

export function formatReset(value) {
  if (!timestamp(value)) return '—';
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(value));
}

function amount(value) {
  if (value === null) return '未知';
  if (value > 0 && value < 0.0001) return '<0.0001';
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 }).format(value);
}

function width(text) {
  return [...text].reduce((sum, char) => sum + (char.codePointAt(0) >= 0x1100 && char !== '—' && char !== '·' ? 2 : 1), 0);
}

export function formatUsage(result) {
  if (!result.subscription) return '当前没有有效套餐。';
  const table = [
    ['项目', '剩余 / 总量', '剩余比例', '下次重置时间（北京时间）'],
    ...result.quotas.map(quota => [
      quota.label,
      quota.unlimited ? '不限' : `${amount(quota.remaining)} / ${amount(quota.limit)} ${quota.unit}`,
      quota.remaining_percent === null ? '—' : `${quota.remaining_percent}%`,
      quota.unlimited ? '—' : formatReset(quota.next_reset_at),
    ]),
  ];
  const sizes = table[0].map((_, column) => Math.max(...table.map(row => width(row[column]))));
  const lines = table.map(row =>
    row.map((cell, column) => (column === row.length - 1 ? cell : cell + ' '.repeat(sizes[column] - width(cell) + 2))).join(''),
  );
  const header = `当前套餐：${result.subscription.name}`;
  return [header, ...lines, ...(result.quotas.length ? [] : ['套餐额度数据暂不可用。'])].join('\n');
}
