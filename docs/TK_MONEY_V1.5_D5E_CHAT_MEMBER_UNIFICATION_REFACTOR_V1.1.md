# TK-Money V1.5 · D5-E 聊天与项目成员统一重构规格

版本 V1.1 ｜ 2026-12-22 ｜ 正式实施规格（合并架构审查与源码核验修订）

目标读者：产品负责人、Coding Agent、代码审核人、桌面验收人。

审核基线：文档基线 `dev` `fa4b47e307f0e40b8dced6deeb28aa3ce0da48bc`；代码对照基线 `origin/feature/v1.5-d5-e` `d481fe466c06ddb653caf52cba36213e9964eb8f`。实施前必须重新 fetch 目标分支并记录最新提交、共同祖先及实际 `SCHEMA_VERSION`，不得直接沿用本地旧工作树或硬编码迁移号。

上游与相邻业务契约：[D5-E V1.2](TK_MONEY_V1.5_D5E_PROJECT_TEAM_CHAT_SPEC_V1.2.md)、[D5-D V1.1](TK_MONEY_V1.5_D5D_DYNAMIC_BOARD_COLLABORATION_SPEC_V1.1.md)，并前向对齐 [D5-F V1.0](TK_MONEY_V1.5_D5F_REMOTE_AGENT_ACCESS_SPEC_V1.0.md) 的远程端点绑定（`endpointId`）、稳定成员身份与重连连续性边界。本文定义领域投影、会话绑定、跨路径发送幂等、成员资料与授权迁移、共享 UI 与分批落地顺序，不削弱现有投递、授权、审批、费用或验收语义；冲突时采用更严格的权限与审计要求。

### V1.1 修订摘要（相对 V1.0）

1. **成员与会话实例绑定（UCR-R01）**：新增 `DirectConversationBinding`，成员私聊固定收敛到宿主 `team_contexts(project_id, member_id, context_key='direct')` 与 `openMemberContext`，禁止前端隐式 `fresh: true` 新建或切换成员误投旧会话，并提前至 Batch 1 修复。
2. **多发送路径统一幂等（UCR-R02）**：统一 `SendState` 与持久化 `clientRequestId` 契约，覆盖 `TEAM_SEND`、`BOT_SEND`、`AGENT_SESSION_SEND`、审批与二次公开；已越过模型派发边界而回执未知时进入 `uncertain`，禁止盲目重发产生重复扣费。
3. **资料、运行偏好、生命周期与任务授权彻底拆表（UCR-R03）**：制定完整字段迁移矩阵，将 `team_member_profiles`、`team_member_runtime_prefs`（预留 D5-F `endpointId`）、`team_member_lifecycle` 与任务归属 ID 化（`tasks.assignee_member_id` + `team_member_task_grants`）一次性建正，不再遗留 `app_settings` 半截 JSON 或按显示名锁死改名，并强制校验迁移前后可访问任务集合相等。
4. **历史署名落库快照（UCR-R04）**：在 `team_messages` 落库发送时作者快照（`author_kind`、`author_name_snapshot`），结合稳定 `author_member_id`，兼顾改名/停用后的历史审计真实性与当前成员资料跳转。
5. **持久化消息流与实时在途流分层（UCR-R05）**：新增 `runtime_permission`、`summary`、`thought`、`timeline_event`、`quoted_message` 等真实业务块；明确 `Transcript`（持久化块）与 `liveTurnSlot`（毫秒级流式片段、秒表、回合中断与阻塞式运行时权限交互）分层；`ConversationPageResult` 单次查询随页带回已鉴权的关联 `BotMessage`/`TaskHandoff` 字典，消除前端双 Store 合并与 N+1 IPC。
6. **群聊路由矩阵与多成员分项回执（UCR-R06）**：显式锁定“不指定成员默认管家处理一次”、“同时 `@管家 + @Agent` 管家走一次 Bot 路径 + 各 Agent 独立投递”等 11 类路由规则，以及多收件人部分成功/独立状态展示。
7. **5 级 Runtime 优先级与管家单源化（UCR-R07）**：锁定 `Run/Session 快照 > 任务显式指定 > 成员 Runtime 偏好 > 项目角色绑定 > 全局默认` 5 级顺序；管家的成员 Runtime 偏好与项目 `coordinator` 绑定收敛为同一权威源。
8. **产品体验闭环（§5.5、§9.3）**：补齐群消息“转到私聊继续讨论”（受宿主鉴权的 `quotedMessageRef` + `contextSlot`）、独立“项目群”一级导航回归约束、右栏完整保留旧管家 Runtime/模型搜索/推理强度/模板能力。
9. **批次重排与三级准入门槛（§11、§14、§15）**：将会话绑定与发送幂等前置，补齐 `U01～U20` 及 `R02/R03` 回归矩阵，并将合并条件明确拆分为“开发分支完成 → 合并 `dev` → 正式功能验收与发布”三级门禁。

---

## 0. 结论

D5-E 当前的主要问题不是缺少一种气泡样式，而是同一个领域概念存在多份数据结构、多套会话绑定和多份 UI：

- 管家对话、Agent 会话、项目群聊和任务讨论分别理解不同消息类型，发送幂等保证也不一致。
- 群聊与任务讨论绕过已有 `ConversationComposer`，重新实现输入、快捷键和发送按钮。
- `TeamMessageRow` 同时承担身份、正文、卡片和操作分发，产生统一大卡片、重复署名、双层卡片和操作缺失。
- `AgentSessionPanel` 用组件挂载时的局部状态保存 `memberChat`，且首次发送硬编码 `fresh: true`，既无法稳定恢复成员私聊，又存在已挂载视图切换成员误投旧会话的缺陷。
- `TeamMemberView`、`TeamMemberSummary`、`GroupMember` 与 `BotProfile` 平行演化，`id/memberId`、`name/displayName`、`tagline/responsibility`、`instructions/systemPrompt` 需要人工同步；`tasks.assignee` 仍存显示名，Agent JSON 里混存资料与 `assignedTaskIds` 授权。
- 管家和 Agent 只共用了资料输入控件，面板、保存接口、存储与运行时读取仍是两套。

重构目标是将系统一次性收敛为（不留双轨分叉）：

> **一个项目成员事实模型，一套确定性的成员会话绑定与跨路径幂等契约，一个会话消息视图模型（含实时在途流式插槽），一套聊天渲染与输入组件，一个成员资料面板；业务差异通过内容块、成员能力和运行适配器表达。**

统一 UI 不扩大权限，统一类型不抹平 Manager 与 Worker Agent 的授权差异，统一视图不复制审批、产物、任务或会话事实。

## 1. 范围

### 1.1 必须完成

1. 统一项目成员的摘要、详情、资料草稿、运行偏好（预留 `endpointId`）、生命周期与保存契约。
2. 明确成员身份与实际会话实例的绑定契约（`DirectConversationBinding`），消除切换成员误投与隐式新建会话。
3. 为群聊、管家私聊、Agent 私聊、审批和二次公开建立统一的请求幂等与 `uncertain` 恢复语义。
4. 建立 `ChatMessage + ChatBlock[]` 会话视图模型及 `liveTurnSlot` 实时在途层，承载管家、Agent、群聊和任务讨论。
5. 群聊、管家对话、Agent 会话和任务讨论复用同一输入舱及消息正文组件，支持从群消息带鉴权引用转入私聊继续讨论。
6. 用户、成员、系统和结构化事件按内容类型呈现，不再共用一个全宽边框卡外壳；保持“项目群”作为独立一级主视图导航。
7. 管家、Agent、用户从成员列表和消息署名进入同一个 `MemberProfilePanel`，完整保留原管家配置体验。
8. 保留原计划、审批、报告、复盘、摘要分隔行、运行时权限交互、任务定位、产物引用、回复和交接操作。
9. 统一成员资料、运行偏好、生命周期存储与任务成员 ID 归属，迁移到结构化权威存储并验证迁移前后任务授权集合完全一致。
10. 保持 D5-D/D5-E 的可见性、幂等、撤权、投递（含握手期门禁复核与取消回合游标保护）、会话连续性和费用约束。
11. 增加防止聊天输入、气泡、成员字段再次复制及 `shared` 反向依赖的架构检查。

### 1.2 非目标

- 不重写 Project Loop、计划器、任务图、质检、投递引擎核心状态机或权限系统。
- 不合并 `bot_messages`、`team_messages`、`agent_sessions`、Task、Run 的物理事实表。
- 不把统一层（`ConversationController`、`ChatMessageProjector`）膨胀为新的消息业务引擎。
- 不把 Manager 降格为无授权差异的普通 Agent。
- 不在本规格内实现远程 SSH/ACP 传输（由 D5-F 实施，但成员运行偏好须预留 `endpointId` 字段避免二次改表）。
- 不引入跨设备公共 IM、移动端、语音或新的模型供应商。
- 不用一个全可选字段的 `UniversalMessage` 取代现有类型。

## 2. 设计原则

### 2.1 单一事实来源

相同领域事实只能有一个权威写入方。派生 DTO 必须通过 `Pick`、`Omit`、`extends`、schema 派生或明确投影函数生成，禁止手工重抄字段名。

| 领域事实 | 权威来源 | 可派生视图 |
|---|---|---|
| 成员稳定身份与当前名称 | `team_members` | `MemberSummary`、当前目录显示名、@候选项 |
| 成员个人资料（定位与指令） | `team_member_profiles`（经 `MemberProfileRepository`） | `MemberProfileDetail`、`MemberProfileDraft` |
| 成员默认运行偏好 | `team_member_runtime_prefs`（Manager 与项目 `coordinator` 绑定同源） | `MemberRuntimePreference` |
| 成员邀请与生命周期元数据 | `team_member_lifecycle` | 停用状态、作用域与邀请审计展示 |
| 任务成员归属与显式任务授权 | `tasks.assignee_member_id`、`team_member_task_grants`、`collab_worker_scopes` | `getMemberAuthorizedTaskIds`、`MemberWorkSummary` |
| 成员工作线与私聊会话指针 | `team_contexts`（私聊固定 `context_key='direct'`） | `DirectConversationBinding` |
| 群原生消息与发送时作者快照 | `team_messages` | `ChatMessage`、`QuotedMessageRefView` |
| 管家消息与经营操作 | `bot_messages` 及原 Bot 服务 | `ChatMessage` 及 `linkedBotMessages` |
| 工单定向消息 | `collab_messages` | 经受限投影生成 `ChatMessage` |
| 会话事件、实时流与原生续接 | `agent_sessions`、`agent_session_events`、驱动回执 | `ChatMessage`、`liveTurnSlot`、`MemberWorkSummary` |
| 任务、Run、产物、审批、交接 | 各原权威表 | 消息引用块、`linkedHandoffs`、成员工作摘要 |

### 2.2 统一层与领域层边界（防超级 `ChatManager` 原则）

> **统一层只负责读取、鉴权后投影、展示、组织交互和路由命令；业务事实写入、授权判定、状态转换、投递调度、预算预占和执行结果结算继续由原领域模块负责。**

具体限制：

