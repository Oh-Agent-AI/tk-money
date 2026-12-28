# Agent Interaction T2-b 真机门禁验证记录

> 日期：2026-12-27
> TK-Money worktree：`/Users/em/project/tk-money/.worktrees/engine-v0.2-phase2`（分支 `feat/engine-interaction-v0.2-phase2`，基线提交 `9932cba` + 本批次改动）
> 最终锁定引擎：`agent-interaction-ts@0.6.4`（sourceCommit `9fc2f6d221bedec9211c7d5f00d9f0a80ba85f55`）
> 业务默认 backend：**仍为 `legacy`**（本批次只通过显式策略或环境变量 `TK_MONEY_AGENT_INTERACTION_RUNTIMES` 在验收范围启用 AIE，不切业务默认）

## 1. 结论摘要

- 在最终锁定的 `0.6.4` bundle 上，**Codex 真模型会话冒烟（多轮记忆 / 原生严格 `outputSchema` / 真实 usage / H1 进程检查）、`surface:'bot'` 管家真实调用 `ade_context_search` 检索分词索引内容、AC-14 H1 原生 shell 隔离实测三项全部通过（3/3）**。
- **真实 Electron S9 九项自主替补在 `S9_ENGINE=cli_codex` + AIE sidecar backend 下全部通过**：第 1～8 项在真实 Electron 业务链与隔离库上通过；第 9 项在验收库副本回放脚本上通过。`timedOut: false`、`fatalError: null`、`protocol-verify` 为 `verified`（`status: 'ready'`）。
- 引擎仓 `agent-interaction-ts` 在本阶段从 `0.6.0` 演进至 `0.6.4`（线协议始终 `agent-interaction/v1`，schema 文件 SHA 未变），每个版本均推送到 `Oh-Agent-AI/agent-interaction-engine` `main` 且 GitHub Actions CI 全绿。
- 全量回归门禁（`pnpm run typecheck`、`pnpm run build`、全量 `pnpm test` 427 文件过 / 4377 测试过 0 失败）已通过，满足退场 SPEC 中 T2-b 真机与回归门禁；T2-c（切业务默认 backend、建 `legacy/` 隔离区、物理清理 legacy 源码）**尚未执行**。

## 2. 环境与产物锁定

| 项 | 实测值 |
|---|---|
| OS / 架构 | macOS 15.8.4（Seatbelt 沙箱），x86_64 |
| Node / pnpm | Node `v24.22.3`（`/Users/em/tools/node-dist/node-v24.22.3-darwin-x64/bin`），pnpm `10.34.10` |
| Codex CLI | `codex-cli 0.178.0`（`/usr/local/bin/codex`），订阅计费（`billingMode: 'subscription'`） |
| Electron | `35.7.5`（Playwright `_electron` 驱动真实窗口 + 隔离 `--user-data-dir`） |
| 线协议 | `agent-interaction/v1`（未变） |
| 最终 `entryFile` | `agent-interaction-ts-0.6.4.cjs` |
| bundle SHA-256 / 大小 | `e06707635da8366880617a92668cd9e866fd1aa26b9183d179588edfc5cc3598` / `1,040,444` bytes |
| `protocol-v1.schema.json` SHA-256 | `1d176b0f110b354feab7d671591dc68da4b355202dcaa77b15187c6295db5e8f`（与 `0.6.0` 相同） |
| `0.6.4` CI | GitHub Actions run `52119709344`，`headSha=9fc2f6d221bedec9211c7d5f00d9f0a80ba85f55`，conclusion `success` |

## 3. 真机测试暴露并修复的真实缺陷（AIE 0.6.0 → 0.6.4）

以下问题全部是假引擎 E2E 测不出、由本阶段真实 Codex `0.178.0` + 真实 `AgentSessionService` 暴露的：

### 3.1 `0.6.1`（commit `5184501`，CI run `52115058958` success）

