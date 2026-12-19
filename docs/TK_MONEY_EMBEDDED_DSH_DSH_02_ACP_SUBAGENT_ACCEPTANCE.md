# TK-Money 内置 DSH：DSH-02 真实 ACP 原生会话与原生 Subagent 验收

- 日期：2026-12-17（Asia/Shanghai；UTC 记录见证据 `summary.json`）
- Worktree：`.worktrees/dsh-02-subagent-acceptance`
- 分支：`feat/dsh-02-subagent-acceptance`（基线 `main@82914b1`）
- 对应 RFC：[`TK_MONEY_EMBEDDED_DSH_GOAL_ORIENTED_ORCHESTRATION_RFC_V0.1.md`](./TK_MONEY_EMBEDDED_DSH_GOAL_ORIENTED_ORCHESTRATION_RFC_V0.1.md) §1.1、§1.2、§4.4、§7 DSH-02、§8 AT-02
- 修改范围：只新增验收脚本、本记录和 `.verify/` 证据；未改生产源码、`package.json` 或 `node_modules`

## 结论

| 项目 | 结果 | 说明 |
|---|---|---|
| **AT-02 核心：真实 DSH + 真实模型经 ACP 原生委派至少两个子 Agent 并收回结果** | **通过（`at02Verdict: pass`）** | 官方 DSH `0.3.0-rc.3`，真实 `deepseek-account/deepseek-flash`；两个原生子 Agent 并发执行，根回合在两者完成后才结算 |
| 取消后的**后代停止**（RFC §4.4、AT-08 相关） | **未通过（`extendedVerdict: fail`）** | `session/cancel` 立即让根回合以 `cancelled` 结算，但等待 4.5 秒后两个子会话仍无 `turn/end`。只有 `session/close` 才在 15 ms 内让子会话以 `turn/end reason.kind=aborted, reason.reason.kind=parent` 结束 |
| `session/close` / 进程退出 / 清理 | 通过 | `session/close` 返回 `{}`（52 ms）；`session/list` 只有已关闭根会话；stdin EOF 后进程退出码 0；全部 6 个 turn 都有 `turn/end` |
| 整个脚本 | **`partial`，退出码 1** | 28 个检查：**27 pass / 1 fail / 0 skipped**。唯一失败为 `cancel.descendant_turns_stopped_by_cancel` |

> 关键结论：在 0.3.0-rc.3 的 ACP 实测中，**`session/cancel` 只停根执行，不覆盖已经运行的子 Agent 树；`session/close` 才释放后代**。因此不能把 `session/cancel` 当作子树停止的保证；DSH-06 / AT-08 的“取消覆盖子树”验收前，需要改走 `session/close` 或宿主进程树兜底，或等待 DSH 侧修复。AT-02 主路径通过不受此影响。

## 运行命令

```powershell
node scripts/dsh-acp-subagent-acceptance.mjs `
  --out .verify/dsh-02-subagent-acceptance/2026-12-17 --force