- `ConversationController` 只管理当前会话目标、草稿、请求 ID、分页/增量游标和在途 UI 状态，不自行执行任务或拼装二级缓存事实表。
- `ChatMessageProjector` 只做可信事实到视图块的纯映射，不重算任务状态、审批结论或权限规则。
- `MemberCapabilities` 只表达服务端按当前上下文算出的可执行 UI 操作布尔值，不复制授权策略本身。
- `MemberProfileRepository` 只读写资料与运行偏好，不管理任务派发或执行租约。

### 2.3 Duck Typing 用于最小消费契约

TypeScript 的结构类型适用于声明组件或纯函数真正读取的字段：

```ts
type MemberRowModel = Pick<
  MemberSummary,
  'memberId' | 'displayName' | 'tagline' | 'status' | 'presence'
>

function canRenderMessage(
  message: Pick<ChatMessage, 'id' | 'author' | 'blocks'>
): boolean {
  return message.blocks.length > 0
}
```

组件不得为了读取名称而接收完整 `Project`、`Group`、`Bot` 或整个 Store。调用方不得伪造无关字段满足组件 props。

### 2.4 可判别联合用于互斥业务内容

消息内容块、会话目标和成员作者必须能通过单一判别字段窄化。`kind` 与载荷的合法性由类型表达，渲染器使用 `assertNever` 穷尽检查；新增分支未处理时必须在编译期暴露。

### 2.5 能力驱动展示

`kind` 表达业务身份，`capabilities` 表达当前查看者可执行操作。UI 不根据名称、Runtime、角色字符串或路由猜测权限。能力由宿主按成员、当前用户、项目设置和授权版本计算；命令端在执行写操作时必须再次独立鉴权。

### 2.6 适配器是过渡手段，终态必须单源

Batch 1～4 允许通过 Repository 适配器兼容读取旧 `bot_profiles` 和 `team_member_profile:*` JSON，以保证小步提交可验证；在 Batch 5 完成 schema 迁移并确认全部读取路径（含 `getMemberAuthorizedTaskIds`、Planner、Bot Runtime、AgentSession）切换完毕后，必须移除双读、双写与渲染层字段补丁。

## 3. 收敛后的总体架构图

```mermaid
flowchart TB
    subgraph Facts[权威事实与现有业务服务]
        Members[(team_members\nteam_member_profiles\nteam_member_runtime_prefs\nteam_member_lifecycle)]
        TaskGrants[(tasks.assignee_member_id\nteam_member_task_grants)]
        Contexts[(team_contexts\nagent_sessions / events)]
        TeamMessages[(team_messages\n含发送时作者快照)]
        BotMessages[(bot_messages)]
        Collab[(collab_messages)]
        Work[(Task / Run / Artifact / Approval / Handoff)]
        Memory[(Project / Team / Member Memory)]
    end

    subgraph Application[应用服务层：鉴权、绑定、读取、投影、幂等命令]
        MemberRepo[MemberRepository & ProfileRepository\n统一目录 / 资料 / Runtime偏好 / 生命周期]
        BindingSvc[DirectConversationBinder\nteam_contexts 'direct' / openMemberContext]
        ConversationReader[ConversationMessageReader\n分页 / 增量 / 可见性 / 单次带回关联快照]
        Projector[ChatMessageProjector\nBot / Team / Session / Task 投影]
        MemberProjector[MemberProjector\nSummary / Detail / Capabilities]
        Commands[幂等命令端口 clientRequestId\nTeamSend / BotSend / AgentSessionSend / BotAct]
        Policy[Visibility / Authorization / CostGate\n版本 / 预算预占 / 握手前复核 / 撤权]
    end

    subgraph Shared[共享契约：不依赖 React、Electron、DB]
        ChatModels[ConversationRef / DirectConversationBinding\nChatMessage + ChatBlock[] / ConversationPageResult]
        MemberModels[ProjectMember / MemberSummary\nMemberProfileDetail / Draft / RuntimePreference]
        Rules[纯函数\n连续署名 / 时间分隔 / 摘要 / 穷尽分发]
    end

    subgraph Renderer[统一 Renderer 组件与控制器]
        Controller[ConversationController\n会话绑定 / 草稿 / clientRequestId / 竞态序号]
        Transcript[Transcript\nMessageRow + BlockRenderer + liveTurnSlot]
        Composer[ConversationComposer\ncontext / toolbar / footer slots]
        MemberPanel[MemberProfilePanel\n身份 / 工作方式 / Runtime完整配置 / 工作 / 专属能力]
        MemberUI[MemberAvatar / MemberRow / MentionPicker]
    end

    subgraph Surfaces[独立产品入口]
        Group[项目群（独立主视图）]
        ManagerChat[管家私聊]
        AgentChat[Agent 私聊]
        TaskChat[任务讨论]
        Inspector[群信息与成员右栏]
    end

    Members --> MemberRepo
    TaskGrants --> Policy
    Contexts --> BindingSvc
    Contexts --> ConversationReader
    TeamMessages --> ConversationReader
    BotMessages --> ConversationReader
    Collab --> ConversationReader
    Work --> ConversationReader
    Memory --> MemberProjector

    MemberRepo --> MemberProjector
    BindingSvc --> Controller
    ConversationReader --> Projector
    Policy --> ConversationReader
    Policy --> MemberRepo
    Policy --> Commands

    Projector --> ChatModels
    MemberProjector --> MemberModels
    ChatModels --> Rules
    MemberModels --> Rules
    Rules --> Controller
    ChatModels --> Transcript
    MemberModels --> MemberPanel
    MemberModels --> MemberUI
    Controller --> Transcript
    Controller --> Composer

    Transcript --> Group
    Transcript --> ManagerChat
    Transcript --> AgentChat
    Transcript --> TaskChat
    Composer --> Group
    Composer --> ManagerChat
    Composer --> AgentChat
    Composer --> TaskChat
    MemberPanel --> Inspector
    MemberUI --> Group
    MemberUI --> Inspector

    Group --> Commands
    ManagerChat --> Commands
    AgentChat --> Commands
    TaskChat --> Commands
    MemberPanel --> Commands
```

图中的 `ChatMessage` 是跨入口统一的只读视图，不是新的消息事实表。所有写操作仍进入各领域命令端口，由宿主鉴权、校验版本、保证 `clientRequestId` 幂等并记录审计。

## 4. 统一会话、会话绑定与消息模型

### 4.1 会话目标与成员私聊实例绑定（修复 UCR-R01）

```ts
type ConversationRef =
  | {
      kind: 'project_group'
      projectId: string
      conversationId: `group:${string}`
    }
  | {
      kind: 'member_direct'
      projectId: string
      conversationId: `direct:${string}:${string}` // direct:<projectId>:<memberId>
      memberId: string
      /** 仅在“会话历史列表”显式回看旧会话时指定；默认私聊不固定旧 sessionId，而走 'direct' 绑定 */
      explicitSessionId?: string | null
    }
  | {
      kind: 'task_discussion'
      projectId: string
      conversationId: `task:${string}:${string}` // task:<projectId>:<taskId>
      taskId: string
    }

interface DirectConversationBinding {
  projectId: string
  conversationId: string
  memberId: string
  backend: 'bot' | 'agent_session'
  contextKey: 'direct'
  sessionId: string | null
  nativeSessionId: string | null
  continuity: 'live' | 'resumed' | 'rebuilt' | 'evidence_only' | 'blocked'
  reason: string | null
}
```

绑定与路由强制规则：

1. **点击成员默认恢复已有私聊**：点击成员头像、群成员列表或「发消息」进入 `member_direct` 时，Agent 统一经宿主 `openMemberContext({ projectId, memberId, contextKey: 'direct' })` 解析或恢复私聊会话；Manager 路由至该项目的 Bot 私聊路径。**严禁在默认私聊发送路径硬编码 `fresh: true`。**
2. **新建会话必须是显式操作**：只有用户在私聊界面主动点击「新建会话」时，宿主才为该成员创建新 `AgentSession` 并原子更新 `team_contexts(project_id, member_id, 'direct').ade_session_id`；历史会话仍保留在会话列表供只读回看或显式切换。
3. **任务 Run 与私人会话隔离**：群聊任务追问或后台任务执行绑定的 `task_run` 会话（`contextKey = 'task:<taskId>'` 或 `'default'`）绝不自动覆盖成员的 `'direct'` 私聊指针。
4. **已挂载视图切换成员防误投**：聊天面板必须订阅路由目标 `ConversationRef` 变化（并以 `conversationId` 作为控制器主键与组件生命周期边界）。从 Agent A 切换到 Agent B 时，A 的迟到 `open`/`summaries`/`send` 响应必须按请求代际号（`generation`）丢弃，绝不把发给 B 的草稿投进 A 的 `sessionId`。
5. **发送前宿主二次核验**：`AGENT_SESSION_SEND` 除接收 `sessionId` 外，对成员私聊同时核对 `(projectId, memberId, sessionId)` 归属与成员 `active` 状态；不匹配时在发往驱动前直接拒绝。
6. **诚实展示恢复连续性**：当底层原生会话无法恢复时，UI 按 `DirectConversationBinding.continuity` 明确提示“已按工作摘要重建上下文（`rebuilt`）”或原因（`blocked`），禁止伪造无缝恢复。

### 4.2 作者与发送时身份快照（修复 UCR-R04）

```ts
interface AuthorSnapshot {
  memberId: string | null
  kind: 'user' | 'manager' | 'agent'
  /** 消息发出那一刻持久化的显示名快照 */
  displayName: string
}

type MessageAuthor =
  | {
      kind: 'user' | 'manager' | 'agent'
      /** 成员记录仍存在时为稳定 ID；历史孤儿记录允许为 null */
      memberId: string | null
      /** 历史消息渲染优先使用发送时快照名 */
      displayName: string
      /** 若成员当前已改名，可选附带现名供 hover/资料页提示 */
      currentDisplayName?: string | null
      /** 成员当前是否可打开资料页（memberId 非空且存在于本项目） */
      canInspectProfile: boolean
    }
  | {
      kind: 'system'
      displayName: '系统'
    }
```

约束：

- **落库快照基础**：`team_messages` 新增 `author_kind` 与 `author_name_snapshot` 列。新消息写入时在同一事务持久化发送刻的成员类型与显示名；成员目录与 `@` 选择器始终显示 `team_members.display_name` 当前名称，两者通过稳定 `memberId` 关联。
- **历史兼容策略**：迁移旧消息时，优先从关联 `team_members`、`bot_profiles`（针对 `bot_message` 投影）及审计证据回填快照；确实无法还原的旧记录使用明确兼容标识（如 `已移除成员`），**严禁将无法识别的历史成员发言伪装成 `system` 系统通知**。
- **停用与孤儿保护**：成员停用（`status = 'inactive'`）不删除 `team_members` 行，旧消息可读且资料面板只读展示“已停用”；若历史数据库因外部清理导致 `author_member_id IS NULL`，保留快照署名并将 `canInspectProfile` 置为 `false`，禁用点击打开资料与发起私聊动作。
- **`mode='notice'` 与作者解耦**：`mode='notice'` 只是消息业务模式属性，不得直接映射为 `system` 作者或强加“通知”徽章。

### 4.3 消息信封与单次关联读取信封

