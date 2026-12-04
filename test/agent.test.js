import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  filterAgents,
  formatAgentList,
  formatAgentStatus,
  parseAgentTask,
  applyAgentEvent,
  resolveApprovalOption,
  probeAgentsOnce,
  keepaliveAgents,
  formatKeepaliveProbe,
} from '../src/agent.js';
import { saveSession } from '../src/session.js';
import { safePath } from '../src/trace.js';

const exec = promisify(execFile);

test('filterAgents and formatAgentList sort by recency and support status/keyword filters', () => {
  const sample = [
    {
      id: 101,
      name: '旧助手',
      description: '已停机',
      phase: 'ready',
      runtime_label: 'Hermes',
      model_source: 'platform',
      model: 'deepseek-r1',
      spec_name: 'CPU-4C8G',
      updated_at: '2026-12-01T10:00:00Z',
    },
    {
      id: 1910,
      name: '数据分析助手',
      description: '处理校园数据',
      phase: 'running',
      runtime_label: 'pi',
      model_source: 'custom',
      custom_model: 'gpt-5',
      spec_name: 'GPU-1x',
      updated_at: '2026-12-03T08:14:00Z',
    },
    {
      id: 202,
      name: '草稿智能体',
      description: '',
      phase: 'unconfirmed',
      runtime_label: 'DeepSeek Harness',
      model: 'deepseek-v3',
      spec_name: '',
      updated_at: '2026-12-02T12:00:00Z',
    },
  ];

  const all = filterAgents(sample);
  assert.deepEqual(all.map(a => a.id), [1910, 202, 101]);
  assert.deepEqual(filterAgents(sample, { status: 'running' }).map(a => a.id), [1910]);
  assert.deepEqual(filterAgents(sample, { status: 'pending' }).map(a => a.id), [202]);
  assert.deepEqual(filterAgents(sample, { status: 'stopped' }).map(a => a.id), [101]);
  assert.deepEqual(filterAgents(sample, { keyword: 'gpt-5' }).map(a => a.id), [1910]);
  assert.throws(() => filterAgents(sample, { status: 'bogus' }), /不支持的状态筛选/);

  const table = formatAgentList(all);
  assert.match(table, /1910/);
  assert.match(table, /数据分析助手/);
  assert.match(table, /运行中/);
  assert.match(table, /gpt-5/);
  assert.match(table, /未选规格/);
  assert.equal(formatAgentList([]), '当前没有匹配的智能体。');
});

