# 设计：Agent 会话层落地与 ACP / MCP / CLI 分工

> 版本：v0.2，2026-12-13。状态：第一期已实施并验收（分支 `feat/agent-session-rollout`，基于 `main@6552338`，尚未提交）；实施情况见 §4.11，验收结果见 §10，§12 还有没定的事项。
> 代码基线：`main@6552338`，§1–§3 的行号以此为准；§4.11 之后提到的文件以分支上的实现为准。
> 界面外壳（对话输入框、整体布局）正由另一个会话在 `feat/ui-orca-zcode-layout` 上重构，界面部分的行号可能移动，以文中写的接口为准。
> 关联文档：[Orca Agent 会话架构调研](./orca-agent-session-architecture.md)、[P3 执行计划](./P3-agent-session-plan.md)（在 `main` 上，界面分支合并后才可见）、[项目 Bot 规格](../spec-项目Bot.md)。
> 实测说明：文中写"实测"的数字都来自 2026-12-13 在本机的真实运行，一部分是应用在真实数据副本上的端到端，一部分是对本机 Codex CLI 0.175.0 常驻协议的探测（附录 B）。没有用注入假对象的测试结果充当实测。

## 0. 结论

**问题。** 给项目 Bot 发一条消息，现在是一次性的 CLI 调用：拉起进程、等整段输出、解析。实测带来三个后果（§1）：等待期间界面没有任何过程可看；每条消息都要冷启动，所以慢；应用启动要等所有 CLI 探测完才能用。

**方案。** 按"谁和谁说话"分三层（§3）：应用和 Agent 之间用会话协议（ACP，或 Codex 的 `app-server`）；Agent 和产品能力之间用 MCP；人和脚本用命令行。校验只在内核里写一遍。

**第一期改动**（§4，建议先做）：

1. Bot 对话接到已有的常驻会话内核上，不再每条消息起一个进程。
2. 新增 Codex 常驻驱动。协议已在本机真实跑通：同一进程连续多回合、重启后续接、按输出结构返回。
3. 对话界面显示实时进度（思考中、输出中）。能流出思考文字的 Agent 再显示"思考"折叠块。本机实测：DSH 和 MiniMax Code 走 ACP 会流出思考文字，Codex 不会；Antigravity 还没有定论（§4.4）。
4. 界面启动不再等 CLI 探测。

**一个要先说清楚的限制。** Codex 的思考文字在这台机器上目前拿不到：实测 4 个模型、12 个回合（含按 T3 Code 原样配置跑的 2 个），没有任何摘要流出（§4.3）。所以 Bot 的主 Agent 用 Codex 时，改成常驻之后能看到的是真实的阶段进度和不再冷启动的响应，看不到思考内容。想看思考内容，主 Agent 要用 DSH 或 MiniMax Code。

**不改变的约束**：模型只表达意图和给草案，动作由代码执行并校验；发布和花钱必须人确认（项目 Bot 规格 §10）。

**需要你决定**：§12 里还没定的问题（第 3、4、6、8 条），以及这一期的改动要不要提交、怎么并入界面分支。

**实施后的变化**（§10 有逐条结果）：给 Bot 发消息不再每条起一个进程，全程没有可见窗口；会话启动后一条普通消息 3–5 秒答复（原来约 23 秒），界面在下一条消息发出后 0.2 秒显示进度；应用启动到可操作从繁忙时的约 2 分钟降到 3–4 秒。

## 1. 背景与实测

2026-12-13 在真实数据副本上测量（4 核机器，测试期间被其他构建占满，数值偏慢）：

| 现象 | 实测 | 原因 |
|---|---|---|
| 发消息弹出命令行窗口 | 已复现并修复（`6552338`） | 用 Electron 自带的 Node 跑 npm 启动脚本 |
| "现在进展如何？"到回复 | 约 23 秒 | 只为判断这句话是"问进展"就冷启动一次 Codex；报告本身由本地生成 |
| 下目标到出计划卡片 | 约 50 秒（判断意图 18 秒，制定计划 32 秒） | 两次互不相关的一次性调用 |
| "继续执行"到确认 | 18–21 秒 | 同上 |
| 打开应用到可用 | 机器繁忙时 123 秒，CLI 已预热时 17.6 秒 | 界面初始化要等 8 个 CLI 的版本探测 |
| Agent 会话面板（DSH）发消息 | 回复逐段流出 | 面板走常驻 ACP 进程，进程在打开会话时启动一次（`dsh-acp-client.ts:527`） |

## 2. 现状（结合代码）

### 2.1 一条 Bot 消息的路径

1. 输入框调用 `useBotStore.send`（`src/renderer/src/components/chat/ChatStream.tsx:56`）。store 先放一条待确认的用户消息，再调用 `window.ade.bot.send`（`src/renderer/src/store/useBotStore.ts:228-235`）。
2. IPC 通道 `ade:bot:send`（`src/shared/ipc.ts:116`）经主进程转发给 utility 进程（`src/main/index.ts:284-287`；桥的默认超时是 120 秒，`src/main/utility-bridge.ts:32`），落到 `bot.send`（`src/utility/index.ts:662`）。
3. `bot.send`（`src/utility/bot/runtime.ts:244`）读总控绑定（`:249`），调用 `interpret` 理解这句话（`:260`）。
4. `interpretWithRuntime`（`src/utility/bot/conversation.ts:224`）拼上下文和输出约定，调用 `runStructuredCli`（`:249`，超时 45 秒，`:140`）。这一次调用拉起一个 CLI 进程，等它退出，再从输出里解析 JSON。
5. 结果交给 `handleInterpreted`（`src/utility/bot/turns.ts:31`）：闲聊直接出文字；问进展出本地报告；下目标走 `startGoalPlan`（`bot/runtime.ts:210`），先回"正在制定计划"，再做第二次一次性调用（`src/utility/coordinator/planner.ts:651`）。计划卡片在这次调用结束后才落库。
6. 之后产生的消息（计划卡片、进展、报告）界面靠轮询发现：忙时每 2 秒，闲时每 30 秒（`src/renderer/src/store/bot-sync.ts:4,11`）。没有推送通道。
7. 等待期间界面只有一行"Bot 正在回复…"（`ChatStream.tsx:141-146`）。

### 2.2 模型调用点

全部经由 `runStructuredCli`（`src/utility/runtime/cli-runner.ts:745`），每次一个进程：

| 调用点 | 用的绑定 | 约定 | 超时 | 结果用途 |
|---|---|---|---|---|
| `bot/conversation.ts:249` | 总控 | 意图、回复、目标描述 | 45 秒 | 决定这条消息怎么处理 |
| `coordinator/planner.ts:651` | 总控 | 计划摘要、任务项 | 180 秒 | 计划卡片 |
| `executor/task-executor.ts:858` | 任务角色 | 分镜增强 | 180 秒 | 调研任务产物 |
| `executor/task-executor.ts:1145` | 任务角色 | 脚本润色 | 180 秒 | 创意任务产物 |
| `executor/task-executor.ts:1459` | 任务角色 | 合规审计 | 180 秒 | 合规任务结论 |
| `runtime/cli-detector.ts:910` | 被测运行时 | `{ok: boolean}` | 75 秒 | 设置里的"实测一次" |