```ts
interface QuotedMessageRef {
  sourceKind: 'team_message'
  messageId: string
  projectId: string
}

interface QuotedMessageRefView {
  messageId: string
  /** 查看者与当前会话成员均有权读取时为 true；撤权或越权时为 false 且以下正文字段全空 */
  authorized: boolean
  authorLabel: string | null
  excerpt: string | null
  taskId: string | null
}

interface ChatMessage {
  id: string
  projectId: string
  conversationId: string
  /** 具备单调整数序列的来源（team_messages / agent_session）填真实序号；聚合时间线等无整数序列来源为 null */
  seq: number | null
  /** 跨来源稳定排序键（如零填充 seq 或 timestamp+sourceKey），禁止为满足类型伪造假整数 seq */
  orderKey: string
  revision: number
  author: MessageAuthor
  createdAt: string
  replyToId: string | null
  quotedRef: QuotedMessageRefView | null
  mentionIds: string[]
  taskId: string | null
  runId: string | null
  blocks: ChatBlock[]
  source: {
    kind: 'team_message' | 'bot_message' | 'agent_session' | 'task_event'
    id: string
  }
}

interface ConversationPageResult {
  items: ChatMessage[]
  /** 宿主在单次查询内完成鉴权并随页附带的关联原记录字典，避免前端双 Store 拼装或 N+1 IPC */
  linkedBotMessages: Record<string, BotMessage>
  linkedHandoffs: Record<string, TaskHandoffRecordView>
  nextCursor?: string
  latestChangeSeq?: number
  hasMore: boolean
}
```

### 4.4 内容块与原始来源映射（修复 UCR-R05 及缺失块）

首版稳定判别联合：

```ts
type ChatBlock =
  | { kind: 'text'; text: string; format: 'plain' | 'markdown' }
  | { kind: 'thought'; text: string; collapsedByDefault: true }
  | { kind: 'plan'; sourceMessageId: string }
  | { kind: 'approval'; sourceMessageId: string }
  | {
      kind: 'runtime_permission'
      sessionId: string
      requestId: string
      title: string
      summary: string | null
      state: 'pending' | 'answered' | 'expired' | 'cancelled'
      decision?: string | null
    }
  | { kind: 'progress'; sourceMessageId: string }
  | { kind: 'report'; sourceMessageId: string }
  | { kind: 'retrospective'; sourceMessageId: string }
  | { kind: 'summary'; sourceMessageId: string }
  | { kind: 'artifact_refs'; refs: WorkerMessageArtifactRef[] }
  | { kind: 'handoff'; handoffId: string }
  | {
      kind: 'tool_activity'
      sourceKind: 'bot_message' | 'agent_session'
      sourceId: string
      toolId: string
      label: string
      status: string | null
      detail?: string | null
    }
  | {
      kind: 'timeline_event'
      eventKind: 'change' | 'quality'
      sourceKey: string
      summary: string
    }
  | { kind: 'quoted_message'; quote: QuotedMessageRefView }
  | { kind: 'status'; text: string }
```

权威来源到 `ChatBlock` 的标准映射：

| 原始记录 | 映射出的 `ChatBlock` | 关键交互与边界 |
|---|---|---|
| `BotMessage.kind = 'text'` | `text` | 普通管家/用户文本 |
| `BotMessage.kind = 'plan'` | `plan` | 复用 `PlanMessageCard` 与 `pendingPlanPreviewToken` |
| `BotMessage.kind = 'needs_you'` | `approval` | 承载发布/付费审批及 `resume/rerun_task/cancel_task` 等经营决策动作，走 `bot.act` |
| `BotMessage.kind = 'progress'` | `progress` | 单层进度卡，保留任务点击定位 |
| `BotMessage.kind = 'report'` | `report` | 文档流 + 报告标签 + 原动作与 `generatedBy` |
| `BotMessage.kind = 'retro'` | `retrospective` | 文档流 + 复盘标签 + 批准/带备注驳回 |
| `BotMessage.kind = 'summary'` | `summary` | 细分隔摘要行（`SummaryRow`），保留展开全文与未生成原因说明 |
| `AgentSessionEvent.type = 'permission'` / `'permission-answer'` | `runtime_permission` | **仅回答具体 `sessionId + requestId` 的运行时工具/文件权限请求**，严禁与管家经营 `approval` 混用通道 |
| `AgentSessionEvent.type = 'thought'` | `thought` | 默认折叠的推理摘要，不含系统私密指令或凭证 |
| `AgentSessionEvent.type = 'tool'` | `tool_activity` | 宿主脱敏标签与状态，不暴露敏感原始凭证参数 |
| `TaskTimelineItemView.kind = 'change' \| 'quality'` | `timeline_event` | 保留任务讨论区的正式变更与质检筛选语义 |
| 携带 `quotedMessageRef` 的消息 | `quoted_message` + `text` | 宿主实时判权；撤权后显示脱敏占位 |

扩展与安全规则：

1. 新内容有独立必填载荷和操作语义时，新增一个判别分支；不造全可选胖接口。
2. 私有系统提示词、未脱敏工具参数、终端环境变量、密钥和原生连接凭证不得进入公共块。
3. 无法识别的持久化块映射为不可操作的 `status` 块并记录脱敏诊断，**绝不默认渲染为可批准卡片**。

### 4.5 内容块、原始事实与实时流式层（`liveTurnSlot`）

1. **原卡单次挂载与可信动作回写**：
   - `plan/approval/progress/report/retrospective/summary` 从同一页响应的 `linkedBotMessages[sourceMessageId]` 读取原 `BotMessage`；`handoff` 从 `linkedHandoffs[handoffId]` 读取。
   - 原记录不存在或当前查看者无权时，降级为不可操作提示，不伪造完整 `BotMessage`。
   - 经营卡片操作继续调用 `bot.act`，运行时权限继续调用 `agentSession.answerPermission(sessionId, requestId, ...)`，回合停止继续调用 `agentSession.cancelTurn(sessionId)`；不从块 JSON 直接提交“已批准”。
   - `generatedBy`、action ID、`actedAt` 状态、驳回备注和 `pendingPlanPreviewToken` 完整保留。
2. **持久化 `Transcript` 与实时流式 `liveTurnSlot` 分层**：
   - 管家在途回合的 `LiveTurnBlock`（阶段、已用秒数计时、实时思考与工具列表）以及 Agent Session 未落库的流式增量（`replayWithLive` 中 `seq < 0` 的 300ms/2KB 缓冲片段、活动回合轨、停止按钮和当前阻塞中的 `runtime_permission`）统一挂载在 `Transcript` 底部的 `liveTurnSlot`。
   - 高频流式片段不经过跨进程 `ConversationMessageReader` 轮询重拉；回合落库或收到 `TEAM_CHANGED` / 事件完成后自然收敛进 `ChatMessage[]`，并按 `replayWithLive` 去重防闪烁。

### 4.6 统一呈现规则

```ts
type BlockPresentation =
  | 'user_bubble'
  | 'document_flow'
  | 'compact_status'
  | 'structured_card'
  | 'artifact_row'
  | 'tool_disclosure'
  | 'summary_divider'
```

呈现由 `author.kind + block.kind` 决定，集中在单一纯函数模块 `src/shared/chat/presentation.ts`：

| 内容 | 呈现 | 约束 |
|---|---|---|
| 用户普通文本（`author.kind === 'user'`） | 右侧用户气泡（`UserMessageBubble`） | 项目群内可带小字发送者，外层不套全宽边框卡 |
| 管家/Agent 普通文本 | 无边框文档流（`BotTextBody`） | 轻量身份行，连续消息省略重复署名 |
| 系统进度/状态/时间线事件 | 紧凑状态行（`SystemNoticeLine`） | 无大头像、无常驻回复栏、无冗余大卡边框 |
| 摘要分隔（`summary`） | 细分隔折叠行 | 保持原 `SummaryRow` 视觉与归属 |
| 计划、经营审批、运行时权限、交接 | 单张结构化卡 | 外层不再套通用群消息边框卡（消除双层卡） |
| 报告、复盘 | 文档流 + 类型标签 + 原操作区 | 保留批准、带备注驳回与 `generatedBy` |
| 产物引用 / 跨会话引用 | 紧凑引用行 | 读取时均经宿主重新判权 |
| 思考（`thought`）与工具活动 | 默认折叠组或细状态行 | 不公开私有参数与凭证 |

`blockMeta` 统一声明：是否打断连续署名、是否显示作者头、是否进入用户气泡、是否允许回复/转私聊、如何生成列表安全摘要。禁止在多个文件分别手写 `kind` 判断清单。

## 5. 消息投影、路由矩阵、幂等与跨会话衔接

### 5.1 投影模块划分

```text
src/shared/chat/
  contracts.ts
  presentation.ts
  grouping.ts
  preview.ts

src/utility/chat/
  chat-message-projector.ts
  conversation-message-reader.ts
```

职责：

- `ConversationMessageReader` 按 `ConversationRef`、分页/增量游标和当前查看者权限读取事实，并在同一次读取内批量解析已鉴权的 `linkedBotMessages` 与 `linkedHandoffs`。
- `ChatMessageProjector` 将四类事实投影为统一 `ChatMessage`。
- `presentation.ts` 与 `grouping.ts` 为纯函数，不访问 DB、Store 或 Electron。
- Renderer 不再手写 `botStoreMessages` 与 `teamBotMessagesById` 的双源合并，也不自行猜测署名优先级。

### 5.2 连续消息分组

```ts
type GroupableMessage = Pick<ChatMessage, 'id' | 'author' | 'createdAt'> & {
  breaksSenderGroup: boolean
}

function continuedSenderIds(
  messages: readonly GroupableMessage[],
  separatorIds: ReadonlySet<string>,
  unreadDividerId: string | null
): Set<string>
```

规则：

- 仅当相邻消息 `author.kind` 相同、非 `system`、`author.memberId` 非空且相同、且中间无日期分隔或未读线时才省略后续署名。
- 系统消息、计划、审批、运行时权限、摘要行、交接和日期分隔固定打断分组。
- 同一天显示 `HH:mm`，跨天插日期分隔，完整时间戳置于可访问属性或 `title`。
- 分组只影响视觉展示，不折叠消息 ID、回复目标、审计记录、消费游标或投递。

### 5.3 群聊与私聊完整路由矩阵（修复 UCR-R06）

保留 D5-E V1.2 的默认管家协作心智，同时明确与定向 `team_deliveries` 的边界：