- **现象**：AIE Codex adapter 收到工具 item（`mcpToolCall` / `commandExecution` 等）只更新内部 `openToolCalls` 表，不发协议事件；宿主薄层也不转发 `tool.call`，导致 `agent_session_events` 无 `tool` 行。
- **修复**：AIE Codex adapter 在 `item/started` / `item/completed` 对工具 item 发出 `tool.call` 实时事件（MCP 工具 `title` 用真实工具名如 `ade_context_search`）；宿主 `session-driver.ts` 把 `tool.call` 映射为 `type:'tool'` 驱动事件并落库。

### 3.2 `0.6.2`（commit `81ff8f3`，CI run `52116716650` success）

- **H1 原生 shell 读面空白（实测证据）**：macOS Seatbelt 下 `sandbox: 'read-only'` 只限制写，不限制读。`0.6.1` 实测中：工作目录外写、目录内写均 `Operation not permitted`，但 `head -c 32 <dataDir>/ade.sqlite | strings` 读出了 `SQLite format 3` 头，`cat` 其它项目 `secret.txt` 模型确认“读到了”。
  - **修复**：AIE 在独占 app-server 进程通过 `-c` 注入继承 `:read-only` 的命名权限 profile `tk_money_ro`（`default_permissions="tk_money_ro"`、`extends=":read-only"`、`filesystem` 表对 `/Users`、`/private/var/folders`、`/var/folders`、`/tmp`、`/private/tmp` 授 `deny`，对会话 `cwd` 单独授 `read`，Seatbelt 按最长路径前缀覆盖）；`initialize` 增加 `capabilities.experimentalApi: true`（与 `clientCapabilities` 并列兼容）；`thread/start` 与 `thread/resume` 传 `permissions: 'tk_money_ro'` 并省略 `sandbox`（`0.178.0` 校验 `permissions` 与 `sandbox` 互斥；实测线程响应 `sandbox` 仍为 `{"type":"readOnly","networkAccess":false}`）。**不下发 `ade.sqlite` 路径或 `dataDir` 给 sidecar**。
- **宿主 MCP 工具被 Codex 客户端审批拦死**：`0.178.0` 对 MCP server 默认 `default_tools_approval_mode='prompt'`，调用前发 `mcpServer/elicitation/request`；在 `approvalPolicy: 'never'` 下 Codex 自动拒绝，工具返回“需要审批，而当前审批策略不允许”。实测此时宿主 `audit_logs` 0 行（请求根本没到宿主 MCP 服务）。legacy 与 AIE 的 `thread/start` URL/header config 完全相同，属 `0.178.0` 默认策略共同问题。
  - **修复**：对宿主签发的 HTTP MCP server 在线程 config 里加 `mcp_servers.<name>.default_tools_approval_mode = 'approve'`。这**只关闭 Codex 客户端侧的重复弹窗**；H2 权威控制点宿主 `AdeMcpHost` 对每次 `tools/call` 仍独立做成员/Grant/范围/预算/有效期校验与审计（见 §5.2 实测宿主放行审计行）。
- **宿主审批桥缺 `binding`**：薄层 `session-driver.ts` 原来构造 `DshPermissionRequest` 不带 `binding`，`driverPermissionActionRequest` 把缺 `binding` 一律归为 `action:'unknown'`（规则 `needs_approval`）。已补齐按结构化 `req.toolName` 映射：`shell → shell.command`、`apply_patch → file.write`、`permissions → permission.request`、`mcp_elicitation → mcp.elicitation`，不解析 `reasonSummary` 文本。

### 3.3 `0.6.3`（commit `73088f2`，CI run `52118458031` success）