test('parseAgentTask, applyAgentEvent, resolveApprovalOption, and safePath match frontend schema', () => {
  const state = {
    status: 'running',
    title: '',
    timeline: [],
    steps: [],
    plan: [],
    approvals: [],
    artifacts: [],
    error: '',
  };
  applyAgentEvent(state, { seq: 1, type: 'thought', data: { text: '分析中' } });
  applyAgentEvent(state, { seq: 2, type: 'tool', data: { id: 't1', title: 'shell', input: 'ls', status: 'running' } });
  applyAgentEvent(state, { seq: 3, type: 'tool', data: { id: 't1', title: 'shell', input: 'ls', status: 'completed', output: 'a.txt' } });
  applyAgentEvent(state, { seq: 4, type: 'text', data: { text: '你好，' } });
  applyAgentEvent(state, { seq: 5, type: 'text', data: { text: '世界！' } });
  applyAgentEvent(state, { seq: 6, type: 'artifact', data: { artifacts: [{ path: 'report.md', name: 'report.md', size: 120 }] } });
  applyAgentEvent(state, { seq: 7, type: 'title', data: { title: '问候会话' } });
  applyAgentEvent(state, { seq: 8, type: 'status', data: { status: 'completed' } });

  assert.equal(state.steps.length, 1);
  assert.equal(state.steps[0].status, 'completed');
  assert.equal(state.timeline.at(-1).text, '你好，世界！');
  assert.equal(state.artifacts[0].path, 'report.md');
  assert.equal(state.title, '问候会话');

  const parsed = parseAgentTask({
    id: 88,
    session_id: 'sess-1',
    status: 'completed',
    output: '最终结果',
    record: JSON.stringify({ steps: [{ id: 't1', status: 'completed' }], artifacts: [{ path: 'out.csv' }] }),
  });
  assert.equal(parsed.output, '最终结果');
  assert.equal(parsed.artifacts[0].path, 'out.csv');

  const options = [
    { id: 'opt-1', kind: 'allow_once' },
    { id: 'opt-2', kind: 'allow_always' },
    { id: 'opt-3', kind: 'reject_once' },
  ];
  assert.equal(resolveApprovalOption(options, 'allow').id, 'opt-1');
  assert.equal(resolveApprovalOption(options, 'allow_always').id, 'opt-2');
  assert.equal(resolveApprovalOption(options, 'deny').id, 'opt-3');
  assert.throws(() => resolveApprovalOption(options, 'invalid'), /不支持的 --approve/);

  assert.equal(
    safePath('/api/v1/agents/1910/tasks/42/approvals/appr_9'),
    '/api/v1/agents/:id/tasks/:id/approvals/:id',
  );
  assert.equal(safePath('/api/v1/agents/1910/sessions/sess-abc/tasks'), '/api/v1/agents/:id/sessions/:id/tasks');

  const statusText = formatAgentStatus({
    agent: {
      id: 1910,
      name: '测试体',
      phase: 'running',
      runtime_label: 'Hermes',
      model: 'deepseek-r1',
      spec_name: 'CPU-4C',
      policy: 'confirm',
      workspace_folder: 'proj',
    },
  });
  assert.match(statusText, /运行中（running）/);
  assert.match(statusText, /操作前确认/);
  assert.match(statusText, /默认工作区 \/ proj/);
});