| 用户/系统操作 | 应有宿主路由行为 | 模型调用与投递记录 |
|---|---|---|
| 群内普通发言（未显式选任何 `@` 成员） | **默认由管家处理一次**（走 Manager/Bot 路径并投影回复到群） | 管家 1 次；不创建 Agent `team_deliveries` |
| 群内显式 `@管家`（未选其他 Agent） | 管家路径处理一次 | 管家 1 次；不重复触发默认路由 |
| 群内显式 `@Agent` 且开启 `requestReply` | 仅为被选中的 Agent 创建定向 `team_deliveries` | 指定 Agent 按序投递；**不触发管家默认回复** |
| **群内同时显式 `@管家 + @Agent`（`requestReply=true`）** | **管家走一次 Manager 路径 + 每个被选 Agent 各自创建一条 `team_deliveries`** | 管家 1 次 + 各 Agent 独立投递；互不阻塞、不报 `RECIPIENT_NOT_AGENT` |
| 群内显式 `@成员` 但显式关闭 `requestReply` | 仅记录提及关系落库展示 | 0 次模型调用，0 条待执行 delivery |
| 正文手打 `@名字`、代码块 `@`、邮箱地址 | 仅作为普通文本保存 | **0 次模型调用，不激活任何成员** |
| Agent 在群内发表回复或普通消息 | 落库展示并推增量提示 | 默认不自动唤醒管家或其他 Agent（防死循环） |
| 任务讨论区评论勾选“同步到项目群” | 经 `resolveEffectiveMessageVisibility` 判权后公开投影 | 仅同步消息，不额外启动模型 |
| Agent 私聊（`member_direct`） | 只进入该成员 `contextKey='direct'` 绑定的 `AgentSession` | 仅目标 Agent 1 次；默认不进项目群 |
| 管家私聊（`member_direct` → Manager） | 走原 Bot 管理会话路径 | 仅管家 1 次 |
| 打开成员资料、切换筛选、翻页、已读渲染 | 纯只读查询 | **0 次模型调用，不推进模型消费游标** |

**多成员投递的分项回执展示**：
当一条群消息同时请求多名成员回复时，UI 与回执视图必须按成员独立展示状态（如：`✓ 市场分析师 已回复`、`● 内容策划师 处理中`、`! 数据分析师 预算未授权/Runtime 未就绪`），禁止用单一的整体 `failed` 或 `processing` 覆盖其他成员的真实进度；同时继续遵守 `stored`（仅落库）与 `processed`（已有效消费并推进游标；`cancelled/error` 回合不推进游标）的严格区分。

### 5.4 统一发送状态与跨路径幂等契约（修复 UCR-R02）

```ts
type SendState =
  | 'draft'
  | 'sending'
  | 'accepted'
  | 'failed'
  | 'uncertain'
  | 'completed'
```

所有从 `ConversationComposer` 或卡片动作发起的写请求必须携带稳定的 `clientRequestId`：

| 命令路径 | 幂等锚点与安全重试契约 |
|---|---|
| `TEAM_SEND` | 沿用 `(project_id, client_request_id)` 持久化去重；同 ID 同归一化载荷幂等返回原回执，同 ID 异载荷返回 `REQUEST_CONFLICT` |
| `BOT_SEND` | 请求新增必填 `clientRequestId` 并持久化在 `bot_messages` 用户消息元数据/请求表：派发前失败允许原 ID 安全重试；已完成直接返回该轮已生成消息而不重调模型；已越过模型派发边界但进程中断/回执未明时返回 `uncertain`，禁止自动重发 |
| `AGENT_SESSION_SEND` | 请求新增必填 `clientRequestId` 并绑定 `(sessionId, turnId, clientRequestId)` 写入用户事件：未进入驱动 `prompt()` 前失败（含 `beforePrompt` 门禁拒绝）可安全重试；已完成回合直接返回原结果；驱动调用已发出但连接中断/结果未知时标记 `uncertain`，先核对再决定后续动作 |
| 经营审批 `BOT_ACT` | 沿用 `(messageId, actionId)` 与 `actedAt` / 版本号单次执行幂等 |
| 二次公开 `TEAM_PUBLISH` | 沿用 `(project_id, client_request_id, operation_kind='publish')` 持久化幂等 |

前端重试规则：

- 发送失败在 `before_send` 阶段时保留原草稿与原 `clientRequestId`，点击「重试」沿用同一 ID。
- **用户一旦编辑了失败草稿的正文或目标参数，控制器立即轮换生成新的 `clientRequestId`**，避免触发 `REQUEST_CONFLICT`。
- 状态为 `uncertain` 时，界面明确提示“请求已发出但回执未确认，请先刷新或核对会话结果”，禁用一键盲目重发。

### 5.5 从群聊转入私聊继续讨论（补齐产品闭环 5.1）

提供两个语义明确区分的入口：

1. **动作一：「发消息」（成员头像卡片 / 群成员列表 / 资料面板）**
   - 直接进入并恢复该成员的 `contextKey = 'direct'` 私聊，不附带特定群消息引用。
2. **动作二：「转到私聊继续讨论」（群消息操作菜单）**
   - 用户在具体群消息上点击后，切换到目标成员（默认该消息作者；若作者是用户自己则可指定成员或管家）的 `'direct'` 私聊，并在 `ConversationComposer` 的 `contextSlot` 挂载引用预览条（可手动点 `×` 取消）。
   - 发送时只提交结构化引用指针 `quotedMessageRef: { sourceKind: 'team_message', projectId, messageId }`，**严禁前端把整段群聊历史或未经校验的正文文本偷偷拼接进私人 Session**。
   - **宿主双向鉴权**：发送前与私聊历史读取时，宿主均核验目标成员与当前查看者对该 `messageId`（及其关联任务、受限产物 Share）的实时可见权；无权或后续被撤权时，注入模型的上下文与 UI 统一降级为无正文占位，杜绝跨会话越权泄密。

## 6. 统一项目成员模型

### 6.1 类型分层

```ts
type ProjectMemberKind = 'user' | 'manager' | 'agent'
type ProjectMemberStatus = 'active' | 'inactive'
type ProjectMemberPresence = 'online' | 'busy' | 'blocked' | 'offline'

interface ProjectMember {
  memberId: string
  projectId: string
  kind: ProjectMemberKind
  displayName: string
  role: string
  status: ProjectMemberStatus
  presence: ProjectMemberPresence
  shortId: string
}

interface MemberSummary extends ProjectMember {
  tagline: string
  mentionLabel: string
  capabilities: MemberCapabilities
}

interface MemberProfile {
  displayName: string
  tagline: string
  instructions: string
}

interface MemberRuntimePreference {
  runtimeId: RuntimeProviderId | null
  modelOverride: string | null
  effort: string | null
  /** 前向对齐 D5-F：绑定已验证的本机或远程 SSH/ACP 连接端点；未绑定远程端点时为 null */
  endpointId: string | null
}

interface MemberProfileDetail extends MemberSummary {
  instructions: string
  runtimePreference: MemberRuntimePreference | null
  /** 运行偏好实际生效来源说明（成员自定义 / 项目角色默认 / 全局默认） */
  effectiveRuntimeSource: 'member' | 'project_role' | 'global_default' | 'none'
  work: MemberWorkSummary | null
  profileRevision: number
}

type MemberProfileDraft = Pick<
  MemberProfile,
  'displayName' | 'tagline' | 'instructions'
>
```

`MemberSummary` 不包含 `instructions`。公共成员目录、`@` 选择器和 MCP 成员列表只返回摘要；桌面资料页通过受控详情接口读取 `MemberProfileDetail`。

### 6.2 字段语义

| 字段 | 统一语义 | 备注 |
|---|---|---|
| `memberId` | 项目内稳定成员主键 | 消除 `id/memberId` 双主键名 |
| `shortId` | 稳定短标识（用于重名区分） | 如 `#a1b2`，改名后不变 |
| `kind` | 主体类型 | `'user' \| 'manager' \| 'agent'` |
| `role` | 职责或执行角色 | 不等同于授权，不与 `kind` 混用 |
| `displayName` | 当前显示名 | 权威保存在 `team_members.display_name` |
| `tagline` | 一句话定位/职责 | 统一替代 `tagline / responsibility` |
| `instructions` | 工作方式说明 / 身份提示词 | 统一替代 `instructions / systemPrompt`；不授予权限，不进公共目录 |
| `runtimePreference` | 成员默认运行与端点偏好 | 含 `runtimeId / modelOverride / effort / endpointId` |
| `capabilities` | 当前查看者对该成员可执行的操作 | 服务端计算，不作为授权事实本身 |
| `profileRevision` | 资料并发编辑乐观锁版本 | 拒绝旧面板草稿覆盖新版本 |

### 6.3 能力模型

```ts
interface MemberCapabilities {
  canViewProfile: boolean
  canEditProfile: boolean
  canEditInstructions: boolean
  canChangeRuntime: boolean
  canStartDirectChat: boolean
  canAssignTasks: boolean
  canDeactivate: boolean
  canManageAgents: boolean
  canApprovePlans: boolean
}
```

规则：

- Manager 具有经营规划与协调身份标识，但不因此绕过工具门禁或预算上限。
- 启用中的 Agent 可按项目策略开放 `canAssignTasks / canDeactivate`；默认 `user` 与 `manager` 受保护，`canDeactivate = false`。
- 已停用成员（`status = 'inactive'`）的 `canEditProfile / canChangeRuntime / canStartDirectChat / canAssignTasks` 均为 `false`，仅保留历史与工作足迹查看。
- `discussOnly / tools` 只有在宿主门禁真实消费后才展示为生效限制；否则仅作为邀请审计元数据显示。

### 6.4 共享与差异（对齐原管家右栏完整能力）

`MemberProfilePanel` 统一采用以下五段式结构：

```text
MemberProfilePanel
├── 1. 成员身份（共用）：头像、名称编辑、职责标签、#shortId、在线/忙碌/阻塞/离线状态
├── 2. 工作方式（Manager / Agent 共用）：一句话定位、工作方式说明（System Prompt）、角色模板选择、字数与冲突提示
├── 3. Runtime 配置（Manager / Agent 共用控件，按身份适配存储）：
│   ├── Runtime 列表（保留原管家样式：已安装 / 未安装 / 未验证状态徽标）
│   ├── 模型搜索与自定义模型名输入
│   ├── 推理强度（Reasoning Effort）选择
│   ├── 远程/本机连接端点槽位（D5-F endpointId 预留）
│   └── 配置来源提示与「恢复默认配置」动作
├── 4. 成员工作（共用）：当前负责任务、最近交付产物、私聊/工作线会话连续性状态（live/resumed/rebuilt）
└── 5. 身份专属能力：
    ├── Manager：管家自动化策略入口与项目设置深链接
    └── Agent：任务指派、工作移交（Handoff）与停用确认
```

## 7. 成员存储、授权无损迁移与 Runtime 优先级

### 7.1 目标表结构与完整数据迁移矩阵（修复 UCR-R03）

不再保留 `app_settings` 中混杂资料与授权的 `team_member_profile:*` 半截 JSON。使用下一可用 schema 迁移版本建立清晰分离的结构化存储：

1. **`team_members`（既有表增强）**：持有稳定身份 `id`、`project_id`、`kind`、`display_name`、`role`、`status`、`short_id`。
2. **`team_member_profiles`（新表，纯资料）**：`member_id PK/FK`、`project_id`、`tagline`、`instructions`、`revision`、`updated_at`。
3. **`team_member_runtime_prefs`（新表，运行偏好）**：`member_id PK/FK`、`project_id`、`runtime_id`、`model_override`、`effort`、`endpoint_id`（默认 `NULL`，供 D5-F 直接接入）、`revision`、`updated_at`。
   - **管家单源化规则**：Manager 的 Runtime 偏好与项目级 `coordinator` 绑定（`project_runtime_bindings`）保持单一权威映射（读写统一收敛到同一服务事务），消除“管家成员偏好”与“项目主 Agent 绑定”两处配置打架。