### 2.3 已经具备的常驻会话能力

P3 已经做出了会话内核，只是 Bot 对话没有用它：

| 能力 | 位置 |
|---|---|
| 常驻 ACP 进程，一个进程可以连续发多条消息 | `DshAcpSession.prompt`，`src/utility/runtime/dsh-acp-client.ts:649` |
| 流式事件：文字、思考、工具、计划、用量、权限请求、回合结束 | `DshSessionEvent`，`dsh-acp-client.ts:75` |
| 按项目、角色、运行时复用会话；原生会话 id 入库，重启后续接 | `AgentSessionService.open`，`src/utility/agent-session/service.ts:109` |
| 事件落库后推给界面 | `service.ts:293` → `src/utility/index.ts:754` → `src/main/index.ts:42`（`ade:event:agentSession`） |
| 空闲 10 分钟回收进程（2026-12-19 起为 30 分钟，见 §4.11 第 9 条） | `src/utility/agent-session/session-manager.ts:24` |
| 事件驱动的面板，带"思考"折叠块、工具行、权限卡 | `src/renderer/src/components/agent-session/AgentSessionPanel.tsx:85,361` |
| 每条消息一个进程的适配器（ZCode、MiniMax Code） | `src/utility/agent-session/cli-resume-session.ts:57-82` |

### 2.4 差距

- **G1** Bot 对话和会话内核不相通：`bot/runtime.ts:249-260` 只走 `interpret → runStructuredCli`。
- **G2** 会话事件到不了 Bot 聊天：事件只进 `agent_session_events` 表和会话面板。
- **G3** Codex 没有常驻驱动：`service.ts:214` 只认 `cli_dsh`，其余都走每消息一个进程的适配器。
- **G4** 没有发送排队：同一会话并发发送会得到"busy"错误（`dsh-acp-client.ts:654`）。
- **G5** 超时不一致：会话默认 180 秒（`dsh-acp-client.ts:24`），IPC 桥默认 120 秒，只有两个通道有单独的值（`src/main/index.ts:280-281`）。结果是：一个回复只要超过 120 秒，界面这边先报超时，而会话还在等。
- **G6** 用户自己说的话不进会话事件流（`service.ts:55` 只映射 Agent 一侧的事件），面板重开后看不到自己发过什么。
- **G7** 界面初始化等待探测（`src/renderer/src/store/useAdeStore.ts:313`）。切换器每次打开，只要数据超过 60 秒就重新探测全部 8 个 CLI（`src/renderer/src/components/chat/AgentSwitcher.tsx:18,79-85`），探测本身没有缓存（`src/utility/runtime/cli-detector.ts:819`）。
- **G8** 会话里的用量事件只落库不上报（`AgentSessionSendResult` 只有 `stopReason` 和 `text`，`src/shared/contracts.ts:601`），真实用量仍然没有来源。
- **G9** 会话驱动的启动解析没有统一走防弹窗包装（见 §4.4）。

## 3. 设计原则

1. **按边界分工**：应用和 Agent 之间用会话协议；Agent 和产品能力之间用 MCP；人和脚本用命令行。
2. **一个内核，多个前端**：授权和校验只在内核里写一遍，MCP 和命令行都是内核的薄壳。
3. **模型只表达，不执行**：项目 Bot 规格 §10 不变。
4. **结果以宿主看到的为准**：不采信 Agent 自称完成。
5. **协议按版本对待**：外部协议只用本机版本导出的稳定定义里有的方法；握手拿到的版本号不在支持列表里，就退回一次性调用。
6. **进程对用户不可见**：子进程一律隐藏窗口，所有启动解析都经过 `toSpawnableCommand`（`6552338` 建立的包装）。
7. **没有会话驱动的运行时照旧可用**：一次性调用路径保留为回退。
8. **界面只显示真实发生的事**：有思考文字就显示文字；没有就显示阶段和耗时，不用占位内容冒充。

## 4. 第一期：Bot 对话走常驻会话

### 4.1 分层

```mermaid
flowchart LR
  UI["对话界面<br/>useBotStore + 实时回合块"] --> IPC["IPC<br/>bot.send / ade:event:agentSession"]
  PANEL["Agent 会话面板"] --> IPC
  IPC --> SVC["AgentSessionService<br/>项目 + 角色 + 运行时 + 界面"]
  SVC --> ACP["ACP 驱动<br/>DSH"]
  SVC --> AS["app-server 驱动<br/>Codex（新增）"]
  SVC --> RESUME["resume 适配器<br/>ZCode、MiniMax Code（不变）"]
  SVC --> DB[("agent_sessions<br/>agent_session_events")]
  BOT["bot/runtime.ts"] -->|"有会话驱动"| TURN["runBotTurn（新增）"]
  TURN --> SVC
  BOT -->|"没有会话驱动"| ONESHOT["runStructuredCli<br/>一次性调用（回退）"]
```

### 4.2 会话驱动层

"某一种 Agent 怎么对话"收敛成驱动。现有的 `AgentSessionHandle`（`src/utility/agent-session/session-handle.ts:8`）已经是这个接口，补四样：事件回调按回合传入、输出结构按回合下发、模型名和用量、能力声明。

```ts
export interface AgentPromptOptions {
  timeoutMs?: number
  signal?: AbortSignal
  onEvent?: (event: AgentDriverEvent) => void
  /** 驱动支持时下发给 Agent 的输出结构；不支持时忽略 */
  outputSchema?: Record<string, unknown>
}

export interface AgentSessionHandle {
  start(): Promise<{ sessionId: string; modelUsed?: string | null }>
  prompt(
    text: string,
    options?: AgentPromptOptions
  ): Promise<{ stopReason: string; text: string; usage?: Record<string, unknown> }>
  close(): void
  waitForExit(timeoutMs?: number): Promise<void>
  readonly isClosed: boolean
  readonly sessionId: string
  readonly capabilities: { streams: boolean; structuredOutput: boolean }
}
```

`AgentDriverEvent` 以现在的 `DshSessionEvent`（`dsh-acp-client.ts:75`）为基础，改名并移到独立文件，供两个驱动共用。另外加一种不落库的事件 `status`（阶段：已提交、思考中、输出中），只推给界面，供没有思考文字的 Agent 显示进度。

