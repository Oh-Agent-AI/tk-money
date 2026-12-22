# TK-Money V1.5 · D5-E 聊天与项目成员统一重构规格

版本 V1.0 ｜ 2026-12-22 ｜ 实施提案

目标读者：产品负责人、Coding Agent、代码审核人、桌面验收人。

审核基线：`origin/feature/v1.5-d5-e` `d481fe466c06ddb653caf52cba36213e9964eb8f`。实施前必须重新获取目标分支并记录最新提交，不得直接沿用本地旧工作树。

上游业务契约：[D5-E V1.2](TK_MONEY_V1.5_D5E_PROJECT_TEAM_CHAT_SPEC_V1.2.md)。任务讨论、可见性与交接同时遵守 [D5-D V1.1](TK_MONEY_V1.5_D5D_DYNAMIC_BOARD_COLLABORATION_SPEC_V1.1.md)。本文定义领域投影、成员资料、共享 UI 与迁移顺序，不重新定义投递、授权、审批、费用或验收语义；冲突时采用更严格的权限与审计要求。

## 0. 结论

D5-E 当前的主要问题不是缺少一种气泡样式，而是同一个领域概念存在多份数据结构和多份 UI：

- 管家对话、Agent 会话、项目群聊和任务讨论分别理解不同消息类型。
- 群聊绕过已有 `ConversationComposer`，重新实现输入、快捷键和发送按钮。
- `TeamMessageRow` 同时承担身份、正文、卡片和操作分发，产生统一大卡片、重复署名、双层卡片和操作缺失。
- `TeamMemberView`、`TeamMemberSummary`、`GroupMember` 与 `BotProfile` 平行演化，`id/memberId`、`name/displayName`、`tagline/responsibility`、`instructions/systemPrompt` 需要人工同步。
- 管家和 Agent 只共用了资料输入控件，面板、保存接口、存储与运行时读取仍是两套。

重构目标是将系统收敛为：

> **一个项目成员事实模型，一个会话消息视图模型，一套聊天渲染与输入组件，一个成员资料面板；业务差异通过内容块、成员能力和运行适配器表达。**

统一 UI 不扩大权限，统一类型不抹平 Manager 与 Worker Agent 的授权差异，统一视图不复制审批、产物、任务或会话事实。

## 1. 范围

### 1.1 必须完成

1. 统一项目成员的摘要、详情、资料草稿与保存契约。
2. 建立 `ChatMessage + ChatBlock[]` 会话视图模型，承载管家、Agent、群聊和任务讨论。
3. 群聊、管家对话、Agent 会话和任务讨论复用同一输入舱及消息正文组件。
4. 用户、成员、系统和结构化事件按内容类型呈现，不再共用一个全宽边框卡外壳。
5. 管家、Agent、用户从成员列表和消息署名进入同一个 `MemberProfilePanel`。
6. 保留原计划、审批、报告、复盘、任务定位、产物引用、回复和交接操作。
7. 统一成员资料读取与保存，最终迁移到单一权威存储。
8. 保持 D5-D/D5-E 的可见性、幂等、撤权、投递、会话连续性和费用约束。
9. 增加防止聊天输入、气泡和成员字段再次复制的测试或轻量架构检查。

### 1.2 非目标

- 不重写 Project Loop、计划器、任务图、质检、投递或权限系统。
- 不合并 `bot_messages`、`team_messages`、`agent_sessions`、Task、Run 的物理事实记录。
- 不把 Manager 降格为无授权差异的普通 Agent。
- 不引入跨设备 IM、公共群、移动端、语音或新的模型供应商。
- 不照搬竞品的 monorepo、数据库、完整组件库或视觉标识。
- 不用一个全可选字段的 `UniversalMessage` 取代现有类型。

## 2. 设计原则

### 2.1 单一事实来源

相同领域事实只能有一个权威写入方。派生 DTO 必须通过 `Pick`、`Omit`、`extends`、schema 派生或明确投影函数生成，禁止手工重抄字段名。

| 领域事实 | 权威来源 | 可派生视图 |
|---|---|---|
| 成员稳定身份 | `team_members` | `MemberSummary`、消息署名、@候选项 |
| 成员个人资料 | 统一 `MemberProfileRepository` | `MemberProfileDetail`、`MemberProfileDraft` |
| 群原生消息 | `team_messages` | `ChatMessage` |
| 管家消息与操作 | `bot_messages` 及原服务 | 指向原记录的 `ChatBlock` |
| 工单定向消息 | `collab_messages` | 经受限投影生成 `ChatMessage` |
| 会话与原生续接 | `agent_sessions`、驱动回执 | `MemberWorkSummary`、会话目标 |
| 任务、Run、产物、审批 | 各原权威记录 | 消息引用块、成员工作摘要 |

### 2.2 Duck Typing 用于最小消费契约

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

### 2.3 可判别联合用于互斥业务内容

消息正文、会话目标和成员作者必须能通过一个字段窄化。`kind` 与载荷的合法性由类型表达，渲染器使用穷尽检查；新增类型未处理时必须在编译期暴露。

### 2.4 能力驱动展示