4. **`team_member_lifecycle`（新表，生命周期与邀请元数据）**：`member_id PK/FK`、`project_id`、`scope`、`mode`、`discuss_only`、`tools_json`、`estimated_cost_usd`、`created_by`、`request_id`、`deactivation_json`、`updated_at`。
5. **任务归属与任务授权关系 ID 化（解开改名死结与授权耦合）**：
   - `tasks` 新增 `assignee_member_id TEXT REFERENCES team_members(id) ON DELETE SET NULL`；新指派一律同时写入 `assignee_member_id`（稳定权威）与兼容显示文本。
   - 新增 `team_member_task_grants (project_id, member_id, task_id, granted_by, created_at, PRIMARY KEY (project_id, member_id, task_id))`，承接原 `StoredMemberProfile.assignedTaskIds` 中每一条显式任务授权记录。

**原字段到新存储的完整迁移矩阵**：

| 原数据位置与字段 | 目标权威位置 | 冲突与边界处理规则 |
|---|---|---|
| `bot_profiles.name` / `team_members.display_name` | `team_members.display_name` | 老项目先幂等补齐默认 `user` 与 `manager` 成员行；若 `bot_profiles.name` 非空且不等于默认名，优先以其回填 Manager 的 `display_name` |
| `bot_profiles.tagline` / Agent JSON `responsibility` | `team_member_profiles.tagline` | 超长或含控制字符的历史脏数据在迁移时安全截断/清洗并记录日志，不中断启动 |
| `bot_profiles.instructions` / Agent JSON `systemPrompt` | `team_member_profiles.instructions` | 完整保留原始多行文本；JSON 损坏时降级为空串并记审计，绝不因此扩大任何权限 |
| Agent JSON `runtimeId`（及模型/强度） | `team_member_runtime_prefs` | 非法或未知 `runtimeId` 置 `NULL` 退回下级默认，不报错崩库 |
| Agent JSON `assignedTaskIds[]` | `team_member_task_grants` + 可唯一匹配时回填 `tasks.assignee_member_id` | **核心授权不变量：对任意成员 `m`（含已停用、重名、在途运行成员），迁移前 `getMemberAuthorizedTaskIds(m)` 集合必须与迁移后 100% 相等** |
| `tasks.assignee`（历史按姓名指派） | 唯一匹配同项目 Agent 时回填 `tasks.assignee_member_id` | 存在重名歧义的历史任务保持 `assignee_member_id = NULL` 并在面板提示人工确认，绝不猜测错绑导致越权 |
| Agent JSON `shortId / scope / mode / discussOnly / tools / deactivation` | `team_member_lifecycle` | 已停用成员的 `deactivation` 策略、原因与移交目标完整保留 |
| `team_messages` 历史作者 | `team_messages.author_kind` + `author_name_snapshot` | 从 `team_members` / `bot_profiles` / `source_kind` 回填发送时快照 |

以下记录明确排除在成员资料之外，保持原表权威：`ManagerPolicy`、费用授权与预算预占、`WorkerScope` 与资源租约、浏览器授权、`agent_sessions` 已固化快照、项目共享记忆、任务移交历史 `task_handoffs`。

### 7.2 统一资料与偏好保存入口

```ts
interface SaveMemberProfileInput {
  projectId: string
  memberId: string
  displayName: string
  tagline: string
  instructions: string
  expectedRevision: number
  clientRequestId?: string
}

interface SaveMemberRuntimePreferenceInput {
  projectId: string
  memberId: string
  runtimeId: RuntimeProviderId | null
  modelOverride: string | null
  effort: string | null
  endpointId?: string | null
  expectedRevision?: number
}

interface MemberProfileRepository {
  getDetail(projectId: string, memberId: string): MemberProfileDetail | null
  saveProfile(input: SaveMemberProfileInput): MemberProfileDetail
  saveRuntimePreference(input: SaveMemberRuntimePreferenceInput): MemberProfileDetail
}
```

保存约束：

1. 核对项目、成员归属、当前操作者能力以及成员 `active` 状态（停用成员拒绝编辑）。
2. Manager 与 Agent 共用完全相同的长度、trim、码点计数与控制字符校验规则，返回结构化字段错误码。
3. 通过 `expectedRevision` 乐观锁拒绝过期面板覆盖。
4. 在同一事务内更新 `team_members.display_name`（由于任务归属已 ID 化，接过任务的 Agent 也可安全改名；仅当该项目仍存在同名未消歧的遗留姓名指派任务时才提示先消歧）、`team_member_profiles`、审计记录与成员目录变更提示。
5. 返回最新 `MemberProfileDetail`，统一刷新成员目录缓存。

### 7.3 统一身份读取与 5 级 Runtime 优先级（修复 UCR-R07）

新增统一身份读取接口：

```ts
getMemberPromptIdentity(store, projectId, memberId): {
  memberId: string
  kind: ProjectMemberKind
  displayName: string
  tagline: string
  instructions: string
}
```

- **Manager 执行路径**：群内默认发言、显式 `@管家` 以及管家私聊统一进入 Manager/Bot 运行路径，通过 `getMemberPromptIdentity` 读取与右栏同一份管家资料，同时保持管家专属工具集、`ManagerPolicy` 与计划预览/审批机制。
- **Agent 执行路径**：私聊、群定向投递与任务执行将 `getMemberPromptIdentity` 作为非授权性成员身份说明注入，不授予管家工具。

**全局统一的 5 级 Runtime 解析优先级**（群聊投递、私聊新建/恢复、正式任务执行共用同一解析函数）：

| 优先级 | 来源 | 规则说明 |
|---|---|---|
| **1（最高）** | 已创建的 `AgentRun` / `AgentSession` 执行快照 | 正在运行的任务或已绑定的活动会话保持创建时的快照，中途改偏好不打断在途执行 |
| **2** | 本次任务契约显式指定且经宿主授权的 Runtime | 任务级显式指定优先于成员日常偏好 |
| **3** | 当前项目成员的 `MemberRuntimePreference` | 含 `runtimeId / modelOverride / effort / endpointId`（Manager 对应项目 `coordinator` 绑定） |
| **4** | 项目角色默认绑定（`project_runtime_bindings`） | 成员未单独指定运行偏好时，按成员 `role` 取项目级角色默认引擎 |
| **5（最低）** | 全局默认配置 | 项目未配置角色绑定时的全局兜底 |

硬性安全约束：

- 上述任何一级选出的 Runtime 都必须通过宿主的能力护照、费用授权（`allowedRuntimeIds`、预算预占/订阅额度）及进程可用性门禁。
- 修改成员 Runtime 偏好只影响**后续新建会话与新派发任务**。
- **严禁静默降级切流**：当目标 Runtime 暂时离线、未安装或未授权时，必须明确阻塞/延后并提示原因，**绝不允许静默切换到其他模型或付费引擎**。
- **严禁跨引擎伪造续接**：切换 `runtimeId` 或 `endpointId` 后，原 `nativeSessionId` 不得跨引擎混用，续接状态必须诚实走 `rebuilt` 或新建。

## 8. 统一 UI 组件架构

### 8.1 组件树

```text
ConversationPage
├── ConversationHeader
├── ConversationFilterBar（任务讨论 / 群筛选按需挂载）
├── Transcript
│   ├── LoadMore / HistoryAnchor
│   ├── TimeDivider / UnreadDivider
│   ├── MessageRow
│   │   ├── MessageAuthorRow
│   │   │   └── MemberAvatar
│   │   ├── MessageBlockRenderer
│   │   │   ├── UserMessageBubble
│   │   │   ├── BotTextBody / ChatMarkdown
│   │   │   ├── ThoughtDisclosure
│   │   │   ├── SystemNoticeLine / SummaryDividerRow
│   │   │   ├── PlanMessageCard
│   │   │   ├── BusinessApprovalCard / ProgressCard / ReportBlock / RetroBlock
│   │   │   ├── RuntimePermissionCard
│   │   │   ├── ArtifactRefRow / QuotedMessageCard
│   │   │   ├── ToolActivityGroup
│   │   │   └── HandoffCard
│   │   └── MessageActions（回复 / 转到私聊继续讨论 / 看板定位 / 复制 / 原卡片动作）
│   └── liveTurnSlot（管家 LiveTurnBlock / Agent 流式片段与停止控件）
├── ConversationComposer
│   ├── contextSlot：回复预览、群转私聊引用预览、已选 @成员 chips、关联任务上下文
│   ├── textarea：全应用唯一聊天输入快捷键、IME 合成保护、自适应高度与字数上限实现
│   ├── toolbarSlot：@成员选择器、请求回复开关、同步到群开关、素材入口、Runtime 选择器
│   └── footerSlot：单收件人/多收件人分项投递回执、错误重试与 uncertain 核对提示
└── ConversationErrorBoundary

MemberProfilePanel
├── MemberProfileHeader
├── MemberProfileFields（名称 / 一句话定位 / 工作方式说明 + 模板）
├── MemberRuntimeSection（完整保留安装状态、模型搜索/自定义、推理强度、恢复默认）
├── MemberWorkSection（当前任务 / 最近产物 / 会话连续性状态）
├── MemberCapabilitySections（Manager 策略链接 或 Agent 指派/移交/停用）
└── MemberSaveBar（dirty / saving / error / revision 冲突提示）
```

### 8.2 Composer 契约

扩展现有 `ConversationComposer`，保持纯受控 props，不耦合具体业务 Store：

```ts
interface ConversationComposerProps {
  // 保留现有 draft / onDraftChange / onSend / onPause / canSend / sending / isRunning 等字段
  contextSlot?: ReactNode
  toolbarSlot?: ReactNode
  footerSlot?: ReactNode
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void
  maxLength?: number
  variant?: 'default' | 'compact'
}
```

约束：

- 外部 `onKeyDown` 先运行，`event.defaultPrevented` 为真时不再触发发送，供 `@` 提及菜单安全消费上下方向键、`Enter` 与 `Escape`。
- `@` 候选、任务关联、跨会话引用预览和“同步到项目群”由各会话控制器通过 slots 传入，通用 `ConversationComposer` 不直接读取 `useTeamStore`。
- 任务讨论使用 `variant="compact"`，但高度自适应、IME 输入法合成保护、快捷键、发送按钮与焦点管理只有一份代码。
- 超出 `maxLength` 时明确显示字符计数与超限提示，禁止仅静默置灰按钮。

### 8.3 消息组件职责

| 组件 | 只负责 | 不负责 |
|---|---|---|
| `Transcript` | 分页锚点、可见列表、连续分组、滚动位置保持、`liveTurnSlot` 挂载 | 具体业务卡内部状态与 IPC 调用 |
| `MessageRow` | 单条消息身份头显隐、块顺序、消息级悬停菜单（回复/转私聊/复制） | 猜测 Bot/Team 字段优先级 |
| `MessageBlockRenderer` | 对 `ChatBlock` 做 `assertNever` 穷尽分发 | 数据查询与权限判定 |
| `MessageAuthorRow` | 头像、快照署名、身份徽章、`#shortId`、紧凑时间 | 决定消息是否可见或已消费 |
| `UserMessageBubble` | 用户文本气泡唯一视觉实现 | 路由与发送逻辑 |
| `BotTextBody` | 统一 Markdown/表格/列表/行内代码排版 | 计划与审批按钮 |
| `RuntimePermissionCard` | 绑定 `sessionId + requestId` 的运行时权限批准/拒绝 | 管家经营计划或发布/预算审批 |
| `MessageActions` | 渲染原动作按钮、驳回备注输入与消息级快捷动作 | 从块 JSON 自行推导“已批准” |