| 运行时 | 现在的方式 | 第一期之后的驱动 | 常驻 | 过程中能拿到什么 |
|---|---|---|---|---|
| DSH | ACP | ACP 驱动（已有） | 是 | 思考文字、文字、工具、计划 |
| Codex | 每条消息一次 `codex exec` | `app-server` 驱动（新增） | 是 | 阶段进度、文字、计划、用量；思考文字目前没有（§4.3）；宿主工具经线程配置挂载；2026-12-19 真机已测（不发提示词）：线程启动与续接都连上宿主 MCP、工具可见；模型实际调用工具的真实回合未测 |
| ZCode | 每条消息一个进程 | 不变 | 否 | 只有最终文字 |
| MiniMax Code | 每条消息一个进程 | ACP 驱动（`mcode acp`，本机自带） | 是 | 思考文字、文字、工具（§4.4） |
| Antigravity | 每条消息一次 `agy` 调用 | ACP 驱动（`agy acp`，与 DSH/MiniMax Code 同一驱动）；宿主工具按 session 通道挂载（REL-04） | 是（未测） | 未测：ACP 握手与宿主工具挂载未在本机真机验证（2026-12-13 只实测过一次握手加一个回合）；思考文字未定 |
| Claude、Gemini | 每条消息一个进程 | 第一期不变，走回退；两者都有 ACP 入口，可以随后按 §4.4 接成常驻 | — | — |
| MiniMax（媒体运行时） | 不参与对话 | 无 | — | — |

### 4.3 Codex app-server 驱动（新增）

新增 `src/utility/agent-session/codex-app-server-session.ts`，实现 `AgentSessionHandle`。

**已在本机核实**（Codex CLI 0.175.0，2026-12-13）：

- 协议定义：用 `codex app-server generate-json-schema` 导出了这个版本的定义。本方案用到的方法、参数和通知都在稳定定义里，不需要开实验开关。实验性的只有本方案不用的部分（`thread/queue/*`、`dynamicTools`、`permissions` 等）。
- 流程：用探测脚本真实跑通了握手、建线程、同一进程连续多回合、重启后续接、删除线程（消息序列见附录 C）。
- 对照：T3 Code 驱动 Codex 的做法和本方案相同（`codex app-server`，思考文字取自同一组通知）。按它的原样配置在本机跑过，结论见下面的"思考文字"一节。

设计要点：

- **启动**：`codex app-server`，默认走 stdio，一行一条 JSON-RPC。Codex 在本机是 npm 安装的脚本型 CLI，启动命令必须经过 `toSpawnableCommand`。
- **进程模型**：一个 `codex app-server` 进程可以同时服务多个线程，所以所有 Codex 会话共用一个进程，回收时卸载线程而不是杀进程。这是 T3 Code 的做法（启动参数 `app-server -c thread_unload_delay_secs=0`，本机没有单独验证，见附录 B-8）。
- **握手**：`initialize`（带 `clientInfo`）→ 发 `initialized` 通知 → `thread/start`，或已有记录时 `thread/resume` → 每条消息一次 `turn/start`。握手返回的 `userAgent` 里带着 CLI 版本号，用来做版本门槛。
- **权限**：线程级 `approvalPolicy: 'never'`、`sandbox: 'read-only'`。实测返回确认 `approvalPolicy=never`，沙箱只读且不能联网。Bot 的主 Agent 在第一期不使用任何工具，和现在的只读沙箱一致。服务器发来的审批请求一律拒绝，名字是 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval`、`item/tool/requestUserInput`。
- **输出结构**：`turn/start` 带 `outputSchema`。实测最终消息正好是约定的 JSON 对象（§4.5）。
- **续接**：把 `thread.id` 写进 `agent_sessions.native_session_id`。空闲回收后再发消息时用 `thread/resume`，带 `excludeTurns: true`，否则服务器会提示整段加载历史的方式已弃用。实测重启进程后续接，模型能回答之前回合的内容。
- **模型和强度**：`thread/start` 可以带 `model`，实测生效。`turn/start` 可以带 `model`、`effort`、`summary`，都是稳定字段；后两个是否按回合生效没有单独验证。`model/list` 返回账户里 8 个模型和各自支持的推理强度，切换器的选项可以直接取自这里，不必写死。摘要设置沿用用户在 Codex 配置里写的值，没写就传 `auto`（T3 Code 的做法：模型目录可能把摘要默认成 none，而回合级参数会覆盖用户配置）。
- **不落盘的选项**：`thread/start` 可以设 `ephemeral: true`，线程不写进用户自己的 Codex 会话目录，代价是不能续接。见 §12 第 7 条。

实测耗时（短题目，机器没有满载）：

| 动作 | 实测 |
|---|---|
| 启动进程到握手完成 | 0.4–1.3 秒 |
| 建线程 | 0.1–2.2 秒 |
| 重启进程后续接 | 0.6 秒 |
| 回合确认 | 0.05–0.3 秒 |
| 首个事件 | 0.2 秒内 |
| 一回合完成 | 2.6–9.6 秒 |

应用里的一次性调用是每条消息 18–32 秒（机器繁忙时）。两者的题目和机器负载都不同，这组数字只能说明常驻之后没有冷启动这一段。Bot 的真实提示词在常驻会话里要多久，要等接入后在应用里测（附录 B-6）。

事件映射：

| app-server 通知 | 驱动事件 |
|---|---|
| `item/reasoning/summaryTextDelta`、`item/reasoning/textDelta` | 思考文字增量 |
| `item/started`、`item/completed`，条目类型是 `reasoning` | 阶段：思考中，以及思考用了多久 |
| `item/agentMessage/delta` | 文字增量 |
| `turn/plan/updated`、`item/plan/delta` | 计划 |
| 条目类型 `commandExecution`、`fileChange`、`mcpToolCall`、`webSearch`、`dynamicToolCall`、`imageGeneration` | 工具（第一期不启用工具，出现也只展示） |
| `thread/tokenUsage/updated` | 用量 |
| `turn/completed` | 回合结束（状态是完成、被打断、失败三种） |
| 上面的四个审批请求 | 权限请求（第一期一律拒绝） |

最终文字取 `item/completed` 里的 `agentMessage`。

**思考文字：本机实测拿不到。** 五轮探测一共 12 个回合，其中 9 个是需要多步推理的题目，没有任何一条摘要增量：

| 试过的条件 | 结果 |
|---|---|
| `gpt-6-luna`（当前配置），默认强度，回合级 `summary: 'concise'` | 1 个推理题目，没有推理条目 |
| `gpt-6-luna`，高强度，回合级 `summary: 'concise'` 或 `'detailed'` | 2 个推理题目，1 个出现推理条目（约 1 秒），摘要是空的 |
| `gpt-6-luna`，高强度，线程级配置 `model_reasoning_summary = 'detailed'` | 1 个推理题目，没有推理条目 |
| `gpt-6.2-sol`、`gpt-6.2-astra`、`gpt-6-astra`，高强度，回合级 `concise` | 各 1 个推理题目，3 个都有推理条目（0.7–2 秒），摘要都是空的 |
| T3 Code 的原样配置（线程级 `features.concurrent_reasoning_summaries` 等三项加 `auto`），`gpt-6.2-sol`，高强度 | 2 个推理题目，都有推理条目（推理 token 分别是 46 和 18），摘要都是空的 |

生效配置里 `model_reasoning_summary` 没有设置，模型目录里也没有关于摘要能力的标记。模型确实在推理（推理 token 数大于 0），只是没有产出摘要。原因没有查明。驱动照常把 `summary` 传下去，并保留思考文字的处理：以后模型或 Codex 提供了，界面不用改就能显示。在那之前，Codex 回合在界面上显示的是阶段进度和耗时，T3 Code 在这种情况下显示的也是一行不带文字的"Thinking"。

**固定开销（实测）。** 每个回合会跑 2 个来自 `~/.codex/hooks.json` 的全局钩子（提交提示、结束），会话开始或续接后的第一回合再加 1 个，每个 0.5–0.6 秒，合计约 1.7 秒。建线程时还会启动 4 个 MCP 服务（`codex_apps`、`node_repl`、`cua_repl`、`data`），各 0.2–2.1 秒。一个回合的输入约 2.06 万 token，同一会话第二回合起其中 20480 个命中缓存。本方案不改用户的全局配置。

**有一处不照搬 T3 Code。** 它给 MCP 服务留了最多 10 秒的启动宽限（`mcp_optional_startup_grace_ms`），实测第一回合因此到 10.8 秒才开始处理消息。Bot 的主 Agent 不用工具，不需要等。

### 4.4 ACP 驱动泛化

`DshAcpSession` 的协议部分（握手、`session/new`、`session/prompt`、事件解析）是通用的 ACP。和 DSH 绑定的有三处：启动参数 `--profile acp`（`dsh-acp-client.ts:527`）、运行时 id `cli_dsh`（`:518`）、把用户填的模型名解析成 DSH 的 `provider/model` 取值（`resolveDshModelValue`，`:193`）。改成一张启动描述表（可执行文件、参数、模型取值方式），DSH 是其中第一项。

**启动解析有一个缺口要补（G9）**：`:518` 直接用 `resolveCliCommand('cli_dsh')`，没有经过 `toSpawnableCommand`（它现在只用在 `cli-runner.ts:778`、`cli-resume-session.ts:312`、`mmx-media-adapter.ts:177` 和探测里）。目前没出问题，是因为本机的 DSH 是桌面版自带的，应用用 DSH 自己的可执行文件启动它（`resolveBundledDsh`，`src/utility/runtime/cli-detector.ts:374`）。泛化之后启动解析必须统一走这个包装，否则换成 npm 安装的 Agent 会重新弹窗。

**本机实测（2026-12-13）。** 用现有的 ACP 握手流程直接连了两个自带 ACP 入口的 Agent，事件形状（`sessionId` 加 `update`）和现有客户端一致：

| Agent | 启动命令 | 结果 |
|---|---|---|
| MiniMax Code 0.8.8 | `mcode acp` | 能建会话并流式返回，**流出思考文字**（`agent_thought_chunk`）。握手 10.3 秒，建会话 18.1 秒，各只测了一次，偏慢 |
| Antigravity 1.5.30 | `agy acp --sandbox` | 能建会话并流式返回，握手 1.3–2.5 秒。思考文字未定：一道简单题没有流出（用量显示思考了 90 个 token）；需要推理、思考级别调到 high 的那一回合撞上周额度用尽，结果不能用，等 2026-12-18 额度重置后重测（附录 B-9） |

所以第一期建议把 MiniMax Code 也接到 ACP 驱动上：它现在走每消息一个进程的适配器，思考文字被丢掉了。官方 ACP 注册表目前收录 47 个 Agent（`https://agentclientprotocol.com/get-started/registry`，有机器可读的清单），以后要接别的 Agent 从那里查启动命令。协议方面，ACP v2 还是预览状态，思考事件 `agent_thought_chunk` 在 v2 里保留。

