import { setTimeout as sleep } from 'node:timers/promises';
import { agentId, taskId } from './client.js';

export const AGENT_PHASES = {
  unlinked: { kind: 'pending', label: '待配置' },
  unconfirmed: { kind: 'pending', label: '待配置' },
  ready: { kind: 'stopped', label: '已停止' },
  starting: { kind: 'starting', label: '启动中' },
  running: { kind: 'running', label: '运行中' },
  stopping: { kind: 'stopping', label: '停止中' },
  error: { kind: 'error', label: '异常' },
};

export const AGENT_POLICIES = {
  write: '允许读写',
  confirm: '操作前确认',
  read: '工作区只读',
};

export const AGENT_TASK_ACTIVE = new Set(['running', 'waiting_approval', 'stopping']);

export const AGENT_TASK_STATUS_LABELS = {
  running: '执行中',
  waiting_approval: '等待确认',
  stopping: '正在停止',
  completed: '已完成',
  cancelled: '已停止',
  failed: '失败',
  interrupted: '已中断',
};

const VALID_STATUS_FILTERS = new Set([
  'all',
  'running',
  'stopped',
  'pending',
  'error',
  'starting',
  'stopping',
  'ready',
  'unlinked',
  'unconfirmed',
]);

const VALID_APPROVE_MODES = new Set([
  'allow',
  'allow_once',
  'allow_always',
  'deny',
  'reject',
  'reject_once',
  'reject_always',
]);

export function phaseInfo(phase) {
  return AGENT_PHASES[phase] || { kind: 'stopped', label: phase || '未知' };
}

export function agentModelLabel(agent) {
  if (agent.model_source === 'custom') return agent.custom_model || '自定义厂商';
  return agent.model || '—';
}

export function filterAgents(agents, { status, keyword } = {}) {
  if (!Array.isArray(agents)) throw new Error('智能体列表响应格式无法识别');
  const filter = status?.trim().toLowerCase();
  if (filter && !VALID_STATUS_FILTERS.has(filter)) {
    throw new Error(`不支持的状态筛选：${status}（可选：all、running、stopped、pending、error、starting、stopping）`);
  }
  const search = keyword?.trim().toLocaleLowerCase();
  return [...agents]
    .filter(agent => {
      if (filter && filter !== 'all') {
        const info = phaseInfo(agent.phase);
        const matchesStatus =
          agent.phase === filter ||
          info.kind === filter ||
          (filter === 'stopped' && info.kind === 'error');
        if (!matchesStatus) return false;
      }
      if (!search) return true;
      return [
        agent.id,
        agent.name,
        agent.description,
        agent.runtime_label,
        agent.model,
        agent.custom_model,
        agent.spec_name,
      ].some(value => String(value ?? '').toLocaleLowerCase().includes(search));
    })
    .sort((a, b) => {
      const ta = String(a.updated_at || '');
      const tb = String(b.updated_at || '');
      if (ta !== tb) return ta < tb ? 1 : -1;
      return Number(b.id || 0) - Number(a.id || 0);
    });
}

export async function listAgents(client, opts = {}) {
  const agents = await client.agents();
  return filterAgents(agents || [], opts);
}

function displayWidth(text) {
  return [...String(text ?? '')].reduce(
    (sum, char) => sum + (char.codePointAt(0) >= 0x1100 && char !== '—' && char !== '·' ? 2 : 1),
    0,
  );
}

export function formatAgentList(agents) {
  if (!agents.length) return '当前没有匹配的智能体。';
  const rows = [
    ['ID', '名称', '状态', 'Runtime', '模型', '规格'],
    ...agents.map(agent => [
      String(agent.id ?? '—'),
      String(agent.name || '未命名'),
      phaseInfo(agent.phase).label,
      String(agent.runtime_label || '—'),
      agentModelLabel(agent),
      String(agent.spec_name || '未选规格'),
    ]),
  ];
  const widths = rows[0].map((_, col) => Math.max(...rows.map(row => displayWidth(row[col]))));
  return rows
    .map(row =>
      row
        .map((cell, col) =>
          col === row.length - 1 ? cell : cell + ' '.repeat(widths[col] - displayWidth(cell) + 2),
        )
        .join(''),
    )
    .join('\n');
}