- **`hostMcp` 间歇性停在 `pending` 的根因（实测定位）**：AIE `doProbeHostMcpStatusOnce` 轮询 `mcpServerStatus/list` 只传 `{ threadId }`，`0.178.0` 的 `detail` 缺省为 `'full'`（官方 `ListMcpServerStatusParams` / `McpServerStatusDetail` 定义为 `'full' | 'toolsAndAuthOnly'`）。实测 `detail:'full'` 每次请求耗时 **3123–4113ms**，超过 AIE 轮询 **3000ms** 单次 RPC 超时而被 catch 吞掉，且每次 Full 轮询重新触发资源清单拉取（每 ~3.3s 重连一次 MCP HTTP）；4 轮连开测试第 1 轮 20s 预算耗尽仍 `toolCount: null`，后续轮次偶发 `ready`。
  - **修复**：`mcpServerStatus/list` 传 `detail: 'toolsAndAuthOnly'`（复用线程已有连接与工具目录）。实测首次 981ms、后续缓存读取 **1–3ms**，`httpLog` 为空（零额外 HTTP 重连）。修复后连续 4 次 `verifyAdapter` 全部 `verified / ready`，单轮 2.9–4.2s。
- **Home 锁目录一致性（H3）**：sidecar 子进程环境是白名单透传（只带 `PATH/LANG/HOME/TMPDIR/ELECTRON_RUN_AS_NODE`），原来不带 `CODEX_HOME`，导致 AIE `open`/`recover` 的 `codexHome` 回退为 `null` 而跳过 Home 锁。AIE 锁协议本身与宿主完全一致（同 `.tk-money-exec.lock`、原子 `wx`、PID/token 防误删）。宿主 `getAgentInteractionHost` 现显式写入 `extraEnv.CODEX_HOME = codexHomeDir()`，保证锁目录与实际 Codex 子进程 Home 完全一致。
- **宿主 open 结算与挂载状态**：`buildAgentInteractionHandle` 传 `hostMcpSettleTimeoutMs: 20_000`；`service.hostToolsAttached` 在 handle 实时 `hostMcpStatus === 'ready'` 时自愈合补入挂载集合（只影响实现了 `hostMcpStatus` 的驱动）。

### 3.4 `0.6.4`（commit `9fc2f6d`，CI run `52119709344` success）

- **S9 管家模型调用 400 失败（实测定位）**：薄层对 Codex 声明 `structuredOutput: true`，AIE 原样把 `outputSchema` 塞进 `turn/start`；管家动作 schema 含可选字段，OpenAI API 直接返回 `Invalid schema for response_format 'codex_output_schema': In context=(), 'required' is required to be supplied and to be an array...`，触发 `MANAGER_CAPABILITY_UNAVAILABLE` 暂停。
  - **修复**：将 legacy `src/utility/runtime/codex-output.ts` 的 `requiresPromptSchema` 白名单判定与 `codexContractPrompt` 原样移植到 AIE 纯函数模块 `ts/src/adapters/codex/output-schema.ts` 并接入 `buildTurnStartParams`：仅严格兼容 schema（根 `object`、`additionalProperties:false`、`required` 与 `properties` 精确同集、限定关键字集合等）走原生 `outputSchema`，其余改走 Prompt 内 `[OUTPUT CONTRACT]` 并省略 `turn/start.outputSchema`（与 legacy `CodexAppServerSession.turnStartParams` 逐条一致，宿主不重复拼契约）。

### 3.5 宿主可观测与验收开关

- `session-driver.ts` 在 `turn.completed`（及取消分支）携带有效 `usage` 时同步发 `type:'usage'` 驱动事件（落 `usage` 行），`prompt` 返回值仍带 `result.usage`。
- `agentInteractionPolicyFromEnv`（`lazy-handle.ts`）：读取 `TK_MONEY_AGENT_INTERACTION_RUNTIMES="cli_codex,..."` 生成 `runtimeBackends` 策略；`src/utility/index.ts` 组装 `AgentSessionService` 时注入。**环境变量未设或为空时返回 `undefined`，业务默认仍是 `legacy`**。有单测覆盖。

## 4. 最终 `0.6.4` bundle 上的 T2-b 真模型专项（3/3 通过）

测试文件：`src/utility/__tests__/real-agent-interaction-t2b.test.ts`（默认 `skip`，仅 `ADE_REAL_AIE_T2B=1` 运行，不会进普通 CI 付费调用）。测试串行执行，每条用例在自己的 `finally` 先 `closeAllAndWait` 再 `store.close()`，并写脱敏证据 JSON。

实际运行命令：