### 4.5 Bot 回合

新增 `src/utility/bot/turn.ts`，一个 Bot 回合等于会话里的一次 prompt 加上现有约定的解析：

```ts
export async function runBotTurn<T>(input: {
  store: AdeStore
  sessions: AgentSessionService
  projectId: string
  binding: RuntimeBinding
  prompt: string
  jsonSchema: Record<string, unknown>
  zodSchema: z.ZodType<T>
  timeoutMs: number
  phase: 'interpret' | 'plan'
}): Promise<StructuredCliResult<T>>
```

- 返回形状和 `runStructuredCli` 完全一致（`cli-runner.ts:40-45`），所以 `assertUsableInterpretation`、`handleInterpreted`、计划的清洗和卡片都不用改。
- **输出结构照旧有保证**：Codex 驱动把现有的 JSON Schema 通过 `outputSchema` 传下去，等价于现在一次性调用里的 `--output-schema`，之后再过一遍 Zod。DSH 没有这个能力，仍靠提示词约束加解析。
- JSON 提取复用 `cli-runner.ts:345-384` 的逻辑，导出成共用函数。解析失败走规格 §6.6 的原文案。
- 调用点两处：`interpretWithRuntime`（`conversation.ts:246-258`）和 `previewPlanWithRuntime`（`planner.ts:596,651`）。判断规则是有没有会话驱动：有就走 `runBotTurn`，没有就照旧调用 `runStructuredCli`。
- 回合里收到的事件带上 `phase` 推给界面：`interpret` 对应"正在回复"，`plan` 对应"正在制定计划"。
- **最终消息是 JSON，所以界面上不逐字流出正文**，流出来的是思考文字、阶段和工具活动；正文在解析后一次性出现。要让回复逐字流出，需要第二期把动作改成工具（§5）。
- **上下文**：每个会话的第一回合照旧带最近 20 条对话；之后会话里已经有历史，每回合只带会变的事实（任务、审批、OKR）。续接失败或新开会话时自动回到第一回合的做法。这是对规格 §6.4 的收窄，见 §12 第 4 条。
- **换会话**：切换 Agent 时用另一个会话（会话本来按运行时区分，`service.ts:116-123`）。切换模型不必新开，两个驱动都能在会话内换（Codex 在 `turn/start` 带 `model`，DSH 用 `session/set_config_option`）。上下文太长时新开会话：Codex 按用量事件里的上下文窗口大小判断，超过一半就新开；没有用量事件的 Agent 用回合数兜底（建议 40）。不用 `thread/compact/start`，因为应用的数据库才是事实来源，新开会话再按第一回合的规则重建上下文更可控。

### 4.6 事件通道与界面