四个聊天入口全部切入 `Transcript + ConversationComposer` 后，删除旧的平行消息行与自绘输入框分支，不保留两套等价实现。

### 8.4 成员表单组件

`AgentProfileFields` 泛化为 `MemberProfileFields`，保持完全受控：

- 删除隐藏 `displayName` `<input>` 以及父级 `<form>` 的 `new FormData(...)` 二次读取草稿逻辑。
- `BotNameField` 泛化为 `MemberNameField`，支持点击编辑、字数统计与校验反馈。
- 前后端共用同一套字段长度与字符校验纯函数，按 `kind` 渲染对应标签文案。
- 保存状态机统一收敛至 `MemberProfilePanel` 的 `MemberSaveBar`，切换成员时若存在未保存修改须明确提示或按 `memberId` 独立隔离草稿，绝不把 A 的未保存草稿写进 B。

## 9. 状态、独立导航与右侧栏规范

### 9.1 会话控制器与竞态防护

```ts
interface ConversationController {
  target: ConversationRef
  binding: DirectConversationBinding | null
  sendState: SendState
  draft: string
  quotedRef: QuotedMessageRefView | null
  canSend: boolean
  sending: boolean
  setDraft(value: string): void
  setQuotedRef(ref: QuotedMessageRefView | null): void
  send(): Promise<void>
  retry(): Promise<void>
  loadMore(): Promise<void>
}
```

状态键至少包含 `projectId + conversationId`。所有异步读写必须同时核对目标键与递增请求代际号（`generation`），覆盖：

- 从 Agent A 快速切换到 Agent B（含面板已挂载时的切换）。
- A 的会话打开（`openMemberContext`）延迟返回，不得覆盖当前已切到的 B 会话。
- 快速切换项目、群、成员或任务抽屉。
- 发送在途时切换项目或改选任务关联，迟到回执不得清空新目标的草稿或任务选择。
- 加载更多历史时锁定阅读滚动锚点，新消息到达时若用户正在向上翻阅历史则显示“有新消息”浮标而不强拉到底部。

### 9.2 统一成员目录缓存

消除 `ProjectGroupPanel` 与 `useTeamStore` 各自维护成员数组、各自 `setInterval` 全量轮询的做法。建立单一项目成员目录 Store/Service：

- 同一项目内群头部、消息署名、`@` 选择器、右栏群成员列表与资料面板共享同一份 `MemberSummary[]` 快照。
- 结合 `TEAM_CHANGED` / 会话状态事件增量刷新 `presence / status`。
- 资料或 Runtime 保存成功后单点写穿刷新，所有消费处同步生效。

### 9.3 独立项目群导航与右侧栏交互规范（补齐产品闭环 5.2、5.3）

**强制一级导航结构（禁止回退嵌回看板页签）**：

```text
项目空间
└── <项目名称>
    ├── 项目群（独立主视图 mainView = 'project-team'）
    ├── 项目看板（mainView = 'project-board'：任务看板 | 目标与考核 | 工单 | 收件箱 | 项目设置）
    └── Agent 会话（mainView = 'agent-session' / 成员私聊视图）
```

- 点击左侧栏「项目群」进入纯聊天主页面，顶部**严禁重新出现** `工作群 | 任务看板 | 目标与考核 | 工单 | 收件箱 | 项目设置` 的项目管理页签栏。

**右侧栏统一路由与交互矩阵**：

新增统一右栏入口：`openMemberInspector(projectId, memberId, options?: { returnToGroup?: boolean; section?: string })`。

| 用户操作 | 预期右栏与主视图行为 |
|---|---|
| 点击项目群顶部群标题 / 成员数 | 右栏打开「群信息」（群名称、群简介、成员列表、创建 Agent 入口） |
| 点击任意消息的成员头像或署名（管家 / Agent） | 右栏直接打开该成员的 `MemberProfilePanel`（`rightPanelTab` 保持稳定，群信息 Tab 不消失） |
| 在群信息成员列表中点击管家或任意 Agent | 右栏进入同一个 `MemberProfilePanel`，展示对应成员详情 |
| 在成员资料页点击顶部「返回」 | 回到群信息视图并**恢复进入前的列表滚动位置** |
| 在成员资料页点击「发消息」 | 主工作区切换到该成员的 `member_direct` 私聊并恢复 `'direct'` 会话 |
| 点击原右栏「管家配置」快捷入口 | 作为本项目默认 Manager 的深链接，内部直接渲染 `MemberProfilePanel(managerId)`，不再维护第二套重复的管家资料表单 |
| 点击右栏右上角「铺满主工作区 / 还原宽度」 | 完整保留旧管家宽屏双栏/展开配置体验 |
| 项目目录、团队共享记忆设置 | 统一归口到「项目看板 → 项目设置」（资料面板内仅提供一键跳转深链接，不内嵌重复大表单） |
| 全局执行角色默认引擎绑定 | 统一归口到全局「设置」，不在单个成员资料中混放 |

## 10. 权限、可见性与运行时不变量

以下 14 条规则是重构全程不可破坏的硬约束：

1. `resolveEffectiveMessageVisibility` 同时服务发送与二次公开，任何来源不允许公开就拒绝扩大受众。
2. 受限产物引用检查来源任务、引用者、目标受众和当前 Share 授权；撤销 Share 后项目群列表、成员增量接口、MCP `ade_team_read_messages` 与 `buildTeamContext` 均隐藏正文并发出无正文 `remove` 失效事件。
3. 无权引用（含群转私聊 `quotedMessageRef`）不返回标题、路径、摘要、占位数量或可推断信息。
4. `clientRequestId` 在群聊、管家私聊、Agent 私聊与二次公开中统一防重；同 ID 不同载荷返回 `REQUEST_CONFLICT`；结果未明的已派发调用进入 `uncertain`，绝不盲目重发。
5. 回复继承父消息限制，公开已有回复时重新计算可见性，不扩权。
6. 普通消息渲染、打开成员资料、切换筛选、翻页和打开任务详情不得启动模型或推进消费游标。
7. 群内无指定成员默认由管家处理一次；只有显式选择 Agent 并开启 `requestReply` 才创建 Agent `team_deliveries`；纯文本 `@`、代码块、邮箱、回复链和群同步不自动触发模型推理。
8. 原计划确认与经营审批只执行一次；群投影、看板回写和摘要不重复触发业务事件；`RuntimePermissionCard` 只回答对应 `sessionId + requestId` 的运行时权限请求。
9. 定向投递在会话异步握手与排队结束后、真正调用驱动 `session.prompt()` 前必须再次复核项目暂停/归档、成员有效、任务授权、Run 有效与停止未核实门禁（R02 护栏）；未发出时释放费用预占并按门禁规则延后/阻断。
10. 只有正常结束的回合才可发布回复并推进模型消费游标；`stopReason = 'cancelled'` 记为 `cancelled`（保留部分输出于审计/中断记录，不发正式回复、不推游标），`error / timeout / unknown` 记为 `uncertain`（R03 护栏）。
11. 会话续接仍严格区分 `live / resumed / rebuilt / evidence_only / blocked`，统一 UI 与私聊恢复不伪造续接成功。
12. 成员统一资料不共享私人 Session、原生凭证、未授权产物或跨项目记忆。
13. 迁移成员资料前后，任意成员的可访问任务集合与受限工单授权集合保持严格相等。
14. 所有外部动作、按量费用原子预占/订阅扣次、发布与停止未核实恢复继续由原宿主门禁闭环。

## 11. 分批次实施顺序（调整后 Batch 0 ～ Batch 6）

每个批次独立提交、先写失败用例再改实现、独立通过类型检查与定向回归。**将会话绑定与发送幂等前置到 Batch 1，将数据库权威迁移放到所有读取路径切换完成后的 Batch 5。**

```mermaid
flowchart TD
    B0[Batch 0 / R0\n基线核对、误投/重发复现与迁移样本] --> B1[Batch 1\n会话实例绑定、跨路径幂等、作者快照与契约基础\nUCR-01 / UCR-09前置]
    B1 --> B2[Batch 2\n成员身份统一、资料保存服务与 5 级 Runtime 规则\nUCR-02 / UCR-03 / UCR-10]
    B1 --> B3[Batch 3\nChatMessage 单次关联投影、流式分层与权限块\nUCR-04]
    B2 --> B4A[Batch 4A\n统一 MemberProfilePanel 右栏与成员目录单缓存\nUCR-08 / UCR-09收口]
    B3 --> B4B[Batch 4B\n扩展 Composer 与 Transcript、四入口接入与群转私聊\nUCR-05 / UCR-06 / UCR-07]
    B4A --> B5[Batch 5\nv51 权威存储与任务归属 ID 化迁移、旧双读退役\nUCR-11]
    B4B --> B5
    B5 --> B6[Batch 6\n防退化架构检查、全量回归、Electron 视觉与真实 Runtime 验收\nUCR-12 / UCR-13]
```

### Batch 0（R0）· 基线核对与失败复现用例

- 重新 fetch 最新 `feature/v1.5-d5-e`，确认包含已合入的 D5-D 修复、独立审计修复及 R02/R03 护栏，记录实际 `SCHEMA_VERSION`（当前为 v50，提交迁移前复核）。
- 固定当前界面截图、消息卡片动作与成员资料行为基线。
- 编写前置失败/契约测试：已挂载私聊切换成员误投（U01/U02）、同一成员多 Session 恢复 `'direct'`（U03）、发送重试幂等（U04/U05）、Manager `instructions` 往返、群审批操作保留。

### Batch 1 · 会话绑定、发送幂等与共享契约基础（`UCR-01` + `UCR-09` 会话竞态前置）

- 新增 `src/shared/chat/` 与 `src/shared/member-contracts.ts`（定义 `ConversationRef`、`DirectConversationBinding`、`SendState`、`ChatMessage`、`ChatBlock`、`AuthorSnapshot`、`MemberSummary/Detail/RuntimePreference` 及 `assertNever` 工具）。
- 修复私聊会话绑定：接入 `team_contexts` `'direct'` + `openMemberContext`，修复 `AgentSessionPanel` 挂载后切换成员不更新目标及默认 `fresh: true` 的问题。
- 为 `BOT_SEND` 与 `AGENT_SESSION_SEND` 补齐 `clientRequestId` 幂等与 `uncertain` 保护。
- **验收**：U01～U05 全部通过；切换成员零误投，回执丢失重试不重复调用模型。

### Batch 2 · 统一成员资料服务与 5 级 Runtime 规则（`UCR-02`、`UCR-03`、`UCR-10`）

- 建立 `MemberProfileRepository`、统一保存 IPC（`saveProfile` / `saveRuntimePreference`）与 `expectedRevision` 乐观锁。
- 统一 `memberId` 主键名，修复 Manager `instructions`、`tagline`、`mentionLabel` 与 `project_runtime_bindings(coordinator)` 同源映射。
- 落地全局 5 级 Runtime 解析函数，补齐同时 `@管家 + @Agent` 的路由与分项回执测试（U11、U12、U14、U15）。
- **验收**：同一 Manager 从群成员、管家配置入口和消息署名读到同一份资料与 Runtime；修改偏好不影响在途 Run。