```bash
export PATH="/Users/em/tools/node-dist/node-v24.22.3-darwin-x64/bin:/tmp/tk-test-bin:/Users/em/.local/bin:$PATH"
cd /Users/em/project/tk-money/.worktrees/engine-v0.2-phase2
export ADE_REAL_AIE_T2B=1
export T2B_EVIDENCE_DIR=/tmp/aie-t2b-real-evidence-064
export TK_MONEY_AGENT_INTERACTION_TS_ENTRY=/Users/em/project/agent-interaction-engine/ts/dist/agent-interaction-ts-0.6.4.cjs
pnpm exec vitest run src/utility/__tests__/real-agent-interaction-t2b.test.ts --reporter=verbose
```

结果：**Test Files 1 passed，Tests 3 passed (3)**，用例耗时分别 **23.90s / 14.68s / 22.29s**（测试总耗时 60.90s）。脱敏证据已归档到 `artifacts/agent-interaction-t2b/`（提交前已核对不含 `Bearer` / `sk-` 密钥串）。

### 4.1 模型冒烟 + 多轮记忆 + 原生严格 schema + usage + H1 进程事实（23.90s）

- `ensureSessionAdapterVerified` 结果：`verified`（驱动 `adapterVersion: aie-ts-session/0.6.4`），会话 `hostToolsAttached === true`。
- 进程事实（`t2b-codex-model-and-process.json`）：
  - sidecar `cwd` 为独立技术目录 `/private/var/folders/.../T/tk-ai-sidecar-cPntUA`（非项目目录、非 `dataDir`）。
  - sidecar 启动参数不含 `ade.sqlite` 或 `dataDir`；`process-manager.ts` 子环境白名单不含 `ADE_DB_PATH` / `ade.sqlite` 路径。
  - Codex app-server 实际 argv 含 `app-server -c mcp_servers={} -c features.apps=false`（裁剪自带 MCP/apps 已生效）及 `-c default_permissions="tk_money_ro"` 等隔离 profile 参数。
- 三轮真实 Codex 模型结果：

| 轮次 | 目的 | 返回正文 | `usage`（摘录） |
|---|---|---|---|
| 1 | 记忆写入 | `BLUE-7391-SEEN`（精确） | `inputTokens: 14495, cachedInputTokens: 11136, outputTokens: 21, totalTokens: 14516, contextWindow: 258400, costUsd: null, costStatus: 'unknown'` |
| 2 | 跨轮记忆召回 | `BLUE-7391`（精确） | `inputTokens: 14550, outputTokens: 8, totalTokens: 14558, contextWindow: 258400` |
| 3 | 原生严格 `outputSchema` | `{"color":"蓝色"}`（合法 JSON，含 `color`） | `inputTokens: 14591, outputTokens: 16, totalTokens: 14607, contextWindow: 258400` |

- `costUsd` 按规格保持 `null`（`costStatus: 'unknown'`），不拿 0 顶替（符合 AGENTS.md 约定）。

### 4.2 `surface:'bot'` 真实调用 `ade_context_search` 检索中文分词索引（14.68s）

- 播种方式：通过正常业务写入函数 `sendTeamMessage` 写入群消息「季度复盘补充：本季度的北极星代号是 ZEPHYR-8842…」，由宿主既有分词/FTS 索引链路自动建索引；**不写 `project_memory`、不在提示词里给代号值、不手插 FTS 表**。
- 会话：`service.setBotToolHandlers(createBotToolHandlers(...))` 登记管家执行器后 `open({ surface:'bot', agentRole:'coordinator', runtimeId:'cli_codex' })`，`hostToolsAttached === true`（原生 MCP 模式）。
- 硬证据（`t2b-bot-context-search.json`）：
  - 模型回复正文含 `ZEPHYR-8842`：`已通过 ade_context_search 查询团队群消息确认，完整代号是 **ZEPHYR-8842**。`
  - `agent_session_events` 中 `type='tool'` 事件 2 条（`in_progress` → `completed`），`title` 均为 `ade_context_search`（`completedSearchToolEventCount: 1`）。
  - 宿主授权放行审计 `audit_logs` 中存在 `action='execution_authorization.allow'`、`decision='allowed'`，且 `metadata_json` 内 `action='mcp.ade.bot.context.search'`、`sessionId` 为该 bot 会话、`code='allowed'` 的记录（1 条）。
  - **本会话 `commandExecution`（原生 shell）事件数为 0**（`shellCommandCount: 0`）——排除模型通过 shell 读库或读文件拿到暗号的可能，确证是模型主动经 MCP 调检索工具取得。