- **通道不变**：继续用 `ade:event:agentSession`。`AgentSessionEventRecord`（`contracts.ts:606`）增加 `projectId` 和 `surface` 两个字段，界面才能只订阅自己那一路。
- **界面与面板分开**：`agent_sessions` 增加 `surface` 列（`bot` 或 `panel`，默认 `panel`），`AgentSessionService.open` 的查找（`service.ts:116-123`）把它算进去。否则 Bot 的 JSON 回合和面板的自由对话会混进同一个原生会话。
- **实时回合块**：`useBotStore` 增加 `liveTurn` 状态（当前阶段、开始时间、思考文字、工具行），订阅事件后更新。`ChatStream.tsx:141-146` 那一行"Bot 正在回复…"换成这个块。它显示三样东西：阶段和已用时间；思考文字，有才显示，默认折叠，样式沿用面板里已有的折叠块（`AgentSessionPanel.tsx:361`）；工具行。回合结束后清空，最终消息照现有方式进入列表。
- **落库**：现在每个增量片段写一行（`service.ts:263-268`）。改成思考、文字增量在回合内合并后再落库（每 300 毫秒或每 2 KB），推给界面仍然逐片即时。`status` 事件不落库。

### 4.7 超时、并发、IPC

- 给 `AGENT_SESSION_SEND` 设置桥超时（照 `src/main/index.ts:279-281` 的写法），取"驱动超时加 10 秒"，修掉 G5。
- `AgentSessionService.send`（`service.ts:143`）按会话排队，后到的消息等前一条结束，修掉 G4。排队在应用里做，不用 Codex 实验性的 `thread/queue/*`。
- `bot.send` 的返回方式不变（回合结束才返回），实时内容全走事件，渲染层的改动因此最小。

### 4.8 启动与探测

- `useAdeStore.ts:307-317` 的初始化不再等待 `runtimes.detect()`（`:313`）。启动时先读上次的探测结果，再在后台刷新。
- utility 侧给探测结果加缓存（建议 10 分钟），探测时限制并发（建议 2 个），避免 8 个 CLI 同时冷启动。
- 切换器的 60 秒过期判断（`AgentSwitcher.tsx:18`）改为看缓存是否过期，并显示"检测中"。手动"重新检测"保留。

### 4.9 顺手修的两个问题

- **G6**：`AgentSessionEventType`（`contracts.ts:540`）增加 `user`，`AgentSessionService.send` 落一条用户消息事件。面板重开后能看到自己发过什么。
- **G8**：`AgentSessionSendResult` 增加 `usage`。Codex 的用量事件带每回合的输入、缓存命中、输出、推理 token 数，这是"真实用量没有来源"这个遗留问题的第一个真实数据入口。第一期只上报不记账，记账规则另行设计。

### 4.10 数据变更

schema v11：

| 表 | 变更 |
|---|---|
| `agent_sessions`（`src/utility/db/schema.ts:404`） | 增加 `surface TEXT NOT NULL DEFAULT 'panel'` |
| `agent_session_events`（`:421`） | 不改结构；新增事件类型 `user` 只是 `type` 列的一个新值 |

### 4.11 实施情况（2026-12-13）

第一期已在分支 `feat/agent-session-rollout` 上实施。按"一个子代理只改自己名下的文件"分了 7 个任务并行完成，接口由契约层先定好；跨任务的接缝和下面第 3、8 条是验收时发现后补的。

**做了什么**

- 驱动层：`AgentSessionHandle` 接口；新增 Codex `app-server` 驱动（`agent-session/codex-app-server-session.ts`）；ACP 驱动泛化到 DSH 和 MiniMax Code（启动描述表 `ACP_LAUNCH_PROFILES`，启动都经过防弹窗包装）；驱动工厂 `agent-session/driver-factory.ts` 决定哪个运行时归哪种驱动。
- 会话服务（`agent-session/service.ts`）：同一会话的发送排队；思考和文字增量合并后落库（每 300 毫秒或 2 KB 一行），界面仍然逐片即时收到；阶段变化走单独的 `onStatus` 通道，不落库；`user` 事件入流；用量随结果返回；`surface` 把 Bot 和面板分成两个会话；启动时关掉上次留下的活跃会话；同一个会话并发创建只建一个进程。
- Bot 回合（`bot/turn.ts`）：有常驻驱动的运行时，两次模型调用改走会话；输出结构经 `outputSchema` 下发后再过一遍 Zod；上下文超过窗口一半时换会话，不报用量的 Agent 按累计发进去的提示词字符估（15 万字符）。
- 界面：对话页的实时回合块（阶段、已用秒数、思考折叠块、工具行），理解回合和后台的计划回合都覆盖；会话面板显示自己发的话和阶段进度，引擎选项加上 Codex；面板只恢复自己的会话，不会把 Bot 的 JSON 回合当成面板会话打开。
- 启动与探测：界面不再等探测；探测结果缓存 10 分钟，在途去重，一轮最多同时探测 2 个。
- 桥超时：会话发送 190 秒，Bot 发送 330 秒（两回合加 MiniMax Code 的冷启动）。

**和上文设计不一样的地方**

1. Codex 线程默认不落盘（`ephemeral`）。§12 第 7 条还没有定，不落盘是可逆的那个选择；要续接就在创建驱动时传 `threadPersistence: 'persistent'`。
2. 提示词和上下文装配没有改（§4.5 里"之后只带会变的事实"没有做，对应 §12 第 4 条）。每个回合仍然带最近 20 条对话，同一会话里上下文逐回合增长，数字见附录 B-6。
3. 换模型或强度没有做会话内切换，而是关掉旧会话、新开一个；回合进行中不打断，等它结束后的下一次打开才换。
4. 没有持久化上一轮的探测结果：启动后到第一轮探测完成之前，切换器里没有"是否已安装"的信息。当前生效的 Agent 来自绑定，不受影响。
5. 切换器的 60 秒过期判断没有改代码，但它调用的刷新现在默认走缓存；只有审计面板的"重新探测"按钮会真的重探。
6. MiniMax Code 的启动超时是 90 秒，其余 30 秒：冷启动实测握手 10 秒加开会话 18 秒。
7. 没有会话驱动的运行时（Claude、Gemini、Antigravity、ZCode）照旧每条消息一个进程，Bot 对话里显示原来的"Bot 正在回复…"。
8. 验收时发现并改掉的三处：目标消息的理解回合结束后 `bot.send` 就返回了，计划在后台继续，实时块原本只跟"发送中"挂钩，计划阶段不显示；换模型或强度后旧会话一直被复用（第 3 条）；计划回合的"已提交"落在界面状态切换的空档里被丢掉。
9. 空闲回收（2026-12-19）：默认空闲时限从 10 分钟放宽到 30 分钟。回收原来只看"回合进行中"和"待审批"，现在也不收停止未确认而保留的句柄（否则会丢掉复核入口），不收排队或运行中 Run 的根会话（临时线程回收即丢上下文，task_run 会话没有摘录兜底）。回收仍是直接关闭句柄，不走确认停止路径。依据见附录 B 的 2026-12-19 补测。
10. 进程模型（2026-12-19 核对）：实现仍是每个 Codex 会话各一个 `codex app-server` 进程，§4.3 写的"所有会话共用一个进程、回收时卸载线程"没有实施。真机上可行性已验证（附录 B-8），但共享后停止一个会话会波及同进程的其它会话，且停止证据不再能靠进程树退出，需要单独立项。