`kind` 表达业务身份，`capabilities` 表达当前查看者可执行操作。UI 不根据名称、Runtime、角色字符串或路由猜测权限。能力由宿主按成员、当前用户、项目设置和授权版本计算。

### 2.5 适配器是迁移手段

第一阶段允许用适配器把 `BotProfile` 和 Agent JSON 映射为统一资料模型。最终必须切换到统一资料存储和统一保存入口，不能长期保留双写、双向同步或渲染层字段补丁。

## 3. 收敛后的总体架构图

```mermaid
flowchart TB
    subgraph Facts[权威事实与现有业务服务]
        Members[(team_members)]
        TeamMessages[(team_messages)]
        BotMessages[(bot_messages)]
        Collab[(collab_messages)]
        Sessions[(agent_sessions / contexts / checkpoints)]
        Work[(Task / Run / Artifact / Approval)]
        Memory[(Project / Team / Member Memory)]
    end

    subgraph Application[应用服务层：鉴权、读取、投影、命令]
        MemberRepo[MemberRepository\n统一成员目录与状态]
        ProfileRepo[MemberProfileRepository\n统一资料读取与保存]
        ConversationReader[ConversationMessageReader\n分页 / 增量 / 可见性]
        Projector[ChatMessageProjector\nBot / Team / Session / Task 投影]
        MemberProjector[MemberProjector\nSummary / Detail / Capabilities]
        Commands[现有命令端口\nTeamSend / BotAct / SessionOpen / TaskAction]
        Policy[Visibility / Authorization / Idempotency\n版本 / 费用 / 审批 / 撤权]
    end

    subgraph Shared[共享契约：不依赖 React、Electron、DB]
        ChatModels[ConversationRef\nChatMessage + ChatBlock[]\nMessageAuthor]
        MemberModels[ProjectMember\nMemberSummary / Detail / Draft]
        Rules[纯函数\n连续署名 / 时间分隔 / 摘要 / 穷尽分发]
    end

    subgraph Renderer[统一 Renderer 组件与控制器]
        Controller[ConversationController\n草稿 / 查询 / 发送 / 回执 / 竞态]
        Transcript[Transcript\nMessageRow + BlockRenderer]
        Composer[ConversationComposer\ncontext / toolbar / footer slots]
        MemberPanel[MemberProfilePanel\n资料 / Runtime / 工作 / 能力分区]
        MemberUI[MemberAvatar / MemberRow / MentionPicker]
    end

    subgraph Surfaces[产品入口]
        Group[项目工作群]
        ManagerChat[管家对话]
        AgentChat[Agent 单聊]
        TaskChat[任务讨论]
        Inspector[群信息与成员右栏]
    end

    Members --> MemberRepo
    Members --> ProfileRepo
    TeamMessages --> ConversationReader
    BotMessages --> ConversationReader
    Collab --> ConversationReader
    Sessions --> ConversationReader
    Work --> ConversationReader
    Memory --> MemberProjector

    MemberRepo --> MemberProjector
    ProfileRepo --> MemberProjector
    ConversationReader --> Projector
    Policy --> ConversationReader
    Policy --> ProfileRepo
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

图中的 `ChatMessage` 是跨入口统一的只读视图，不是新的消息事实表。所有写操作仍进入现有命令端口，由宿主鉴权、校验版本、保证幂等并记录审计。

## 4. 统一会话与消息模型

### 4.1 会话目标

```ts
type ConversationRef =
  | {
      kind: 'project_group'
      projectId: string
      conversationId: string
    }
  | {
      kind: 'member_direct'
      projectId: string
      conversationId: string
      memberId: string
    }
  | {
      kind: 'task_discussion'
      projectId: string
      conversationId: string
      taskId: string
    }
```

`ConversationRef` 只描述视图与路由目标，不决定投递。真实受众仍由 `TeamSend`、任务来源、显式提及和 `requestReply` 共同决定。

`member_direct` 可指向管家或 Agent；入口不再因为一个跳 `chat`、另一个跳 `agent-session` 而使用不同消息组件。底层运行时仍可分别使用 Bot 会话和 Agent Session 服务。

### 4.2 作者

```ts
type MessageAuthor =
  | {
      kind: 'user' | 'manager' | 'agent'
      memberId: string
      displayName: string
    }
  | {
      kind: 'system'
      displayName: '系统'
    }
