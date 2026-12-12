# Orca Agent 会话架构调研

> 调研对象：`C:\Users\gold3\Code\orca`，commit `52d6215c`（2026-12-11）
> 调研时间：2026-12-12
> 目的：为 tk-money 的「Agent 会话」（长连接、多轮、流式文本/思考/工具事件、权限审批、会话恢复）提供可复刻的参考实现。
> 文中源码引用均指向公开仓库 [stablyai/orca](https://github.com/stablyai/orca)：可见文本是仓库内相对路径，链接固定到 commit `52d6215c` 的 blob/tree 并带行号（`#L123` / `#L12-L34`）。本机克隆位于 `C:\Users\gold3\Code\orca`，离线时可直接用编辑器打开同路径。
>
> **调研方法**：按「传输 → 启动 → 握手 → 回合 → 事件 → 权限 → 模型 → UI → TUI → 恢复」顺序阅读关键实现，并用真实 DSH（0.2.2-rc.5）做了一次完整 ACP 往返验证。relay / shared-server / 多账号 / journal 内部细节只覆盖到理解架构所需，未逐行展开。

---

## 目录

- [0. 结论摘要](#0-结论摘要)
- [1. 全局分层：三类 Agent，两套交互](#1-全局分层三类-agent两套交互)
- [2. 传输层：ACP JSON-RPC](#2-传输层acp-json-rpc)
- [3. 启动与会话握手](#3-启动与会话握手)
- [4. 一轮 Prompt 的生命周期](#4-一轮-prompt-的生命周期)
- [5. 事件与时间线](#5-事件与时间线)
- [6. 权限与提问](#6-权限与提问)
- [7. 模型与选项](#7-模型与选项)
- [8. 聊天 UI 如何接](#8-聊天-ui-如何接)
- [9. TUI Agent 分支](#9-tui-agent-分支)
- [10. 持久化、恢复与进程保活](#10-持久化恢复与进程保活)
- [11. 安全与隔离](#11-安全与隔离)
- [12. DSH 案例研究（实测）](#12-dsh-案例研究实测)
- [13. 对 tk-money 的映射](#13-对-tk-money-的映射)
- [14. 关键文件索引](#14-关键文件索引)
- [15. 术语表](#15-术语表)
- [16. 局限与未覆盖](#16-局限与未覆盖)

---

## 0. 结论摘要

1. Orca 的聊天 Agent **不是**「spawn 一个 CLI、拿一段 JSON、结束」，而是一个**常驻会话宿主**：一个 chat 对应一个 ACP 子进程（或 relay 到常驻 daemon），可以多轮 `session/prompt`。
2. 传输统一是 **ACP（Agent Client Protocol）v1**，JSON-RPC 2.0 + NDJSON，按行分帧（[`src/main/acp/transport/acp-json-rpc-peer.ts:134`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/transport/acp-json-rpc-peer.ts#L134)）。
3. Orca **默认的聊天连接不代理文件系统和终端**：`initialize` 里 `fs.readTextFile/writeTextFile=false、terminal=false`（[`src/main/acp/protocol/acp-session-runtime.ts:100`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-runtime.ts#L100)），Agent 用自己的工具读写文件，Orca 只负责**权限与提问**的桥接。（协议层保留了 `onRequest` 钩子给专用连接，但聊天主路径把未知客户端方法直接 `-32601`。）这是理解整个安全模型的关键。
4. 一轮对话的产物不是一段字符串，而是一条**事件流**：`turn.open`、`text.delta`、`tool_call`、`request.open`、`context.usage`、`turn.end`（[`src/main/native-chat/agent-session-timeline/provider-timeline-event.ts:57`](https://github.com/stablyai/orca/blob/52d6215c/src/main/native-chat/agent-session-timeline/provider-timeline-event.ts#L57)）。
5. 权限请求是一个标准的 ACP 反向请求 `session/request_permission`，Orca 把它变成聊天里的审批卡片；**全量放行只在确认过的 full-access 模式下自动 `allow_once`**（[`src/main/acp/requests/acp-structured-permission-handler.ts:25`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/requests/acp-structured-permission-handler.ts#L25)）。
6. 模型/推理强度不是启动参数，而是会话配置：`session/set_config_option`（`configId=model|reasoning_effort`）或 `session/set_model`（[`src/main/acp/protocol/acp-session-runtime.ts:235`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-runtime.ts#L235)）。
7. 模型目录 = 静态 seed + 实时探测合并；探测方式有三种：`initialize`、临时 `session/new`、CLI 命令（[`src/main/acp/discovery/acp-model-catalog-probe.ts:154`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/discovery/acp-model-catalog-probe.ts#L154)）。
8. Agent 切换只写进**草稿的 `targetSelection`**，下一条消息才生效；不是立刻重启会话（[`src/renderer/src/components/native-chat/session/options/structured/use-native-chat-harness-switch.ts:88`](https://github.com/stablyai/orca/blob/52d6215c/src/renderer/src/components/native-chat/session/options/structured/use-native-chat-harness-switch.ts#L88)）。
9. 会话可恢复：按 spec 的 `resumePreference` 选择 `session/resume` 或 `session/load`（DSH 选 resume）；都不支持才 `session/new`（[`src/main/acp/protocol/acp-session-setup.ts:173`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-setup.ts#L173)）；进程本身由终端 daemon 保活，重启后 reattach（[`src/main/acp/process/acp-kept-agent.ts:74`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/process/acp-kept-agent.ts#L74)）。
10. TUI-only Agent（mcode、zcode、dsh-tui）**不在聊天选择器里**，走的是「启动 TUI + 注入提示词 + 等 composer 就绪」的另一条链路（[`src/shared/agent-launch/catalog/tui-agent-config.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-launch/catalog/tui-agent-config.ts)、[`src/shared/agent-launch/startup/tui-agent-startup.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-launch/startup/tui-agent-startup.ts)）。

---

## 1. 全局分层：三类 Agent，两套交互

```mermaid
flowchart TB
  subgraph UI["Renderer：聊天 / 编辑器"]
    PILL["Composer 里的 Agent+模型 Pill"]
    TL["时间线：文本 / 思考 / 工具卡 / 审批卡"]
    DRAFT["草稿：文本 + targetSelection"]
  end

  subgraph HOST["Main：会话宿主"]
    HS["Harness Switch（切换 Agent/模型）"]
    ASM["AgentSessionManager / Adapter"]
    TLG["Timeline Translator"]
    PERM["Permission / Prompt Broker"]
    JRN["Journal（持久化）"]
    PROBE["Model Catalog Probe"]
  end

  subgraph TR["传输层"]
    ACP["ACP JSON-RPC over stdio"]
    PTY["PTY / TUI 注入"]
  end

  subgraph AG["外部 Agent"]
    NATIVE["Native Chat：dsh / claude / codex / gemini ..."]
    TUI["TUI：mcode / zcode / dsh-tui ..."]
  end

  PILL --> HS --> ASM
  DRAFT --> ASM
  ASM --> ACP --> NATIVE
  ASM --> PTY --> TUI
  ASM --> TLG --> TL
  ASM --> PERM --> TL
  ASM --> JRN
  PROBE --> ACP
```

### 1.1 Native Chat Agents（结构化会话）

`NATIVE_CHAT_AGENTS` 是白名单：`claude、codex、grok、opencode、opencode2、omp、copilot、cursor、kimi、kiro、pi、antigravity、hermes、goose、aug、kilo、mimo-code、gemini、droid、qwen-code、cline、devin、codebuddy、dsh、qoder-cn`（[`src/shared/agent-launch/permissions/agent-chat-permission-support.ts:34`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-launch/permissions/agent-chat-permission-support.ts#L34)）。

只有这些能进「聊天输入里的 Agent 选择器」。它们都有结构化协议（ACP 为主，少数原生协议），能提供多轮、流式事件、权限请求、模型配置。

### 1.2 TUI Agents（终端注入）

`mcode`、`zcode`、`dsh-tui` 等在 `TUI_AGENT_CONFIG` 里定义启动命令、提示词注入方式、就绪信号、提交重试预算（[`src/shared/agent-launch/catalog/tui-agent-config.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-launch/catalog/tui-agent-config.ts)）。它们在 Orca 里以「终端标签页」形态存在，聊天选择器会过滤掉（[`src/renderer/src/components/native-chat/session/options/controls/use-harness-switcher-entries.ts:44`](https://github.com/stablyai/orca/blob/52d6215c/src/renderer/src/components/native-chat/session/options/controls/use-harness-switcher-entries.ts#L44) 的 `agentMenuRowSupportsChat`）。

### 1.3 媒体运行时

`mmx` 这类媒体 CLI 不是 Agent，不参与聊天选择。

---

## 2. 传输层：ACP JSON-RPC

### 2.1 帧与限额

- NDJSON：一行一个 JSON-RPC 消息，`encodeNdjson` / 增量 framer（[`src/main/acp/transport/acp-json-rpc-peer.ts:134`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/transport/acp-json-rpc-peer.ts#L134)、[`src/main/acp/transport/acp-peer-limits.ts:4`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/transport/acp-peer-limits.ts#L4)）。
- 单行上限 **31 MiB**（低于 ACP SDK 的 32 MiB 限制，超长行会杀死 Agent）；写队列上限 2 倍；pending 请求/入站请求各 128（[`src/main/acp/transport/acp-peer-limits.ts:16`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/transport/acp-peer-limits.ts#L16)）。
- 请求超时可配置；超时策略可选 `onTimeout: 'cancel'`，会补发 `$/cancel_request`（[`src/main/acp/transport/acp-json-rpc-peer.ts:148`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/transport/acp-json-rpc-peer.ts#L148)）。
- 关闭分两种：`close()` 立即拒绝 pending；`drainNotifications()` 先停止接收、仍允许最后一批通知到达（[`src/main/acp/transport/acp-json-rpc-peer.ts:181`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/transport/acp-json-rpc-peer.ts#L181)）。

### 2.2 方法表（客户端 → Agent）

| 方法 | 用途 | 关键实现 |
|---|---|---|
| `initialize` | 协议版本、clientInfo、clientCapabilities | [`src/main/acp/protocol/acp-session-runtime.ts:95`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-runtime.ts#L95) |
| `authenticate` | 登录方式 | [`src/main/acp/protocol/acp-session-runtime.ts:127`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-runtime.ts#L127) |
| `session/new` | 新建会话，返回 sessionId + configOptions/models | [`src/main/acp/protocol/acp-session-setup.ts:173`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-setup.ts#L173) |
| `session/load` | 重放历史打开会话 | [`src/main/acp/protocol/acp-session-setup.ts:183`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-setup.ts#L183) |
| `session/resume` | 恢复会话（不重放） | [`src/main/acp/protocol/acp-session-setup.ts:195`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-setup.ts#L195) |
| `session/prompt` | 发送一轮消息（ContentBlock[]） | [`src/main/acp/protocol/acp-session-runtime.ts:180`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-runtime.ts#L180) |
| `session/cancel` | **通知**，取消当前回合 | [`src/main/acp/protocol/acp-session-runtime.ts:210`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-runtime.ts#L210) |
| `session/set_config_option` | 写 model / reasoning_effort / mode 等 | [`src/main/acp/protocol/acp-session-runtime.ts:254`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-runtime.ts#L254) |
| `session/set_model` | 旧式模型切换 | [`src/main/acp/protocol/acp-session-runtime.ts:235`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-runtime.ts#L235) |
| `session/set_mode` | 权限/交互模式 | [`src/main/acp/protocol/acp-session-runtime.ts:222`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-runtime.ts#L222) |
| `session/close` / `list` / `fork` / `delete` | 会话管理（按能力） | [`src/main/acp/protocol/acp-session-runtime.ts:146`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-runtime.ts#L146) 起 |

### 2.3 通知（Agent → 客户端）

- 主通道是 `session/update`，其 `params.update.sessionUpdate` 决定事件类型。
- Orca 用宽松 Zod 校验：已知更新解析为强类型，未知更新保留为 `unrecognized` 并继续转发（[`src/main/acp/protocol/acp-session-events.ts:29`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-events.ts#L29)）。
- 扩展通知通过 `onExtensionNotification` 进入方言层（[`src/main/acp/protocol/acp-session-call.ts:99`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-call.ts#L99)）。

### 2.4 反向请求（Agent → 客户端）

| 方法 | Orca 的处理 |
|---|---|
| `session/request_permission` | 交给权限处理器；会话不匹配直接 `cancelled`（[`src/main/acp/protocol/acp-session-call.ts:74`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-call.ts#L74)） |
| 表单/URL elicitation | 转成聊天里的提问卡（[`src/main/acp/requests/acp-structured-prompts.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/requests/acp-structured-prompts.ts)） |
| 其它 | `-32601 Unknown ACP client method` |

**关键设计**：`initialize` 的 `clientCapabilities` 只有 `elicitation` / `_meta` 可配（[`src/main/acp/protocol/acp-session-runtime-options.ts:13`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-runtime-options.ts#L13)），运行时硬编码：

```ts
fs: { readTextFile: false, writeTextFile: false },
terminal: false
```

（[`src/main/acp/protocol/acp-session-runtime.ts:100`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-runtime.ts#L100)）

也就是说 **聊天主路径不实现 `fs/read_text_file`、`fs/write_text_file`、`terminal/*`**（专用连接可通过 `onRequest` 另开，但聊天走的是 `prompts.handle`，未知方法一律 `-32601`）。Agent 要读文件、跑命令，靠它自己的工具（bash/fs/terminal），Orca 只在权限层决定放不放行。这一条对 tk-money 极其重要：不要先去写文件代理，先做权限桥。

---

## 3. 启动与会话握手

### 3.1 Launch Spec

每个 ACP Agent 有一份 `AcpLaunchSpec`（[`src/main/acp/launch/acp-launch-contract.ts:120`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/launch/acp-launch-contract.ts#L120)），核心字段：

| 字段 | 作用 |
|---|---|
| `command` / `args()` | 启动命令与参数（如 `dsh --profile acp`） |
| `env` / `scrubEnvironment()` | 环境变量与清理（禁止继承宿主内部变量） |
| `account` | 账号 home（多账号隔离） |
| `dialect` | 协议方言（模型 id 映射、错误分类、能力探测） |
| `modelDiscovery` | 模型目录来源：`initialize` / `session` / `command` / `unavailable` |
| `minimumVersions` | 版本门槛 |
| `installDirectories` | 桌面版自带 CLI 的搜索目录 |
| `permissionModeConfig` | Agent 自己实现的权限模式（有的 Agent 不需要 Orca 代答） |
| `resumePreference` | 恢复时优先 `load` 还是 `resume` |
| `sessionHistory` / `transcriptImport` | 历史与转录导入 |

DSH 的 spec 是最完整的例子（[`src/main/dsh/dsh-acp-launch-spec.ts:108`](https://github.com/stablyai/orca/blob/52d6215c/src/main/dsh/dsh-acp-launch-spec.ts#L108)）：

```ts
command: 'dsh'
args: ['--profile', 'acp']
minimumVersions: ['0.2.0']
modelDiscovery: { kind: 'session', inPrivateFolder: true, listsOnDemand: true, ... }
loginCommand: ['dsh', 'web']
```

### 3.2 Spawn 流程

[`src/main/acp/session/start/acp-structured-spawn.ts:84`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/session/start/acp-structured-spawn.ts#L84) 概括为：

1. 进入账号的 launch gate（防止并发登录/探测互相踩）。
2. 解析 launch：command、args、cwd、env、MCP servers、账号 home。
3. 尝试 **reattach 已保活的 Agent**（终端 daemon 里还活着的话）。
4. 否则 `spawn`，并把连接登记到 session adapter。
5. 连接建立后释放 gate；进程退出、协议丢失、取消分别走不同回调。

### 3.3 initialize → session 打开

[`src/main/acp/session/start/acp-structured-handshake.ts:73`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/session/start/acp-structured-handshake.ts#L73)：

```mermaid
sequenceDiagram
  participant C as Orca
  participant A as Agent
  C->>A: initialize {protocolVersion:1, clientInfo, clientCapabilities}
  A-->>C: {agentInfo, agentCapabilities, authMethods}
  alt 需要登录
    C->>A: authenticate {methodId}
  end
  alt 有 resume.sessionId 且支持 resume
    C->>A: session/resume {sessionId, cwd, mcpServers}
    A-->>C: {sessionId, configOptions}
  else 支持 load
    C->>A: session/load {sessionId, cwd, mcpServers}
    A-->>C: {sessionId, configOptions}
  else
    C->>A: session/new {cwd, mcpServers}
    A-->>C: {sessionId, configOptions}
  end
  C->>C: adoptSession(configOptions) / 恢复模型与 effort
```

- `session/new` 返回后立即 `adoptSession`，把 `configOptions` 作为当前选项真相（[`src/main/acp/session/start/acp-structured-handshake.ts:131`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/session/start/acp-structured-handshake.ts#L131)）。
- 恢复用 `resume` 还是 `load` 由 `resumePreference` 决定；DSH 指定 `resumePreference: 'resume'`，因为 `load` 会重放历史、可能替换实时会话。
- 会话 id 写入 provider handle，后续 prompt 都绑定它。

---

## 4. 一轮 Prompt 的生命周期

### 4.1 发送侧

1. 用户在 composer 输入，可能先在 Agent/模型 Pill 里改了选择。
2. 选择写入草稿的 `targetSelection`（[`src/renderer/src/components/native-chat/drafts/native-chat-composer-draft-storage.ts:22`](https://github.com/stablyai/orca/blob/52d6215c/src/renderer/src/components/native-chat/drafts/native-chat-composer-draft-storage.ts#L22)），**不会立刻重启会话**。
3. 发送时，选择随请求进入 host；host 决定是切 Agent（`switchTo`）还是只写会话选项。
4. 文本/图片被组装成 ACP `ContentBlock[]`（[`src/main/acp/turns/acp-prompt-content.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/turns/acp-prompt-content.ts)），超过单行预算会拒绝或拆附件。

### 4.2 回合状态

`AcpStructuredTurns`（[`src/main/acp/turns/acp-structured-turns.ts:29`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/turns/acp-structured-turns.ts#L29)）管理：

- 当前只有一个 active turn；新消息可进入 **steering**（追加到运行中的回合）或排队。
- `stop()` 会先取消正在跑的 prompt，并保留 grace 期等待 Agent 收尾（[`src/main/acp/turns/acp-structured-turns.ts:171`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/turns/acp-structured-turns.ts#L171)）。
- 回合结束统一走 settlement，防止「已经结束的回合又被新事件复活」。

### 4.3 事件流

`session/prompt` 的响应只是一个 `stopReason`；真正的输出在 `session/update` 里：

```mermaid
sequenceDiagram
  participant C as Orca
  participant A as Agent
  C->>A: session/prompt {sessionId, prompt:[{type:'text',text}]}
  loop 每个增量
    A-->>C: session/update {update:{sessionUpdate:'agent_thought_chunk'|'agent_message_chunk'|'tool_call'|...}}
  end
  A-->>C: {stopReason:'end_turn'|'max_tokens'|'cancelled'|...}
  C->>C: promptResult → turn.end / 上下文用量 / 失败分类
```

---

## 5. 事件与时间线

### 5.1 统一事件模型

`ProviderTimelineEvent` 是 provider 无关的中间表示（[`src/main/native-chat/agent-session-timeline/provider-timeline-event.ts:57`](https://github.com/stablyai/orca/blob/52d6215c/src/main/native-chat/agent-session-timeline/provider-timeline-event.ts#L57)），核心事件：

| 事件 | 含义 |
|---|---|
| `input.accepted` | 用户消息已被接受，绑定到回合 |
| `turn.open` / `turn.end` | 回合边界（completed / interrupted） |
| `item.open` / `item.update` / `item.close` | 工具调用、状态、问题等结构化条目 |
| `text.delta` / `text.close` | 助手文本或推理文本的增量与终态 |
| `request.open` / `request.withdrawn` | 权限、提问、elicitation 等待回答 |
| `context.usage` | token/上下文用量 |
| `activity` | “正在思考/正在调用工具”等简短状态 |
| `provider.frame` | 未建模的 provider 扩展帧（兜底） |
| `session.ended` | 会话终止与 verdict |

时间线翻译器（[`src/main/acp/timeline/acp-timeline-translator.ts:48`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/timeline/acp-timeline-translator.ts#L48)）把 ACP 通知翻译成这些事件，再交给 assembler 写入 journal 与 UI。

### 5.2 `session/update` 的翻译规则

[`src/main/acp/timeline/acp-session-update.ts:179`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/timeline/acp-session-update.ts#L179)：

| ACP 更新 | 翻译结果 |
|---|---|
| `agent_message_chunk` | `text.delta`，channel=`assistant` |
| `agent_thought_chunk` | `text.delta`，channel=`reasoning`（UI 的“思考”折叠块） |
| `user_message_chunk` | 忽略（原始发送已有记录） |
| `tool_call` / `tool_call_update` | 工具卡条目（`tool-call` body），含状态、输入、输出、子 Agent、后台任务 |
| `plan` | 计划文档（Markdown checklist） |
| `plan_update` / `plan_removed` | 结构化计划（方言开启时）或 `provider.frame` |
| `usage_update` | `context.usage` |
| `available_commands_update` / `current_mode_update` / `config_option_update` / `session_info_update` | 不进时间线，更新选项/命令/标题 |
| `compaction_update` / `compaction_summary_chunk` | `provider.frame` |

未知更新不会丢：会以 `provider.frame` 兜底，避免“协议升级后整段事件消失”。

### 5.3 为什么用 journal + assembler

- 事件是增量的、可能乱序、可能重放；journal 负责**持久化与幂等**（[`src/main/native-chat/agent-session-journal/`](https://github.com/stablyai/orca/tree/52d6215c/src/main/native-chat/agent-session-journal)）。
- assembler 负责把事件合成为 UI 可直接渲染的行（[`src/main/native-chat/agent-session-timeline/provider-timeline-assembler.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/native-chat/agent-session-timeline/provider-timeline-assembler.ts)）。
- 回合边界、条目身份、文本流合并、settled 不可回退，都是 assembler 的职责（见 `provider-timeline-event.ts` 顶部注释）。

---

## 6. 权限与提问

### 6.1 请求形状

Agent 发：

```json
{
  "method": "session/request_permission",
  "params": {
    "sessionId": "sess_...",
    "toolCall": { "toolCallId": "call_...", "title": "..." },
    "options": [
      { "optionId": "allow", "name": "Allow once", "kind": "allow_once" },
      { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
    ]
  }
}
```

客户端回：

```json
{ "outcome": { "outcome": "selected", "optionId": "allow" } }
```

或

```json
{ "outcome": { "outcome": "cancelled" } }
```

（[`src/main/acp/protocol/acp-permission-requests.ts:18`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-permission-requests.ts#L18)）

### 6.2 Orca 的回答策略

[`src/main/acp/requests/acp-structured-permission-handler.ts:10`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/requests/acp-structured-permission-handler.ts#L10)：

1. 会话未就绪 / Stop 中 / teardown 中 → 直接 `cancelled`。
2. 确认处于 **full-access**（或 Agent 自己配置的等价模式）且 Agent 允许自动回答 → 选第一个 `allow_once`。
3. 否则交给 `prompts.handle(...)`：在聊天里开一张审批卡，等待用户选择；超时或取消则撤回。

### 6.3 权限模式

[`src/shared/agent-launch/permissions/agent-chat-permission-support.ts:64`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-launch/permissions/agent-chat-permission-support.ts#L64)：

| Agent 类型 | 模式 |
|---|---|
| Claude / Antigravity / Qwen / CodeBuddy / Devin | ask、accept-edits、auto、full-access |
| Codex | ask、auto、full-access |
| ACP 类（含 DSH） | ask、full-access |
| Copilot / Kimi / Goose / Droid | ask、auto、full-access |

注意：**full-access 不是默认**；chat 新建时是 `ask`，自动放行必须由用户显式选择并确认。

### 6.4 提问 / elicitation

除权限外，ACP 还支持表单/URL elicitation。Orca 把它们翻译成 `question`/`approval` 条目，用户回答后再回填给 Agent（[`src/main/acp/requests/acp-structured-prompts.ts:44`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/requests/acp-structured-prompts.ts#L44)）。

### 6.5 与 tk-money 的关系

tk-money 现在的 `dsh-acp-client.ts` 对 `session/request_permission` 一律回 `cancelled`。这不是协议限制，是客户端策略。要支持工具，必须：

1. 不再无条件 `cancelled`；
2. 把请求挂起（Promise / request id），转成 UI 卡片；
3. 用户选择后回 `selected`；
4. 处理超时、Stop、会话关闭。

---

## 7. 模型与选项

### 7.1 三种目录来源

[`src/main/acp/discovery/acp-model-catalog-probe.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/discovery/acp-model-catalog-probe.ts)：

| 来源 | 适用 | 做法 |
|---|---|---|
| `initialize` | 模型在 initialize 响应里（如 grok） | 直接读 `availableModels/currentModelId` |
| `session` | 模型要开会话才返回（如 DSH） | 临时 `session/new`，读 `configOptions`，然后关闭 |
| `command` | CLI 提供 `models` 子命令 | 跑命令并解析 |
| `unavailable` | 不支持 | 界面只留自由输入 |

探测用的账号、二进制、环境、cwd 与真实聊天一致；DSH 还会把 listing 会话的持久化重定向到临时目录，避免污染用户历史（[`src/main/dsh/dsh-acp-launch-spec.ts:65`](https://github.com/stablyai/orca/blob/52d6215c/src/main/dsh/dsh-acp-launch-spec.ts#L65)）。

### 7.2 静态 seed + 实时合并

- 每个 Agent 有一份静态 `AgentSessionOptionCatalog`（[`src/shared/agent-session/options/catalog-providers/`](https://github.com/stablyai/orca/tree/52d6215c/src/shared/agent-session/options/catalog-providers)）。
- 实时探测结果覆盖 seed 的元数据，但保留 seed 的选项映射（`mergeCatalogModels`，[`src/shared/agent-session/options/agent-session-option-catalog.ts:59`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-session/options/agent-session-option-catalog.ts#L59)）。
- 模型条目可以带 `isDefault`、`description`、`contextWindowTokens`、`resolvedModel`、`options`（per-model effort 等）。

### 7.3 写入

`AcpStructuredOptions.write()` 决定用哪种方法（[`src/main/acp/options/acp-structured-options.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/options/acp-structured-options.ts)）：

- `config`：`session/set_config_option {sessionId, configId, value}`
- `model`：`session/set_model {sessionId, modelId}`
- 某些 Agent 的 effort 会联动 model（如 Antigravity），写入后要重新校验。

`applyAcpSessionOption` 会跳过冗余写入，并在写入后校验 Agent 回报的 `configOptions`（[`src/main/acp/options/acp-session-option-write.ts:62`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/options/acp-session-option-write.ts#L62)）。

### 7.4 DSH 的特殊性

DSH 的模型 value 是 **JSON 元组字符串**：

```json
["deepseek-official","deepseek-v4-flash"]
```

Orca 允许用户写 `provider/model`，由方言转成元组（[`src/main/acp/acp-dialects/dsh-dialect.ts:36`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/acp-dialects/dsh-dialect.ts#L36)）。effort 是独立的 `reasoning_effort` 配置项，`''` 表示 provider default，Orca 在展示层映射成 `default`（[`src/main/acp/acp-dialects/dsh-dialect.ts:104`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/acp-dialects/dsh-dialect.ts#L104)）。

顺序很重要：**先切 model，再写 effort**，因为 effort 的可选值随模型变化（[`src/main/acp/acp-dialects/dsh-dialect.test.ts:172`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/acp-dialects/dsh-dialect.test.ts#L172)）。

---

## 8. 聊天 UI 如何接

### 8.1 Composer 里的 Pill

`NativeChatComposerActions` 把 `NativeChatSessionOptionPickers` 挂在输入框右侧（[`src/renderer/src/components/native-chat/composer/controls/NativeChatComposerActions.tsx:277`](https://github.com/stablyai/orca/blob/52d6215c/src/renderer/src/components/native-chat/composer/controls/NativeChatComposerActions.tsx#L277)）。

Pill 显示：Agent 图标 + 模型名 + 选项摘要 + 待切换提示（[`src/renderer/src/components/native-chat/session/options/controls/NativeChatSessionOptionPickers.tsx:214`](https://github.com/stablyai/orca/blob/52d6215c/src/renderer/src/components/native-chat/session/options/controls/NativeChatSessionOptionPickers.tsx#L214)）。打开后：

- Popover `side="top"`、`align="end"`；普通模型面板约 24rem，带 Agent 切换的面板约 26rem（[`src/renderer/src/components/native-chat/session/options/controls/NativeChatSessionOptionPickers.tsx:240`](https://github.com/stablyai/orca/blob/52d6215c/src/renderer/src/components/native-chat/session/options/controls/NativeChatSessionOptionPickers.tsx#L240)）；
- 普通 Agent：模型搜索列表 + effort/权限行；
- 支持切换 Agent 的会话：整个 Agent 列表 + 目标 Agent 的模型列表（`NativeChatHarnessSwitcherPopover.tsx`）。

### 8.2 模型列表

`NativeChatModelCombobox.tsx`：

- `cmdk` 搜索，按 id/name/描述匹配，保留 Agent 原始顺序；
- 模型行显示 label、重名消歧、legacy 折叠；
- CLI 版本过旧时显示「需要更新 CLI」行；
- 只读状态给出原因，而不是禁用后无解释。

### 8.3 切换 Agent 的语义

`useNativeChatHarnessSwitch`（[`src/renderer/src/components/native-chat/session/options/structured/use-native-chat-harness-switch.ts:60`](https://github.com/stablyai/orca/blob/52d6215c/src/renderer/src/components/native-chat/session/options/structured/use-native-chat-harness-switch.ts#L60)）：

- `switchTo(agent, options)` **只写草稿**，不重启当前会话；
- 下一条发送携带 `targetSelection`；
- 运行中的会话显示 “Switches to X for your next message”；
- 已经排队的消息显示 queued switch；
- 如果聊天已经换到别的 Agent，旧选择自动失效（`pickedFromAgent`）。

这与 tk-money 现在“改绑定立刻生效”不同：Orca 是**按消息**生效，更接近用户预期。

---

## 9. TUI Agent 分支

### 9.1 配置

`TuiAgentConfig`（[`src/shared/agent-launch/catalog/tui-agent-config-types.ts:38`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-launch/catalog/tui-agent-config-types.ts#L38)）关键字段：

| 字段 | 作用 |
|---|---|
| `detectCmd` / `expectedProcess` | 安装探测与进程识别 |
| `launchCmd` | 启动命令（可带默认参数） |
| `promptInjectionMode` | 提示词怎么送 |
| `argvPromptSeparator` | argv 模式下用 `--` 防子命令误判 |
| `argvReservedPrompts` | 与子命令同名的提示词要加空格转义 |
| `draftPasteReadySignal` | composer 就绪的终端标记 |
| `submitRetryDelayMs` / `submitRetryBudgetMs` | Enter 重试节奏与预算 |
| `windowsInputRecordPasteNewline` | Windows 下 TUI 的粘贴换行处理 |

### 9.2 注入方式

[`src/shared/agent-launch/startup/tui-agent-startup.ts:117`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-launch/startup/tui-agent-startup.ts#L117)：

| 模式 | 行为 | 例子 |
|---|---|---|
| `argv` | 提示词拼进启动命令行，必要时 `--` 分隔 | mcode（`argvPromptSeparator:'--'`） |
| `flag-prompt` | `--prompt <text>` | 部分 Agent |
| `flag-prompt-interactive` | `--prompt-interactive <text>` | gemini |
| `flag-interactive` | `-i <text>` | copilot |
| `stdin-after-start` | 先启动 TUI，等就绪信号，再写入 stdin | zcode、dsh-tui、claude（部分） |
| `hermes-query` | 专用 `--query` | hermes |

Windows 上如果提示词包含控制字符，`argv` 会退化为 post-start 注入（[`src/shared/agent-launch/startup/tui-agent-startup.ts:120`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-launch/startup/tui-agent-startup.ts#L120)），因为 cmd/PowerShell 会把 CR/LF/Ctrl-C 当成编辑指令。

### 9.3 就绪信号

`draft-paste-ready-scanner.ts` 用终端输出里的标记判断 composer 是否可输入，例如：

- `dsh-composer-prompt`：DSH 的启动画面会持续重绘，必须等到 composer 出现；
- `zcode-composer-prompt`：ZCode 的 banner 会一直动画；
- `claude-composer-prompt`、`codex-composer-prompt`、`gemini` 等各有标记。

### 9.4 为什么 mcode / zcode 不进聊天选择器

- 它们没有稳定的结构化会话协议（`NATIVE_CHAT_AGENTS` 不含它们）；
- 只能靠 TUI 注入，工具事件、权限、思考流都拿不到结构化数据；
- Orca 自己就把它们留在终端标签页，而不是 native chat。

**结论：不要为了“统一”把 TUI Agent 硬塞进聊天会话层；应当按能力降级。**

---

## 10. 持久化、恢复与进程保活

### 10.1 三层状态

| 层 | 内容 | 位置 |
|---|---|---|
| 草稿 | 文本、图片、`targetSelection` | IndexedDB（`native-chat-composer-draft-storage.ts`） |
| Journal | 消息、回合、工具条目、审批、上下文用量 | [`src/main/native-chat/agent-session-journal/`](https://github.com/stablyai/orca/tree/52d6215c/src/main/native-chat/agent-session-journal) |
| Provider session | `sessionId`、模型/effort、回合游标 | launch record + provider handle |

### 10.2 进程保活

- ACP Agent 跑在终端 daemon 下，Orca 重启后可以 **reattach** 而不是重启（[`src/main/acp/process/acp-kept-agent.ts:74`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/process/acp-kept-agent.ts#L74)）。
- 保活的 Agent 会带一份「kept session」状态：初始化结果、已回答的 prompt、输出游标；重连后据此判断哪些回合需要补历史。
- 如果 kept 状态无法恢复，宁可结束旧会话冷启动，也不 `load`（重放可能替换实时会话）。

### 10.3 恢复顺序

不是固定「resume → load → new」，而是按 spec 的 `resumePreference`（[`src/main/acp/protocol/acp-session-setup.ts:173`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-setup.ts#L173)）：

- Agent 支持 `session/resume` 且 spec 指定 `resumePreference:'resume'`（DSH）→ `session/resume`；
- 否则支持 `session/load` → `session/load`（会重放历史）；
- 都不支持 → `session/new`。

选 `resume` 的原因是 `load` 会重放历史、可能替换实时会话；DSH 明确实现了 `session/resume`。

### 10.4 历史补课

- `historyCatchUp`：重开会话时补齐在 Orca 之外发生的回合；
- `transcriptImport`：导入 Agent 自己的转录（DSH、Grok、OpenCode 等各有实现）；
- AI Vault 扫描会话文件，支持从历史恢复聊天（[`src/main/ai-vault/scanners/dsh/`](https://github.com/stablyai/orca/tree/52d6215c/src/main/ai-vault/scanners/dsh)）。

---

## 11. 安全与隔离

### 11.1 环境清理

每个 spec 都可以 `scrubEnvironment`，删除 Orca 内部变量和不应继承的权限变量。DSH 的实现会删除 `DSH_PERMISSION_MODE`（[`src/main/dsh/dsh-acp-launch-spec.ts:81`](https://github.com/stablyai/orca/blob/52d6215c/src/main/dsh/dsh-acp-launch-spec.ts#L81)），避免宿主环境影响沙箱策略。

### 11.2 账号隔离

`account: directoryAccountBinding('DSH_HOME', ...)` 把每个账号绑定到独立 home（[`src/main/dsh/dsh-acp-launch-spec.ts:118`](https://github.com/stablyai/orca/blob/52d6215c/src/main/dsh/dsh-acp-launch-spec.ts#L118)），聊天、探测、登录都在这套 home 下运行。

### 11.3 私有临时目录

- 模型探测、tool-free 运行、listing 会话都使用私有临时目录，结束后删除（`acp-private-temp.ts`、[`src/main/acp/session/acp-tool-free-run.ts:31`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/session/acp-tool-free-run.ts#L31)）。
- DSH 的 listing 会话还会用 `--patch` 关闭 sqlite 持久化，把 jsonl 重定向到临时目录（[`src/main/dsh/dsh-acp-launch-spec.ts:65`](https://github.com/stablyai/orca/blob/52d6215c/src/main/dsh/dsh-acp-launch-spec.ts#L65)）。

### 11.4 Tool-free 运行

有些任务（比如纯文本生成）需要“绝对不许用工具”。ACP 没有禁用工具的标准方法，Orca 的做法是（[`src/main/acp/session/acp-tool-free-run.ts:1`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/session/acp-tool-free-run.ts#L1)）：

1. 在空目录启动；
2. 所有权限请求拒绝；
3. 一旦出现第一个 `tool_call` 就停止。

### 11.5 不代理 fs/terminal 的安全含义

Orca 不实现文件/终端 RPC，意味着 Agent 的文件操作都在**它自己的进程与工具**里发生，Orca 只能通过权限请求拦截。这对 tk-money 的启示：

- 想让 Agent 真正读写文件/跑命令，不需要写 fs 代理；
- 需要的是**权限审批**与**工作目录隔离**；
- 如果不信任 Agent，就用 tool-free 模式或只读目录。

---

## 12. DSH 案例研究（实测）

环境：Windows，DeepSeek Harness 桌面版，`dsh` 0.2.2-rc.5，ACP profile。

### 12.1 启动

```text
DeepSeek Harness.exe --expose-internals <install>\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js --profile acp
```

桌面版 `bin\dsh.cmd` 就是这么包的；Orca 的 `installDirectories` 指向 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin`（[`src/main/dsh/dsh-acp-launch-spec.ts:54`](https://github.com/stablyai/orca/blob/52d6215c/src/main/dsh/dsh-acp-launch-spec.ts#L54)）。

### 12.2 实测 initialize 响应

```json
{
  "protocolVersion": 1,
  "agentInfo": { "name": "deepseek-harness-acp", "version": "0.0.1" },
  "agentCapabilities": {
    "mcpCapabilities": { "http": true },
    "promptCapabilities": { "image": false, "audio": false, "embeddedContext": false },
    "sessionCapabilities": { "close": {}, "list": {}, "resume": {} }
  },
  "authMethods": []
}
```

注意 `image:false`：DSH 不接受内联图片。要看图只能让它用文件工具读，或换成支持图片的 Agent。

### 12.3 实测 `session/new` 的 configOptions（节选，省略了 `deepseek-official` 组）

```json
[
  {
    "id": "model",
    "category": "model",
    "type": "select",
    "currentValue": "[\"deepseek-official\",\"deepseek-v4-flash\"]",
    "options": [
      {
        "group": "deepseek-account",
        "name": "DeepSeek Account",
        "options": [
          { "value": "[\"deepseek-account\",\"deepseek-flash\"]", "name": "DeepSeek-V4.1-Flash" },
          { "value": "[\"deepseek-account\",\"deepseek-v4-pro\"]", "name": "DeepSeek-V4-Pro" }
        ]
      }
    ]
  },
  {
    "id": "reasoning_effort",
    "category": "thought_level",
    "type": "select",
    "currentValue": "high",
    "options": [
      { "value": "off", "name": "Off" },
      { "value": "low", "name": "Low" },
      { "value": "high", "name": "High" },
      { "value": "max", "name": "Max" }
    ]
  }
]
```

要点：

- 默认模型是 `deepseek-official/...`，需要 `DEEPSEEK_API_KEY`；
- 账号登录的可用路由是 `deepseek-account/...`；
- effort 的档位是账号/模型相关的，不能硬编码。

### 12.4 成功往返

```text
initialize → session/new
→ session/set_config_option {configId:'model', value:'["deepseek-account","deepseek-flash"]'}
→ session/prompt {prompt:[{type:'text',text:'Reply with only this JSON: {"ok":true}'}]}
← session/update(agent_message_chunk) × N
← {stopReason:'end_turn'}
文本：{"ok":true}
```

### 12.5 错误分类

- 没配 key：`turn failed: llm-deepseek: no API key for provider route "deepseek-official"`；
- 没登录：`authentication required` / `not signed in`；
- 会话 cwd 不一致：`session cwd does not match`；
- 会话已被占用：`session is already active`；
- 未知会话：`unknown session:`。

（[`src/main/acp/acp-dialects/dsh-dialect.ts:104`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/acp-dialects/dsh-dialect.ts#L104) 把这些映射成 Orca 的失败类型。）

---

## 13. 对 tk-money 的映射

### 13.1 现状

| 能力 | Orca | tk-money 现状 |
|---|---|---|
| 连接 | 常驻会话，多轮 | `dsh-acp-client.ts` 一次一进程 |
| 事件 | 文本/思考/工具/计划/用量 | 只取 `agent_message_chunk` 文本 |
| 权限 | 审批卡 + full-access 自动放行 | 一律 `cancelled` |
| 模型 | 目录 + 探测 + 草稿选择 | 目录 + 绑定，下一条消息生效 |
| 恢复 | resume/load + journal + keepalive | 无 |
| Agent 范围 | 25 个 native chat + 一批 TUI | 8 个外部 CLI + 内置兜底（含 DSH） |
| UI | Composer Pill + 时间线 | 输入框 Pill + 模型列表（已有） |

### 13.2 目标架构

```mermaid
flowchart LR
  UI["Renderer\nAgent 会话面板"] --> IPC["IPC: agent-session:*"]
  IPC --> SM["AgentSessionManager"]
  SM --> AD1["AcpAdapter (dsh)"]
  SM --> AD2["CliSessionAdapter (codex/claude)"]
  SM --> AD3["TuiAdapter (mcode/zcode, 后置)"]
  SM --> EB["EventBus"]
  EB --> IPC
  SM --> PB["PermissionBroker"]
  PB --> IPC
  SM --> DB["SessionStore (sqlite)"]
  SM --> IDLE["Idle Reaper / Resume"]
```

### 13.3 分阶段建议

**P3.1（DSH 样板，最有价值）**

- 新面板：一个项目一个常驻 DSH 会话；
- 发送自由文本，流式渲染文本 + 思考 + 工具卡；
- 权限请求 → 允许一次/始终/拒绝；
- 会话 id 入库，重启可 `resume`；
- 空闲 N 分钟回收进程。

**P3.2（Claude / Codex）**

- 它们有 `--resume` / session 机制，可以做到“多轮但每轮一个进程”；
- 在能力矩阵里标注为 `session-resume`，不要伪装成同一根长连接。

**P3.3（mcode / zcode）**

- 只有 headless 单次或 TUI 注入；
- 建议保持“任务执行器”，不进聊天选择器，与 Orca 一致；
- 若一定要 TUI 注入，需要终端模拟、就绪探测、粘贴/Enter 重试，是独立大模块。

**P3.4（MCP / Skills / 子 Agent）**

- ACP `session/new` 的 `mcpServers`、Agent 自己的 skills 目录、子 Agent 事件；
- 先 DSH，再按 Agent 能力开放。

**P3.5（文件 / 图片）**

- 不需要写 fs 代理；让 Agent 用自己的工具；
- 需要工作目录隔离 + 权限审批；
- 图片按 `promptCapabilities.image` 降级，DSH 明确不支持内联图片。

### 13.4 可直接复用的设计

1. **事件模型**：`ProviderTimelineEvent` 的 turn/item/text/request 四类，足够覆盖文本、思考、工具、权限、用量。
2. **权限桥**：请求挂起 + UI 回答 + 超时取消。
3. **草稿选择**：`targetSelection` 按消息生效，避免“改了模型把当前回合打断”。
4. **能力协商**：用 `initialize` + `session/new` 的能力字段决定 UI，而不是写死。
5. **恢复顺序**：resume → load → new。

### 13.5 不要照搬的部分

1. **relay / shared-server / kept-agent**：Orca 为了让 Agent 跨重启存活、多个聊天共享一个 ACP server，做了大量进程拓扑与 ack 逻辑。tk-money 第一阶段不需要。
2. **多账号 / 登录 gate / 私有 home**：先单账号，后续再加。
3. **TUI 注入**：成本高、稳定性差，且 Orca 自己也不把它放进聊天选择器。
4. **journal 的全部能力**：先存 session id + 消息，再逐步补回合重放、历史导入。

---

## 14. 关键文件索引

### 传输与会话

- [`src/main/acp/transport/acp-json-rpc-peer.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/transport/acp-json-rpc-peer.ts) — JSON-RPC peer、帧、pending、关闭
- [`src/main/acp/transport/acp-peer-limits.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/transport/acp-peer-limits.ts) — 31 MiB 行上限、128 pending
- [`src/main/acp/protocol/acp-session-runtime.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-runtime.ts) — initialize/start/prompt/cancel/setConfigOption/setModel
- [`src/main/acp/protocol/acp-session-setup.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-setup.ts) — session/new|load|resume
- [`src/main/acp/protocol/acp-session-call.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-session-call.ts) — 请求分发、权限、通知分发
- [`src/main/acp/session/start/acp-structured-handshake.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/session/start/acp-structured-handshake.ts) — 握手与恢复
- [`src/main/acp/session/start/acp-structured-spawn.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/session/start/acp-structured-spawn.ts) — spawn / reattach / gate

### 事件与时间线

- [`src/main/native-chat/agent-session-timeline/provider-timeline-event.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/native-chat/agent-session-timeline/provider-timeline-event.ts) — 统一事件模型
- [`src/main/acp/timeline/acp-session-update.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/timeline/acp-session-update.ts) — ACP 更新翻译
- [`src/main/acp/timeline/acp-timeline-translator.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/timeline/acp-timeline-translator.ts) — 时间线翻译器
- [`src/main/native-chat/agent-session-timeline/provider-timeline-assembler.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/native-chat/agent-session-timeline/provider-timeline-assembler.ts) — 事件合成 UI 行
- [`src/main/native-chat/agent-session-journal/`](https://github.com/stablyai/orca/tree/52d6215c/src/main/native-chat/agent-session-journal) — 持久化与回合事实

### 模型与选项

- [`src/main/acp/options/acp-structured-options.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/options/acp-structured-options.ts) — 选项状态与写入决策
- [`src/main/acp/options/acp-session-option-write.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/options/acp-session-option-write.ts) — set_config_option/set_model 写入与校验
- [`src/main/acp/discovery/acp-model-catalog-probe.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/discovery/acp-model-catalog-probe.ts) — 模型目录探测
- [`src/shared/agent-session/options/agent-session-option-catalog.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-session/options/agent-session-option-catalog.ts) — seed + 合并
- [`src/shared/agent-session/options/catalog-providers/`](https://github.com/stablyai/orca/tree/52d6215c/src/shared/agent-session/options/catalog-providers) — 各 Agent 的目录

### 权限

- [`src/main/acp/protocol/acp-permission-requests.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/protocol/acp-permission-requests.ts) — 请求解析、回答校验
- [`src/main/acp/requests/acp-structured-permission-handler.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/requests/acp-structured-permission-handler.ts) — 自动放行条件
- [`src/main/acp/requests/acp-structured-prompts.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/requests/acp-structured-prompts.ts) — 审批/提问挂起与回答
- [`src/shared/agent-launch/permissions/agent-chat-permission-support.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-launch/permissions/agent-chat-permission-support.ts) — Agent 权限模式矩阵

### UI

- [`src/renderer/src/components/native-chat/composer/controls/NativeChatComposerActions.tsx`](https://github.com/stablyai/orca/blob/52d6215c/src/renderer/src/components/native-chat/composer/controls/NativeChatComposerActions.tsx) — Pill 挂载
- [`src/renderer/src/components/native-chat/session/options/controls/NativeChatSessionOptionPickers.tsx`](https://github.com/stablyai/orca/blob/52d6215c/src/renderer/src/components/native-chat/session/options/controls/NativeChatSessionOptionPickers.tsx) — Popover
- [`src/renderer/src/components/native-chat/session/options/controls/NativeChatModelCombobox.tsx`](https://github.com/stablyai/orca/blob/52d6215c/src/renderer/src/components/native-chat/session/options/controls/NativeChatModelCombobox.tsx) — 模型搜索
- [`src/renderer/src/components/native-chat/session/options/controls/NativeChatHarnessSwitcherPopover.tsx`](https://github.com/stablyai/orca/blob/52d6215c/src/renderer/src/components/native-chat/session/options/controls/NativeChatHarnessSwitcherPopover.tsx) — Agent 切换
- [`src/renderer/src/components/native-chat/session/options/structured/use-native-chat-harness-switch.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/renderer/src/components/native-chat/session/options/structured/use-native-chat-harness-switch.ts) — 切换语义

### TUI

- [`src/shared/agent-launch/catalog/tui-agent-config.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-launch/catalog/tui-agent-config.ts) — TUI Agent 配置
- [`src/shared/agent-launch/startup/tui-agent-startup.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-launch/startup/tui-agent-startup.ts) — 提示词注入计划
- [`src/shared/agent-launch/startup/readiness/draft-paste-ready-scanner.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-launch/startup/readiness/draft-paste-ready-scanner.ts) — 就绪信号
- [`src/shared/agent-launch/startup/argv-prompt-separator.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-launch/startup/argv-prompt-separator.ts) — argv 分隔符

### DSH

- [`src/main/dsh/dsh-acp-launch-spec.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/dsh/dsh-acp-launch-spec.ts) — 启动、安装目录、探测、恢复
- [`src/main/acp/acp-dialects/dsh-dialect.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/main/acp/acp-dialects/dsh-dialect.ts) — 模型元组、effort、错误分类
- [`src/shared/agent-session/options/catalog-providers/agent-session-option-catalog-dsh.ts`](https://github.com/stablyai/orca/blob/52d6215c/src/shared/agent-session/options/catalog-providers/agent-session-option-catalog-dsh.ts) — effort 档位

---

## 15. 术语表

| 术语 | 含义 |
|---|---|
| ACP | Agent Client Protocol，JSON-RPC 2.0 的 Agent 会话协议 |
| Turn | 一轮用户消息到 Agent 停止 |
| Session | 一个可恢复的 Agent 会话，带 sessionId |
| Config Option | 会话级配置（model、reasoning_effort、mode） |
| Permission | Agent 请求执行工具前的审批请求 |
| Elicitation | Agent 向用户提问/要 URL 的请求 |
| Journal | Orca 的会话事件持久化 |
| Kept Agent | 跨 Orca 重启保活的 Agent 进程 |
| Harness Switch | 在聊天里切换 Agent/模型，按消息生效 |
| TUI Agent | 只有交互终端界面的 Agent（mcode/zcode/dsh-tui） |
| Tool-free | 禁止工具、只做纯文本的运行模式 |

---

## 16. 局限与未覆盖

1. **relay / shared-server / kept-agent 的内部细节**：本文只说明它们解决「跨重启保活、多聊天共享一个 ACP server、ack 游标」的问题，没有展开 128 个文件的进程拓扑与恢复算法。
2. **journal 的存储 schema 与重放算法**：只说明职责，未逐表展开；tk-money 第一版只需要「事件表 + session id」。
3. **25 个 Agent 的方言特例**：只详细写了 DSH；Antigravity 的模型变体、Grok 的 subagent、OpenCode 的 background shell 等未展开。
4. **AI Vault / transcript import**：只提到入口，未展开解析器。
5. **远程 host 与 provider switch 的能力协商**：`useNativeChatHarnessSwitch` 里有 host/版本锁定逻辑，本文只描述本地路径。
6. **UI 渲染细节**：时间线的虚拟滚动、reasoning 折叠、工具卡展开、diff 渲染未覆盖。
7. **平台差异**：实测在 Windows；macOS/Linux 的 PTY、路径、安装目录未验证。
8. **版本漂移**：行号以 commit `52d6215c` 为准，Orca 迭代很快，后续可能移动。

---

## 附：给 tk-money 的最小落地清单

1. 新建 `AgentSessionManager`：key = project + role + agent；一个 key 一个会话。
2. 抽出 `AcpSession`：`start/initialize`、`prompt`、`onEvent`、`answerPermission`、`close`、`resume`。
3. 事件先落库（`agent_session_events`）再推 IPC，断线可重放。
4. 权限请求存表 + Promise 挂起；UI 回答后写回；超时/关闭自动取消。
5. 聊天 UI 先渲染 `text` / `reasoning` / `tool_call` / `permission` 四类卡片。
6. 会话表存 `native_session_id` + model/effort，启动时尝试 `session/resume`。
7. 空闲回收：超过 N 分钟无活动关闭进程，保留 session id 以便下次 resume。
8. 模型目录先静态 + 手填，后续再补 ACP 探测。
9. 把 DSH 作为第一个样板；Claude/Codex 用 `--resume` 适配器；mcode/zcode 暂不进聊天。
