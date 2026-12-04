import { parseArgs } from 'node:util';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client, inspectImage, taskId, agentId } from './client.js';
import { normalizeOrigin, readSession, logout, privateDir, listPendingSubmissions, tokenExpiresWithin } from './session.js';
import { createTrace } from './trace.js';
import { buildParams, schemaOf } from './params.js';
import { browserLogin, tokenLogin } from './login.js';
import { qrLogin } from './qr-login.js';
import { IamSessionExpiredError, silentRefresh, keepaliveSession, parseDurationSeconds } from './iam-auth.js';
import { getUsage, formatUsage } from './usage.js';
import { GENERATION_ALIASES, filterWorkflows, describeCapabilities } from './workflows.js';
import {
  listAgents,
  formatAgentList,
  formatAgentStatus,
  startAgent,
  stopAgent,
  runAgent,
  keepaliveAgents,
  formatKeepaliveProbe,
  phaseInfo,
} from './agent.js';

const HELP = `tongji-agi — 同济大学人工智能服务平台 CLI（Node.js >= 22）

认证与账户：
  tongji-agi login [--browser chrome|msedge|chromium] [--trace FILE] [--observe 120]
  tongji-agi login --qr [--qr-output FILE] [--timeout 300]
  tongji-agi login --token-stdin
  tongji-agi auth status
  tongji-agi auth refresh [--fallback-qr] [--qr-output FILE] [--timeout 300]
  tongji-agi auth keepalive [--interval 45m] [--retries 3] [--fallback-qr] [--qr-output FILE]
  tongji-agi logout
  tongji-agi quota
  tongji-agi usage [--json]

智能体管理与运行：
  tongji-agi agent list [--status running|stopped|pending|error] [--keyword TEXT] [--json]
  tongji-agi agent status ID [--json]
  tongji-agi agent start ID [--no-wait] [--interval 3] [--timeout 300]
  tongji-agi agent stop ID [--no-wait] [--interval 3] [--timeout 300]
  tongji-agi agent keepalive [ID ...] [--interval 15m] [--auth-interval 45m] [--no-auth-refresh]
             [--no-wait] [--retries 3] [--once] [--json]
  tongji-agi agent run ID [--prompt "指令" | "指令"] [--session SID] [--file PATH]
             [--auto-start] [--no-wait] [--approve allow_once|allow_always|deny] [--timeout 3600]

工作流发现与统一生成：
  tongji-agi capabilities
  tongji-agi workflows list [--type TYPE] [--keyword TEXT]
  tongji-agi workflows show CODE
  tongji-agi generate --workflow CODE [--prompt "描述"] [--image ./a.png] [--param key=value]

兼容快捷命令：
  tongji-agi video text --workflow CODE --prompt "描述" [--param key=value]
  tongji-agi video image --workflow CODE --image ./image.png --prompt "描述"
  tongji-agi image text --workflow CODE --prompt "描述" [--param key=value]
  tongji-agi image image --workflow CODE --image ./image.png --prompt "编辑指令"
  tongji-agi music generate --workflow CODE --prompt "描述或歌词" [--param tags=风格]

任务管理：
  tongji-agi task list [--status succeeded] [--type t2v] [--workflow CODE] [--page 1] [--page-size 20]
  tongji-agi task get ID
  tongji-agi task details ID
  tongji-agi task wait ID [--interval 5] [--timeout 3600]
  tongji-agi task download ID --output ./result.mp4 [--index 0]
  tongji-agi task cancel ID
  tongji-agi task pending
  tongji-agi task retry ID [--yes] [--wait] [--output FILE]

生成选项：
  --params FILE            JSON 参数对象
  --param key=value        多次使用；大整数使用 JSON 字符串，例如 seed='"1234567890123456789"'
  --input key=FILE         多图片输入，多次使用
  --preset ID              使用工作流的已验证参数组合
  --count N                生成数量，默认 1
  --dry-run                仅本地构造请求，不上传图片、不报价、不提交
  --quote                  上传必要图片后只获取报价，不提交任务
  --yes                    接受本次报价，适合脚本；默认交互确认
  --wait                   提交后等待完成
  --output FILE            与 --wait 搭配，完成后自动下载输出（仅单任务）
  --index N                下载输出索引，默认 0
  --request-id ID          指定请求编号，失败时用 task retry ID 恢复（兼容 --idempotency-key）

通用选项：--json --trace FILE --base-url HTTPS_ORIGIN --version (-v) --help (-h)
凭证：~/.config/tongjiagi/session.json（0600，含可选 IAM 静默续签会话），或 TONGJIAGI_TOKEN / TONGJI_AGI_TOKEN 环境变量。
TONGJIAGI_CONFIG_DIR / TONGJI_AGI_CONFIG_DIR 可覆盖配置目录。支持 auth refresh / auth keepalive 自动续签。`;