```

约束：

- 历史署名保留发送时名称，成员目录显示当前名称，两者通过稳定 `memberId` 关联。
- `system` 没有成员 ID，不进入成员资料页。
- Bot、Worker、外部 Runtime 的显示名由成员投影提供，不能从进程存活状态推断身份。
- `mode='notice'` 是业务消息属性，不得直接映射成系统作者或“通知”外观。

### 4.3 消息信封

```ts
interface ChatMessage {
  id: string
  projectId: string
  conversationId: string
  seq: number
  revision: number
  author: MessageAuthor
  createdAt: string
  replyToId: string | null
  mentionIds: string[]
  taskId: string | null
  runId: string | null
  blocks: ChatBlock[]
  source: {
    kind: 'team_message' | 'bot_message' | 'agent_session' | 'task_event'
    id: string
  }
}
```

`source` 用于操作回写、去重和排障。UI 不根据 `source` 重新实现一套卡片逻辑；需要原记录时通过块中的可信引用读取。

### 4.4 内容块

首版控制在以下稳定集合：

```ts
type ChatBlock =
  | { kind: 'text'; text: string; format: 'plain' | 'markdown' }
  | { kind: 'plan'; sourceMessageId: string }
  | { kind: 'approval'; sourceMessageId: string }
  | { kind: 'progress'; sourceMessageId: string }
  | { kind: 'report'; sourceMessageId: string }
  | { kind: 'retrospective'; sourceMessageId: string }
  | { kind: 'artifact_refs'; refs: WorkerMessageArtifactRef[] }
  | { kind: 'handoff'; handoffId: string }
  | { kind: 'tool_activity'; sourceMessageId: string }
  | { kind: 'status'; text: string }
```

扩展规则：

1. 新内容有独立必填载荷和操作语义时，新增一个判别分支。
2. 同一内容的可空显示细节可留在分支内部。
3. 不把 `plan`、`approval`、`progress` 等所有载荷放进同一个全可选接口。
4. 私有提示词、工具参数、终端日志、密钥和原生凭证不得进入公共块。
5. 无法识别的持久化块映射为不可操作的 `status` 或专门 `unsupported` 块，并记录脱敏诊断；不得默认当成可批准卡。

### 4.5 内容块与原始事实

`plan/approval/progress/report/retrospective` 只保存原消息引用。渲染器通过查询适配器获得原 `BotMessage`，继续使用原卡片与原动作状态：

- 原卡不存在或当前查看者无权时，不伪造一张完整 `BotMessage`。
- 原卡版本变化后按原服务规则显示失效或冲突。
- 操作仍调用 `bot.act` 等可信入口，不从块 JSON 直接提交 `approved/confirmed`。
- `generatedBy`、action ID、acted 状态、驳回备注和待处理 token 必须保留。
- 群消息更新只改变投影，不再次触发原计划或审批动作。

### 4.6 统一呈现规则

```ts
type BlockPresentation =
  | 'user_bubble'
  | 'document_flow'
  | 'compact_status'
  | 'structured_card'
  | 'artifact_row'
  | 'tool_disclosure'
```

呈现由 `author.kind + block.kind` 决定，集中在一个元信息表或纯函数中：

| 内容 | 呈现 | 约束 |
|---|---|---|
| 当前用户普通文本 | 右侧用户气泡 | 可选小字发送者，不加通用边框卡 |
| 其他用户普通文本 | 与其他成员一致的轻量消息行 | 保留发送者，避免冒充当前用户 |
| 管家/Agent 普通文本 | 无边框文档流 | 轻量身份行，连续消息省略重复署名 |
| 系统进度/状态 | 紧凑状态行或分隔行 | 无大头像、常驻回复栏和完整时间戳 |
| 计划、审批、异常 | 单张结构化卡 | 外层不再套通用卡 |
| 报告、复盘 | 文档流加类型标签和原操作 | 不丢失批准、驳回与归属 |
| 产物引用 | 紧凑引用行 | 读取时重新判权 |
| 工具活动 | 折叠组或细状态行 | 不公开私有参数 |
| 交接 | 结构化摘要卡 | 版本、来源、接手者及待办可追溯 |

`blockMeta` 统一声明：是否打断连续署名、是否显示作者、是否进入气泡、是否可回复、如何生成列表摘要。禁止在多个文件分别维护这些 kind 清单。

## 5. 消息投影与列表规则

### 5.1 投影位置

新增纯函数或服务模块：

```text
src/shared/chat/
  contracts.ts
  presentation.ts
  grouping.ts
  preview.ts

src/utility/chat/
  chat-message-projector.ts
  conversation-message-reader.ts
  bot-message-block-reader.ts
```

职责：

- `ConversationMessageReader` 负责按会话、游标和当前权限读取事实。
- `ChatMessageProjector` 将事实投影为统一信封与块。
- `presentation.ts` 只决定呈现元信息，不读取 DB。
- `grouping.ts` 只处理连续署名、时间分隔和可折叠组。
- Renderer 不直接合并 `botStoreMessages` 与 `teamBotMessagesById`，不自行猜测署名优先级。

### 5.2 连续消息

共享函数输入最小结构：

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

- 相同 `memberId`、相同作者类型且没有分隔时才合并。
- 系统消息、计划、审批、无署名卡、交接和日期分隔可打断分组。
- 同一天使用 `HH:mm`，跨天插日期分隔，完整时间放可访问详情或 `title`。
- 连续消息省略后续署名，不删除消息 ID、回复目标或审计信息。
- 分组只影响 UI，不折叠审计记录、消费游标和投递。

### 5.3 回执与消息状态

保存回执、投递状态、模型消费和业务结果保持独立：

- `stored` 只说明消息落库。
- `queued/processing/blocked/uncertain` 来自真实 delivery。
- UI 已读不推进模型消费游标。
- 消息出现在群里不说明成员已处理。
- 卡片完成、任务完成和经营目标完成继续分别取原证据。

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
  shortId?: string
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

interface MemberProfileDetail extends MemberSummary {
  instructions: string
  runtimePreference: MemberRuntimePreference | null
  work: MemberWorkSummary | null
  profileRevision: number
}

type MemberProfileDraft = Pick<
  MemberProfile,
  'displayName' | 'tagline' | 'instructions'
>
```

