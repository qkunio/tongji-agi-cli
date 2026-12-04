# tongji-agi-cli

将同济大学人工智能服务平台（`agi.tongji.edu.cn`）的生成工作流封装为独立命令行工具。统一入口直接读取当前账号可见的工作流及其参数 schema，支持图片、视频、音乐、3D 模型及服务端后续新增类别，无需为每种类别单独硬编码命令。

这是基于平台前端与实际请求实现的非官方客户端，使用你自己的平台账号权限与额度。

## 安装

需要 **Node.js 22** 或更新版本；无图形界面/SSH 环境可直接用 `--qr` 微信/企业微信扫码登录或 `--token-stdin` 导入 Token；桌面浏览器登录需要 Google Chrome（也支持 `--browser msedge` 或 `--browser chromium`）。

```sh
git clone https://github.com/qkunio/tongji-agi-cli.git
cd tongji-agi-cli
npm install
npm link
tongji-agi --help
```

全局链接后同时提供 `tongji-agi` 和兼容别名 `tongjiagi`；不全局安装也可直接运行 `./bin/tongji-agi.js` 或 `node bin/tongji-agi.js`。

## 登录与凭证

```sh
# 独立浏览器登录（桌面环境，自动保存 IAM 静默续签会话）
tongji-agi login
tongji-agi auth status

# 纯 HTTP 微信/企业微信扫码登录（推荐无图形界面/SSH 环境，无需浏览器和密码）
tongji-agi login --qr
tongji-agi login --qr --qr-output ./login-qr.jpg

# 纯 HTTP 静默续签（复用已保存的同济 IAM 会话换发全新 24h JWT，无需扫码）
tongji-agi auth refresh
# 若 IAM 会话已失效则自动切回扫码登录
tongji-agi auth refresh --fallback-qr

# 常驻自动保活（默认每 45 分钟续签一次，保持 IAM 滑动会话与平台 JWT 持续有效）
tongji-agi auth keepalive
tongji-agi auth keepalive --interval 45m --retries 3 --json

# 通过 stdin 导入已有平台 Bearer Token（避免在命令行参数暴露）
printf '%s' "$TOKEN" | tongji-agi login --token-stdin

# 移除本机凭证与 IAM 会话
tongji-agi logout
```

- `login --qr` 通过纯 HTTP 对接同济统一身份认证的微信/企业微信扫码登录链，直接在终端输出二维码（也可经 `--qr-output` 导出图片），扫码确认后自动沿 OAuth 回调提取平台 Bearer Token 并经 `/auth/me` 验证保存，同时保存同济 IAM 的 `_idp_session` 供后续免扫码静默续签，无需桌面环境、无需密码。
- `login` 打开独立临时浏览器窗口完成同济统一身份认证，CLI 自动捕获同域平台 Bearer Token 与 IAM SSO 会话 Cookie、经 `/auth/me` 校验后保存并关闭浏览器；不读取或保存统一身份认证密码，不复用日常浏览器配置。
- **静默续签与长期在线**：
  - 平台 JWT 固定 24 小时过期且无 `/auth/refresh`；但同济 IAM 的 `_idp_session` 采用**滑动空闲超时**（实测在 62～120 分钟之间），每 45 分钟走一次纯 HTTP 静默 SSO 即可持续刷新 IAM 计时器并滚动换发新的 24 小时平台 JWT（实测连续 34 次 / 25.68 小时零失败，跨越 24 小时 JWT 过期边界）。
  - 普通命令遇到凭证 5 分钟内临期或服务端返回 `401` 时，若本机存有 IAM 会话会自动静默续签并透明重试一次。
  - 需长期挂机（如远程 Linux 服务器定时任务或智能体自动化）时，可前台/systemd 运行 `tongji-agi auth keepalive --interval 45m`，或通过 `crontab` 每 30 分钟调用一次 `tongji-agi auth refresh`（例如 `*/30 * * * * tongji-agi auth refresh >/dev/null`）；当 IAM 会话真正失效（如机器休眠超过 2 小时或 IAM 服务重启）时返回独立退出码 **`2`**（网络瞬断返回 `1`），方便外部脚本区分重试或触发扫码告警。