### Batch 3 · 消息只读投影、单次关联快照与交互块（`UCR-04`）

- 实现 `ConversationMessageReader`（单次返回 `ConversationPageResult`，随页附带已鉴权 `linkedBotMessages` 与 `linkedHandoffs`）和 `ChatMessageProjector`。
- 完整覆盖 `plan / approval / runtime_permission / progress / report / retrospective / summary / thought / tool_activity / timeline_event / artifact_refs / handoff / quoted_message / status`。
- 实现宿主鉴权的 `quotedMessageRef` 解析与连续署名/时间分隔纯函数。
- **验收**：四类来源生成统一 `ChatMessage` 且无字段或动作丢失；无权引用与撤权引用零正文泄露（U06、U07、U19、U20）。

### Batch 4 · 统一聊天组件、独立群导航与成员右栏（`UCR-05`、`UCR-06`、`UCR-07`、`UCR-08`、`UCR-09` 收口）

- 扩展 `ConversationComposer` slots；抽取 `UserMessageBubble`、`MessageAuthorRow`、`MessageBlockRenderer`、`SystemNoticeLine`、`SummaryDividerRow`、`RuntimePermissionCard`。
- 群聊、管家私聊、Agent 私聊、任务讨论依次切入 `Transcript`（含 `liveTurnSlot`），移除群消息全宽边框外壳、双署名、双层卡和普通回复误标“通知”。
- 实现群消息菜单「转到私聊继续讨论」与多成员分项投递状态展示。
- 建立 `MemberProfilePanel`（完整保留原管家 Runtime 列表安装态、模型搜索、推理强度、模板与宽屏体验），统一成员目录单缓存，所有成员点击入口收敛到 `openMemberInspector`，保持「项目群」独立主视图导航与群信息返回滚动位置（U13、U16、U17）。

### Batch 5 · 权威存储迁移、任务归属 ID 化与旧代码清理（`UCR-11`）

- **前置条件**：Batch 1～4 全部完成，且所有资料、Runtime 与任务授权读取路径（含 `getMemberAuthorizedTaskIds`、Planner、Bot、AgentSession）均已切换到统一服务接口。
- 新增下一可用 schema 迁移：创建 `team_member_profiles`、`team_member_runtime_prefs`（含 `endpoint_id`）、`team_member_lifecycle`、`team_member_task_grants`，为 `tasks` 增加 `assignee_member_id`，为 `team_messages` 增加 `author_kind / author_name_snapshot`。
- 按 §7.1 迁移矩阵幂等迁移 `bot_profiles`、Agent `team_member_profile:*` JSON、历史任务归属与历史作者快照。
- 验证迁移前后可访问任务集合 100% 一致后，移除临时双读、双写与旧表单胶水代码；旧 IPC 若需保留仅作为薄委托。
- **验收**：U08、U09、U10、U18 通过；从旧版真实 SQLite 连续启动升级两次无数据丢失、无权限漂移、无模型调用。

### Batch 6 · 架构防退化门禁、Electron 视觉与真实 Runtime 联合验收（`UCR-12`、`UCR-13`）

- 落地 §13 零新依赖架构防退化测试。
- 执行全量测试、类型检查与生产构建。
- 在真实 Electron 桌面端完成 1440 / 1100 / 800 宽度截图点验（覆盖群聊、私聊、群转私聊、成员右栏、计划/审批/复盘/运行时权限卡、任务讨论）。
- 按 §15 三级准入门槛完成合并与真实 Runtime 联合验收，同步更新 `docs/TK_MONEY_V1.5_D5_EVIDENCE.md`。

## 12. 建议文件归属

| 路径 | 责任 |
|---|---|
| `src/shared/chat/contracts.ts` | `ConversationRef / DirectConversationBinding / SendState / ChatMessage / ChatBlock / MessageAuthor / ConversationPageResult` |
| `src/shared/chat/presentation.ts` | 块呈现元信息表与 `assertNever` 穷尽分发辅助 |
| `src/shared/chat/grouping.ts` | 连续署名、时间分隔和折叠纯函数 |
| `src/shared/member-contracts.ts` | `ProjectMember / MemberSummary / MemberProfileDetail / MemberRuntimePreference / MemberCapabilities` |
| `src/utility/chat/` | `ConversationMessageReader`（含关联快照批量鉴权装载）与 `ChatMessageProjector` |
| `src/utility/members/` | 成员目录、`MemberProfileRepository`、5 级 Runtime 解析器、任务授权关系与能力计算 |
| `src/renderer/src/components/chat/` | 唯一 `Transcript`（含 `liveTurnSlot`）、`ConversationComposer`、正文、用户气泡、运行时权限卡与结构化卡片壳 |
| `src/renderer/src/components/member/` | 唯一成员头像、列表行、`MemberProfilePanel`、`MemberProfileFields` 和 `MemberRuntimeSection` |
| `src/renderer/src/components/board/ProjectTeamChatPanel.tsx` | 独立项目群主视图头部、筛选与群专属 slots 装配，不再自绘聊天基础件 |
| `src/renderer/src/components/board/ProjectGroupInfo.tsx` | 群名称/简介、成员列表和创建 Agent 入口 |
| `src/renderer/src/components/right-panel/RightPanel.tsx` | 稳定的群信息与 `MemberProfilePanel` 导航、返回栈与滚动恢复 |
| `src/shared/ipc.ts`、`src/preload/index.ts`、`src/main/index.ts`、`src/utility/index.ts` | 统一成员资料/偏好、私聊绑定、带 `clientRequestId` 发送与会话读取的类型化 IPC 链路 |

依赖方向铁律：`shared → utility → renderer`，`src/shared` 不依赖 React/Electron/DB，Renderer 绝不反向导入 `utility/db`。

## 13. 防退化架构检查

复用现有 Vitest/Node 测试体系，零新增第三方依赖：

1. **唯一聊天输入舱检查**：除 `ConversationComposer` 以及显式登记在白名单内的非聊天表单多行输入（`MemberProfileFields` 指令框、`ProjectGroupInfo` 群简介框、`MessageActions` 驳回备注框、设置页说明框）外，`components/chat`、`components/board`、`components/agent-session`、`components/task-card` 不得新增原生聊天 `<textarea>`。
2. **唯一用户气泡检查**：除共享 `UserMessageBubble` 外，不得在其他组件重复硬编码 `bg-user-bubble` 用户气泡样式串。
3. **唯一成员资料草稿检查**：除 `member-contracts.ts` 与 `MemberProfileFields` 外，不得再定义平行同义的 `name/tagline/instructions` 或 `displayName/responsibility/systemPrompt` 草稿类型。
4. **`shared` 纯净度检查**：`src/shared` 下所有文件禁止导入 `react`、`electron`、`@renderer` 或 `src/utility`。
5. **块穷尽检查**：`MessageBlockRenderer` 与 `presentation.ts` 对 `ChatBlock` 使用编译期 `assertNever` 穷尽分支。
6. **DTO 键对齐检查**：数据库 Record → 共享 DTO 映射使用 `satisfies`、schema 派生或编译期键集合断言，避免可选字段静默漏传。
7. **JSON 运行时校验**：对历史或外部 JSON 使用 schema/守卫校验与明确安全 fallback，禁止裸 `JSON.parse(raw) as T` 静默信任或因解析失败默认放宽权限。
8. **独立群导航守卫**：断言左侧栏「项目群」打开独立 `project-team` 视图，且 `PROJECT_BOARD_TABS` 不包含 `team / 工作群`。

## 14. 测试与专项验收矩阵

### 14.1 专项验收用例（U01 ～ U20，全部必测）

| 编号 | 验收场景 | 预期结果 |
|---|---|---|
| **U01** | 已打开私聊面板时，从 Agent A 快速切换到 Agent B 并发送 | 消息只进入 B 的 `'direct'` 会话，A 零新增消息 |
| **U02** | Agent A 的会话打开/摘要请求延迟返回（晚于切到 B） | 迟到响应按代际号丢弃，不覆盖当前 B 的会话或输入框 |
| **U03** | 同一成员名下已有任务 Run 会话、历史旧会话与 `'direct'` 私聊共 3 个 Session | 点击头像「发消息」准确恢复 `'direct'` 私聊，不被任务 Run 劫持，也不隐式 `fresh` 新建 |
| **U04** | 发送请求在派发后模拟回执丢失 / 重复提交同一 `clientRequestId` | 已完成则幂等返回原结果；结果未明则进入 `uncertain`，模型只执行一次、不重复扣费 |
| **U05** | 发送失败（`before_send`）后用户修改草稿正文再点发送 | 自动轮换生成新 `clientRequestId`，成功发出且不报 `REQUEST_CONFLICT` |
| **U06** | 在群消息上点击「转到私聊继续讨论」并发送 | 私聊携带 `quotedMessageRef`，仅在目标成员有权时注入引用摘要 |
| **U07** | 私聊讨论内容或任务内受限评论尝试进入项目群 | 必须走显式公开并经 `resolveEffectiveMessageVisibility` 鉴权，受限内容拒绝公开 |
| **U08** | 接过任务的 Agent 修改显示名 | 改名成功（任务归属按 `memberId` 保持不变）；历史消息显示发送时快照名，成员目录显示新名 |
| **U09** | Agent 停用或历史孤儿记录（`memberId = null`） | 历史消息正常可读且不伪装成系统通知；停用成员禁止发消息/编辑，孤儿作者禁用打开资料动作 |
| **U10** | 从含 `bot_profiles` 与 `team_member_profile:*`（含 `assignedTaskIds`、重名、停用、损坏 JSON）的旧库升级 | 升级前后每个成员的 `getMemberAuthorizedTaskIds` 集合 100% 一致，管家自定义名与 pending 审批完整保留 |
| **U11** | 群内不选 `@` 成员普通发言 | 默认路由给管家处理且仅处理一次 |
| **U12** | 群内同时 `@管家 + 2 名 Agent`（或同时请求 3 名 Agent 回复，其中 1 名未配 Runtime） | 管家与各 Agent 独立路由；UI 分项显示各成员已完成 / 处理中 / 阻塞原因，不互相覆盖 |
| **U13** | Agent 私聊中触发 Runtime 文件/命令权限请求 | 渲染 `RuntimePermissionCard`，批准/拒绝精确作用于该 `sessionId + requestId`，不串入管家审批 |
| **U14** | 修改成员的默认 Runtime / 模型 / 推理强度偏好 | 正在运行的任务保持原执行快照不变；新开会话与新派任务按 5 级优先级采用新配置 |
| **U15** | 两个入口并发编辑同一成员资料（旧 `expectedRevision` 提交） | 后提交的旧版本被拒绝并提示刷新冲突，不静默覆盖新资料 |
| **U16** | 点击左侧栏「项目群」 | 主工作区进入独立聊天页，不出现 `任务看板 \| 目标与考核 \| 工单` 页签栏 |
| **U17** | 右栏「群信息」滚动后点击成员（管家或 Agent）进入资料页，再点「返回」 | 右栏群信息 Tab 始终存在，返回后恢复原成员列表滚动位置；切换成员不串未保存草稿 |
| **U18** | 重启应用或切换成员 Runtime 后恢复私聊 | 底层可续接时为 `resumed`，不可续接时诚实显示 `rebuilt`（按摘要恢复），不伪造原生恢复成功 |
| **U19** | 撤销产物 Share 或收紧任务受限工单授权后，重新读取群消息、增量、MCP 与私聊引用 | 所有读取面同步隐藏受限正文并发出 `remove`/脱敏占位，零内容残留泄露 |
| **U20** | 管家生成的计划预览卡或经营审批卡在项目群中点击确认 | 通过 `linkedBotMessages` 原卡调用 `bot.act`，业务动作只执行一次，群聊与管家私聊状态同步已处理 |