`MemberSummary` 不包含 `instructions`。公共成员目录、@选择器和 MCP 列表只返回摘要；桌面资料页通过独立详情查询读取私有工作方式说明。

### 6.2 字段语义

| 字段 | 统一语义 | 备注 |
|---|---|---|
| `memberId` | 项目内稳定成员 ID | 禁止再派生 `id/memberId` 两套主键名 |
| `kind` | 主体类型 | `user/manager/agent` |
| `role` | 职责或执行角色 | 不等同于授权，不与 `kind` 混用 |
| `displayName` | 当前显示名 | 只在成员身份记录中维护 |
| `tagline` | 一句话定位/职责 | 替代 `tagline/responsibility` 双名 |
| `instructions` | 自定义工作方式说明 | 不授予权限，不进入公共目录 |
| `runtimePreference` | 成员会话默认运行偏好 | 与 Run 快照、角色绑定明确优先级 |
| `capabilities` | 当前查看者可执行操作 | 服务端计算，不作为授权事实本身 |
| `profileRevision` | 资料并发编辑版本 | 防止旧面板覆盖新资料 |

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

- Manager 通常具有 `canManageAgents/canApprovePlans`，但不因此获得无限工具或预算。
- Agent 可有 `canAssignTasks/canDeactivate`，具体仍由当前用户与项目策略决定。
- 受保护的默认用户和 Manager 不显示停用动作。
- `discussOnly/tools` 只有在宿主门禁真实消费后才能显示为生效权限；否则只显示邀请元数据或保持隐藏。
- UI 隐藏按钮只是体验，命令端必须再次鉴权。

### 6.4 共享与差异

| 区域 | 用户 | Manager | Agent |
|---|---|---|---|
| 头像、名称、职责、状态 | 共用 | 共用 | 共用 |
| 工作方式说明 | 通常无 | 共用字段与编辑器 | 共用字段与编辑器 |
| Runtime 控件 | 无 | 共用控件，Manager 适配器 | 共用控件，成员偏好适配器 |
| 当前任务、成果、连续性 | 按需 | 共用工作摘要 | 共用工作摘要 |
| 计划与审批能力 | 按权限 | Manager 能力区 | 不显示 Manager 专属区 |
| 指派、停用、移交 | 不显示 | 受保护 | Agent 生命周期区 |
| 项目共享记忆 | 项目设置 | 同一项目设置链接 | 同一项目设置链接 |

## 7. 成员资料存储与运行时读取

### 7.1 目标存储

`team_members` 继续保存稳定身份和状态。新增逻辑上的一对一成员资料记录：

```text
team_member_profiles
  member_id PK / FK
  project_id INDEX
  tagline
  instructions
  revision
  updated_at
```

`display_name` 继续由 `team_members` 持有，避免同一名字同时写在资料表和身份表。

成员运行偏好可使用独立表或受 schema 校验的结构化记录，但必须与资料文本、生命周期元数据分开：

```ts
interface MemberRuntimePreference {
  runtimeId: RuntimeProviderId | null
  modelOverride: string | null
  effort: string | null
}
```

以下记录不并入个人资料：

- `ManagerPolicy`、预算、审批和自动扩员策略。
- WorkerScope、租约、浏览器授权。
- `assignedTaskIds`、停用策略、移交记录。
- `agent_sessions` 的 Runtime/model/nativeSessionId 快照。
- 项目目录、项目共享记忆、全局角色默认绑定。

### 7.2 统一保存入口

```ts
type SaveMemberProfileInput = {
  projectId: string
  memberId: string
  displayName: string
  tagline: string
  instructions: string
  expectedRevision: number
}

interface MemberProfileRepository {
  getDetail(projectId: string, memberId: string): MemberProfileDetail | null
  save(input: SaveMemberProfileInput): MemberProfileDetail
}
```

保存必须：

1. 核对项目、成员、当前用户能力和成员状态。
2. 使用共享长度与控制字符校验。
3. 通过 `expectedRevision` 拒绝旧草稿覆盖。
4. 在同一事务更新名称、资料、审计与必要失效事件。
5. 返回新的统一详情，刷新成员目录和消息署名缓存。
6. 保留 Agent 改名对历史姓名指派的保护，或先完成任务归属 ID 化再放宽。

### 7.3 运行时读取

新增统一读取函数：

```ts
getMemberPromptIdentity(projectId, memberId): {
  displayName: string
  tagline: string
  instructions: string
}
```

Manager 和 Agent 都能取得自己的资料，但 Prompt 外壳和工具面仍按 surface 与授权构造：