export function formatAgentStatus(workbench) {
  const agent = workbench?.agent;
  if (!agent) throw new Error('智能体工作台响应格式无法识别');
  const info = phaseInfo(agent.phase);
  const workspace = agent.workspace_folder ? `默认工作区 / ${agent.workspace_folder}` : '默认工作区';
  const lines = [
    `ID：${agent.id}`,
    `名称：${agent.name || '未命名'}`,
    `状态：${info.label}（${agent.phase || 'unknown'}）`,
    `Runtime：${agent.runtime_label || '—'}`,
    `模型：${agentModelLabel(agent)}`,
    `规格：${agent.spec_name || '未选规格'}`,
    `执行权限：${AGENT_POLICIES[agent.policy] || agent.policy || '—'}`,
    `工作目录：${workspace}`,
  ];
  if (agent.last_error) lines.push(`最近错误：${agent.last_error}`);
  return lines.join('\n');
}

function workbenchAgent(workbench) {
  if (!workbench?.agent || typeof workbench.agent !== 'object') {
    throw new Error('智能体工作台响应格式无法识别');
  }
  return workbench.agent;
}

export async function waitForAgentPhase(
  client,
  id,
  targetPhase,
  { interval = 3, timeout = 300, signal, onProgress = () => {} } = {},
) {
  const aid = agentId(id);
  const until = Date.now() + timeout * 1000;
  let failures = 0;
  let lastPhase;
  while (Date.now() < until) {
    try {
      const workbench = await client.agentWorkbench(aid);
      const agent = workbenchAgent(workbench);
      failures = 0;
      if (agent.phase !== lastPhase) {
        onProgress(agent);
        lastPhase = agent.phase;
      }
      if (agent.phase === targetPhase) return agent;
      if (agent.phase === 'error') {
        const error = new Error(
          `智能体 ${aid} 状态异常${agent.last_error ? `：${agent.last_error}` : ''}`,
        );
        error.exitCode = 2;
        throw error;
      }
      if (targetPhase === 'running' && agent.phase === 'ready') {
        const error = new Error(`智能体 ${aid} 未能启动，当前状态：已停止（ready）`);
        error.exitCode = 2;
        throw error;
      }
      if (targetPhase === 'ready' && agent.phase === 'running') {
        const error = new Error(`智能体 ${aid} 未能停止，当前状态：运行中（running）`);
        error.exitCode = 2;
        throw error;
      }
      const remaining = Math.max(0, until - Date.now());
      if (remaining === 0) break;
      await sleep(Math.min(interval * 1000, remaining), undefined, { signal });
    } catch (error) {
      if (![429, 502, 503, 504].includes(error.status) || ++failures > 5) throw error;
      const waitMs = Math.min(
        Math.max(error.retryAfter || 0, interval * 1000 * 2 ** failures),
        Math.max(0, until - Date.now()),
      );
      await sleep(waitMs, undefined, { signal });
    }
  }
  throw new Error(`等待智能体 ${aid} 进入 ${targetPhase} 超时；可运行 agent status ${aid} 查看最新状态`);
}