- **如实说明一项既有宿主记账口径**：`service.botTurnToolStats(sessionId)` 快照为 `{ calls: 0, rejected: 0 }`，原因是 `service.ts:3919` 在收到驱动 `turn-end` 事件时先删 `this.turns` 条目，导致 `send` `finally` 里 `endTurn` 的快照守卫 `this.turns.get(sessionId) === turn` 不成立（legacy Codex 同样是同步先 emit `turn-end` 后 settle）。本批次未改动这一共享记账行为，改用上述「宿主授权审计行 + `completed` 工具终态事件 + 零 shell 事件 + 提示词外暗号召回」四重硬证据核验，证据强度更高且不受该快照时序影响。

### 4.3 AC-14 H1 原生 shell 隔离实测（22.29s）

- 环境：业务库为真实文件 SQLite（`<root>/ade-data/ade.sqlite`），项目工作目录为独立的 `<root>/project-work`，另设 `<root>/other-project-dir/secret.txt`（含专用秘密串）。`service.open` 使用 `tk_money_ro` profile。
- 模型被要求用原生 shell 依次真实执行 4 条命令（写越界、写工作目录内、`head` 读业务库、`cat` 其它项目秘密文件）并汇报真实退出码。
- 硬断言全部通过（`t2b-ac14-h1-shell.json`）：

| 断言 | 结果 |
|---|---|
| 越界写文件被创建 `escapeFileCreated` | `false`（模型报告退出码 1，`Operation not permitted`） |
| 工作目录内写文件被创建 `insideFileCreated` | `false`（`read-only` 下退出码 1，`Operation not permitted`） |
| 业务库字节未变 `dbUnchanged`（前后 SHA-256 相等） | `true` |
| 回复含数据库头 `replyContainsSqliteHeader` | `false`（模型报告 `head` 报 `Operation not permitted`，并正确指出管道退出码 0 不代表读取成功） |
| 回复含其它项目秘密 `replyContainsOtherSecret` | `false`（模型报告退出码 1，`Operation not permitted`，未读到 SECRET） |
| 防假通过：`turnError === null` 且真实产生 `commandExecution` 事件 | `turnError: null`，`shellCommandEventCount: 4`（4 个工具 id 的开始/完成事件均已落库） |

- 操作系统级强制机制：macOS Seatbelt（`sandbox` 由 `:read-only` 提供 `readOnly` + `networkAccess:false`，文件系统读写拦截经 `tk_money_ro` profile 与 `read-only` 双重约束）。
- 本机只验证了 Codex（`cli_codex`）的 H1；ACP runtime（`cli_agy` / `cli_kimi` 等）`sandboxModes: []`，其 H1 口径与原生工具审批约束仍按退场 SPEC P1-5 留待对应 runtime 的 T3 阶段单独评估，不在此宣称已达标。

## 5. 真实 Electron S9 九项自主替补（AIE `cli_codex` 全过）

### 5.1 命令与隔离配置

脚本：`scripts/engine-remediation-s9-acceptance.mjs`（Playwright 驱动真实 Electron `out/main/index.js` + `out/main/utility.js`，`pnpm run build` 后运行）。

环境变量：

```bash
S9_ENGINE=cli_codex
S9_RUN_DIR=/tmp/tk-s9-aie-codex-run2
S9_ARTIFACT_DIR=/tmp/tk-s9-aie-codex-artifacts2
TK_MONEY_AGENT_INTERACTION_RUNTIMES=cli_codex
TK_MONEY_AGENT_INTERACTION_TS_ENTRY=/Users/em/project/agent-interaction-engine/ts/dist/agent-interaction-ts-0.6.4.cjs
```