```

- 实际退出码：**1**（`summary.json: exitCode=1, verdict="partial"`；因为上表的取消子树停止检查失败）。
- 本轮未传 `--skip-cancel`；未跳过任何检查（`skipped` 0 项）。`--force` 仅用于替换之前保存在同一路径的中间结果。
- 脚本默认值：`--launch auto`（本机解析到 DeepSeek Harness 桌面 CLI），`--model auto`（从已登录路由自动选 `deepseek-account/deepseek-flash`），`--cwd` 为新建临时 workspace，`--prompt-timeout-ms 600000`。
- 可用参数：`--cwd`、`--launch auto|desktop|dsh`、`--dsh-exe`、`--dsh-script`、`--dsh-cmd`、`--model auto|default|provider/model|JSON tuple`、`--effort`、`--prompt-timeout-ms`、`--cancel-timeout-ms`、`--skip-cancel`、`--quiet-ms`、`--settle-window-ms`、`--credentials-from`、`--no-credentials`、`--keep-temp`、`--force`。`--help` 列出说明；核心流程只用 Node 内置模块，不需要安装依赖。
- RG-05 模式（2026-12-18 加入，**尚未真机运行**）：`--ade-mcp-url` 与 `--ade-mcp-token-file` 成对给出时，`session/new` 带上宿主签发的 ADE MCP http 声明（与生产 `buildAdeMcpHttpServerConfig` 同形），令牌只从文件读、并从全部证据写出点清除；再加 `--ade-tool-prompt-file` 会在既有场景之后多发一个回合，用来让两个原生子代理各自调用 ADE 工具。`summary.adeMcp` 记录挂载、`tools/list` 探测和按原生会话日志钉住的 `ade_*` 调用归属；传输层调用者身份按 root/tree 共享记录。不传这三个参数时与原来的 DSH-02 验收完全一致。
- RG-05 的全自动入口是 `src/utility/__tests__/real-machine-dsh02-ade-mcp.test.ts`：默认跳过，设 `ADE_REAL_MACHINE_DSH02=1` 才运行；它会启动真实 DSH 并调用真实模型（产生费用）。脚本不再带 shebang（便于单测 import 它导出的纯函数），一律用 `node scripts/...` 运行。
- 脚本位置：[`scripts/dsh-acp-subagent-acceptance.mjs`](../scripts/dsh-acp-subagent-acceptance.mjs)

## 环境与隔离

- 平台：Windows `10.0.26300` x64；验收脚本由 Node `v22.19.0` 运行（`node:sqlite` 不参与本验收）。
- DSH：**`0.3.0-rc.3`**（`dsh --version`）；ACP `initialize` 返回 `protocolVersion=1`，`agentInfo.name=deepseek-harness-acp`、`agentInfo.version=0.0.1`，`sessionCapabilities` 含 `close/list/resume`，`mcpCapabilities.http=true`。
- 启动方式：`--launch auto` 选中桌面安装的 Electron as Node：
  `DeepSeek Harness.exe --expose-internals <app.asar>...\dsh-desktop-host\lib\cli.js --profile acp`，子进程环境 `ELECTRON_RUN_AS_NODE=1`。详见 [`summary.json`](../.verify/dsh-02-subagent-acceptance/2026-12-17/summary.json) 的 `dsh` 字段。
- 模型：会话默认 `["deepseek-official","deepseek-v4-flash"]`；`session/new` 同时列出 `deepseek-account/deepseek-flash`（DeepSeek-V4.1-Flash）与 `deepseek-account/deepseek-v4-pro`。脚本在 `--model auto` 下通过 `session/set_config_option` 选中 **`["deepseek-account","deepseek-flash"]`**；根和子会话实际请求来源均为 `deepseek-account/deepseek-flash`；`reasoning_effort=high`。真实模型调用已发生（根 3 条 `assistant/message`、两个子各 1 条，见下）。
- 隔离：工作目录、`DSH_HOME`、`DSH_AGENTS_HOME` 都是本轮新建的临时目录；脚本从子进程环境中移除所有继承的 `DSH_*` 变量。只把本机已存在的 `~/.dsh/.credentials.yaml` **复制**到临时 home（不打印、不写入证据、不提交；本轮复制成功），因此没有使用用户真实会话目录。本轮 `~/.dsh/sessions` 顶层目录数前后均为 40；5 份新会话日志全部在临时 home 下，结束时临时根目录已删除（`cleanup.temp_root_removed=pass`）。
- `.verify/.../2026-12-17` 下没有 `.credentials.yaml` 或凭据文件；`acp-transcript.jsonl`、`acp-events.jsonl`、`summary.json`、`session-evidence.json` 及 `session-logs/` 均不含凭据。

## 真实事件证据

原始依据：
[`acp-transcript.jsonl`](../.verify/dsh-02-subagent-acceptance/2026-12-17/acp-transcript.jsonl)（33 帧：out 8 / in 25）、
[`acp-events.jsonl`](../.verify/dsh-02-subagent-acceptance/2026-12-17/acp-events.jsonl)（18 条 `session/update`）、
[`session-evidence.json`](../.verify/dsh-02-subagent-acceptance/2026-12-17/session-evidence.json)（由 DSH v4 zstd 会话日志解码出的摘要）、
[`session-logs/`](../.verify/dsh-02-subagent-acceptance/2026-12-17/session-logs)（5 份完整解压 JSONL，含 system/tool schema；无凭据）、
[`summary.json`](../.verify/dsh-02-subagent-acceptance/2026-12-17/summary.json)（完整数值与检查结果）。

### 1. initialize / session/new / 模型

- `initialize` 成功：`protocolVersion:1`、`agentInfo:{name:"deepseek-harness-acp",version:"0.0.1"}`、`sessionCapabilities:{close:{},list:{},resume:{}}`。
- `session/new` 使用临时绝对 `cwd`，`mcpServers:[]`，返回真实 `sessionId` 和完整 `configOptions`。
- 根会话：**`731ef5f8-5485-40ec-9efc-729c022ef5da`**；`session/set_config_option` 把 `model` 从 `["deepseek-official","deepseek-v4-flash"]` 改为 `["deepseek-account","deepseek-flash"]`，响应 `configOptions.currentValue` 已更新。`reasoning_effort` 为 `high`。

### 2. 主回合：ACP 事件与原生 subagent 工具调用

主回合 `session/update` 共 **12** 条，按 `sessionUpdate` 分类：
`agent_thought_chunk:3`、`usage_update:3`、`tool_call:2`、`tool_call_update:2`、`agent_message_chunk:2`。

ACP 中可见两个完成的原生 `subagent` 调用：

| ACP `tool_call` | `rawInput.name` | `rawInput.description` | `tool_call_update`（completed）文本 |
|---|---|---|---|
| `call_00_eNlLkXUH1OqMuhL7NfPL5441` | `alpha` | `Alpha addition calculation` | `started subagent alpha` |
| `call_01_eDFKNd7I2pGVTB2tXDmo1445` | `beta` | `Beta multiplication calculation` | `started subagent beta` |

根会话持久化日志的官方 `subagent/catalog` 事件（`session-evidence.json` / raw JSONL）把名字映射到两个真实子会话：

| 名字 | 子会话 ID | 头部 `origin` / `delegationDepth` / `parentSession` | turn 区间（epoch ms，`turn/start` → `turn/end`） | 最终回答中的可区分结果 |
|---|---|---|---|---|
| `alpha` | `04193cff-6f89-435c-b49d-4567669cda9f` | `subagent` / `1` / 根 ID | `1797497750063` → `1797497751045`（completed） | `ALPHA-8E975397:405` |
| `beta` | `78f44f92-238e-4a62-838a-fe5cce07dda3` | `subagent` / `1` / 根 ID | `1797497750083` → `1797497750946`（completed） | `BETA-B25BE808:437` |

- 两个子会话由根 `subagent/catalog` 事件指向，`childCreatedAt` 为 `1797497750041` 与 `1797497750042`（相差 1 ms）；两个子会话都有 `subagent/descriptor`（`provider:"spawn"`, `mode:"continuable"`）。
- **并发证据**：两个子 Agent 的 turn 区间重叠 **863 ms**（`subagent.concurrent_execution` 通过；区间见上表，`summary.json: sessions.main.overlapMs`）。
- 两个子会话各 1 条 `assistant/message`，都含各自独立的 marker 与预期算术结果（`subagent.distinct_child_results` 通过）。
- 根日志在子完成后收到两条 `user/message`，`source.kind="subagent-settled"`，`senderSessionId` 分别是两个子 ID，文本含各自 marker/结果；根最终 `assistant/message` 在 `1797497752511`，内容包含 `ALPHA-8E975397:405` 和 `BETA-B25BE808:437`。
- **根 prompt 等子代理**：子最后结束时间 `1797497751045`；根 turn/end `1797497752513`（**晚 1468 ms**）；根最终助手消息 `1797497752511`；`session/prompt` 在 `1797497752517` 返回 `{"stopReason":"end_turn"}`（主回合耗时 5244 ms）。根有 3 条 `assistant/message`（含等待中间消息与最终结果），不是因为只启动工具就返回。
- 只使用了允许的只读委派：根 turn 的 `tool/call` 仅有 2 个 `subagent`；两个子会话都没有 `tool/call`；workspace 前后目录树相同（空）；`session/request_permission` 计数 0，未知服务器请求 0，非 JSON 帧 0。没有写文件或访问外部网站的工具调用。

### 3. usage 形状：ACP 只给根会话上下文占用，不覆盖全树

- 主回合 `session/prompt` 响应**只有** `{"stopReason":"end_turn"}`：响应键 `["stopReason"]`，`hasUsageField:false`。**响应中没有 usage 字段，也没有输入/输出 token、缓存或成本。**
- ACP 仅通过 `session/update` 发出 **3** 条 `usage_update`，形状为
  `{"sessionUpdate":"usage_update","used":<number>,"size":1048576}`（键为 `sessionUpdate, used, size`）：
  `used = [7513, 7883, 8012]`，`size = 1048576`（两者各 3 条）。
- 根会话 3 条 `assistant/message` 的 `usage.totalTokens` 序列恰好是 `[7513, 7883, 8012]`，与 ACP `usage_update.used` 逐项相等。两个子会话还有各 1 条 `assistant/message`（共 2 条）及各自 usage，但 ACP 没有子会话事件，`usage_update` 数量 3 等于根助手消息数 3、不等于全树 5。
- 仅从持久化日志可读到（**不是 ACP 提供，也不作为计费口径**）：根 usage 合计 `inputTokens=1187, outputTokens=845, cacheReadTokens=21376, cacheWriteTokens=0, totalTokens=23408`；alpha `963/39/6144/0/7146`；beta `961/80/6144/0/7185`；按字段原始相加的全树为 `inputTokens=3111, outputTokens=964, cacheReadTokens=33664, cacheWriteTokens=0, totalTokens=37739`（`summary.json.usage.treeUsageTotalsMainReconstructedFromLogs`）。
- 结论：**ACP 的 usage 只是根会话的上下文占用（`used`/`size`），不是全树 token 用量；无全树成本事实，不能据此做全树预算/计费。** 这验证了 RFC §4.4 需要补洞的点，而不是满足它。

### 4. 取消 / 后代停止（唯一失败项）

第二个 `session/prompt` 让模型再并发启动两个子 Agent（`cancel-a`、`cancel-b`，各要求写 3000+ 字长文）；脚本在看到第二个 `started subagent ...` 工具结果时，立即发送 ACP 通知 `session/cancel`。取消回合 ACP `session/update` 共 6 条：`agent_thought_chunk:1`、`usage_update:1`、`tool_call:2`、`tool_call_update:2`。

| 时间（epoch ms） | 事件 |
|---|---|
| `1797497752798` | 根 turn 2 `turn/start` |
| `1797497754895` / `1797497754903` | 子会话 `baa64b12-3710-4953-a4d8-42541d02b3ff` / `cce34cc7-6de5-45ee-97a9-70a85ad81d7e` 的 turn 1 `turn/start`（两者都在 cancel 前） |
| `1797497754909` | 收到第 2 个 `started subagent` 后发送 `session/cancel` |
| `1797497754914` | 根 turn 2 `turn/end`，`reason = {"kind":"aborted","reason":{"kind":"user"}}` |
| `1797497754916` | `session/prompt` 返回 `{"stopReason":"cancelled"}`（**cancel 后 7 ms**） |
| +3000 ms 与 +4500 ms 两次快照 | 两个子会话仍只有 `turn/start`（`endTime:null`、`endReason:null`）；两次快照指纹完全相同；根没有新 `turn/start`，也没有新的 `assistant/message` |
| `1797497759482` | 调用 `session/close` |
| `1797497759497` / `1797497759498` | 两个子会话才写入 `turn/end`：`{"kind":"aborted","reason":{"kind":"parent"}}`（close 开始后 15/16 ms） |
| `1797497759534`（约） | `session/close` 返回 `{}`（耗时 52 ms） |

**判定：`cancel.descendant_turns_stopped_by_cancel` 失败。** `session/cancel` 让根 prompt 以 `cancelled` 结算并中止根 turn，但在 4.5 s 静默窗口后两个子会话仍无 `turn/end`，它们不是被取消停住的；`session/close` 开始后约 15 ms 才出现两个子 Agent 的 `turn/end reason.kind="aborted", reason.reason.kind="parent"`。这与安装包的静态实现一致：`@deepseek-ai/dsh-acp` 的 `AcpSession.cancel()` 只对根 `this.agent.cancel({kind:'user'})`（`src/session.ts:313-317`），而 `AcpSession.close()` 才调用 `subagents.drainDescendants([this.agent])`（`src/session.ts:418-438`）。RFC §1.2 对 README 的概括“取消会停止调用时已有的根 Agent 及其后代”在 0.3.0-rc.3 真实验收中**不成立**。

### 5. session/close、进程退出、最终日志

- `session/close`：返回 `{}`，耗时 52 ms（含后代释放与 flush）。
- `session/list`（close 之后、同 cwd）：只返回根 `731ef5f8-...`，两个主回合子会话和两个取消回合子会话都没有列出（`origin:subagent` 被排除；`close.closed_root_listed_and_subagents_excluded=pass`）。
- stdin EOF 后 DSH ACP 进程退出码 **0**、signal `null`，没有超时或强制 kill（`close.process_exited_zero_after_stdin_eof=pass`）。
- 最终 5 份会话日志（根 + 主回合 2 子 + 取消回合 2 子）共 6 个 turn/start 与 6 个 turn/end，无悬空 turn、无 torn frame；`session-evidence.json` 与 5 份 `session-logs/<id>.jsonl` 已保存。
- 临时根目录已删除（`cleanup.temp_root_removed=pass`），不再含复制的凭据文件。

## 检查汇总

`summary.json.checks` 共 28 项：27 pass、1 fail、0 skipped。

- 通过（核心 AT-02，16 项）：`initialize.protocol_and_capabilities`、`session.new`、`model.selected`、`main.stop_reason_end_turn`、`subagent.acp_two_completed_calls`、`subagent.real_child_sessions`、`subagent.concurrent_execution`、`subagent.distinct_child_results`、`root.received_child_results`、`root.final_answer_has_both_results`、`root.waited_for_children`、`hygiene.only_subagent_tools_and_no_workspace_change`、`usage.acp_is_root_context_only`、`model.observed_in_root_turn`、`isolation.no_credentials_file_in_evidence`、`sessions.persisted_under_temp_home`。
- 通过（扩展/清理，11 项）：`cancel.sent_after_two_child_starts`、`cancel.prompt_settled_cancelled`、`cancel.root_turn_aborted`、`cancel.no_new_root_turn_or_answer_after_cancel`、`cancel.quiet_window_stable`、`close.session_close_response`、`close.closed_root_listed_and_subagents_excluded`、`close.process_exited_zero_after_stdin_eof`、`sessions.all_turns_closed_in_final_logs`、`close.releases_open_cancel_children`、`cleanup.temp_root_removed`。
- **失败（1 项）**：`cancel.descendant_turns_stopped_by_cancel`。完整 detail 见 `summary.json` 与上文。

## 未验证 / 边界

- **未验证**：MCP 注入/继承、子 Agent 权限请求上行、工具策略与沙箱隔离（DSH-04）；更深层树（本轮子 Agent `delegationDepth=1`，且没有让子再委派）；宿主进程树级强杀（本轮子 Agent 是进程内 `spawn`，未发现/未枚举独立 OS 子进程，停止结论来自会话日志 `turn/end`；只验证了 DSH 进程自身退出码 0）。
- **未验证**：成本、缓存与跨模型的全树计费口径；ACP 根本没有提供全树 usage（见 §3），不能把从日志求和当成产品口径。
- 未执行 `--skip-cancel`（本轮没有跳过）与 `--launch dsh` 的 PATH 方式（默认选中的是桌面 CLI 启动方式；脚本支持该参数）；`session/resume` 未覆盖。
- 本记录不宣称 DSH-03 端到端 Task/Run、DSH-05 业务用量、DSH-06 可靠取消/恢复/资源清理或任何生产级隔离已经完成；核心 AT-02 通过不等于整条 RFC 通过。

## 下一步

1. **不要用 `session/cancel` 作为子树停止保证**：如果 DSH-06 / AT-08 需要“取消并继续同一会话”，当前 0.3.0-rc.3 公共 ACP 下未证明可行；能证明的是 `session/close` 会释放后代，或需要宿主按进程归属补 kill/process-tree 兜底。按 RFC §4.4 不能把本次取消结果标为“覆盖子树通过”。
2. 更新 RFC §1.2 的取消静态线索并记录实测差异：取消只停根活动；`session/close` 才释放后代（引用本轮 `cancel` 事件时间和安装包 `session.ts:313-317` / `:418-438`）。
3. DSH-05 需要另找全树 usage 的官方 SDK/插件路径；在拿到前保持“全树硬预算/成本未知”，不能使用 ACP `usage_update.used` 当树级计费。
4. 接下来按 A→B→C 继续 DSH-04 的只读 MCP 注入、子代理权限上行与隔离正反测试；本轮已证明的仅为 AT-02 主路径和 `session/close` 行为。

## 证据索引

- [`summary.json`](../.verify/dsh-02-subagent-acceptance/2026-12-17/summary.json) — 机器可读结果、28 项 checks、全部数值与清理/隔离字段
- [`acp-transcript.jsonl`](../.verify/dsh-02-subagent-acceptance/2026-12-17/acp-transcript.jsonl) — 原始 ACP JSON-RPC 帧（out/in，带时间戳）
- [`acp-events.jsonl`](../.verify/dsh-02-subagent-acceptance/2026-12-17/acp-events.jsonl) — 18 条 `session/update` 及阶段
- [`session-evidence.json`](../.verify/dsh-02-subagent-acceptance/2026-12-17/session-evidence.json) — 5 个会话的 turn、工具调用、subagent catalog/settled、usage 摘要
- [`session-logs/`](../.verify/dsh-02-subagent-acceptance/2026-12-17/session-logs) — DSH v4 zstd 会话日志的完整解压 JSONL（根 + 4 个子会话）
- [`main-prompt.txt`](../.verify/dsh-02-subagent-acceptance/2026-12-17/main-prompt.txt) / [`cancel-prompt.txt`](../.verify/dsh-02-subagent-acceptance/2026-12-17/cancel-prompt.txt) — 本轮真正的 prompt 文本（运行时随机 marker）
- [`dsh-stderr.log`](../.verify/dsh-02-subagent-acceptance/2026-12-17/dsh-stderr.log) — DSH stderr（仅模型目录加载日志）

运行时间：2026-12-17T08:55:30.483Z 至 2026-12-17T08:55:59.949Z（本地 +08:00 同日下午），脚本总耗时 29466 ms。