### 14.2 投递与恢复回归护栏（含 R02 / R03）

除 D5-E 原 `T01～T44` 与 `H1～H9` 外，重构全过程必须保持以下已修复护栏常绿：

- **R02 护栏**：会话异步握手或排队等待期间暂停项目、停用成员或撤销授权，驱动 `prompt()` 调用次数必须为 0，费用预占释放，投递按门禁变为 `deferred / blocked / cancelled`。
- **R03 护栏**：`stopReason = 'cancelled'` 时投递状态为 `cancelled`、不发布正式回复消息、不推进 `lastAppliedChangeSeq`；`error / timeout / unknown` 进入 `uncertain`。

### 14.3 Electron 视觉验收（1440 / 1100 / 800 宽度）

- 独立项目群普通对话、连续同人发言省略署名、`SummaryRow` 摘要分隔行、系统状态行。
- 管家私聊与 Agent 私聊（含 `liveTurnSlot` 流式思考/工具轨与 `RuntimePermissionCard`）。
- 群消息「转到私聊继续讨论」引用预览条与发送后展示。
- 管家与 Agent 在同一个 `MemberProfilePanel` 下的身份、工作方式、Runtime（已安装/未安装、模型搜索、推理强度、模板）与宽屏展开态。
- 计划卡、审批卡、进度卡、报告、复盘、交接卡与产物引用（确认无双层边框卡、无重复身份头）。

## 15. 三级准入与完成定义（消除合并标准歧义）

为避免本地开发环境缺少某个外部商业 CLI 登录态导致工程主线停滞，同时杜绝把“待验项”冒充“正式发布通过”，统一划分为以下三级准入门槛：

| 阶段 | 准入条件（必须全部满足） |
|---|---|
| **阶段 1：开发批次 / 分支完成** | 当前批次失败用例转绿、`pnpm run typecheck`（Node + Web）通过、相关定向回归通过、`pnpm run build` 通过、无遗留未提交脏文件 |
| **阶段 2：合入 `dev` 主干** | ① §15.1 的 1～10 项工程完成定义全部满足；② 全量自动化回归 `pnpm test` 通过；③ 旧版 SQLite 升级迁移测试（含 U10 授权集合不变性）两次启动验证通过；④ `U01～U20` 与 `R02/R03` 全部通过；⑤ 真实打包/启动 Electron 完成 1440/1100/800 交互与截图验收；⑥ 尚未具备外部凭证的真实第三方 CLI 联调项在 `TK_MONEY_V1.5_D5_EVIDENCE.md` 中如实登记为“待验”及具体前置条件 |
| **阶段 3：D5-E 正式功能签收与发布** | 在阶段 2 基础上，使用真实外部 Runtime 完成 `H1～H9`、跨重启原生会话持久化续接（`resumed` vs `rebuilt`）、真实多 Agent 群内接力交接及按量/订阅费用对账验收，全部待验项清零 |

### 15.1 工程完成定义（合入 `dev` 硬指标）

1. 四个聊天入口（项目群、管家私聊、Agent 私聊、任务讨论）共用同一 `ConversationComposer` 与 `Transcript`，无各自维护的聊天 `<textarea>`、用户气泡或正文类型分发。
2. `ChatMessage` 是 Renderer 唯一持久化消息列表输入，`ChatBlock` 编译期穷尽，在途流式交互统一由 `liveTurnSlot` 承载，`ConversationPageResult` 单次带回关联原卡无 N+1 查询。
3. `ProjectMember / MemberSummary / MemberProfileDetail / MemberRuntimePreference` 无平行同义 DTO，且已预留 `endpointId`。
4. 成员私聊固定通过 `DirectConversationBinding` 绑定 `team_contexts('direct')`，切换成员与异步打开零误投。
5. `TEAM_SEND / BOT_SEND / AGENT_SESSION_SEND` 均具备 `clientRequestId` 幂等与 `uncertain` 保护。
6. Manager 与 Agent 使用同一个 `MemberProfilePanel`、同一校验规则和同一保存服务，原管家 Runtime/模型/强度/模板能力零缩水。
7. 成员资料、运行偏好、生命周期与任务授权均已迁移至结构化权威表，旧 `app_settings` 半截 JSON 双读双写已清理，迁移前后可访问任务集合严格一致，接单 Agent 可安全改名。
8. 项目群保持独立主视图导航；群消息无全宽通用大卡片、无重复身份头、无双层卡片、无普通回复误标通知。
9. 计划、审批、运行时权限、报告、复盘、摘要行、任务定位、产物引用和群转私聊操作完整可用。
10. 防退化架构测试已合入并常绿。

## 16. 实施任务拆分（更新依赖后 UCR-01 ～ UCR-13）

| 编号 | 任务 | 所属批次 | 优先级 | 前置依赖 |
|---|---|---|---|---|
| **UCR-01** | 建立共享消息、会话绑定、发送状态、作者快照与成员契约（含 `endpointId`）及穷尽工具 | Batch 1 | P0 | Batch 0 (R0) |
| **UCR-09a** | 落地 `DirectConversationBinding`（`team_contexts` `'direct'`）、切换成员竞态防护与三条发送链 `clientRequestId` 幂等 | Batch 1 | P0 | UCR-01 |
| **UCR-02** | 统一成员主键、摘要与详情投影，收敛 Manager 名称/指令与 `coordinator` Runtime 同源映射 | Batch 2 | P0 | UCR-01 |
| **UCR-03** | 建立 `MemberProfileRepository`、资料与运行偏好保存 IPC 及 `expectedRevision` 乐观锁 | Batch 2 | P0 | UCR-02 |
| **UCR-10** | 落地全局 5 级 Runtime 解析器，闭环默认管家、`@管家 + @Agent` 混合路由与分项回执 | Batch 2 | P0 | UCR-03 |
| **UCR-04** | 实现 `ConversationMessageReader`（单次带回关联卡字典）、`ChatMessageProjector` 与 `quotedMessageRef` 宿主鉴权 | Batch 3 | P0 | UCR-01 |
| **UCR-05** | 扩展 `ConversationComposer` slots，替换群聊与任务讨论输入框，接入编辑后轮换 `clientRequestId` | Batch 4 | P1 | UCR-09a |
| **UCR-06** | 抽取 `MessageRow`、`MessageAuthorRow`、`UserMessageBubble`、`SystemNoticeLine`、`SummaryDividerRow`、`RuntimePermissionCard` 与 `MessageBlockRenderer` | Batch 4 | P1 | UCR-04 |
| **UCR-07** | 四入口接入 `Transcript`（含 `liveTurnSlot`），恢复全部原卡片动作，实现「转到私聊继续讨论」与独立项目群导航守卫 | Batch 4 | P1 | UCR-05、UCR-06 |
| **UCR-08** | 建立五段式 `MemberProfilePanel`（完整保留旧管家 Runtime/模型/强度/模板体验），统一右栏 `openMemberInspector` 与返回滚动恢复 | Batch 4 | P1 | UCR-03、UCR-10 |
| **UCR-09b** | 收敛项目成员目录单一缓存与事件驱动状态刷新，移除组件级重复轮询 | Batch 4 | P1 | UCR-02、UCR-08 |
| **UCR-11** | 执行 v51+ 权威存储迁移（资料/运行偏好/生命周期表 + `tasks.assignee_member_id` + `team_member_task_grants` + 消息作者快照），校验授权集合不变并清理旧双读代码 | Batch 5 | P1 | **UCR-07、UCR-08、UCR-09b、UCR-10 及全部读取路径切换完成** |
| **UCR-12** | 落地 §13 防退化架构检查、双次升级迁移回归、`U01～U20` 及 Electron 三宽度截图验收（满足合入 `dev` 门禁） | Batch 6 | P1 | UCR-01 ～ UCR-11 |
| **UCR-13** | 完成真实外部 Runtime（`H1～H9`）、跨重启续接、跨 Agent 交接与计费对账联合签收（满足正式发布门禁） | Batch 6 | 发布必须 | UCR-10、UCR-12 |

## 17. 竞品经验的取舍

### Rakazo：主要参考

采用：

- 统一消息信封与 `blocks[]` 判别联合。
- 单聊、群聊和任务讨论共用 `Transcript + ConversationComposer`。
- 最小结构 props（Duck Typing）与宿主单次关联快照下发。
- 跨入口共享连续署名和时间分隔纯函数。

舍弃：

- 首版数十种细碎业务 block 和巨型全可选 `ask` 载荷。
- Web/Mobile 双套组件树。
- 可空字段加运行时 XOR 后再手写第二份 TS 类型。
- 对当前桌面单仓无必要的多包 monorepo 拆分。

### OpenMausBot：选择性参考

采用：

- Manager 作为项目成员的特殊能力身份扩展，聊天与资料面板不另建一套。
- Record → DTO 的编译期键集合对齐检查思路。
- 预分组 `Transcript` 视图项与纯函数单元测试。
- “一个产品、一个设置归属、一次性特例样式就是债务”的设计约束。

舍弃：

- 单聊和群聊平行维护两套 `Bubble / MessageList`。
- 全可选字段的 `WireMessage`。
- Composer 直接绑定完整 `Bot / Group` 聚合根与全局业务 Store。
- 为追求表面复用而伪造不存在的领域字段或整数 `seq`。

## 18. 最终架构不变量

重构完成后的代码库必须让以下 6 条判断长期成立（含后续接入 D5-F 远程 Agent 时）：

> 1. **新增一种成员（或接入远程 SSH/ACP 成员）**，只需配置其运行偏好（`endpointId`）与能力分区，不需要新增一套资料面板或第二套任务归属机制。  
> 2. **新增一种会话入口**，只需提供 `ConversationRef` 与对应 slots，不需要新增一套输入框、用户气泡或发送幂等逻辑。  
> 3. **新增一种消息内容**，只需要在 `ChatBlock` 扩展一个判别分支及其渲染器，`assertNever` 自动指出所有待处理位置。  
> 4. **切换或改名任何成员**，私聊会话绑定、任务访问授权与历史消息署名始终通过稳定 `memberId` 与落库快照自洽，永不串会话、丢权限或篡改历史。  
> 5. **统一视图层永远保持薄投影**，不演变为新的业务状态机或二级数据库。  
> 6. **任何 UI 与模型统一**，都不能绕过原事实、可见性、握手前门禁复核、回合结束状态判定、经营审批、费用预占、审计与对账恢复边界。
