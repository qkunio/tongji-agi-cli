# 接口调查记录

调查时间：2026-10-27。目标页面：https://agi.tongji.edu.cn/aigc/video 。API 根路径为同域 `/api/v1`，JSON 成功封装为 `{ "code": 200, "message": "...", "data": ... }`。

## 认证

1. 未登录访问视频页，前端重定向 `/login?redirect=/aigc/video`。
2. 点击统一身份认证按钮，调用 `GET /api/v1/auth/sso/discover?domain=tongji`。
3. 返回 `data.redirect_url`，指向 `https://iam.tongji.edu.cn/idp/oauth2/authorize`，包含 OAuth 的 `client_id`、`redirect_uri`、`response_type`、`state`。
4. 网站服务端处理统一认证后，浏览器回到同域 `/sso/callback?token=...`。前端将平台 Token 存入 `sessionStorage.access_token`，然后读取 `GET /api/v1/auth/me`。
5. 后续 API 请求使用 `Authorization: Bearer <platform-token>`，不是直接使用统一认证的密码或 Cookie。

CLI 的 `login` / `login --qr` 仅在 `/auth/me` 验证成功后保存凭证（`0600`），不要求平台允许任意 localhost OAuth 回调，且绝不将密码、Cookie、Token 或 IAM 重定向记录入 trace。平台侧无独立 `/auth/refresh` 接口，单个 JWT 固定 24 小时（86400s）失效。

### 同济 IAM 静默续签机制（2026-12-03 ～ 2026-12-04 实测验证）

- **唯一核心 SSO 凭证**：扫码或浏览器登录完成 `POST /idp/AuthnEngine` 后，`iam.tongji.edu.cn` 签发会话级 Cookie `_idp_session`（`Domain=iam.tongji.edu.cn; Path=/idp`，无显式 `Max-Age`/`Expires`）及容器 Cookie `SESSION`（`Path=/idp`）。实测单独携带 `_idp_session` 即可沿 `GET /api/v1/auth/sso/discover?domain=tongji` → `GET /idp/oauth2/authorize` → `302 /idp/AuthnEngine` 直接跳过 `ActionAuthChain` 登录页，经 `/idp/profile/OAUTH2/AuthorizationCode/SSO` 与平台 `/callback` 静默换发全新的 24 小时平台 JWT；单独携带 `SESSION` 会被退回登录页。
- **滑动空闲超时边界**：`_idp_session` 经纯空闲 32 分钟、61 分钟均存活，纯空闲 121 分钟后失效，即服务端滑动空闲超时在 **62 ～ 120 分钟**之间；`SESSION` 滑动超时在 45 ～ 60 分钟之间，且过期后由 `_idp_session` 自动重建。
- **长时保活与不互踢验证**：每 45 分钟执行一次纯 HTTP 静默续签，连续 **34 / 34 次成功**、稳定在线 **25.68 小时**，依次跨越 2h / 3h / 4h / 6h / 8h / 12h / 跨日零点 / 24h 节点；第 32 次（`+24.17h`）时初始 JWT 已如期返回 `401 token is expired`，同一 `_idp_session` 仍继续签发有效的新 24h JWT。签发新 JWT 后旧未过期 JWT 均保持 `200 OK` 不互踢。
- **CLI 实现**：`login --qr` 与 `login` 将 IAM 会话持久化到 `session.json`（`0600`）；`auth refresh` 与 `auth keepalive --interval 45m` 通过纯 HTTP 静默续签（IAM 失效返回退出码 `2`，可选 `--fallback-qr`）；普通命令遇到临期或 `401` 时自动静默续签一次。

## 通用生成 API

图片、视频、音乐和 3D 工作流共享以下 API，生成请求使用 `template_code` 选择服务端工作流。CLI 的 `generate` 命令不按 `type` 拦截工作流，`capabilities` 从真实列表动态归类。

| 方法 | 路径（省略 `/api/v1`） | 用途 | 验证 |
| --- | --- | --- | --- |
| GET | `/auth/me` | 验证身份 | 真实请求成功 |
| GET | `/aigc/templates` | 可用工作流与参数 schema | 真实请求成功 |
| GET | `/aigc/resource-quota` | 用户生成配额 | 真实请求成功 |
| POST | `/aigc/inputs` | 参考图上传 | 纯色 PNG 测试图，真实成功 |
| POST | `/aigc/quote` | 获取报价和报价凭证 | 文生/图生视频均真实成功 |
| POST | `/aigc/estimate` | 网页预估费用与耗时 | 前端代码确认；CLI 使用 quote |
| POST | `/aigc/tasks` | 提交生成任务 | 真实文生视频、文生图、图生图成功；图生视频提交仍仅本地模拟验证 |
| GET | `/aigc/tasks` | 分页/过滤任务列表 | 真实请求成功 |
| GET | `/aigc/tasks/:id` | 单个任务状态和输出 | 真实请求成功 |
| GET | `/aigc/tasks/:id/details` | 任务原始生成参数 | 前端代码确认 |
| GET | `/aigc/tasks/:id/outputs/:index` | 下载任务结果 | 已有图片及新生成视频真实下载成功 |
| POST | `/aigc/tasks/:id/cancel` | 取消任务 | 前端代码及客户端方法确认，未在真实站点执行 |