export async function startAgent(
  client,
  id,
  { wait = true, interval = 3, timeout = 300, signal, onProgress = () => {} } = {},
) {
  const aid = agentId(id);
  const current = workbenchAgent(await client.agentWorkbench(aid));
  if (current.phase === 'unlinked') {
    throw new Error(`智能体 ${aid} 尚未关联机器资源（unlinked），请先在网页工作台关联资源并确认配置`);
  }
  if (current.phase === 'unconfirmed') {
    throw new Error(`智能体 ${aid} 尚未确认配置（unconfirmed），请先在网页工作台确认配置`);
  }
  if (current.phase === 'stopping') {
    throw new Error(`智能体 ${aid} 正在停止中（stopping），请稍后再启动`);
  }
  if (current.phase === 'running') {
    return { id: current.id, name: current.name, phase: current.phase, already_running: true, agent: current };
  }
  if (current.phase !== 'starting') {
    await client.agentEnable(aid, { timeout: Math.max(timeout * 1000, 300000) });
  }
  const after = workbenchAgent(await client.agentWorkbench(aid));
  onProgress(after);
  if (after.phase === 'running') {
    return { id: after.id, name: after.name, phase: after.phase, already_running: false, agent: after };
  }
  if (after.phase === 'error') {
    const error = new Error(`智能体 ${aid} 启动失败${after.last_error ? `：${after.last_error}` : ''}`);
    error.exitCode = 2;
    throw error;
  }
  if (after.phase === 'starting' && wait) {
    const finalAgent = await waitForAgentPhase(client, aid, 'running', { interval, timeout, signal, onProgress });
    return { id: finalAgent.id, name: finalAgent.name, phase: finalAgent.phase, already_running: false, agent: finalAgent };
  }
  return { id: after.id, name: after.name, phase: after.phase, already_running: false, agent: after };
}

export async function stopAgent(
  client,
  id,
  { wait = true, interval = 3, timeout = 300, signal, onProgress = () => {} } = {},
) {
  const aid = agentId(id);
  const current = workbenchAgent(await client.agentWorkbench(aid));
  if (current.phase === 'ready' || current.phase === 'unlinked' || current.phase === 'unconfirmed') {
    return { id: current.id, name: current.name, phase: current.phase, already_stopped: true, agent: current };
  }
  if (current.phase !== 'stopping') {
    await client.agentDisable(aid, { timeout: Math.max(timeout * 1000, 300000) });
  }
  const after = workbenchAgent(await client.agentWorkbench(aid));
  onProgress(after);
  if (after.phase === 'ready') {
    return { id: after.id, name: after.name, phase: after.phase, already_stopped: false, agent: after };
  }
  if (after.phase === 'stopping' && wait) {
    const finalAgent = await waitForAgentPhase(client, aid, 'ready', { interval, timeout, signal, onProgress });
    return { id: finalAgent.id, name: finalAgent.name, phase: finalAgent.phase, already_stopped: false, agent: finalAgent };
  }
  return { id: after.id, name: after.name, phase: after.phase, already_stopped: false, agent: after };
}

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

export function parseAgentTask(raw) {
  const record = AGENT_TASK_ACTIVE.has(raw.status) ? {} : parseJsonObject(raw.record);
  const timeline = Array.isArray(record.timeline)
    ? [...record.timeline]
    : (record.steps || []).map(step => ({ type: 'tool', step: step.id }));
  if (!AGENT_TASK_ACTIVE.has(raw.status) && raw.output) {
    const last = timeline[timeline.length - 1];
    if (!last || last.type !== 'text' || last.text !== raw.output) {
      timeline.push({ type: 'text', text: raw.output });
    }
  }
  return {
    id: raw.id,
    session_id: raw.session_id || '',
    input: raw.input || '',
    status: raw.status,
    output: raw.output || '',
    timeline,
    steps: record.steps || [],
    plan: record.plan || [],
    approvals: record.approvals || [],
    artifacts: record.artifacts || [],
    inputs: record.inputs || [],
    mentions: record.mentions || [],
    error: raw.error || '',
    started_at: raw.started_at || null,
    finished_at: raw.finished_at || null,
    replay_incomplete: Boolean(raw.replay_incomplete),
  };
}

function upsertById(list, item) {
  const idx = list.findIndex(entry => entry.id === item.id);
  if (idx >= 0) list[idx] = item;
  else list.push(item);
}

