import { openAsBlob } from 'node:fs';
import { open, unlink, link, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { safePath, shape } from './trace.js';

export class ApiError extends Error {
  constructor(message, { status, code, retryAfter } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export async function inspectImage(path, maxMB = 10) {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new Error(`图片文件不存在或无法读取：${path}`);
  }
  if (!info.isFile()) throw new Error(`图片路径不是普通文件：${path}`);
  if (info.size > maxMB * 1024 * 1024) throw new Error(`图片不能超过 ${maxMB} MB`);
  const file = await openAsBlob(path);
  const header = Buffer.from(await file.slice(0, 16).arrayBuffer());
  const type = header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ? 'image/png'
    : header[0] === 255 && header[1] === 216 && header[2] === 255
      ? 'image/jpeg'
      : header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP'
        ? 'image/webp'
        : /^GIF8[79]a/.test(header.toString('ascii'))
          ? 'image/gif'
          : null;
  if (!type) throw new Error('仅支持 PNG、JPEG、WebP、GIF 图片');
  return { type, size: info.size };
}

export class Client {
  constructor({ origin, token, trace = async () => {}, fetchImpl = fetch, signal, onUnauthorized }) {
    this.origin = origin;
    this.token = token;
    this.trace = trace;
    this.fetch = fetchImpl;
    this.signal = signal;
    this.onUnauthorized = onUnauthorized;
    this._refreshPromise = null;
  }

  async request(path, { method = 'GET', query, body, headers: extraHeaders, timeout = 60000, binary = false, _authRetried = false } = {}) {
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('接口必须使用站内路径');
    let url = new URL(`/api/v1${path}`, this.origin);
    for (const [key, value] of Object.entries(query || {})) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    const headers = { ...extraHeaders, Authorization: `Bearer ${this.token}` };
    const multipart = body instanceof FormData;
    if (body !== undefined && !multipart) headers['Content-Type'] = 'application/json';
    let response;
    for (let redirects = 0; redirects <= 5; redirects++) {
      try {
        response = await this.fetch(url, {
          method,
          headers: url.origin === this.origin ? headers : {},
          redirect: 'manual',
          body: body === undefined ? undefined : multipart ? body : JSON.stringify(body),
          signal: this.signal
            ? AbortSignal.any([this.signal, AbortSignal.timeout(timeout)])
            : AbortSignal.timeout(timeout),
        });
      } catch (error) {
        if (this.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        throw new ApiError(
          `网络请求失败（${method} ${safePath(path)}）：${error.name === 'TimeoutError' ? '超时' : '请检查网络连接'}`,
        );
      }
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      // Only downloads may redirect. Never send a bearer token to another host.
      if (!binary || method !== 'GET' || redirects === 5) {
        throw new ApiError('接口发生重定向，请重新登录或检查服务地址');
      }
      const location = response.headers.get('location');
      if (!location) throw new ApiError('下载重定向缺少目标地址');
      const next = new URL(location, url);
      await response.body?.cancel();
      if (next.protocol !== 'https:' && next.origin !== this.origin) {
        throw new ApiError('拒绝不安全的下载重定向');
      }
      url = next;
    }
    const base = {
      source: 'cli',
      method,
      path: safePath(`/api/v1${path}`),
      query_keys: Object.keys(query || {}),
      status: response.status,
    };
    if (response.status === 401) {
      await this.trace(base);
      if (this.onUnauthorized && !_authRetried) {
        await response.body?.cancel();
        let nextToken = null;
        try {
          if (!this._refreshPromise) {
            this._refreshPromise = Promise.resolve(this.onUnauthorized()).finally(() => {
              this._refreshPromise = null;
            });
          }
          nextToken = await this._refreshPromise;
        } catch {
          nextToken = null;
        }
        if (typeof nextToken === 'string' && nextToken) {
          this.token = nextToken;
          return this.request(path, {
            method,
            query,
            body,
            headers: extraHeaders,
            timeout,
            binary,
            _authRetried: true,
          });
        }
      }
      throw new ApiError('登录已失效，请重新运行 tongji-agi login', { status: 401 });
    }
    if (binary && response.ok) {
      await this.trace(base);
      return response;
    }
    if (response.status === 204 || (response.ok && response.headers.get('content-length') === '0')) {
      await this.trace({
        ...base,
        request_shape: multipart ? { image: 'file' } : shape(body),
        response_shape: null,
      });
      return null;
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw new ApiError(`接口返回非 JSON 内容（HTTP ${response.status}）`);
    }
    await this.trace({
      ...base,
      request_shape: multipart ? { image: 'file' } : shape(body),
      response_shape: shape(data),
    });
    if (!response.ok || data.code !== 200) {
      // Do not echo arbitrary server text: it may contain sensitive input or URLs.
      const code = data.error_code || data.data?.error_code;
      const retry = response.headers.get('retry-after');
      const retryAfter = retry
        ? /^\d+$/.test(retry)
          ? Number(retry) * 1000
          : Math.max(0, Date.parse(retry) - Date.now())
        : undefined;
      throw new ApiError(
        `API 请求失败（HTTP ${response.status}${typeof code === 'string' && /^[A-Z0-9_:-]{1,80}$/i.test(code) ? `，${code}` : ''}）；请检查参数、权限和配额`,
        { status: response.status, code, retryAfter },
      );
    }
    return data.data;
  }

  templates() { return this.request('/aigc/templates'); }
  me() { return this.request('/auth/me'); }
  task(id) { return this.request(`/aigc/tasks/${taskId(id)}`); }
  tasks(query) { return this.request('/aigc/tasks', { query }); }
  quota() { return this.request('/aigc/resource-quota'); }
  subscriptions(query = { page: 1, page_size: 100 }) { return this.request('/my-coding-plans', { query }); }
  subscriptionUsage(id) {
    if (!/^[1-9]\d*$/.test(String(id))) throw new Error('套餐 ID 必须为正整数');
    return this.request(`/my-coding-plans/${id}/usage`);
  }
  billingOverview() { return this.request('/billing/overview'); }
  quote(body) { return this.request('/aigc/quote', { method: 'POST', body }); }
  submit(body) { return this.request('/aigc/tasks', { method: 'POST', body }); }
  cancel(id) { return this.request(`/aigc/tasks/${taskId(id)}/cancel`, { method: 'POST' }); }
  details(id) { return this.request(`/aigc/tasks/${taskId(id)}/details`); }

  agents() { return this.request('/agents'); }
  agentWorkbench(id) { return this.request(`/agents/${agentId(id)}/workbench`); }
  agentEnable(id, { timeout = 300000 } = {}) {
    return this.request(`/agents/${agentId(id)}/enable`, { method: 'POST', timeout });
  }
  agentDisable(id, { timeout = 300000 } = {}) {
    return this.request(`/agents/${agentId(id)}/disable`, { method: 'POST', timeout });
  }
  agentSessions(id) { return this.request(`/agents/${agentId(id)}/sessions`); }
  agentTasks(id) { return this.request(`/agents/${agentId(id)}/tasks`); }
  agentTask(id, tid) { return this.request(`/agents/${agentId(id)}/tasks/${taskId(tid)}`); }
  agentCreateTask(id, body) {
    return this.request(`/agents/${agentId(id)}/tasks`, { method: 'POST', body });
  }
  agentCancelTask(id, tid) {
    return this.request(`/agents/${agentId(id)}/tasks/${taskId(tid)}/cancel`, { method: 'POST' });
  }
  agentAnswerApproval(id, tid, approvalId, optionId) {
    if (!approvalId || !/^[\w-]{1,128}$/.test(String(approvalId))) {
      throw new Error('审批 ID 格式无效');
    }
    return this.request(`/agents/${agentId(id)}/tasks/${taskId(tid)}/approvals/${encodeURIComponent(String(approvalId))}`, {
      method: 'POST',
      body: { option_id: optionId },
    });
  }
  agentTaskEvents(id, tid, { after = 0, timeout = 300000 } = {}) {
    return this.request(`/agents/${agentId(id)}/tasks/${taskId(tid)}/events`, {
      query: { after: String(after) },
      headers: { Accept: 'text/event-stream' },
      binary: true,
      timeout,
    });
  }

  async upload(path, maxMB = 10) {
    const { type } = await inspectImage(path, maxMB);
    const form = new FormData();
    form.append('image', await openAsBlob(path, { type }), basename(path));
    const result = await this.request('/aigc/inputs', { method: 'POST', body: form, timeout: 120000 });
    if (
      typeof result?.path !== 'string' ||
      !/^(?:[^/]+\/)?aigc\//.test(result.path) ||
      result.path.includes('..')
    ) {
      throw new Error('图片上传响应缺少有效 path，未提交任务');
    }
    return result;
  }

  async download(id, output, destination) {
    if (!Number.isSafeInteger(output) || output < 0) throw new Error('output 必须为非负整数（从 0 开始）');
    const response = await this.request(`/aigc/tasks/${taskId(id)}/outputs/${output}`, { binary: true, timeout: 300000 });
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/html') || contentType.includes('application/json')) {
      await response.body?.cancel();
      throw new ApiError('下载返回非媒体内容，结果可能尚未就绪或登录已失效');
    }
    const temp = join(dirname(destination), `.tongjiagi-${randomUUID()}.part`);
    const handle = await open(temp, 'wx', 0o600);
    try {
      await pipeline(Readable.fromWeb(response.body), handle.createWriteStream());
      await link(temp, destination); // Atomic no-clobber: never replace an existing file.
    } finally {
      await handle.close();
      await unlink(temp).catch(() => {});
    }
    return destination;
  }
}

export function taskId(value) {
  if (!/^[1-9]\d*$/.test(String(value))) throw new Error('任务 ID 必须为正整数');
  return String(value);
}

export function agentId(value) {
  if (!/^[1-9]\d*$/.test(String(value))) throw new Error('智能体 ID 必须为正整数');
  return String(value);
}