const OPTION_TYPES = {
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  json: { type: 'boolean' },
  yes: { type: 'boolean' },
  wait: { type: 'boolean' },
  'no-wait': { type: 'boolean' },
  'auto-start': { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  quote: { type: 'boolean' },
  'token-stdin': { type: 'boolean' },
  qr: { type: 'boolean' },
  'fallback-qr': { type: 'boolean' },
  once: { type: 'boolean' },
  'no-auth-refresh': { type: 'boolean' },
  'qr-output': { type: 'string' },
  trace: { type: 'string' },
  browser: { type: 'string' },
  observe: { type: 'string' },
  timeout: { type: 'string' },
  interval: { type: 'string' },
  'auth-interval': { type: 'string' },
  retries: { type: 'string' },
  'max-runs': { type: 'string' },
  'base-url': { type: 'string' },
  type: { type: 'string' },
  keyword: { type: 'string' },
  status: { type: 'string' },
  page: { type: 'string' },
  'page-size': { type: 'string' },
  workflow: { type: 'string' },
  prompt: { type: 'string' },
  image: { type: 'string' },
  params: { type: 'string' },
  preset: { type: 'string' },
  count: { type: 'string' },
  output: { type: 'string' },
  index: { type: 'string' },
  'request-id': { type: 'string' },
  'idempotency-key': { type: 'string' },
  session: { type: 'string' },
  approve: { type: 'string' },
  file: { type: 'string', multiple: true },
  param: { type: 'string', multiple: true },
  input: { type: 'string', multiple: true },
};

export function numberOption(value, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const result = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max) {
    throw new Error(`数值参数必须是 ${min}～${max} 的整数`);
  }
  return result;
}

export async function waitForTask(client, id, { interval = 5, timeout = 3600, signal, onProgress = () => {} } = {}) {
  const until = Date.now() + timeout * 1000;
  const active = new Set(['queued', 'submitted', 'running', 'moderating']);
  let failures = 0;
  while (Date.now() < until) {
    try {
      const task = await client.task(id);
      failures = 0;
      onProgress(task);
      if (!active.has(task.status)) {
        if (task.status === 'succeeded') return task;
        const error = new Error(`任务 ${id} 已结束，状态：${task.status}。运行 task get ${id} 查看详情。`);
        error.exitCode = 2;
        throw error;
      }
      await sleep(interval * 1000, undefined, { signal });
    } catch (error) {
      if (![429, 502, 503, 504].includes(error.status) || ++failures > 5) throw error;
      await sleep(
        Math.min(Math.max(error.retryAfter || 0, interval * 1000 * 2 ** failures), Math.max(0, until - Date.now())),
        undefined,
        { signal },
      );
    }
  }
  throw new Error(`等待超时；任务仍在服务端运行，使用 task get ${id} 查看`);
}

export async function confirmQuote(quote, yes, signal) {
  if (yes) return;
  if (!process.stdin.isTTY) throw new Error('提交任务需确认报价；脚本中请显式传 --yes，或用 --quote 仅报价');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`${quoteSummary(quote)}。确认生成？[y/N] `, { signal });
    if (!/^y(es)?$/i.test(answer.trim())) throw new Error('已取消提交');
  } finally {
    rl.close();
  }
}