export function applyAgentEvent(state, event) {
  switch (event?.type) {
    case 'status':
      state.status = event.data?.status ?? state.status;
      if (event.data?.error) state.error = event.data.error;
      break;
    case 'text':
    case 'thought': {
      const text = event.data?.text ?? '';
      const last = state.timeline[state.timeline.length - 1];
      if (last?.type === event.type) last.text = (last.text || '') + text;
      else state.timeline.push({ type: event.type, text });
      break;
    }
    case 'tool':
      if (event.data) {
        if (!state.steps.some(step => step.id === event.data.id)) {
          state.timeline.push({ type: 'tool', step: event.data.id });
        }
        upsertById(state.steps, event.data);
      }
      break;
    case 'plan':
      state.plan = event.data?.entries || [];
      break;
    case 'approval':
      if (event.data) upsertById(state.approvals, event.data);
      break;
    case 'artifact':
      state.artifacts = event.data?.artifacts || [];
      break;
    case 'title':
      if (event.data?.title) state.title = event.data.title;
      break;
  }
  return state;
}

export function resolveApprovalOption(options, preference) {
  if (!Array.isArray(options) || !options.length) return null;
  const pref = String(preference || '').trim().toLowerCase();
  if (!VALID_APPROVE_MODES.has(pref)) {
    throw new Error(`不支持的 --approve 模式：${preference}（可选：allow_once、allow_always、deny、reject_once、reject_always）`);
  }
  const exact = options.find(opt => opt.kind === pref);
  if (exact) return exact;
  if (pref === 'allow' || pref.startsWith('allow_')) {
    return options.find(opt => opt.kind === 'allow_once') || options.find(opt => String(opt.kind).startsWith('allow')) || null;
  }
  return options.find(opt => opt.kind === 'reject_once') || options.find(opt => !String(opt.kind).startsWith('allow')) || null;
}

export async function followAgentTask(
  client,
  id,
  tid,
  { after = 0, timeout = 3600, maxAttempts = 30, retryDelayMs = 1500, signal, onEvent = () => {} } = {},
) {
  const aid = agentId(id);
  const taskNum = taskId(tid);
  let seq = after;
  const until = Date.now() + timeout * 1000;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const remaining = until - Date.now();
    if (remaining <= 0) {
      throw new Error(`等待智能体任务 ${taskNum} 超时；任务可能仍在服务端运行`);
    }
    let ended = false;
    try {
      const response = await client.agentTaskEvents(aid, taskNum, {
        after: seq,
        timeout: remaining,
      });
      if (!response.body) throw new Error('事件流响应缺少正文');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() || '';
          for (const block of blocks) {
            if (!block.trim()) continue;
            const lines = block.split(/\r?\n/);
            let eventName = '';
            const dataLines = [];
            for (const line of lines) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
            }
            if (eventName === 'end') {
              ended = true;
              continue;
            }
            if (!dataLines.length) continue;
            let event;
            try {
              event = JSON.parse(dataLines.join('\n'));
            } catch {
              continue;
            }
            if (typeof event.seq === 'number') {
              if (event.seq <= seq) continue;
              seq = event.seq;
            }
            await onEvent(event);
          }
        }
      } finally {
        reader.releaseLock();
      }
    } catch (error) {
      if (signal?.aborted || error.name === 'AbortError') {
        throw new DOMException('Aborted', 'AbortError');
      }
      if ([401, 403, 404].includes(error.status)) throw error;
      if (Date.now() >= until) {
        throw new Error(`等待智能体任务 ${taskNum} 超时；任务可能仍在服务端运行`);
      }
    }
    if (ended) return { seq, ended: true };
    const waitMs = Math.min(retryDelayMs, Math.max(0, until - Date.now()));
    if (waitMs <= 0) {
      throw new Error(`等待智能体任务 ${taskNum} 超时；任务可能仍在服务端运行`);
    }
    await sleep(waitMs, undefined, { signal });
  }
  return { seq, ended: false };
}