上传使用 `multipart/form-data`，文件字段名是 **`image`**。响应的 `data.path` 作为对应图片参数的值传给 quote/tasks；不能把本机路径直接传到生成接口。

报价请求：

```json
{
  "template_code": "minimax-h3-t2v",
  "params": { "prompt": "描述", "duration": "5秒", "seed": 42 },
  "count": 1
}
```

报价响应的 `data` 含 `custom`、`billing_enabled`、`billing_mode`、`count`、`total_points`、`total_money`、`token`。实测 MiniMax 工作流 `custom=false`、`billing_enabled=true`、`billing_mode="points"`、`total_points=0`；结合网页计费分支，它表示按实际产出/运行用量结算，不能把 0 解读为免费。网页的 estimate 显示另一个预估金额。

任务创建请求在上述 payload 上增加：

```json
{
  "quote_token": "<quote response data.token>",
  "idempotency_key": "<UUID>"
}
```

创建成功后读取 `data.task_ids`。网页遇到未确认的提交响应时复用幂等键；CLI 在本机保存待恢复 payload 并提供 `task retry`。

任务列表支持 `type`、`template_code`、`status`、`page`、`page_size`，响应为 `{ "total": ..., "list": [...] }`。网页还使用了 `ids`、`start`、`end`、`view` 等筛选。任务详情含 `status`、`progress`、`execution_stage`、`outputs`、`billing`、排队信息和时间字段；运行中的状态为 `queued/submitted/running/moderating`。

## 我的套餐与剩余额度

页面：`https://agi.tongji.edu.cn/system/my-subscriptions`。公开页面组件为 `/assets/MySubscriptions-BVnRTKhY.js`，API 模块为 `/assets/codingPlan-Cm58VVYC.js`。新增 CLI 命令是 `tongjiagi usage`，或 `tongjiagi usage --json`。

| 方法 | 路径（省略 `/api/v1`） | 含义 |
| --- | --- | --- |
| GET | `/my-coding-plans?page=1&page_size=100` | 我的套餐列表，`data.list` 为套餐订阅 |
| GET | `/my-coding-plans/{user_plan_id}/usage` | 当前订阅的精确余额、分类额度和重置时间 |
| GET | `/billing/overview` | 计费模式；有多个有效套餐时用于按网页规则选择当前套餐 |

`{user_plan_id}` 为我的套餐列表中订阅记录的 **`id`**，不是套餐定义的 `plan_id`。查询只发送 GET，使用平台 Bearer Token，不创建任务、不兑换或续订套餐。

网页选择 `status=active` 且未到期的套餐：积分模式按开通时间从新到旧选取；订阅模式先按套餐价格从高到低选取，再按开通时间与订阅 ID 排序。CLI 使用同样的规则。

| 展示项目 | 已使用 / 上限字段 | 重置字段 |
| --- | --- | --- |
| 积分 · 本周期 | `points_period_used` / `points_included`，优先使用 `points_period_remaining` | `next_reset_at` |
| 文本 · 本周期（周重置） | `text_week_used` / `text_week_limit` | `text_week_reset_at` |
| 图片 · 本周期 | `image_used` / `image_limit` | `next_reset_at` |
| 视频 · 本周期 | `video_used` / `video_limit` | `next_reset_at` |
| 语音 · 本周期 | `audio_used` / `audio_limit` | `next_reset_at` |

剩余百分比为 `round(remaining / limit * 100)`，限制到 0～100。普通分类剩余量为 `max(0, limit-used)`；积分优先采用服务端精确剩余值，即使该值为 0。负数 limit 隐藏该项，limit 为 0 表示“不限”。非积分模式的图片、视频、语音使用“有效期”标签；每 5 小时额度启用时也会显示。

2026-10-27 真实读取与用户截图一致：积分剩余 `990.6/1000`，文本 `100%`，图片 `196/200=98%`，视频 `228/240=95%`，语音 `300/300=100%`；下次重置 `2026-11-03T11:34:43+08:00`。默认表格以北京时间显示到分钟，JSON 保留原始完整时间和精确数值。脱敏 trace 将订阅 ID 写为 `:id`。