- 默认凭证路径为 `~/.config/tongjiagi/session.json`（目录权限 `0700`，文件权限 `0600`），可用 `TONGJIAGI_CONFIG_DIR` 或 `TONGJI_AGI_CONFIG_DIR` 覆盖。
- 也可通过 `TONGJIAGI_TOKEN` 或 `TONGJI_AGI_TOKEN` 环境变量注入 Token（不要将其写入命令参数或提交到代码库；使用环境变量时不会触发文件静默续签）。
- `logout` 只删除本机凭证与 IAM Cookie，不注销浏览器网站会话。

## 统一入口：发现全部能力并生成

```sh
# 动态列出当前账号可见的全部类别、工作流与输入要求
tongji-agi capabilities

# 列出或搜索工作流，查看完整参数 schema
tongji-agi workflows list
tongji-agi workflows list --type t2v
tongji-agi workflows list --keyword 3D
tongji-agi workflows show native-import-25

# 统一生成入口（不限制工作流类型白名单）
tongji-agi generate \
  --workflow native-import-25 \
  --prompt '树木环绕的小型校园建筑，简洁的三维模型' \
  --dry-run

# 带图片输入并等待完成、自动下载结果
tongji-agi generate \
  --workflow i2i-hunyuan3d-21 \
  --image ./reference.png \
  --wait \
  --output ./model.glb
```

`generate` 不设置工作流类型白名单：只要工作流对当前账号可见并沿用平台任务接口，即可直接调用。旧的快捷命令保留为兼容别名：

- `tongji-agi video text`（`t2v`，数量上限 3）
- `tongji-agi video image`（`i2v`，数量上限 3）
- `tongji-agi image text`（`t2i`，数量上限 10）
- `tongji-agi image image`（`i2i`，数量上限 10）
- `tongji-agi music generate`（`t2a`，数量上限 1）

### 常用生成选项

- `--param key=value`：覆盖单个参数，可重复使用；大整数需以 JSON 字符串传入，例如 `--param 'seed="18446744073709551615"'`。
- `--params FILE`：读取 JSON 参数对象（优先级：`default` < `--preset` < `--params` < `--param` < `--prompt`）。
- `--image FILE` / `--input key=FILE`：上传本地图片（PNG、JPEG、WebP、GIF，单图默认上限 10 MB）；上传前会先校验所有本地图片格式与体积。
- `--preset ID`：选用工作流 `safe_combinations` 中的已验证参数组合；锁定参数不可修改。
- `--count N`：生成数量，默认 1。
- `--dry-run`：仅在本地构造并校验请求，不上传图片、不报价、不提交。
- `--quote`：上传必要参考图后仅获取报价，不提交任务。
- `--yes`：跳过交互确认直接提交（非交互脚本必须显式传入 `--yes`）。平台按实际产出/运行用量结算时，`quote.total_points=0` **不代表免费**。
- `--wait`：提交后持续轮询直至终态；配合 `--output FILE` 可在单任务完成后自动下载指定 `--index` 输出。
- `--request-id ID`：自定义请求编号（16～128 位字母、数字、下划线或连字符，兼容 `--idempotency-key`）。

## 智能体管理与运行

```sh
# 列出当前账号下的智能体（支持状态与关键字筛选）
tongji-agi agent list
tongji-agi agent list --status running --keyword 科研
tongji-agi agent list --json

# 查看单个智能体的状态与运行配置摘要
tongji-agi agent status 1910

# 启动 / 停止智能体运行环境（默认等待进入终态，--no-wait 立即返回）
tongji-agi agent start 1910
tongji-agi agent stop 1910

# 智能体自动保活（默认每 15 分钟探测当前账号下全部智能体，停止或异常时自动拉起；每 45 分钟同步静默续签 IAM 会话）
tongji-agi agent keepalive
tongji-agi agent keepalive --interval 15m --auth-interval 45m
# 仅保活指定智能体，或单次巡检（适合接入 crontab：*/15 * * * * tongji-agi agent keepalive --once）
tongji-agi agent keepalive 952 --interval 15m
tongji-agi agent keepalive --once --json

# 运行智能体任务（默认流式输出正文到 stdout，进度与工具日志输出到 stderr）
tongji-agi agent run 1910 "分析工作区中的最新数据并生成总结"
tongji-agi agent run 1910 --prompt "继续细化第 2 节" --session <会话ID>
tongji-agi agent run 1910 --prompt "执行检查" --file data.csv --auto-start --approve allow_once
tongji-agi agent run 1910 --prompt "后台执行" --no-wait --json
```