function extractFinalOutput(parsed, streamState) {
  if (parsed.output) return parsed.output;
  const lastParsed = parsed.timeline[parsed.timeline.length - 1];
  if (lastParsed?.type === 'text' && lastParsed.text) return lastParsed.text;
  const lastStream = streamState.timeline[streamState.timeline.length - 1];
  if (lastStream?.type === 'text' && lastStream.text) return lastStream.text;
  return '';
}

export async function runAgent(
  client,
  id,
  {
    prompt,
    session = '',
    files = [],
    autoStart = false,
    wait = true,
    approve,
    timeout = 3600,
    interval = 3,
    signal,
    onEvent = () => {},
    onStatus = () => {},
    promptApproval,
  } = {},
) {
  const aid = agentId(id);
  const input = String(prompt ?? '').trim();
  if (!input) throw new Error('请用 --prompt 或位置参数提供任务指令');
  if (approve !== undefined && !VALID_APPROVE_MODES.has(String(approve).trim().toLowerCase())) {
    throw new Error(`不支持的 --approve 模式：${approve}（可选：allow_once、allow_always、deny、reject_once、reject_always）`);
  }

  const current = workbenchAgent(await client.agentWorkbench(aid));
  if (current.phase !== 'running') {
    if (autoStart) {
      onStatus(`智能体 ${aid} 当前状态为「${phaseInfo(current.phase).label}」，正在自动启动...`);
      await startAgent(client, aid, {
        wait: true,
        interval,
        timeout: Math.min(timeout, 300),
        signal,
        onProgress: agent => onStatus(`智能体 ${aid}：${phaseInfo(agent.phase).label}（${agent.phase}）`),
      });
    } else {
      throw new Error(
        `智能体 ${aid} 当前状态为「${phaseInfo(current.phase).label}」（${current.phase}），请先运行 tongji-agi agent start ${aid}，或加 --auto-start 自动启动`,
      );
    }
  }

  const created = await client.agentCreateTask(aid, {
    session_id: session || '',
    input,
    files: Array.isArray(files) ? files : [],
    skill_ids: [],
    mcp_ids: [],
    tool_ids: [],
  });
  if (!created?.id) throw new Error('创建智能体任务响应缺少任务 ID');

  if (!wait) {
    return {
      agent_id: Number(aid),
      session_id: created.session_id || session || '',
      task_id: created.id,
      status: created.status || 'running',
      started_at: created.started_at || null,
    };
  }

  const streamState = {
    id: created.id,
    session_id: created.session_id || session || '',
    status: created.status || 'running',
    title: '',
    timeline: [],
    steps: [],
    plan: [],
    approvals: [],
    artifacts: [],
    error: '',
  };
  const answeredApprovals = new Set();

  await followAgentTask(client, aid, created.id, {
    after: 0,
    timeout,
    signal,
    async onEvent(event) {
      applyAgentEvent(streamState, event);
      await onEvent(event, streamState);
      if (event.type === 'approval' && event.data?.status === 'pending' && !answeredApprovals.has(event.data.id)) {
        answeredApprovals.add(event.data.id);
        let chosen = null;
        if (approve !== undefined) {
          chosen = resolveApprovalOption(event.data.options, approve);
        } else if (promptApproval) {
          chosen = await promptApproval(event.data);
        }
        if (chosen) {
          await client.agentAnswerApproval(aid, created.id, event.data.id, chosen.id);
          onStatus(`已答复审批（${event.data.title || event.data.id}）：${chosen.kind}`);
        } else {
          onStatus(
            `任务 ${created.id} 正在等待审批（${event.data.title || event.data.id}）；可在网页确认，或重跑时使用 --approve allow_once`,
          );
        }
      }
    },
  });

  const finalRaw = await client.agentTask(aid, created.id);
  const parsed = parseAgentTask(finalRaw || streamState);
  const result = {
    agent_id: Number(aid),
    session_id: parsed.session_id || streamState.session_id,
    task_id: parsed.id ?? created.id,
    status: parsed.status || streamState.status,
    title: streamState.title || '',
    output: extractFinalOutput(parsed, streamState),
    steps: parsed.steps.length ? parsed.steps : streamState.steps,
    plan: parsed.plan.length ? parsed.plan : streamState.plan,
    approvals: parsed.approvals.length ? parsed.approvals : streamState.approvals,
    artifacts: parsed.artifacts.length ? parsed.artifacts : streamState.artifacts,
    error: parsed.error || streamState.error || '',
    started_at: parsed.started_at || created.started_at || null,
    finished_at: parsed.finished_at || null,
  };

  if (result.status !== 'completed') {
    const label = AGENT_TASK_STATUS_LABELS[result.status] || result.status;
    const error = new Error(
      `智能体任务 ${result.task_id} 已结束，状态：${label}（${result.status}）${result.error ? `：${result.error}` : ''}`,
    );
    error.exitCode = 2;
    error.result = result;
    throw error;
  }
  return result;
}