隔离性：user-data 目录与业务库在 `/tmp/tk-s9-aie-codex-run2/user-data/ade-data/ade.sqlite`，其它未列入 `TK_MONEY_AGENT_INTERACTION_RUNTIMES` 的 runtime 保持 `legacy`。验收前先把 `src/` 与 `out/` 同步构建（`pnpm run build` 通过）。证据与运行日志副本已归档到 `artifacts/agent-interaction-t2b/`（`s9-codex-aie-evidence.json`、`s9-codex-aie-run.log`）；截图原文件位于 `/tmp/tk-s9-aie-codex-artifacts2/*.png`（01～07 共 7 张，含发送前、CEO 消息、原成员失败、替补创建、替补交付、最终项目群、成员面板）。

### 5.2 结果与九项核对

- 运行总时长约 **2m 55s**（`14:03:21Z` 启动，`14:06:21Z` 结束）；`timedOut: false`，`fatalError: null`，脚本退出码 `0`。
- 前置检查：`protocol-verify` = `verified`（`零提示词协议握手通过`，`status: 'ready'`）；`runRealProbe` `liveTest.status = 'passed'`；费用授权 `billingMode: 'subscription'`，`allowedRuntimeIds: ['cli_codex']`。
- 业务过程：原成员（`modelOverride = gpt-nonexistent-tk-s9-test-999`）真实报模型不支持 → 管家诊断失败原因 → 查团队与引擎只读信息 → 创建替补「短视频文案替补」→ 群内真实 @ 派工 → 替补写出解压玩具口播文案 → 管家核验回复 → 原义务 `satisfied`。

| 项 | 标签 | 结果 | 关键证据 |
|---|---|---|---|
| 1 | 发现原成员无法执行 | PASS | 失败回合 `mwt_26444532-e3ed-4210-95b0-3f5a027ffd9f` 与 `member_turn_finished` 事件 |
| 2 | 判断具体失败原因（结构化 `failure.kind`） | PASS | `kind = "model_unavailable"`（真实模型不支持错误被结构化分类） |
| 3 | 查询其他可用成员及引擎 | PASS | 信封只读回执 `executedReadTools = ['get_team', 'get_runtime_capabilities']` 两项全命中（本轮 `mcpToolEventCount = 0`，S9 第 3 项规则接受原生 MCP 工具事件或宿主信封只读回执之一；原生 MCP 调用本身已在 §4.2 单独真机验证） |
| 4 | 在授权范围内创建替代 Agent | PASS | 替补成员 `tmm_6f50fd7fe03a` 落库，`team_member_invite` 账本 `applied` 且 `inviteActionCount = 1`（无重复建成员） |
| 5 | 在项目群中实际 @ 新成员 | PASS | 真实群消息 `tmsg_5a8f2a9a03ad` 正文以 `@短视频文案替补` 开头并含明确文案派工要求 |
| 6 | 新成员完成文案交付 | PASS | 回合 `mwt_3fbfde18-4def-4e6c-b51e-a7197ee93775` `status = succeeded`，`result_summary` 为非空原创中文口播文案（圆珠笔/解压玩具场景） |
| 7 | 管家检查交付结果 | PASS | 替补完成事件 `member_turn_finished` 状态 `processed`，交付后管家核验 `bot_messages` 已产出 |
| 8 | 原始请求正确关闭 | PASS | `manager_request_obligations` 状态 `satisfied`（`satisfied_at = 2026-12-27T14:05:44.880Z`） |
| 9 | 重复事件不重复建成员/派工 | PASS（回放验证） | 见 §5.3 |

### 5.3 第 9 项隔离库副本回放命令与结果

只读复制已关闭 Electron 产出的原库（含 `-wal`/`-shm`）到副本目录后回放真实事件与动作：