## 5. 第二期：工具层（MCP）

第一期之后，Bot 仍然是"模型回一段 JSON，代码执行"。第二期把产品能力做成 MCP 工具，需要你先决策（§12 第 3、6 条）。

- **tk-money 提供 MCP 服务**：走 stdio，入口放在命令行里（像 `agent-vitals data-mcp serve`）。第一批工具控制在 12 个左右：只读的项目、任务、OKR、产物查询；产出草稿的建任务、提交计划、提交产物；只能"发起申请"的发布审批、花钱审批；以及上报进度。
- **Bot 改用工具表达动作**：主 Agent 在会话里调用这些工具，回复改为自然语言，可以逐字流出。动作仍由内核校验，发布和花钱仍然只能发起申请。
- **任务级授权**：参照 oh-agent 的做法，每回合签发一张授权，只覆盖只读和候选写；结果以宿主记录的工具调用为准。
- **Pull 模式**：Orca 或其他 Agent 里已经常驻的会话，可以通过这组工具直接认领 tk-money 的任务。

## 6. 第三期：命令行

命令行是同一套能力的薄壳：查状态、出报告、列任务；MCP 服务的启动入口也在这里；另附一份简短的技能说明，告诉 Agent 什么时候用。先不做，等第二期定了接口再接。

## 7. 改动清单

| 文件 | 改动 | 期 |
|---|---|---|
| `src/utility/agent-session/session-handle.ts` | 接口扩展（事件回调、输出结构、模型名、用量、能力） | 1 |
| `src/utility/runtime/dsh-acp-client.ts` | 事件类型改名移出；启动描述表；启动解析走 `toSpawnableCommand` | 1 |
| `src/utility/agent-session/codex-app-server-session.ts` | 新增 | 1 |
| `src/utility/agent-session/service.ts` | 驱动分派、`surface`、发送排队、事件合并落库、`user` 事件 | 1 |
| `src/utility/bot/turn.ts` | 新增 `runBotTurn` | 1 |
| `src/utility/bot/conversation.ts`、`coordinator/planner.ts` | 两个调用点按有无驱动分流 | 1 |
| `src/utility/runtime/cli-runner.ts` | 导出 JSON 提取函数 | 1 |
| `src/shared/contracts.ts`、`src/shared/ipc.ts`、`src/utility/index.ts`、`src/main/index.ts` | 事件记录字段、超时 | 1 |
| `src/utility/db/schema.ts`、`src/utility/db/agent-sessions.ts` | schema v11 | 1 |
| `src/renderer/src/store/useBotStore.ts`、`useAdeStore.ts` | `liveTurn`、初始化解耦 | 1 |
| `src/renderer/src/components/chat/ChatStream.tsx`（或重构后的外壳） | 实时回合块 | 1 |
| `src/renderer/src/components/chat/AgentSwitcher.tsx`、`src/utility/runtime/cli-detector.ts` | 探测缓存与过期判断 | 1 |
| 新增 `src/utility/mcp-server/` 及工具定义 | MCP 工具面 | 2 |
| 新增命令行入口 | 命令行 | 3 |

## 8. 对现有规格的影响

| 文档 | 现在写的 | 改为 | 期 |
|---|---|---|---|
| 项目 Bot 规格 §6.1 | 一次结构化调用，超时 45 秒 | 有会话驱动时是常驻会话里的一回合，超时不变 | 1 |
| 项目 Bot 规格 §6.4 | 每回合带最近 20 条对话 | 每个会话的第一回合带最近 20 条对话，之后每回合只带事实；回退路径不变 | 1 |
| 项目 Bot 规格 §6.5、§10 | 模型只能返回一个 JSON，不能执行任何操作 | 第二期允许调用宿主校验过的工具；发布、花钱仍只能发起申请 | 2（需决策） |
| 项目 Bot 规格 §14.4 | 已知限制：45 秒超时、上下文每回合全量装配 | 随第一期解决 | 1 |
| P3 执行计划 | Claude、Codex 后续按同样路径适配 | Codex 改走 `app-server` 常驻驱动 | 1 |
| Orca 调研 §13.3 P3.2 | Claude、Codex 每轮一个进程 | Codex 例外；Claude 待实测 | 1 |

## 9. 分期与规模

| 期 | 内容 | 规模 | 依赖 |
|---|---|---|---|
| 0 | 本机验证 `codex app-server` | 已完成（附录 B-1、B-2） | — |
| 1a | 驱动层与 Bot 回合：接口、Codex 驱动、`runBotTurn`、排队、超时、落库、schema v11 | 中 | 无 |
| 1b | 界面：实时回合块、启动与探测解耦 | 中 | 界面外壳重构落地 |
| 2 | MCP 工具面、Bot 工具化、Pull 模式 | 大 | 第一期；§12 决策 |
| 3 | 命令行与技能说明 | 小到中 | 第二期接口稳定 |

规模是相对判断，没有折算成工期。1a 和 1b 已在 `feat/agent-session-rollout` 上一起做完（§4.11）；界面改动刻意避开了另一个会话正在重做的切换器组件，合并时只有 `ChatStream.tsx` 可能冲突。

## 10. 验收标准（第一期）

1. DSH 和 Codex：同一项目连续发 3 条消息，Agent 进程始终只有 1 个，全程没有可见窗口（用进程与窗口追踪确认）。
2. 消息发出后 1 秒内界面出现进度（协议的首个事件实测在 0.2 秒内）。
3. DSH：回合结束后思考文字可以折叠回看，重启应用后仍然在。Codex：显示真实的阶段进度和耗时。
4. 失败文案和规格 §6.6 一致；非法输出的处理不变。
5. 没有会话驱动的运行时（Claude、Gemini、Antigravity、ZCode、MiniMax Code）行为和现在一致。
6. 应用启动到可操作在 3 秒以内，不等探测；探测在后台完成并缓存。
7. 类型检查通过；新增的驱动和回合有单元测试，测试里的假 app-server 按附录 C 的真实消息序列来写；全量测试只剩已知的环境用例失败。
8. 在真实数据副本上端到端通过：对话、下目标出计划、确认计划、暂停和继续。
9. Bot 的真实提示词在常驻会话里的回合耗时有实测记录，和现在的一次性调用做对比（附录 B-6）。

**验收结果**（2026-12-13，真实数据副本上三轮隔离运行，主 Agent 为 Codex；测试期间机器被其他会话占满，数值偏慢）：