export async function probeAgentsOnce(
  client,
  { agentIds, wait = true, pollInterval = 3, timeout = 300, signal, onAgentAction = () => {} } = {},
) {
  const validatedIds = agentIds?.length ? [...new Set(agentIds.map(id => agentId(id)))] : null;
  const allAgents = await listAgents(client);
  const targets = [];
  const results = [];

  if (validatedIds) {
    const byId = new Map(allAgents.map(agent => [String(agent.id), agent]));
    for (const id of validatedIds) {
      const found = byId.get(id);
      if (found) {
        targets.push(found);
      } else {
        const entry = {
          id: Number(id),
          name: '',
          before_phase: null,
          after_phase: null,
          action: 'missing',
        };
        results.push(entry);
        onAgentAction(entry);
      }
    }
  } else {
    targets.push(...allAgents);
  }

  for (const agent of targets) {
    if (signal?.aborted) break;
    const before = agent.phase || 'unknown';
    if (before === 'running') {
      const entry = {
        id: agent.id,
        name: agent.name || '',
        before_phase: before,
        after_phase: 'running',
        action: 'running',
      };
      results.push(entry);
      onAgentAction(entry);
      continue;
    }
    if (before === 'unlinked' || before === 'unconfirmed') {
      const entry = {
        id: agent.id,
        name: agent.name || '',
        before_phase: before,
        after_phase: before,
        action: 'skipped_pending',
      };
      results.push(entry);
      onAgentAction(entry);
      continue;
    }
    if (before === 'stopping') {
      const entry = {
        id: agent.id,
        name: agent.name || '',
        before_phase: before,
        after_phase: before,
        action: 'skipped_stopping',
      };
      results.push(entry);
      onAgentAction(entry);
      continue;
    }
    if (before === 'starting' && !wait) {
      const entry = {
        id: agent.id,
        name: agent.name || '',
        before_phase: before,
        after_phase: before,
        action: 'starting',
      };
      results.push(entry);
      onAgentAction(entry);
      continue;
    }

    try {
      const started = await startAgent(client, agent.id, {
        wait,
        interval: pollInterval,
        timeout,
        signal,
      });
      const entry = {
        id: started.id ?? agent.id,
        name: started.name || agent.name || '',
        before_phase: before,
        after_phase: started.phase,
        action: started.already_running ? 'running' : 'started',
      };
      results.push(entry);
      onAgentAction(entry);
    } catch (error) {
      if (signal?.aborted || error.name === 'AbortError' || error.status === 401) throw error;
      const entry = {
        id: agent.id,
        name: agent.name || '',
        before_phase: before,
        after_phase: before,
        action: 'failed',
        error: error.message,
      };
      results.push(entry);
      onAgentAction(entry);
    }
  }

  let running = 0;
  let started = 0;
  let skipped = 0;
  let failed = 0;
  for (const item of results) {
    if (item.action === 'running') running++;
    else if (item.action === 'started') started++;
    else if (item.action === 'failed') failed++;
    else skipped++;
  }

  return {
    at: new Date().toISOString(),
    total: results.length,
    running,
    started,
    skipped,
    failed,
    agents: results,
  };
}