export function quoteSummary(quote) {
  if (quote.billing_enabled && !quote.custom) {
    return `本次 ${quote.count ?? 1} 个任务，按平台实际产出/运行用量结算；报价中的 ${quote.total_points ?? 0} 不代表免费`;
  }
  return `本次 ${quote.count ?? 1} 个任务，报价 ${quote.total_points ?? '未知'} 积分（最终以平台结算为准）`;
}

function keyOf(key) {
  if (!/^[\w-]{16,128}$/.test(key)) throw new Error('请求编号必须为 16～128 位字母、数字、下划线或连字符');
  return key;
}

async function pendingFile(key) {
  return join(await privateDir(), `submission-${keyOf(key)}.json`);
}

export async function submitQuoted(client, payload, { yes = false, key = randomUUID(), retry = false, signal } = {}) {
  keyOf(key);
  const quote = await client.quote(payload);
  if (typeof quote.token !== 'string' || !quote.token) throw new Error('报价响应缺少 token，未提交任务');
  console.error(quoteSummary(quote));
  await confirmQuote(quote, yes, signal);
  const user = await client.me();
  const file = await pendingFile(key);
  if (!retry) {
    try {
      await writeFile(
        file,
        JSON.stringify({ origin: client.origin, user_id: user.id, payload, key, created_at: new Date().toISOString() }),
        { mode: 0o600, flag: 'wx' },
      );
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error(`此请求编号已有待恢复任务，请运行 task retry ${key}`);
      throw error;
    }
  }
  console.error(`请求编号：${key}`);
  try {
    // Never automatically retry a task POST: an interrupted response may still
    // represent a successful, billable submission.
    const result = await client.submit({ ...payload, quote_token: quote.token, idempotency_key: key });
    await rm(file, { force: true });
    return result;
  } catch (error) {
    console.error(`已保留原始参数；恢复请运行：tongji-agi task retry ${key}`);
    throw error;
  }
}