| 标准 | 结果 |
|---|---|
| 1 进程与窗口 | 达到。连续 4 条 Bot 消息（含一次制定计划）之后，进程集合完全不变；三轮合计 0 个可见窗口；每次正常退出后没有残留进程。进程数等于会话数（Bot 会话、面板会话各一个），和消息条数无关 |
| 2 一秒内出现进度 | 达到。从界面发出到实时块出现 0.2 秒。会话刚启动的第一条消息要等进程起来（1.9–3.1 秒），这段时间显示原来的"Bot 正在回复…" |
| 3 思考可回看、Codex 有阶段 | 达到。DSH 和 MiniMax Code 的思考文字在面板里流出并落库（合并成行，重启后仍在）；Codex 显示"已提交 → 正在回复"和已用秒数。这台机器的 Codex 默认配置不产生推理条目，所以没有"思考中"这一段 |
| 4 失败文案 | 这部分代码没有改动；单元测试覆盖了会话路径和一次性路径的解析报错一致。真实环境里只遇到 DSH 不选模型时的失败（默认路由需要 API Key），报错如实显示 |
| 5 其他运行时 | 单元测试覆盖了"没有会话驱动时照旧一次性调用"。没有在真实环境里重跑 Claude、Gemini、Antigravity、ZCode |
| 6 启动 | 部分达到。界面可操作 3.1–4.1 秒，探测在后台 15–16.5 秒完成（改造前繁忙时约 2 分钟）。满载下没有稳定进入 3 秒 |
| 7 类型检查与测试 | 达到。类型检查通过；全量 33 个文件、439 个用例通过、1 个跳过（基线是 28 个文件、368 个用例） |
| 8 端到端 | 对话、下目标出计划卡片通过。**没有测**确认计划（会启动真实执行器）、暂停和继续 |
| 9 回合耗时 | 已记录，见附录 B-6 |

## 11. 风险与对策

| 风险 | 对策 |
|---|---|
| `app-server` 标注为实验性，版本之间可能变 | 只用本机版本稳定定义里的方法；握手时读版本号，不在支持列表就退回一次性调用；本机五轮探测已跑通 |
| Codex 不出思考文字 | 已实测拿不到（§4.3）。界面以阶段进度代替；需要思考内容时主 Agent 用 DSH 或 MiniMax Code |
| 常驻会话上下文越来越长 | 一个回合的输入实测约 2 万 token，窗口约 25.8 万；按窗口占用新开会话 |
| 全局钩子拖慢每个回合 | 实测每回合约 1.7 秒；本方案不改用户的全局配置 |
| Bot 的线程写进用户自己的 Codex 会话目录 | §12 第 7 条；线程起名以 `tk-money` 开头，清除对话时一并删除 |
| 界面外壳正在被另一个会话重构 | 渲染层改动等外壳落地；先做 1a |
| 事件逐片落库让表增长很快 | 回合内合并后落库（§4.6） |
| 用户同时开着会话面板和 Bot 对话 | 用 `surface` 分开两个会话（§4.6） |

## 12. 待 Bear 决策

实施时先按可逆的默认处理，随时可以改（§4.11）：第 1 条已开工，DSH、Codex、MiniMax Code 都接了；第 2 条用了 `app-server`；第 5 条思考落库（合并后存）；第 7 条暂按不落盘。第 3、4、6、8 条还没有定。另外新增一个：这一期的改动在 `feat/agent-session-rollout` 上，要不要提交、什么时候并入 `feat/ui-orca-zcode-layout`。

| # | 问题 | 我的建议 |
|---|---|---|
| 1 | 是否按第一期开工，先接哪两个 Agent | 开工；DSH 和 Codex 都接，MiniMax Code 顺手换成 ACP 驱动。要在对话里看到思考内容，就把主 Agent 设为 DSH 或 MiniMax Code |
| 2 | Codex 用 `app-server`，还是沿用 P3.2 的每轮一个进程 | `app-server`：协议已在本机跑通；退路是现有的每消息一个进程的适配器 |
| 3 | 会话里 Agent 能不能用工具 | 第一期不用；第二期以宿主校验的 MCP 工具开放，需要改规格 §6.5 和 §10 |
| 4 | 对话提示词的上下文改成"每个会话第一回合全量，之后只带事实" | 同意，把规格 §6.4 收窄 |
| 5 | 思考内容是否落库 | 落库，合并后存，供回看 |
| 6 | 第二、三期是否立项；是否需要让 Orca 里的 Agent 直接操作 tk-money | 第一期验收后再定 |
| 7 | Bot 的 Codex 线程要不要写进你自己的 Codex 会话目录 | 写：可以续接，重启和回收后不丢上下文；线程起名以 `tk-money` 开头，清除对话时一并删除。不希望出现在自己的 Codex 会话里，就选不落盘，代价是每次回收后都从第一回合重新开始 |
| 8 | 要不要把 T3 Code 当成一个可选引擎接入（它的 `t3 thread … --output-schema --wait --json` 能给常驻、多回合、带输出结构的调用） | 暂不。它要求线程绑定到目录项目、新线程默认完全访问，还会把它自己的工具和说明塞进 Agent 上下文；等第一期验收后再看有没有这个需要 |

## 附录 A：参考实践对照

| | 应用和 Agent 之间 | Agent 和工具之间 | 人和脚本 |
|---|---|---|---|
| Orca | 常驻会话（ACP，Codex 走 `app-server`），推理逐段推送 | 托管的 MCP 列表，密钥经本地中继 | `orca` 命令行加技能说明 |
| Codex | `app-server`：线程、回合、条目，推理增量通知，审批由客户端应答 | MCP 客户端 | `codex exec` 用于自动化 |
| oh-agent Studio | 每个任务一个进程，只上报进度计数 | 自建 MCP 工具面，任务级授权，宿主记录证据 | `agent-vitals` 命令行 |
| T3 Code | 一个 `codex app-server` 进程服务所有线程，其他 Agent 走 ACP；线程历史在进程退出后保留 | 把自己暴露成 MCP 工具，给线程内和外部 Agent 用，按只读、受监督、完全访问分级 | `t3 thread start/send --output-schema --wait --json`、`t3 workflow` |
| tk-money 现在 | Bot 对话每条消息一个进程；面板是常驻 ACP | 无 | 无 |
| tk-money 目标 | 第一期：Bot 对话常驻并显示实时进度 | 第二期：MCP 工具面 | 第三期：命令行 |

## 附录 B：实测记录与未测项

已测（2026-12-13，本机 Codex CLI 0.175.0，探测脚本已删除，序列见附录 C）：