export function formatKeepaliveProbe(run, result) {
  const ts = result.at || new Date().toISOString();
  if (!result.total) {
    return `[${ts}] 第 ${run} 次探测：当前没有可监控的智能体`;
  }
  const parts = [`共 ${result.total} 个智能体`];
  if (result.running) parts.push(`${result.running} 运行中`);
  if (result.started) {
    const details = result.agents
      .filter(a => a.action === 'started')
      .map(a => `${a.id}${a.name ? ` ${a.name}` : ''}: ${a.before_phase}→${a.after_phase}`)
      .join(', ');
    parts.push(`${result.started} 已拉起（${details}）`);
  }
  if (result.skipped) {
    const details = result.agents
      .filter(a => a.action !== 'running' && a.action !== 'started' && a.action !== 'failed')
      .map(a => `${a.id}${a.name ? ` ${a.name}` : ''}: ${a.action}`)
      .join(', ');
    parts.push(`${result.skipped} 跳过（${details}）`);
  }
  if (result.failed) {
    const details = result.agents
      .filter(a => a.action === 'failed')
      .map(a => `${a.id}${a.name ? ` ${a.name}` : ''}: ${a.error || '启动失败'}`)
      .join('; ');
    parts.push(`${result.failed} 失败（${details}）`);
  }
  return `[${ts}] 第 ${run} 次探测：${parts.join('，')}`;
}

export async function keepaliveAgents(
  client,
  {
    agentIds,
    intervalMs = 15 * 60 * 1000,
    wait = true,
    pollInterval = 3,
    timeout = 300,
    retries = 3,
    retryBackoffMs = [15000, 45000, 120000],
    maxRuns = Infinity,
    continueOnError = maxRuns === Infinity,
    onBeforeProbe,
    onProbe = () => {},
    onRetry = () => {},
    onProbeError = () => {},
    onAgentAction = () => {},
    signal,
  } = {},
) {
  const validatedIds = agentIds?.length ? [...new Set(agentIds.map(id => agentId(id)))] : null;
  let runs = 0;
  let last = null;

  while (runs < maxRuns) {
    if (signal?.aborted) break;
    let authInfo = null;
    if (onBeforeProbe) {
      authInfo = await onBeforeProbe({ run: runs + 1 });
      if (signal?.aborted) return { runs, stopped: true, last };
    }

    let attempt = 0;
    let probeResult = null;
    let failedError = null;
    while (true) {
      try {
        probeResult = await probeAgentsOnce(client, {
          agentIds: validatedIds,
          wait,
          pollInterval,
          timeout,
          signal,
          onAgentAction,
        });
        break;
      } catch (error) {
        if (signal?.aborted || error.name === 'AbortError') {
          return { runs, stopped: true, last };
        }
        if (error.status === 401) {
          error.exitCode = 2;
          throw error;
        }
        if (attempt >= retries) {
          if (continueOnError) {
            failedError = error;
            break;
          }
          throw error;
        }
        const delayMs = retryBackoffMs[Math.min(attempt, retryBackoffMs.length - 1)] ?? 15000;
        attempt++;
        onRetry({ run: runs + 1, attempt, retries, delayMs, error });
        try {
          await sleep(delayMs, undefined, { signal });
        } catch (sleepError) {
          if (signal?.aborted || sleepError.name === 'AbortError') {
            return { runs, stopped: true, last };
          }
          throw sleepError;
        }
      }
    }

    runs++;
    if (failedError) {
      onProbeError({ run: runs, error: failedError });
    } else {
      const combined = authInfo ? { ...probeResult, ...authInfo } : probeResult;
      last = combined;
      onProbe({ run: runs, result: combined });
    }

    if (runs >= maxRuns) break;
    try {
      await sleep(intervalMs, undefined, { signal });
    } catch (error) {
      if (signal?.aborted || error.name === 'AbortError') {
        return { runs, stopped: true, last };
      }
      throw error;
    }
  }

  return { runs, stopped: Boolean(signal?.aborted), last };
}