- Manager 的自动回复必须进入明确的 Manager/Bot 路径，读取同一份资料，并保持管家工具与 ManagerPolicy。
- Agent 会话将同一资料作为非授权性身份说明注入，不获得管家工具。
- 不能只删除 `member.kind !== 'agent'` 判断就声称统一完成。
- 成员运行偏好与正式 Run 的优先级必须写成测试；具体 Run/会话显式快照优先于成员默认，成员默认是否覆盖角色绑定需由产品规则明确，不得静默改变现有任务执行。

## 8. 统一 UI 组件架构

### 8.1 组件树

```text
ConversationPage
├── ConversationHeader
├── ConversationFilterBar
├── Transcript
│   ├── TimeDivider
│   ├── MessageRow
│   │   ├── MessageAuthorRow
│   │   │   └── MemberAvatar
│   │   ├── MessageBlockRenderer
│   │   │   ├── UserMessageBubble
│   │   │   ├── BotTextBody / ChatMarkdown
│   │   │   ├── SystemNoticeLine
│   │   │   ├── PlanMessageCard
│   │   │   ├── Approval / Progress / Report / Retro
│   │   │   ├── ArtifactRefRow
│   │   │   └── HandoffCard
│   │   └── MessageActions
│   └── LoadMore / NewMessageDivider
├── ConversationComposer
│   ├── contextSlot：回复预览、已选成员、任务上下文
│   ├── textarea：唯一快捷键、IME、自适应高度实现
│   ├── toolbarSlot：@、任务/产物引用、Runtime 选择
│   └── footerSlot：必要提示、保存/投递回执
└── ConversationErrorBoundary

MemberProfilePanel
├── MemberProfileHeader
├── MemberProfileFields
├── MemberRuntimeSection
├── MemberWorkSection
├── MemberCapabilitySections
└── MemberSaveBar
```

### 8.2 Composer 契约

现有 `ConversationComposer` 保留受控 props 设计，增加：

```ts
interface ConversationComposerProps {
  // 保留现有 draft/onSend/canSend/sending 等字段
  contextSlot?: ReactNode
  toolbarSlot?: ReactNode
  footerSlot?: ReactNode
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void
  maxLength?: number
  variant?: 'default' | 'compact'
}
```

约束：

- 外部 `onKeyDown` 先运行，`defaultPrevented` 后不再发送，供提及菜单消费方向键、Enter、Escape。
- @候选、任务上下文和请求回复由群聊控制器提供，通用 Composer 不读取 `useTeamStore`。
- 任务讨论可用 `compact`，但高度、快捷键、发送按钮与焦点逻辑只有一份。
- 超长输入显示计数与错误，不能只有静默禁用。
- 失败保留草稿，重试继续使用原 `clientRequestId`。

### 8.3 消息组件职责

| 组件 | 只负责 | 不负责 |
|---|---|---|
| `Transcript` | 分页、可见列表、分组、滚动 | 具体业务卡内部状态 |
| `MessageRow` | 单条身份、块顺序、消息级回复 | 猜测 Bot/Team 字段优先级 |
| `MessageBlockRenderer` | 按块穷尽分发 | 数据读取和权限判断 |
| `MessageAuthorRow` | 头像、署名、徽章、紧凑时间 | 决定是否可见或已消费 |
| `UserMessageBubble` | 用户气泡外观 | 群聊路由和发送 |
| `BotTextBody` | 统一正文排版 | 计划、审批动作 |
| `ChatCardShell` | 结构化卡的统一定位和间距 | 再包一层业务卡 |
| `MessageActions` | 原动作组件与回复入口 | 从消息 JSON 推导批准 |

`ChatMessageItem` 在过渡期可变成“身份行 + `MessageBlockRenderer`”的薄适配器。四个入口迁移完成后删除旧分支，不保留两套等价实现。

### 8.4 成员组件

`AgentProfileFields` 泛化为 `MemberProfileFields`，保持完全受控：

- 删除隐藏 `displayName` input 和父表单二次读取草稿。
- `BotNameField` 泛化为 `MemberNameField`。
- 校验返回字段与错误码，由界面按 Manager/Agent 文案翻译。
- 使用统一长度规则，不让 Bot 与 Agent 的前后端的 trim、空值和码点计数不同。
- 保存栏由 `MemberProfilePanel` 统一持有，所有成员使用同一 dirty/saving/error/revision 状态机。

## 9. 状态、路由与右栏

### 9.1 会话控制器

建立统一接口，现有 Store 逐步适配：

```ts
interface ConversationController {
  target: ConversationRef
  draft: string
  canSend: boolean
  sending: boolean
  setDraft(value: string): void
  send(): Promise<void>
  retry(): Promise<void>
  loadMore(): Promise<void>
}
```

目标状态键至少包含 `projectId + conversationId`。异步响应必须核对请求序号和当前目标，覆盖：

- 快速切换项目、群、成员或任务。
- 筛选与分页。
- 发送后的刷新。
- 成员资料轮询。
- 迟到的会话打开与 Runtime 查询。

面板可按 `conversationId` 设置 React key 隔离生命周期，同时保留请求序号防护，不能只依赖 key。

### 9.2 成员目录缓存

`ProjectGroupPanel` 和 `useTeamStore` 不得各自保存一份成员列表并分别轮询。统一成员目录查询/store 提供：