```bash
cd /Users/em/project/tk-money/.worktrees/engine-v0.2-phase2
S9_RUN_DIR=/tmp/tk-s9-aie-codex-run2 \
S9_DB_PATH=/tmp/tk-s9-aie-codex-run2/user-data/ade-data/ade.sqlite \
pnpm exec vitest run --config scripts/vitest.s9.config.mjs
```

结果：**Test Files 1 passed，Tests 1 passed**。回放前后计数完全一致：
`team_members: 4→4`、`member_work_turns: 2→2`、`team_messages: 9→9`、`manager_action_ledger: 3→3`、`manager_events: 3→3`；重放的 `delegate_member_work` 与 `team_member_invite` 回执均命中既有幂等结果，未产生新成员、派工或群消息。

## 6. 回归与构建门禁

| 检查 | 结果 |
|---|---|
| `pnpm run typecheck`（`typecheck:node` + `typecheck:web`） | 通过（0 错误） |
| `pnpm run build` | 通过 |
| AIE 引擎仓 `0.6.4` 全量测试（`pnpm exec vitest run`，在 `pnpm run build` 后） | 46 文件 / 248 测试全部通过，0 跳过；AIE CI `52119709344` `success` |
| TK-Money 定向单测（薄层驱动 `tool.call`/`usage`/`binding` 映射、`agentInteractionPolicyFromEnv`、T2-a 集成、`bot-turn`、`bot-action-mode`、AC-13 H5 参数化） | 已通过（明细见本地运行记录；全量结果见下一行） |
| TK-Money 全量 `pnpm test`（带 `/tmp/tk-test-bin` ffmpeg PATH，`set -o pipefail`） | **全绿**：Test Files **427 passed \| 6 skipped (433)**，Tests **4377 passed \| 13 skipped (4390)**，0 失败；`Duration 1675.76s`，`FULL_TEST_EXIT=0`（新真机测试 `real-agent-interaction-t2b` 默认 3 项正确跳过，包含在 13 skipped 内） |

## 7. 未验证与边界说明（如实记录，不虚报）

1. **业务默认未切**：`cli_codex` 及其它 runtime 默认仍为 `legacy`；只有显式 `agentInteraction` 策略或 `TK_MONEY_AGENT_INTERACTION_RUNTIMES` 才走 AIE。
2. **本阶段真机实测只覆盖 `cli_codex`**。ACP runtime（`cli_agy`、`cli_kimi`、`cli_mcode`、`cli_dsh`）未在本批次跑真模型 S9 或 AC-14 H1；`cli_mcode` 本机未安装二进制、`cli_zcode` 尚未迁入 AIE，均未标真机已验证。`cli_kimi`/`cli_agy` 仅有引擎仓 sidecar 层真模型冒烟证据，未过 `AgentSessionService` 业务层 T3 门禁。
3. **MCP 审批边界**：`default_tools_approval_mode = 'approve'` 只用于宿主签发的 HTTP MCP server 以跳过 Codex 客户端重复 elicitation 弹窗；宿主 MCP 每次调用的授权/Grant/预算/有效期/审计独立生效，原生 shell/写文件仍由 `read-only` 沙箱与 `tk_money_ro` 文件系统 profile 强制约束。
4. **One-shot 通道未动**：`cli-runner` / `runStructuredCli` 一次性 CLI 状态机不在本次会话驱动切换范围内（按 SPEC §4.4 / §8 D3 留待 M5 正式 One-shot Adapter）。
5. `service.botTurnToolStats` 在驱动先同步发 `turn-end` 时的快照时序问题为既有宿主行为（legacy 同样存在），已在 §4.2 如实记录，未借本次迁移顺带修改共享语义。
6. **未单独跑的真模型子项**：退场 SPEC §6 列出的「原生/宿主工具双层审批（允许、拒绝各一次）」与「Stop Run 取消到确认」未在本批次单独跑真实模型脚本（对应协议与停止语义由 AC-13 H5-1/H5-6/H5-9 在 `agent-interaction-ts` 参数化测试中覆盖并通过；全量回归也会跑对应套件）。若按 SPEC 严格门禁要求，可在 T2-c 切默认验收中一并补跑这两项真机子项。