- `agent start` 会先检查智能体阶段：若仍为 `unlinked` / `unconfirmed`，会提示先在网页工作台完成资源关联与配置确认；若已在运行则幂等返回。
- `agent keepalive` 默认每 **15 分钟**（`--interval 15m`）动态拉取当前账号下所有智能体（也可在后面指定一个或多个 `ID`）：对 `running` 跳过，对 `ready` / `error` 自动调用启动并等待就绪（`--no-wait` 可不等待），对 `unlinked` / `unconfirmed` / `stopping` 安全跳过且单实例异常不影响其余智能体；同时默认每 **45 分钟**（`--auth-interval 45m`，可用 `--no-auth-refresh` 关闭）自动静默续签 IAM 会话与平台 JWT，单进程即可兼顾登录保活与智能体 7×24 在线。配合 `--once` 可执行单次巡检（任一实例拉起失败返回退出码 `2`）。
- `agent run` 在智能体未启动时默认提示先 `agent start`，传入 `--auto-start` 可自动启动后再执行；遇到 `confirm` 权限的审批请求时，交互终端会提示选择，非交互脚本可用 `--approve allow_once|allow_always|deny` 自动答复；非 `completed` 终态返回退出码 `2`。

## 套餐用量与任务管理

```sh
# 套餐剩余额度（默认对齐表格，--json 输出精确数值与原始时间）
tongji-agi usage
tongji-agi usage --json

# 生成任务的并发/GPU 配额
tongji-agi quota

# 任务查询、等待、下载、取消
tongji-agi task list --type t2v --status succeeded --page 1 --page-size 20
tongji-agi task get 12345
tongji-agi task details 12345
tongji-agi task wait 12345 --interval 5 --timeout 3600
tongji-agi task download 12345 --index 0 --output ./result.mp4
tongji-agi task cancel 12345
```

- 下载采用临时文件原子落盘，目标文件已存在时拒绝覆盖；跨域重定向时不转发 `Authorization`，拒绝非 HTTPS 外站重定向，并拒绝意外返回的 HTML/JSON 错误页。
- `task wait` 仅在 `succeeded` 时以退出码 `0` 返回；`failed` / `canceled` 返回退出码 `2`；其余错误返回 `1`。Ctrl+C 或超时只停止本地等待，不取消服务端任务。

## 中断后的恢复提交

每次任务提交前会将原始参数、站点和账户标识写入配置目录下的 `submission-ID.json`（`0600`），提交成功后自动删除；若网络中断导致提交结果未知则保留文件，避免重复创建任务造成额外扣费。

```sh
# 查看当前账号下未恢复的待提交记录
tongji-agi task pending

# 复用原始参数与同一请求编号重新报价并恢复提交
tongji-agi task retry 请求编号 --yes --wait
```

## 脱敏网络观察

```sh
tongji-agi login --trace ./login.trace.jsonl --observe 120
tongji-agi generate --workflow minimax-h3-t2v --prompt '测试' --quote --trace ./quote.trace.jsonl
```

Trace 文件以 JSONL 仅记录请求方法、脱敏路径、状态码及字段类型结构，绝不记录 Authorization、Cookie、Token、查询参数值、提示词、图片或响应正文，且拒绝覆盖已存在文件。

## 测试与接口文档

```sh
npm test
```

完整接口调查记录与脱敏样本见 [docs/api.md](docs/api.md) 和 [docs/verified-api.trace.jsonl](docs/verified-api.trace.jsonl)。