- 同一项目成员快照。
- presence/status 增量。
- 资料保存后的统一失效与刷新。
- 重名、停用和已删除成员的稳定显示。

### 9.3 右栏路由

新增稳定成员目标：

```ts
openMemberInspector(projectId, memberId, section?)
```

规则：

- 群成员行和消息署名都调用同一入口。
- `rightPanelTab='member'` 或等价目标渲染 `MemberProfilePanel`。
- “管家配置”保留为默认 Manager 的深链接，内部进入同一面板。
- “群信息”在有项目且处于群上下文时保持稳定，不因进入成员或 Manager 配置消失。
- 群信息只负责群资料、成员列表和创建 Agent。
- 项目目录、项目共享记忆归入项目设置；全局执行角色默认归入全局设置。
- 成员详情保留返回群信息的路径与滚动位置。

## 10. 权限、可见性与运行时不变量

以下规则是重构的硬约束：

1. `resolveEffectiveMessageVisibility` 同时服务发送与二次公开，任何来源不允许公开就拒绝扩大受众。
2. 受限产物引用检查来源任务、引用者、目标受众和当前授权；撤权后读取再次过滤。
3. 无权引用不返回标题、路径、摘要、占位数量或可推断信息。
4. `clientRequestId + operationKind + normalizedPayload` 继续保证消息与公开操作幂等；同 ID 不同 payload 返回 `REQUEST_CONFLICT`。
5. 回复继承父消息限制，公开已有回复时重新计算，不扩权。
6. 普通消息渲染、打开成员资料、切换筛选和打开任务详情不得启动模型或推进消费游标。
7. 只有显式选择成员并请求回复才创建定向 delivery；纯文本 @、代码块、邮箱、回复链和群同步不自动推理。
8. 原计划与审批只处理一次；群投影、看板回写和摘要不重复触发业务事件。
9. 会话续接仍区分 `live/resumed/rebuilt/evidence_only/blocked`，统一 UI 不伪造续接成功。
10. 成员统一资料不共享私人 Session、原生凭证、未授权产物或跨项目记忆。
11. Manager 定向投递必须使用能读取 Manager 资料、符合 surface 工具矩阵和 ManagerPolicy 的运行路径。
12. 所有外部动作、费用、发布、停止未核实恢复继续由原宿主门禁处理。

## 11. 分阶段迁移

每个阶段独立提交、独立验收，保持旧入口可用。禁止一次性重写所有 Store、DB 和 UI。

### R0 · 基线与失败用例

- 获取最新 D5-E，确认包含已合入的 D5-D 修复。
- 固定当前截图、消息操作和成员资料行为。
- 新增会失败的契约测试：Manager instructions 往返、群审批操作保留、统一成员主键、用户气泡复用。
- 记录实际 schema 版本，迁移号在提交前重新核对。

### R1 · 共享契约与只读投影

- 新增 `src/shared/chat/` 与统一成员类型。
- 实现 `MemberProjector` 和 `ChatMessageProjector`。
- 用适配器读取现有 `BotProfile`、Agent JSON、`BotMessage`、`TeamMessageView`。
- 把署名、块投影、摘要、连续分组移到纯函数。
- 暂不改变视觉与写入路径。

验收：四种来源生成同一 `ChatMessage`，无字段丢失；旧 UI 可通过适配层得到相同结果。

### R2 · 统一成员资料服务

- 建立 `MemberProfileRepository` 和统一保存 IPC。
- 修复 Manager `instructions`、`mentionLabel` 与名称来源。
- 让群面板和聊天面板共享成员目录缓存。
- 保留旧 `bot.getProfile/updateProfile` 作为临时兼容适配器。
- 明确 Manager 投递的运行路径并补测试。

验收：同一 Manager 从群成员、原管家配置和消息署名读取到同一份资料；Agent 保存不经过第二套前端草稿状态。

### R3 · 共享消息与 Composer

- 扩展 `ConversationComposer` slots。
- 抽取 `UserMessageBubble`、`MessageAuthorRow`、`MessageBlockRenderer`、`SystemNoticeLine`。
- 管家、Agent、群聊、任务讨论依次接入 `Transcript`。
- 移除群消息通用边框外壳，恢复各内容类型的呈现。
- 恢复全部原操作与归属标注。

验收：四类会话使用同一输入和消息组件；无双层卡、双署名、普通回复误标通知；审批、复盘和任务定位功能完整。

### R4 · 统一成员面板与导航

- 建立 `MemberProfilePanel`。
- 所有成员入口改走 `openMemberInspector`。
- 保留 Manager 深链接和群信息稳定返回。
- 项目级与全局级设置迁出成员资料。
- 修复已挂载 Agent Session 时切换成员仍发旧会话的问题。

验收：Manager 与 Agent 的资料头部、核心字段、保存栏和 Runtime 控件一致；能力区按真实权限显示；快切成员不串资料、草稿或会话。

### R5 · 权威存储迁移与清理

- 新增下一可用 schema 迁移，建立统一成员资料记录。
- 将 Manager 的 `bot_profiles` 与 Agent 的 `team_member_profile:*` JSON 迁入。
- 所有读者切换到统一 Repository，再移除临时双读和渲染补丁。
- 旧接口若需保留，只作为统一 Repository 的薄适配器。
- 验证二次启动、旧项目、自定义资料、重名成员、停用成员和 pending 审批。