async function getWorkflow(client, code) {
  if (!code) throw new Error('请用 --workflow 指定工作流；先运行 workflows list');
  const templates = await client.templates();
  if (!Array.isArray(templates)) throw new Error('工作流列表响应格式无法识别');
  const template = templates.find(t => t.code === code);
  if (!template) throw new Error(`工作流不存在或无访问权限：${code}`);
  return template;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function packageVersion() {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  return pkg.version;
}

async function finishWaitAndDownload(client, result, opts, signal) {
  const taskIds = result.task_ids;
  if (!Array.isArray(taskIds) || !taskIds.length) {
    throw new Error('提交响应缺少 task_ids，请用 task list 检查');
  }
  const tasks = await Promise.all(taskIds.map(task => waitForTask(client, task, waitOptions(opts, signal))));
  const response = { ...result, tasks };
  if (opts.output) {
    if (taskIds.length !== 1) {
      throw new Error('--output 仅支持单任务生成；多任务请分别使用 task download');
    }
    const index = numberOption(opts.index, 0, 0);
    response.saved = await client.download(taskId(taskIds[0]), index, resolve(opts.output));
  }
  return response;
}

async function runGeneration(client, opts, { alias, expectedType, maxCount, signal }) {
  const template = await getWorkflow(client, opts.workflow);
  if (expectedType && template.type !== expectedType) {
    throw new Error(`工作流类型与 ${alias} 不匹配（需要 ${expectedType}）`);
  }
  const count = numberOption(opts.count, 1, 1, maxCount);
  if (opts.output && !opts.wait) throw new Error('--output 需与 --wait 一起使用，或在提交后运行 task download');
  if (opts.output && count > 1) throw new Error('--output 仅支持单任务生成（--count 1）；多任务请使用 task download');
  if (opts.index !== undefined) numberOption(opts.index, 0, 0);

  const { params, files, schema } = await buildParams(template, opts);
  const payload = { template_code: template.code, params, count };
  if (opts['dry-run']) return { dry_run: true, payload, local_images: files };

  // Validate every local image (existence, size, magic bytes) before uploading any of them.
  for (const [key, file] of Object.entries(files)) {
    const field = schema.find(p => p.key === key);
    const max = Math.min(field.max_size_mb || 10, 10);
    await inspectImage(file, max);
  }
  for (const [key, file] of Object.entries(files)) {
    const field = schema.find(p => p.key === key);
    const uploaded = await client.upload(file, Math.min(field.max_size_mb || 10, 10));
    params[key] = uploaded.path;
  }
  if (opts.quote) {
    const { token, ...quote } = await client.quote(payload);
    return { ...quote, settlement_note: quoteSummary(quote) };
  }
  const result = await submitQuoted(client, payload, {
    yes: opts.yes,
    key: opts['request-id'] ?? opts['idempotency-key'],
    signal,
  });
  if (opts.wait) return finishWaitAndDownload(client, result, opts, signal);
  return result;
}

export async function main(args = process.argv.slice(2)) {
  const { values: opts, positionals: pos } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: OPTION_TYPES,
  });
  if (opts.version) {
    console.log(await packageVersion());
    return;
  }
  if (opts.help || pos.length === 0) {
    console.log(HELP);
    return;
  }
  const origin = normalizeOrigin(opts['base-url']);
  const trace = await createTrace(opts.trace);
  const print = value => console.log(JSON.stringify(value, null, opts.json ? 0 : 2));
  const controller = new AbortController();
  const onInterrupt = () => controller.abort();
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onInterrupt);
  try {
    const [command, action, id] = pos;
    if (command === 'login' || (command === 'auth' && action === 'login')) {
      if (opts['token-stdin']) {
        const token = await readStdin();
        print(await tokenLogin({ origin, token, trace, signal: controller.signal }));
      } else if (opts.qr) {
        print(
          await qrLogin({
            origin,
            timeout: numberOption(opts.timeout, 300, 1, 1800),
            qrOutput: opts['qr-output'] ? resolve(opts['qr-output']) : undefined,
            trace,
            signal: controller.signal,
          }),
        );
      } else {
        print(
          await browserLogin({
            origin,
            browser: opts.browser || 'chrome',
            timeout: numberOption(opts.timeout, 300, 1, 1800),
            observe: numberOption(opts.observe, 0, 0, 3600),
            trace,
            signal: controller.signal,
          }),
        );
      }
      return;
    }
    if (command === 'logout' || (command === 'auth' && action === 'logout')) {
      await logout();
      print({ logged_out: true, note: '已移除本机凭证与统一认证会话；不注销浏览器中的网站会话' });
      return;
    }
    if (command === 'auth' && action === 'refresh') {
      if (process.env.TONGJIAGI_TOKEN || process.env.TONGJI_AGI_TOKEN) {
        console.error('提示：当前环境设置了 TONGJIAGI_TOKEN / TONGJI_AGI_TOKEN，静默续签仅更新本机 session.json。');
      }
      try {
        print(await silentRefresh({ origin, trace, signal: controller.signal }));
      } catch (error) {
        if ((error instanceof IamSessionExpiredError || error.code === 'IAM_SESSION_EXPIRED') && opts['fallback-qr']) {
          console.error('统一身份认证会话已失效，自动切回微信/企业微信扫码登录...');
          print(
            await qrLogin({
              origin,
              timeout: numberOption(opts.timeout, 300, 1, 1800),
              qrOutput: opts['qr-output'] ? resolve(opts['qr-output']) : undefined,
              trace,
              signal: controller.signal,
            }),
          );
          return;
        }
        throw error;
      }
      return;
    }
    if (command === 'auth' && action === 'keepalive') {
      const parsedOrigin = new URL(origin);
      const isLocal = ['127.0.0.1', 'localhost', '[::1]'].includes(parsedOrigin.hostname);
      const intervalSec = parseDurationSeconds(opts.interval, 2700, { minSec: isLocal ? 1 : 60, maxSec: 86400 });
      if (intervalSec > 3600) {
        console.error('提示：实测同济 IAM 空闲超时在 62～120 分钟之间，建议将 --interval 设为 30m～45m。');
      }
      const retries = numberOption(opts.retries, 3, 0, 20);
      const maxRuns = opts['max-runs'] !== undefined ? numberOption(opts['max-runs'], 1, 1, Number.MAX_SAFE_INTEGER) : Infinity;
      const summary = await keepaliveSession({
        origin,
        intervalMs: intervalSec * 1000,
        retries,
        retryBackoffMs: isLocal ? [50, 100, 200] : [15000, 45000, 120000],
        maxRuns,
        fallbackQr: Boolean(opts['fallback-qr']),
        onFallbackQr: async () => {
          console.error('统一身份认证会话已失效，自动切回微信/企业微信扫码登录...');
          return qrLogin({
            origin,
            timeout: numberOption(opts.timeout, 300, 1, 1800),
            qrOutput: opts['qr-output'] ? resolve(opts['qr-output']) : undefined,
            trace,
            signal: controller.signal,
          });
        },
        onRefresh: ({ run, result }) => {
          if (opts.json) {
            console.log(JSON.stringify({ run, at: new Date().toISOString(), ...result }));
          } else {
            console.error(
              `[${new Date().toISOString()}] 静默续签成功（第 ${run} 次），新凭证有效期至 ${result.expires_at || '未知'}`,
            );
          }
        },
        onRetry: ({ attempt, retries: maxRetries, delayMs, error }) => {
          console.error(
            `[${new Date().toISOString()}] 续签遇到网络异常（${error.message}），${Math.max(1, Math.round(delayMs / 1000))} 秒后重试（${attempt}/${maxRetries}）...`,
          );
        },
        trace,
        signal: controller.signal,
      });
      if (summary.stopped && !opts.json) {
        console.error('已停止自动保活。');
      }
      return;
    }

    let session = await readSession(origin);
    const canSilentRefresh = () => !session.from_env && Boolean(session.iam?.cookies?.length);
    const trySilentRefresh = async () => {
      if (!canSilentRefresh()) return null;
      try {
        await silentRefresh({ origin, trace, signal: controller.signal });
        session = await readSession(origin, undefined, { ignoreEnv: true });
        console.error('平台凭证已自动静默续签。');
        return session.token;
      } catch {
        return null;
      }
    };
    if (canSilentRefresh() && tokenExpiresWithin(session, 300)) {
      await trySilentRefresh();
    }
    const client = new Client({
      origin,
      token: session.token,
      trace,
      signal: controller.signal,
      onUnauthorized: canSilentRefresh() ? trySilentRefresh : undefined,
    });

    if (command === 'auth' && action === 'status') {
      const user = await client.me();
      print({
        authenticated: true,
        origin,
        user: { id: user.id, username: user.username, name: user.real_name || user.name },
        expires_at: session.expires_at ?? null,
        iam_session: Boolean(session.iam?.cookies?.length),
        iam_last_refresh_at: session.iam?.last_refresh_at ?? null,
      });
    } else if (command === 'quota') {
      print(await client.quota());
    } else if (command === 'usage') {
      const usage = await getUsage(client);
      if (opts.json) print(usage);
      else console.log(formatUsage(usage));
    } else if (command === 'capabilities') {
      print(describeCapabilities(await client.templates()));
    } else if (command === 'workflows' && action === 'list') {
      const templates = filterWorkflows(await client.templates(), { type: opts.type, keyword: opts.keyword });
      print(
        templates.map(t => ({
          code: t.code,
          name: t.name,
          type: t.type,
          driver_model: t.driver_model,
          safety_required: t.safety_required,
        })),
      );
    } else if (command === 'workflows' && action === 'show') {
      if (!id) throw new Error('请指定工作流 CODE；先运行 workflows list');
      const template = await getWorkflow(client, id);
      print({ ...template, param_schema: schemaOf(template) });
    } else if (command === 'generate') {
      print(await runGeneration(client, opts, { maxCount: Number.MAX_SAFE_INTEGER, signal: controller.signal }));
    } else if (GENERATION_ALIASES.has(`${command} ${action}`)) {
      const alias = `${command} ${action}`;
      const { type, maxCount } = GENERATION_ALIASES.get(alias);
      print(await runGeneration(client, opts, { alias, expectedType: type, maxCount, signal: controller.signal }));
    } else if (command === 'agent') {
      if (action === 'list') {
        const agents = await listAgents(client, { status: opts.status, keyword: opts.keyword });
        if (opts.json) print(agents);
        else console.log(formatAgentList(agents));
      } else if (action === 'status' || action === 'get') {
        const workbench = await client.agentWorkbench(agentId(id));
        if (opts.json) print({ agent: workbench.agent, runtime: workbench.runtime });
        else console.log(formatAgentStatus(workbench));
      } else if (action === 'start') {
        const result = await startAgent(client, agentId(id), {
          wait: !opts['no-wait'],
          interval: numberOption(opts.interval, 3, 1, 300),
          timeout: numberOption(opts.timeout, 300, 1, 3600),
          signal: controller.signal,
          onProgress: agent => console.error(`智能体 ${agent.id}：${phaseInfo(agent.phase).label}（${agent.phase}）`),
        });
        print({
          id: result.id,
          name: result.name,
          phase: result.phase,
          already_running: result.already_running,
        });
      } else if (action === 'stop') {
        const result = await stopAgent(client, agentId(id), {
          wait: !opts['no-wait'],
          interval: numberOption(opts.interval, 3, 1, 300),
          timeout: numberOption(opts.timeout, 300, 1, 3600),
          signal: controller.signal,
          onProgress: agent => console.error(`智能体 ${agent.id}：${phaseInfo(agent.phase).label}（${agent.phase}）`),
        });
        print({
          id: result.id,
          name: result.name,
          phase: result.phase,
          already_stopped: result.already_stopped,
        });
      } else if (action === 'keepalive') {
        const targetIds = pos.slice(2);
        const parsedOrigin = new URL(origin);
        const isLocal = ['127.0.0.1', 'localhost', '[::1]'].includes(parsedOrigin.hostname);
        const intervalSec = parseDurationSeconds(opts.interval, 900, { minSec: isLocal ? 1 : 60, maxSec: 86400 });
        const authRefreshEnabled = !opts['no-auth-refresh'] && canSilentRefresh();
        const authIntervalSec = authRefreshEnabled
          ? parseDurationSeconds(opts['auth-interval'], 2700, { minSec: isLocal ? 1 : 60, maxSec: 86400 })
          : 0;
        if (authRefreshEnabled && authIntervalSec > 3600) {
          console.error('提示：实测同济 IAM 空闲超时在 62～120 分钟之间，建议将 --auth-interval 设为 30m～45m。');
        }
        const retries = numberOption(opts.retries, 3, 0, 20);
        const timeout = numberOption(opts.timeout, 300, 1, 3600);
        const maxRuns = opts.once
          ? 1
          : opts['max-runs'] !== undefined
            ? numberOption(opts['max-runs'], 1, 1, Number.MAX_SAFE_INTEGER)
            : Infinity;
        let lastAuthRefreshMs = Date.parse(session.iam?.last_refresh_at || session.iam?.saved_at || '') || 0;

        const summary = await keepaliveAgents(client, {
          agentIds: targetIds.length ? targetIds : undefined,
          intervalMs: intervalSec * 1000,
          wait: !opts['no-wait'],
          pollInterval: isLocal ? 0.05 : 3,
          timeout,
          retries,
          retryBackoffMs: isLocal ? [50, 100, 200] : [15000, 45000, 120000],
          maxRuns,
          signal: controller.signal,
          onBeforeProbe: async () => {
            if (!authRefreshEnabled) return { auth_refreshed: false };
            if (Date.now() - lastAuthRefreshMs < authIntervalSec * 1000) {
              return { auth_refreshed: false };
            }
            try {
              const refreshed = await silentRefresh({ origin, trace, signal: controller.signal });
              session = await readSession(origin, undefined, { ignoreEnv: true });
              client.token = session.token;
              lastAuthRefreshMs = Date.now();
              if (!opts.json) {
                console.error(
                  `[${new Date().toISOString()}] 同步静默续签 IAM 会话成功，凭证有效期至 ${refreshed.expires_at || '未知'}`,
                );
              }
              return { auth_refreshed: true, auth_expires_at: refreshed.expires_at ?? null };
            } catch (error) {
              if (controller.signal.aborted || error.name === 'AbortError') return { auth_refreshed: false };
              if (error instanceof IamSessionExpiredError || error.code === 'IAM_SESSION_EXPIRED') {
                lastAuthRefreshMs = Date.now();
                console.error(
                  `[${new Date().toISOString()}] 警告：统一身份认证会话已失效，当前平台凭证到期后将无法继续保活，请尽快重新运行 tongji-agi login --qr`,
                );
                return { auth_refreshed: false, auth_error: error.message };
              }
              console.error(
                `[${new Date().toISOString()}] 警告：IAM 同步续签遇到网络异常（${error.message}），将在下次探测继续尝试`,
              );
              return { auth_refreshed: false, auth_error: error.message };
            }
          },
          onProbe: ({ run, result }) => {
            if (opts.json) {
              console.log(JSON.stringify({ run, ...result }));
            } else {
              console.error(formatKeepaliveProbe(run, result));
            }
          },
          onRetry: ({ run, attempt, retries: maxRetries, delayMs, error }) => {
            console.error(
              `[${new Date().toISOString()}] 第 ${run} 次探测遇到网络异常（${error.message}），${Math.max(1, Math.round(delayMs / 1000))} 秒后重试（${attempt}/${maxRetries}）...`,
            );
          },
          onProbeError: ({ run, error }) => {
            if (opts.json) {
              console.log(JSON.stringify({ run, at: new Date().toISOString(), error: error.message }));
            } else {
              console.error(`[${new Date().toISOString()}] 第 ${run} 次探测失败（${error.message}），将在下个周期继续探测`);
            }
          },
        });
        if (summary.stopped && !opts.json) {
          console.error('已停止智能体保活。');
        }
        if (opts.once && summary.last?.failed > 0) {
          process.exitCode = 2;
        }
      } else if (action === 'run') {
        const rawPrompt = opts.prompt === '-' ? await readStdin() : (opts.prompt ?? pos.slice(3).join(' '));
        let streamedText = false;
        let lastEndedWithNewline = true;
        const reportedTools = new Map();
        const result = await runAgent(client, agentId(id), {
          prompt: rawPrompt,
          session: opts.session || '',
          files: opts.file || [],
          autoStart: Boolean(opts['auto-start']),
          wait: !opts['no-wait'],
          approve: opts.approve,
          interval: numberOption(opts.interval, 3, 1, 300),
          timeout: numberOption(opts.timeout, 3600, 1, 86400),
          signal: controller.signal,
          onStatus: msg => console.error(msg),
          promptApproval: process.stdin.isTTY ? approval => promptAgentApproval(approval, controller.signal) : undefined,
          onEvent(event) {
            if (opts.json) return;
            if (event.type === 'text' && event.data?.text) {
              process.stdout.write(event.data.text);
              streamedText = true;
              lastEndedWithNewline = event.data.text.endsWith('\n');
            } else if (event.type === 'tool' && event.data?.id) {
              const prev = reportedTools.get(event.data.id);
              const status = event.data.status || 'running';
              if (prev !== status) {
                reportedTools.set(event.data.id, status);
                const label = event.data.input || event.data.title || event.data.id;
                console.error(`[工具:${status}] ${label}`);
              }
            }
          },
        });
        if (opts.json || opts['no-wait']) {
          print(result);
        } else {
          if (!streamedText && result.output) {
            process.stdout.write(result.output);
            lastEndedWithNewline = result.output.endsWith('\n');
          }
          if (!lastEndedWithNewline) process.stdout.write('\n');
          console.error(`会话：${result.session_id}  任务：${result.task_id}`);
          if (result.artifacts?.length) {
            console.error(`产出文件：${result.artifacts.map(a => a.path || a.name).join(', ')}`);
          }
        }
      } else {
        throw new Error('未知 agent 命令，请使用 --help');
      }
    } else if (command === 'task') {
      if (action === 'list') {
        print(
          await client.tasks({
            type: opts.type,
            template_code: opts.workflow,
            status: opts.status,
            page: numberOption(opts.page, 1),
            page_size: numberOption(opts['page-size'], 20, 1, 100),
          }),
        );
      } else if (action === 'get') {
        print(await client.task(taskId(id)));
      } else if (action === 'details') {
        print(await client.details(taskId(id)));
      } else if (action === 'wait') {
        print(await waitForTask(client, taskId(id), waitOptions(opts, controller.signal)));
      } else if (action === 'download') {
        if (!opts.output) throw new Error('请用 --output 指定保存路径');
        print({ saved: await client.download(taskId(id), numberOption(opts.index, 0, 0), resolve(opts.output)) });
      } else if (action === 'cancel') {
        print(await client.cancel(taskId(id)));
      } else if (action === 'pending') {
        const user = await client.me();
        print({ pending: await listPendingSubmissions(origin, user.id) });
      } else if (action === 'retry') {
        if (!id) throw new Error('请指定待恢复的请求编号 ID；可运行 task pending 查看');
        if (opts.output && !opts.wait) throw new Error('--output 需与 --wait 一起使用，或在提交后运行 task download');
        const pending = JSON.parse(await readFile(await pendingFile(id), 'utf8'));
        const user = await client.me();
        if (pending.origin !== origin || pending.user_id !== user.id || pending.key !== id) {
          throw new Error('待恢复请求与当前站点或账户不同');
        }
        const result = await submitQuoted(client, pending.payload, {
          yes: opts.yes,
          key: id,
          retry: true,
          signal: controller.signal,
        });
        if (opts.wait) print(await finishWaitAndDownload(client, result, opts, controller.signal));
        else print(result);
      } else {
        throw new Error('未知 task 命令，请使用 --help');
      }
    } else {
      throw new Error('未知命令，请使用 --help');
    }
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('已停止本地操作；已提交的服务端任务会继续运行');
    throw error;
  } finally {
    process.removeListener('SIGINT', onInterrupt);
    process.removeListener('SIGTERM', onInterrupt);
  }
}