## 智能体管理与运行

调查时间：2026-12-03。页面：`/agent/my` 与 `/agent/my/:id`。公开前端模块为 `/assets/agentStudio-CHXoCaW-.js`、`/assets/AgentMine-UyobQ49v.js`、`/assets/AgentStudio-DhhnijLK.js`、`/assets/StudioTaskCard-gWRqD3Tq.js`。对应 CLI 命令：`tongji-agi agent list`、`agent status`、`agent start`、`agent stop`、`agent keepalive`、`agent run`。

| 方法 | 路径（省略 `/api/v1`） | 含义 |
| --- | --- | --- |
| GET | `/agents` | 当前账号的智能体列表 |
| GET | `/agents/:id/workbench` | 智能体工作台状态（含 `agent.phase`、配置、可用模型与 Runtime 能力） |
| POST | `/agents/:id/enable` | 启动智能体运行环境（空请求体，前端超时 300s） |
| POST | `/agents/:id/disable` | 停止智能体运行环境（空请求体，前端超时 300s，会中断执行中的任务） |
| POST | `/agents/:id/tasks` | 提交智能体任务（`session_id` 为空串表示新建会话，含 `input`、`files`、`skill_ids`、`mcp_ids`、`tool_ids`） |
| GET | `/agents/:id/tasks/:tid/events?after=:seq` | SSE 任务事件流（`status`/`thought`/`tool`/`text`/`plan`/`approval`/`artifact`/`title`，遇到 `event: end` 结束） |
| GET | `/agents/:id/tasks/:tid` | 获取智能体任务最终状态、输出与记录 |
| POST | `/agents/:id/tasks/:tid/approvals/:aid` | `confirm` 执行权限下提交审批选项 `{ "option_id": "..." }` |
| POST | `/agents/:id/tasks/:tid/cancel` | 取消运行中的智能体任务 |

启动前置状态机：`unlinked`（需先 `POST /agents/:id/resource-link` 关联机器资源）→ `unconfirmed`（需先 `PUT /agents/:id/config` 确认配置）→ `ready`（已停止）⇄ `starting` → `running` → `stopping` → `ready`；异常态为 `error`（可重新调 `/enable`）。任务运行中状态为 `running`/`waiting_approval`/`stopping`，终态为 `completed`/`cancelled`/`failed`/`interrupted`。

## 证据来源与边界

- 网站公开前端入口：`/assets/index-DFdW0IuF.js`（2026-12-03 更新为 `/assets/index-Ce3P0ag2.js`）。
- 视频生成页：`/assets/AigcGenerator-F73lREFk.js`。
- 登录和回调：`/assets/Login-C_wxPUrZ.js`、`/assets/SsoCallback-cpD3PfDC.js`。
- 真实调用的脱敏结构记录：`verified-api.trace.jsonl`；来源为 CLI 的浏览器登录监听及文生/图生视频报价验证。该文件不包含响应值、Token 或用户数据。
- 最初的真实结果下载取一个已有成功的图片任务，验证返回 PNG 字节，共 5,425,101 字节；该临时下载文件已删除。
- 用户随后要求实际生成一个视频，CLI 提交任务 `465474`，工作流 `minimax-h3-t2v`，时长参数 `5秒`。任务经过 `queued → running → moderating → succeeded`，结果为约 5.17 秒 MP4，最终 `billing.status=settled`、`billing.points_cost=3`。视频保存为项目内 `outputs/tongji-campus-465474.mp4`。
- 后续真实文生图任务 `465484` 使用 `t2i-krea2-turbo`、画幅 `16:9`，生成 1360×768 校园 PNG，结算 0.1 积分；真实图生图任务 `465487` 使用 `qwen-image-2-1-e`、20 步，以先前视频中的一帧为参考图，将场景编辑为雨后傍晚，同样结算 0.1 积分。对应 CLI 命令为 `image text` 和 `image image`，共享上传、报价、幂等提交、等待及下载接口。
- 通用入口调查发现当前账号可见 29 个工作流：`t2i=8`、`i2i=4`、`t2v=2`、`i2v=2`、`t2a=3`、`t23d=4`、`i23d=6`。29 个工作流使用的文本、选项、整数、小数和图片参数均通过本地构造检查；文生 3D 工作流 `native-import-25` 已通过真实 schema 下的 CLI dry-run，没有提交 3D 任务。通用入口对模拟的未知服务端类别也完成了提交集成测试。
- 尚未真实执行图生视频生成或取消任务；图生视频已验证到参考图上传和报价。

工作流 code、schema、权限、计费和前端文件名可能随平台更新变化，CLI 每次从服务器读取可见工作流，不使用前端演示数据里的 `t2v-default` 等占位 code。