验收：资料只有一个权威写入源，迁移幂等，旧数据无丢失，回退不会重新生成已迁移重复记录。

### R6 · 架构门禁与真实验收

- 增加聊天输入、气泡和 shared 依赖方向检查。
- 运行完整定向回归、类型检查、构建和全量测试。
- 打包真实 Electron，完成群聊、单聊、成员资料、计划、审批和任务讨论截图。
- 执行 D5-E H1–H9、真实 Codex persistent resume 和跨 Agent 交接；未执行项保持待验。
- 更新 D5-E 证据文档，使已接入 UI 和真实验收状态一致。

## 12. 建议文件归属

| 路径 | 责任 |
|---|---|
| `src/shared/chat/contracts.ts` | `ConversationRef/ChatMessage/ChatBlock/MessageAuthor` |
| `src/shared/chat/presentation.ts` | 块呈现元信息和穷尽分发 |
| `src/shared/chat/grouping.ts` | 连续署名、时间分隔和折叠纯函数 |
| `src/shared/member-contracts.ts` | 统一成员摘要、详情、资料与能力类型 |
| `src/utility/chat/` | 消息查询与事实投影 |
| `src/utility/members/` | 成员目录、资料 Repository、运行偏好与能力计算 |
| `src/renderer/src/components/chat/` | 唯一 Transcript、Composer、正文、气泡与卡片壳 |
| `src/renderer/src/components/member/` | 唯一成员头像、列表行、资料面板和 Runtime 区 |
| `src/renderer/src/components/board/ProjectTeamChatPanel.tsx` | 群上下文与业务 slots，不再自绘聊天基础件 |
| `src/renderer/src/components/board/ProjectGroupInfo.tsx` | 群资料、成员列表和创建入口 |
| `src/renderer/src/components/right-panel/RightPanel.tsx` | 稳定群/成员导航 |
| `src/shared/ipc.ts`、`src/preload/index.ts`、`src/main/index.ts` | 统一资料与会话查询的类型化 IPC 链路 |

文件名可按仓库现有约定调整，但依赖方向不变：`shared → utility/application → renderer`，Renderer 不反向进入 DB。

## 13. 防退化检查

项目已有测试体系，优先用零新依赖的 Vitest/Node 检查：

1. 除 `ConversationComposer` 和明确的非聊天多行编辑器外，聊天相关目录不得新增原生 `<textarea>`。
2. 除共享 `UserMessageBubble` 外，不得重复 `bg-user-bubble` 用户气泡样式串。
3. 除 `MemberProfileFields` 外，不得再定义 `name/tagline/instructions` 的同义资料草稿类型。
4. `src/shared` 禁止导入 React、Electron、Renderer、Utility/DB。
5. `MessageBlockRenderer` 对 `ChatBlock` 使用穷尽检查。
6. Record → DTO 使用 `satisfies`、schema 派生或 `AssertExact/AssertSameKeys` 类检查，避免可选字段漏检。
7. 对 JSON 资料使用运行时校验和明确 fallback，禁止 `JSON.parse(raw) as T` 静默信任。
8. 组件测试断言角色、名称、操作和可见行为；视觉样式用截图验收，不用大量 class 字符串快照锁住重构。

## 14. 测试矩阵

### 14.1 契约与纯函数

- 四种消息来源投影为统一作者和块。
- 普通 Bot 回复不被转换为系统通知。
- `plan/approval/report/retrospective` 保留原 ID、版本、动作、归属和 acted 状态。
- 连续署名在换成员、日期、未读线、计划卡和系统状态处正确打断。
- 未知块不可操作，不能默认批准。
- 列表摘要不泄露无权正文。

### 14.2 成员资料

- Manager 和 Agent 的名称、tagline、instructions 往返一致。
- 公共目录与 MCP 列表不包含 instructions。
- `memberId` 在所有摘要、详情、@候选和消息作者中一致。
- 同名成员按稳定 ID 区分，改名后历史仍可定位。
- revision 冲突、停用、撤权和跨项目保存被拒绝。
- 成员目录、群面板和聊天署名使用同一快照。

### 14.3 UI 与竞态

- 管家、Agent、群聊、任务讨论挂载同一 Composer 和 Transcript。
- 用户气泡只在用户文本分支出现；普通 Agent 文本无通用边框卡。
- 计划、审批和进度只有一层卡、一个身份头。
- 所有原操作可用，驳回备注和过期状态保留。
- 快切项目、会话、任务和成员时迟到响应不覆盖新目标。
- 发送中切换目标不清空新草稿，重试沿用原请求 ID。
- 提及菜单支持外部点击、Escape、键盘导航，菜单打开时 Enter 不误发送。
- 加载更多保持滚动锚点，新消息不抢阅读位置。

### 14.4 数据库迁移

- 从旧版真实 SQLite 升级两次。
- 自定义 Bot 资料、Agent JSON、重名、停用和空项目均保留。
- 原私聊和受限消息不因迁移公开。
- 原 pending/acted 审批状态不变，不回放业务动作。
- 迁移不启动 Runtime、不创建 delivery、不生成模型费用。