- **B-1 协议能否跑通**：能。握手、建线程、同一进程连续两回合、重启后续接、删除线程全部成功。五轮探测启动的 6 个进程都在关闭输入后自行退出，没有残留。
- **B-2 思考文字是否流出**：没有。4 个模型、12 个回合，回合级和线程级的摘要设置、T3 Code 的原样配置都试过，详见 §4.3。
- **B-5 用量事件**（第一期接入后测）：DSH 和 MiniMax Code 每回合都上报用量事件（MiniMax Code 一回合两次），回合结果里能拿到用量。两者的用量里没有上下文窗口大小，所以换会话对它们按累计提示词字符估。
- **B-6 常驻回合耗时**（第一期接入后测，机器被其他会话占满）：

  | 场景 | 常驻会话 | 一次性调用（§1） |
  |---|---|---|
  | 会话已启动，一条普通消息到回复 | 3.1–4.6 秒 | 约 23 秒 |
  | 会话刚启动的第一条消息（含进程启动） | 8–12.9 秒 | — |
  | 下目标到计划卡片 | 10.4–13.7 秒（理解约 3.4 秒，其余是计划回合） | 约 50 秒 |
  | 打开应用到可操作 | 3.1–4.1 秒，不等探测（探测 15–16.5 秒完成） | 繁忙时约 2 分钟 |

  Codex 每回合输入 2.1 万～2.4 万 token，主要是固定的系统说明和工具定义；同一会话里线程累计逐回合相加（四回合后 9 万），第三回合命中缓存 21120 个 token。因为提示词没有改（§4.11 第 2 条），项目数据多时每回合还会再加上下文，按窗口一半换会话。
- 驱动实现时核对的协议细节：`turn/completed` 的回合 id 在 `params.turn.id` 里，顶层没有；用量通知先于 `turn/completed` 到达；服务器会把 `turn/start` 的响应和这一回合的通知写进同一个数据块。每个回合 Codex 还会按用户的全局配置启动钩子（3 个 PowerShell 进程）和一个 MCP 插件，实测都没有可见窗口。

未测：

- **B-3** 其他 Agent 的 ACP 入口。已测：MiniMax Code 和 Antigravity 自带入口并能跑通（§4.4）；ZCode 0.18.4 没有入口。没测：Gemini CLI（本机版本有 `--experimental-acp`，但没有登录）；Claude 和 Codex 的官方适配器（`@agentclientprotocol/claude-agent-acp`、`@agentclientprotocol/codex-acp`，需要另行安装）。
- **B-4** Claude Code 的常驻流式模式是否可用。
- **B-5** DSH 是否上报用量事件（决定 G8 对 DSH 是否有效）。
- **B-6** 已测，见上。
- **B-7** `turn/start` 的 `effort`、`summary` 是否按回合生效（驱动原样下发，单元测试覆盖了参数，生效与否没有验证）。线程默认不落盘，按理不会出现在 `codex resume` 的列表里，没有专门验证。
- **B-8** 一个 `codex app-server` 进程同时服务多个线程在本机是否稳定，`thread_unload_delay_secs=0` 的效果。
- **B-9** Antigravity 走 ACP，在需要推理的题目下是否流出思考文字。2026-12-13 测试时周额度为 0%，重置时间是 2026-12-18 22:12（北京时间），之后重测。重测时要把回复原文记下来，确认拿到的是答案而不是限额提示。

补测（2026-12-19，macOS 15.8.4 x86_64，Codex CLI 0.178.0；协议层独立探测，驱动启动参数已含 MCP/apps 裁剪）：

- **B-7 的线程可见性**：临时线程（`ephemeral: true`）不出现在 `thread/list`，持久线程会出现，重启进程后仍在。`effort`、`summary` 是否按回合生效仍未验证。
- **B-8**：一个进程 4 个线程并发回合，4 个回复各自归属正确，进程正常退出。临时线程 `thread/unsubscribe` 之后 `thread/resume` 报 `no rollout found`，设不设 `thread_unload_delay_secs=0` 都一样，所以临时线程不能靠退订再接回。
- **持久线程跨进程续接**：成立。`thread/resume` 118～295 毫秒，应答里 `thread.id` 与请求一致，模型能答出上一个进程里记下的内容。但续接后的首字是 3.9 秒，并不比新开线程快。`thread/archive` 之后的续接会报错，要先 `thread/unarchive`；`thread/delete` 能彻底删除。
- **首回合耗时拆分**：会话已热时首字 1.0～1.3 秒（10 个样本里 9 个）；新会话第一条消息 4.3～5.6 秒，其中进程首次使用约占 2.3～2.9 秒，新线程另占约 1.4 秒。长回答约 57 token/秒。
- **空闲后是否变凉**：不会。空闲 4 分钟后再发，首字 0.99 秒，提示词缓存几乎全中。
- **常驻成本**：空闲的 `codex app-server` 约 83MB，内置 DSH 的 ACP 进程约 130～220MB；内置 DSH 冷启动握手 2.0～3.7 秒。
- **裁剪自带 MCP 与 apps**：每次 `thread/start` 约 1.1 秒降到约 60 毫秒，每回合固定输入约 16.0k 降到约 13.4k token；冷回合首字不受影响。

## 附录 C：探测用的消息序列

驱动和它的单元测试可以照这个序列来写（`→` 是应用发给 `codex app-server`，`←` 是收到的）：

```text
→ {"id":1,"method":"initialize","params":{"clientInfo":{"name":"tk-money","version":"1"}}}
← {"id":1,"result":{"userAgent":"tk-money/0.175.0 (Windows …)","codexHome":"…","platformFamily":"windows"}}
→ {"method":"initialized"}
→ {"id":2,"method":"thread/start","params":{"cwd":"<会话目录>","approvalPolicy":"never","sandbox":"read-only"}}
← {"id":2,"result":{"thread":{"id":"<threadId>",…},"approvalPolicy":"never","sandbox":{"type":"readOnly","networkAccess":false},"model":"…"}}
← {"method":"thread/started","params":{"thread":{…}}}
→ {"id":3,"method":"turn/start","params":{"threadId":"<threadId>","input":[{"type":"text","text":"<提示词>","text_elements":[]}],"outputSchema":{…},"summary":"concise"}}
← {"id":3,"result":{"turn":{"id":"<turnId>","status":"inProgress",…}}}
← {"method":"turn/started",…}
← {"method":"item/started","params":{"item":{"type":"userMessage",…}}}
← {"method":"item/started","params":{"item":{"type":"reasoning","id":"rs_…","summary":[],"startedAtMs":…}}}
← {"method":"item/completed","params":{"item":{"type":"reasoning",…,"completedAtMs":…}}}
← {"method":"item/started","params":{"item":{"type":"agentMessage","id":"msg_…","text":""}}}
← {"method":"item/agentMessage/delta","params":{"itemId":"msg_…","delta":"{\""}}
← {"method":"item/completed","params":{"item":{"type":"agentMessage","id":"msg_…","text":"{\"answer\":\"…\"}"}}}
← {"method":"thread/tokenUsage/updated","params":{"tokenUsage":{"last":{"inputTokens":…,"cachedInputTokens":…,"outputTokens":…,"reasoningOutputTokens":…,"totalTokens":…},"total":{…},"modelContextWindow":258400}}}
← {"method":"turn/completed","params":{"turn":{"id":"<turnId>","status":"completed","durationMs":…,"error":null}}}
```

重启后续接用 `thread/resume`，参数是 `threadId`、`cwd`、`approvalPolicy`、`sandbox`、`excludeTurns: true`；回收线程用 `thread/delete`，参数是 `threadId`。