test('CLI integration: agent list, status, start, stop, run (SSE streaming, reconnect, approvals, auto-start, trace)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tongjiagi-agent-'));
  const requests = [];
  const agents = new Map([
    [
      1910,
      {
        id: 1910,
        name: '同济科研助手',
        description: '测试智能体',
        phase: 'ready',
        runtime_label: 'Hermes',
        model_source: 'platform',
        model: 'deepseek-r1',
        spec_name: 'CPU-4C8G',
        policy: 'confirm',
        workspace_folder: '',
        updated_at: '2026-12-03T08:14:14Z',
      },
    ],
    [
      1911,
      {
        id: 1911,
        name: '未配置助手',
        phase: 'unlinked',
        runtime_label: 'pi',
        model: 'deepseek-v3',
        spec_name: '',
        updated_at: '2026-12-02T08:00:00Z',
      },
    ],
  ]);

  let enablePolls = 0;
  let disablePolls = 0;
  let taskSeq = 100;
  const tasks = new Map();
  let sseAttempts = 0;

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = req.headers['content-type']?.includes('application/json') && raw.length ? JSON.parse(raw.toString()) : undefined;
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), json });
    assert.equal(req.headers.authorization, 'Bearer test-agent-token');

    if (url.pathname === '/api/v1/agents' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: [...agents.values()] }));
      return;
    }

    const wbMatch = url.pathname.match(/^\/api\/v1\/agents\/(\d+)\/workbench$/);
    if (wbMatch && req.method === 'GET') {
      const agent = agents.get(Number(wbMatch[1]));
      if (agent.phase === 'starting' && ++enablePolls >= 2) agent.phase = 'running';
      if (agent.phase === 'stopping' && ++disablePolls >= 2) agent.phase = 'ready';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: { agent: { ...agent }, runtime: { mcp: true, tools: true } } }));
      return;
    }

    const enableMatch = url.pathname.match(/^\/api\/v1\/agents\/(\d+)\/enable$/);
    if (enableMatch && req.method === 'POST') {
      assert.equal(raw.length, 0);
      const agent = agents.get(Number(enableMatch[1]));
      agent.phase = 'starting';
      enablePolls = 0;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 200, message: 'ok', data: null }));
      return;
    }

    const disableMatch = url.pathname.match(/^\/api\/v1\/agents\/(\d+)\/disable$/);
    if (disableMatch && req.method === 'POST') {
      assert.equal(raw.length, 0);
      const agent = agents.get(Number(disableMatch[1]));
      agent.phase = 'stopping';
      disablePolls = 0;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 200, message: 'ok', data: null }));
      return;
    }

    const createTaskMatch = url.pathname.match(/^\/api\/v1\/agents\/(\d+)\/tasks$/);
    if (createTaskMatch && req.method === 'POST') {
      const tid = ++taskSeq;
      const sid = json.session_id || `sess-${tid}`;
      const record = {
        id: tid,
        session_id: sid,
        input: json.input,
        files: json.files || [],
        status: 'running',
        output: '',
        error: '',
        approvedOption: null,
        started_at: '2026-12-03T08:15:00Z',
        finished_at: null,
      };
      tasks.set(tid, record);
      sseAttempts = 0;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: { id: tid, session_id: sid, status: 'running', started_at: record.started_at } }));
      return;
    }

    const approvalMatch = url.pathname.match(/^\/api\/v1\/agents\/(\d+)\/tasks\/(\d+)\/approvals\/([^/]+)$/);
    if (approvalMatch && req.method === 'POST') {
      const task = tasks.get(Number(approvalMatch[2]));
      task.approvedOption = json.option_id;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: null }));
      return;
    }

    const eventsMatch = url.pathname.match(/^\/api\/v1\/agents\/(\d+)\/tasks\/(\d+)\/events$/);
    if (eventsMatch && req.method === 'GET') {
      const tid = Number(eventsMatch[2]);
      const task = tasks.get(tid);
      const after = Number(url.searchParams.get('after') || '0');
      sseAttempts++;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });

      if (task.input.includes('FAIL_ME')) {
        task.status = 'failed';
        task.error = '工具执行失败';
        res.write(`data: ${JSON.stringify({ seq: 1, type: 'status', data: { status: 'failed', error: '工具执行失败' } })}\n\n`);
        res.write('event: end\ndata: {}\n\n');
        res.end();
        return;
      }

      if (task.input.includes('NEED_APPROVAL')) {
        if (after === 0) {
          res.write(`data: ${JSON.stringify({ seq: 1, type: 'status', data: { status: 'waiting_approval' } })}\n\n`);
          res.write(
            `data: ${JSON.stringify({
              seq: 2,
              type: 'approval',
              data: {
                id: 'appr-1',
                title: '执行命令 rm -rf tmp',
                status: 'pending',
                options: [
                  { id: 'opt-allow', kind: 'allow_once' },
                  { id: 'opt-deny', kind: 'reject_once' },
                ],
              },
            })}\n\n`,
          );
          // Close stream without end so client reconnects after answering approval.
          res.end();
          return;
        }
        task.status = 'completed';
        task.output = `审批结果=${task.approvedOption}`;
        res.write(`data: ${JSON.stringify({ seq: 3, type: 'text', data: { text: task.output } })}\n\n`);
        res.write(`data: ${JSON.stringify({ seq: 4, type: 'status', data: { status: 'completed' } })}\n\n`);
        res.write('event: end\ndata: {}\n\n');
        res.end();
        return;
      }

      // Normal streaming with one simulated disconnect mid-stream to verify after=seq resume.
      if (after === 0 && sseAttempts === 1) {
        res.write(`data: ${JSON.stringify({ seq: 1, type: 'tool', data: { id: 's1', input: 'ls -la', status: 'running' } })}\n\n`);
        res.write(`data: ${JSON.stringify({ seq: 2, type: 'text', data: { text: '第一段，' } })}\n\n`);
        res.end();
        return;
      }
      task.status = 'completed';
      task.output = '第一段，第二段完成。';
      task.finished_at = '2026-12-03T08:15:05Z';
      res.write(`data: ${JSON.stringify({ seq: 3, type: 'tool', data: { id: 's1', input: 'ls -la', status: 'completed' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ seq: 4, type: 'text', data: { text: '第二段完成。' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ seq: 5, type: 'artifact', data: { artifacts: [{ path: 'out.md', name: 'out.md', size: 42 }] } })}\n\n`);
      res.write(`data: ${JSON.stringify({ seq: 6, type: 'status', data: { status: 'completed' } })}\n\n`);
      res.write('event: end\ndata: {}\n\n');
      res.end();
      return;
    }

    const getTaskMatch = url.pathname.match(/^\/api\/v1\/agents\/(\d+)\/tasks\/(\d+)$/);
    if (getTaskMatch && req.method === 'GET') {
      const task = tasks.get(Number(getTaskMatch[2]));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 200,
          data: {
            id: task.id,
            session_id: task.session_id,
            input: task.input,
            status: task.status,
            output: task.output,
            error: task.error,
            record: JSON.stringify({
              steps: [{ id: 's1', input: 'ls -la', status: 'completed' }],
              artifacts: task.status === 'completed' && !task.input.includes('NEED_APPROVAL') ? [{ path: 'out.md', name: 'out.md', size: 42 }] : [],
            }),
            started_at: task.started_at,
            finished_at: task.finished_at,
          },
        }),
      );
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 404 }));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const run = args =>
    exec(process.execPath, ['bin/tongji-agi.js', ...args, '--base-url', origin], {
      cwd: process.cwd(),
      env: { ...process.env, TONGJIAGI_TOKEN: 'test-agent-token', TONGJIAGI_CONFIG_DIR: join(dir, 'cfg') },
    });

  try {
    // 1. agent list (human & json)
    const listHuman = await run(['agent', 'list']);
    assert.match(listHuman.stdout, /1910/);
    assert.match(listHuman.stdout, /同济科研助手/);
    assert.match(listHuman.stdout, /已停止/);
    const listJson = JSON.parse((await run(['agent', 'list', '--status', 'pending', '--json'])).stdout);
    assert.deepEqual(listJson.map(a => a.id), [1911]);

    // 2. agent status
    const statusHuman = await run(['agent', 'status', '1910']);
    assert.match(statusHuman.stdout, /ID：1910/);
    assert.match(statusHuman.stdout, /已停止（ready）/);

    // 3. agent start rejects unlinked agent before calling /enable
    await assert.rejects(run(['agent', 'start', '1911']), /尚未关联机器资源/);
    assert.equal(requests.filter(r => r.path === '/api/v1/agents/1911/enable').length, 0);

    // 4. agent run without --auto-start rejects stopped agent
    await assert.rejects(run(['agent', 'run', '1910', '你好']), /agent start 1910/);

    // 5. agent start polls starting -> running, and second start is idempotent
    const started = JSON.parse((await run(['agent', 'start', '1910', '--interval', '1', '--json'])).stdout);
    assert.equal(started.phase, 'running');
    assert.equal(started.already_running, false);
    const startedAgain = JSON.parse((await run(['agent', 'start', '1910', '--json'])).stdout);
    assert.equal(startedAgain.already_running, true);
    assert.equal(requests.filter(r => r.path === '/api/v1/agents/1910/enable').length, 1);

    // 6. agent run streams text to stdout, reconnects with after=2, and redacts secrets in trace
    const traceFile = join(dir, 'agent.trace.jsonl');
    const runText = await run(['agent', 'run', '1910', 'PRIVATE_PROMPT_XYZ', '--file', 'data.csv', '--trace', traceFile]);
    assert.equal(runText.stdout, '第一段，第二段完成。\n');
    assert.match(runText.stderr, /\[工具:running\] ls -la/);
    assert.match(runText.stderr, /产出文件：out\.md/);
    const createReq = requests.findLast(r => r.path === '/api/v1/agents/1910/tasks' && r.method === 'POST');
    assert.deepEqual(createReq.json.files, ['data.csv']);
    assert.ok(requests.some(r => r.path.endsWith('/events') && r.query.after === '2'));
    const traceContent = await readFile(traceFile, 'utf8');
    assert.ok(!traceContent.includes('PRIVATE_PROMPT_XYZ'));
    assert.ok(!traceContent.includes('第一段'));
    assert.match(traceContent, /\/api\/v1\/agents\/:id\/tasks/);

    // 7. agent run with --approve allow_once & --json
    const approved = JSON.parse(
      (await run(['agent', 'run', '1910', '--prompt', 'NEED_APPROVAL', '--session', 'sess-keep', '--approve', 'allow_once', '--json'])).stdout,
    );
    assert.equal(approved.session_id, 'sess-keep');
    assert.equal(approved.output, '审批结果=opt-allow');

    // 8. agent run with --no-wait returns immediately without opening SSE
    const eventsBeforeNoWait = requests.filter(r => r.path.endsWith('/events')).length;
    const detached = JSON.parse((await run(['agent', 'run', '1910', '--prompt', '后台任务', '--no-wait', '--json'])).stdout);
    assert.equal(detached.status, 'running');
    assert.equal(requests.filter(r => r.path.endsWith('/events')).length, eventsBeforeNoWait);

    // 9. agent run exits with code 2 on failed task
    await assert.rejects(
      run(['agent', 'run', '1910', '--prompt', 'FAIL_ME']),
      error => error.code === 2 && /工具执行失败/.test(error.stderr),
    );

    // 10. agent stop polls stopping -> ready, and second stop is idempotent
    const stopped = JSON.parse((await run(['agent', 'stop', '1910', '--interval', '1', '--json'])).stdout);
    assert.equal(stopped.phase, 'ready');
    assert.equal(stopped.already_stopped, false);
    const stoppedAgain = JSON.parse((await run(['agent', 'stop', '1910', '--json'])).stdout);
    assert.equal(stoppedAgain.already_stopped, true);
    assert.equal(requests.filter(r => r.path === '/api/v1/agents/1910/disable').length, 1);

    // 11. agent run --auto-start starts stopped agent then executes task
    const autoStarted = JSON.parse(
      (await run(['agent', 'run', '1910', '--prompt', '自动启动后执行', '--auto-start', '--interval', '1', '--json'])).stdout,
    );
    assert.equal(autoStarted.status, 'completed');
    assert.equal(autoStarted.output, '第一段，第二段完成。');
    assert.equal(agents.get(1910).phase, 'running');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('probeAgentsOnce and keepaliveAgents start stopped/error agents, skip pending/stopping, isolate errors, and honor 401/abort', async () => {
  const states = new Map([
    [10, { id: 10, name: 'Online', phase: 'running', updated_at: '2026-12-04T10:00:00Z' }],
    [20, { id: 20, name: 'Stopped', phase: 'ready', updated_at: '2026-12-04T09:00:00Z' }],
    [30, { id: 30, name: 'Errored', phase: 'error', updated_at: '2026-12-04T08:00:00Z' }],
    [40, { id: 40, name: 'Draft', phase: 'unlinked', updated_at: '2026-12-04T07:00:00Z' }],
    [50, { id: 50, name: 'Stopping', phase: 'stopping', updated_at: '2026-12-04T06:00:00Z' }],
    [60, { id: 60, name: 'Broken', phase: 'ready', updated_at: '2026-12-04T05:00:00Z' }],
  ]);
  const enabledIds = [];
  const fakeClient = {
    async agents() {
      return [...states.values()].map(a => ({ ...a }));
    },
    async agentWorkbench(id) {
      return { agent: { ...states.get(Number(id)) } };
    },
    async agentEnable(id) {
      const num = Number(id);
      enabledIds.push(num);
      if (num === 60) throw new Error('quota exceeded');
      states.get(num).phase = 'running';
      return null;
    },
  };

  const probe = await probeAgentsOnce(fakeClient, { pollInterval: 0.01 });
  assert.equal(probe.total, 6);
  assert.equal(probe.running, 1);
  assert.equal(probe.started, 2);
  assert.equal(probe.skipped, 2);
  assert.equal(probe.failed, 1);
  assert.deepEqual(enabledIds.sort((a, b) => a - b), [20, 30, 60]);
  assert.equal(probe.agents.find(a => a.id === 40).action, 'skipped_pending');
  assert.equal(probe.agents.find(a => a.id === 50).action, 'skipped_stopping');
  assert.equal(probe.agents.find(a => a.id === 60).action, 'failed');
  assert.match(formatKeepaliveProbe(1, probe), /第 1 次探测：共 6 个智能体，1 运行中，2 已拉起.*2 跳过.*1 失败/);

  // Explicit agentIds reports missing IDs cleanly
  const filtered = await probeAgentsOnce(fakeClient, { agentIds: ['10', '999'] });
  assert.equal(filtered.total, 2);
  assert.equal(filtered.agents.find(a => a.id === 999).action, 'missing');

  // keepaliveAgents retries transient 503, honors AbortSignal, and stops immediately on 401 with exitCode=2
  let listCalls = 0;
  const retryClient = {
    async agents() {
      listCalls++;
      if (listCalls === 1) {
        const err = new Error('transient 503');
        err.status = 503;
        throw err;
      }
      return [{ id: 10, name: 'Online', phase: 'running' }];
    },
  };
  const retries = [];
  const controller = new AbortController();
  const kaRes = await keepaliveAgents(retryClient, {
    intervalMs: 5000,
    retries: 2,
    retryBackoffMs: [10],
    signal: controller.signal,
    onRetry: info => retries.push(info.attempt),
    onProbe: () => controller.abort(),
  });
  assert.deepEqual(retries, [1]);
  assert.equal(kaRes.runs, 1);
  assert.equal(kaRes.stopped, true);

  const authDeadClient = {
    async agents() {
      const err = new Error('登录已失效');
      err.status = 401;
      throw err;
    },
  };
  await assert.rejects(
    keepaliveAgents(authDeadClient, { intervalMs: 10, retries: 3, retryBackoffMs: [10] }),
    err => err.status === 401 && err.exitCode === 2,
  );
});

test('CLI integration: agent keepalive probes every cycle, restarts stopped agents, syncs IAM refresh, and handles --once failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tongjiagi-agent-keepalive-'));
  const configDir = join(dir, 'config');
  let listCount = 0;
  let iamRefreshCount = 0;
  let failEnableId = null;

  const agents = new Map([
    [952, { id: 952, name: 'Hermes', phase: 'running', updated_at: '2026-12-04T12:00:00Z' }],
    [1910, { id: 1910, name: 'Worker', phase: 'ready', updated_at: '2026-12-04T11:00:00Z' }],
    [1911, { id: 1911, name: 'Unlinked', phase: 'unlinked', updated_at: '2026-12-04T10:00:00Z' }],
  ]);

  let agiOrigin;
  const iamServer = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/idp/oauth2/authorize' && (req.headers.cookie || '').includes('_idp_session=ka-idp')) {
      iamRefreshCount++;
      res.writeHead(302, { location: `${agiOrigin}/callback?code=ka-${iamRefreshCount}` });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><title>系统登录</title></html>');
  });

  const makeJwt = expOffset => {
    const now = Math.floor(Date.now() / 1000);
    const h = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
    const b = Buffer.from(JSON.stringify({ iat: now, exp: now + expOffset })).toString('base64url');
    return `${h}.${b}.sig`;
  };
  let validToken = makeJwt(86400);

  const agiServer = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/v1/auth/sso/discover') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: { redirect_url: `${iamOrigin}/idp/oauth2/authorize` } }));
      return;
    }
    if (url.pathname === '/callback') {
      validToken = makeJwt(86400);
      res.writeHead(302, { location: `/sso/callback?token=${encodeURIComponent(validToken)}` });
      res.end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${validToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 401 }));
      return;
    }
    if (url.pathname === '/api/v1/auth/me') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: { id: 37070, username: '2533592', real_name: '同济用户' } }));
      return;
    }
    if (url.pathname === '/api/v1/agents' && req.method === 'GET') {
      listCount++;
      // Simulate agent 952 auto-stopping before the 2nd keepalive probe
      if (listCount === 2) agents.get(952).phase = 'ready';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: [...agents.values()] }));
      return;
    }
    const wb = url.pathname.match(/^\/api\/v1\/agents\/(\d+)\/workbench$/);
    if (wb) {
      const a = agents.get(Number(wb[1]));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: { agent: a } }));
      return;
    }
    const en = url.pathname.match(/^\/api\/v1\/agents\/(\d+)\/enable$/);
    if (en && req.method === 'POST') {
      const id = Number(en[1]);
      if (id === failEnableId) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 500, error_code: 'RUNTIME_ERR' }));
        return;
      }
      agents.get(id).phase = 'running';
      res.writeHead(200, { 'content-length': '0' });
      res.end();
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
        token: validToken,
        expires_at: new Date(Date.now() + 86400_000).toISOString(),
        iam: {
          origin: iamOrigin,
          saved_at: new Date(Date.now() - 3600_000).toISOString(),
          last_refresh_at: new Date(Date.now() - 3600_000).toISOString(),
          cookies: [{ name: '_idp_session', value: 'ka-idp', origin: iamOrigin, domain: '127.0.0.1', hostOnly: true, path: '/idp' }],
        },
      },
      configDir,
    );

    // 1. Two-cycle keepalive: cycle 1 starts 1910 & refreshes IAM; cycle 2 catches stopped 952 and restarts it
    const res = await runCli(['agent', 'keepalive', '--interval', '1s', '--auth-interval', '1s', '--max-runs', '2', '--json']);
    const runs = res.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(runs.length, 2);
    assert.equal(runs[0].run, 1);
    assert.equal(runs[0].auth_refreshed, true);
    assert.equal(runs[0].running, 1);
    assert.equal(runs[0].started, 1);
    assert.equal(runs[0].skipped, 1);
    assert.equal(runs[0].agents.find(a => a.id === 1910).action, 'started');

    assert.equal(runs[1].run, 2);
    assert.equal(runs[1].running, 1);
    assert.equal(runs[1].started, 1);
    assert.equal(runs[1].agents.find(a => a.id === 952).action, 'started');
    assert.ok(iamRefreshCount >= 1);

    // 2. Scoped --once probe on a single agent ID
    const onceRes = await runCli(['agent', 'keepalive', '952', '--once', '--no-auth-refresh', '--json']);
    const onceJson = JSON.parse(onceRes.stdout);
    assert.equal(onceJson.total, 1);
    assert.equal(onceJson.running, 1);

    // 3. --once exits with code 2 when starting a stopped agent fails
    agents.get(1910).phase = 'ready';
    failEnableId = 1910;
    await assert.rejects(
      runCli(['agent', 'keepalive', '1910', '--once', '--no-auth-refresh', '--json']),
      err => err.code === 2 && JSON.parse(err.stdout).failed === 1,
    );
  } finally {
    await Promise.all([
      new Promise(r => iamServer.close(r)),
      new Promise(r => agiServer.close(r)),
    ]);
    await rm(dir, { recursive: true, force: true });
  }
});