### 14.5 Electron 视觉与业务

至少覆盖 1440、1100、800 三个宽度：

- 项目群普通对话、连续消息、系统状态和任务评论。
- 管家与 Agent 单聊。
- 管家与 Agent 成员资料及 Runtime 区。
- 计划、审批、报告、复盘、交接与产物引用。
- @菜单、任务上下文、错误回执、长正文和代码块。
- 群信息 → 成员资料 → 返回群信息，右栏标签稳定。

同时执行 D5-E 原 T01–T44 与 H1–H9；本次重构新增测试不能替代真实 Runtime、续接和跨 Agent 交接验收。

## 15. 完成定义

只有同时满足以下条件，才可认定统一重构完成：

1. 四个聊天入口没有各自维护输入框、用户气泡或正文类型分发。
2. `ChatMessage` 是 Renderer 唯一消息列表输入，`ChatBlock` 分支穷尽。
3. `ProjectMember/MemberSummary/MemberProfileDetail` 不存在平行同义 DTO。
4. Manager 与 Agent 核心资料使用同一面板、同一校验和同一保存服务。
5. 成员资料只有一个权威存储，旧接口不再双写。
6. 群消息无统一大卡片、重复身份头、双层卡片和误标通知。
7. 计划、审批、报告、复盘、任务和产物操作没有因投影丢失。
8. 可见性、二次公开、受限引用、幂等、撤权和投递回归全部通过。
9. 快切、分页、重试、轮询和重启无串卡、串成员或串会话。
10. 类型检查、定向测试、构建、全量回归和真实 Electron 验收有记录，未执行的真实 Runtime 项明确标待验。

## 16. 实施任务拆分

| 编号 | 任务 | 优先级 | 依赖 |
|---|---|---|---|
| UCR-01 | 建立共享消息与成员契约、穷尽工具和投影测试 | P0 | R0 |
| UCR-02 | 统一成员主键、摘要与详情，修 Manager 资料映射 | P0 | UCR-01 |
| UCR-03 | 建立统一资料 Repository、保存 IPC 与 revision | P0 | UCR-02 |
| UCR-04 | 实现统一 ChatMessage 只读投影与原卡读取适配 | P0 | UCR-01 |
| UCR-05 | 扩展 ConversationComposer slots，替换群聊和任务讨论输入 | P1 | UCR-01 |
| UCR-06 | 抽取消息行、正文、用户气泡、系统行与块渲染器 | P1 | UCR-04 |
| UCR-07 | 四入口接入 Transcript，恢复原全部操作 | P1 | UCR-06 |
| UCR-08 | 建立 MemberProfilePanel，统一成员入口与右栏 | P1 | UCR-03 |
| UCR-09 | 统一成员目录缓存和异步竞态控制 | P1 | UCR-02 |
| UCR-10 | 明确 Manager 投递路径与成员 Runtime 优先级 | P0 | UCR-03 |
| UCR-11 | 迁移成员资料权威存储并清理临时适配器 | P1 | UCR-08 |
| UCR-12 | 加防退化检查、迁移测试和桌面视觉验收 | P1 | UCR-01～11 |
| UCR-13 | 完成真实 Runtime、续接和跨 Agent 联合验收 | 必须 | UCR-10、UCR-12 |

P0 表示后续工作的契约或正确性基础，不代表可以跳过 P1 直接合并。最终合并仍需满足 §15。

## 17. 竞品经验的取舍

### Rakazo：主要参考

采用：

- 统一消息信封与 `blocks[]`。
- 内容块判别联合。
- 单聊、群聊和侧边会话共用 Transcript/Composer。
- 最小结构 props 与回调查找。
- 跨入口共享连续署名和时间分隔纯函数。

舍弃：

- 数十种首版 block 和大型 `ask` 可选载荷。
- Web/Mobile 双套组件树。
- 可空字段加运行时 XOR 后再手写第二份 TS 类型。
- 对 TK-Money 无必要的多包 monorepo。

### OpenMausBot：选择性参考

采用：

- Manager 作为成员身份与能力扩展，聊天组件不另建一套。
- Record → DTO 的 `AssertExact/AssertSameKeys` 思路。
- 预分组 `TranscriptItem` 与纯函数测试。
- “一个产品、一个设置归属、一次性样式是问题”的设计约束。

舍弃：

- 单聊和群聊平行 Bubble/MessageList。
- 全可选 `WireMessage`。
- Composer 绑定完整 Bot/Group 聚合与全局 Store。
- 为复用而伪造完整领域对象。

## 18. 最终不变量

重构后的代码应让以下判断长期成立：

> 新增一种成员，不需要新增一套资料面板。  
> 新增一种会话入口，不需要新增一套输入框和消息气泡。  
> 新增一种消息内容，只需要扩展一个判别块及其渲染分支。  
> 新增一种成员能力，由宿主授权和能力分区表达，不复制成员类型。  
> 任何视图统一，都不能绕过原事实、权限、审批、费用、审计和恢复边界。