async function promptAgentApproval(approval, signal) {
  const options = Array.isArray(approval?.options) ? approval.options : [];
  if (!options.length) return null;
  const labels = {
    allow_once: '同意并继续',
    allow_always: '本会话都同意',
    reject_once: '拒绝',
    reject_always: '本会话都拒绝',
  };
  console.error(`\n[审批请求] ${approval.title || approval.id}`);
  if (approval.detail) console.error(approval.detail);
  options.forEach((opt, idx) => {
    console.error(`  ${idx + 1}. ${labels[opt.kind] || opt.kind}`);
  });
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`请选择 [1-${options.length}]（回车拒绝）：`, { signal });
    const num = Number(answer.trim());
    if (Number.isInteger(num) && num >= 1 && num <= options.length) return options[num - 1];
    return options.find(opt => !String(opt.kind).startsWith('allow')) || options[options.length - 1];
  } finally {
    rl.close();
  }
}

function waitOptions(opts, signal) {
  let previous;
  return {
    interval: numberOption(opts.interval, 5, 1, 300),
    timeout: numberOption(opts.timeout, 3600, 1, 86400),
    signal,
    onProgress(task) {
      const current = JSON.stringify([task.status, task.progress, task.execution_stage]);
      if (current !== previous) {
        console.error(
          `任务 ${task.id}：${task.status}，进度 ${task.progress ?? '?'}${task.execution_stage ? `，${task.execution_stage}` : ''}`,
        );
      }
      previous = current;
    },
  };
}
