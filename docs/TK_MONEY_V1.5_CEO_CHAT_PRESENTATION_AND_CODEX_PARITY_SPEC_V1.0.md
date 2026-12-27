# CEO 对话展示分层与 Orca 交互引擎适配收敛规格 V1.1

> **版本**：V1.1（文件名保留 `_V1.0.md` 以兼容既有链接）  
> **状态**：待实施；OI 系列实施前必须满足 §16.0 五条硬性契约与 OI-0 实测门禁  
> **基线**：TK-Money `46e921f`；Orca 参照 `99f17c31`（`/Users/em/tools/refs/orca`）  
> **触发证据**：S9 管家自主替补真机验收截图；EI-01～08 与 V0.2 集成复审  
> **关联文档**：`docs/TK_MONEY_AGENT_INTERACTION_TS_TO_RUST_MIGRATION_SPEC_V1.0.md`、`docs/TK_MONEY_AGENT_ENGINE_INTERACTION_REMEDIATION_PLAN_V0.2.md`、`docs/TK_MONEY_AGENT_ENGINE_REMEDIATION_V0.2_TASKBOOKS.md`  
> **V1.0 修订**：确定直接迁移 Orca TypeScript 代码作为交互引擎基础；保留内部 Adapter/Registry/Router；补充独立项目边界、语言中立国际化与协作低时延目标。  
> **V1.1 修订**：并入安全与边界评审，新增 §16.0 五条硬性契约（实际访问隔离、原生工具与 MCP 双层授权、CLI 登录态与 Home 锁真实所有权、Journal 敏感数据与 ack 语义、跨 backend 契约回归与真实 S9）；补入 Orca `99f17c31` 实测依赖闭包数据；改为先做 Codex 端到端垂直切片再决定 ACP/Journal/进程池迁移规模；Rust 不绑定替换时间；修正小样本 p95 口径。

## 1. 背景

S9 已证明 Manager 能在真实 Electron 中完成：发现成员模型不可用、诊断、创建替代 Agent、群内派工、成员交付、Manager 验收、关闭原请求和重复事件幂等。

同一截图也暴露了展示层问题：

- Manager 正文包含 action kind、项目 ID、成员 ID、回合 ID、消息 ID 和执行账本原文。
- 英文底层错误直接出现在 CEO 可见内容中。
- 邀请、委派、成员回复、Manager 回执和最终回复被平铺为多条技术消息。
- 零额外消费且已完成交付的问询仍显示醒目的生产预算未授权横幅。

这些问题来自宿主消息生成和投影方式。与此同时，S9 完整链路约 60 秒，说明交互体验不仅受模型生成速度影响，还受到多次 Manager 模型往返、串行派工、进程启动、恢复等待和正文延迟落库的共同影响。本规格将直接迁移 Orca TypeScript 交互代码，并同步收敛 CEO 展示与协作时延。

### 1.1 已确认的代码根因

1. `src/utility/bot/manager-runtime.ts` 的 `renderTurnMessage()` 将自然语言、`【本回合宿主记录】`、问题、警告、预算中断和回合错误拼成同一字符串。
2. `renderTurnActionFactsSection()` 直接输出 `action.kind → targetRef`，并原样引用最多 300 字的回执原因。
3. `src/utility/chat/chat-message-projector.ts` 对非 `message`、非卡片、非 handoff 的 Team 消息统一投影为 `status`，导致 `member_reply` 和 `manager_delegation` 也显示成“任务动态”。
4. 同一业务动作分别写入 `team_member_joined`、`manager_delegation`、`member_reply` 和 Manager `bot_message`，默认“全部”视图没有按义务或回合聚合。
5. `ProjectTeamChatPanel.tsx` 仅以 `!project.productionBudgetConfirmed` 决定预算横幅，没有读取当前动作是否真的需要费用授权。

## 2. 目标

### 2.1 用户目标

- CEO 默认只看到：结论、成员交付、需要决策的事项和下一步。
- 技术执行过程保留可核对性，默认折叠为一行活动摘要。
- 底层错误先按当前 locale 显示影响与可执行建议，原始诊断在详情中查看。
- 同一请求产生的邀请、派工、交付和验收可以按一个工作回合阅读。
- 未授权生产预算在不涉及花费时不持续抢夺注意力；真正被费用门禁阻断时仍明确提示。
- 新增界面文案可按用户 locale 显示；共享协议与投影函数不直接产出中文或英文字符串。
- Agent 协作热路径减少无收益的模型往返与冷启动，成员正文更早可见。

### 2.2 工程目标

- 保留原始消息、执行账本、审计、事件和授权语义。
- 优先在现有读侧投影层完成改造，旧消息无需数据修复即可改善。
- 新增展示 Block 使用稳定结构化字段，不在 React 组件中解析任意模型文本。
- 展示降级不得改变消息可见受众、任务限制范围或停止未确认语义。
- 直接迁移 Orca TypeScript 的 Adapter、Registry、Router、Codex/ACP 会话、Journal、背压和进程相关实现，而不是按描述重写一套相似状态机。
- 迁移代码放在独立交互引擎项目中，TK-Money 只通过 `agent-interaction/v1` 和薄客户端调用。
- 新增展示层建立可复用的类型化 i18n 基础设施；文案通过稳定 ID、参数和翻译资源解析。

## 3. 非目标

本规格不实施：

- 未经独立验收，放宽 Manager 授权、费用、权限、交付签收或风险核对规则；允许在不放宽这些边界的前提下调整恢复触发、动作组合和复核顺序。
- 修改费用授权、预算闸、四类受保护操作或浏览器来源授权。
- 删除账本 ID、审计字段、原始 provider frame 或技术日志。
- 改写数据库中已有的消息正文。
- 自动隐藏审批、决策、结果未知、停止未确认或交付待核验状态。
- 把 Orca TS 源码工作区、submodule 或源码 symlink 混入 TK-Money。
- 通过简单正则全局屏蔽英文、UUID 或所有技术词汇。
- 让 UI 去重替代宿主动作幂等；两者必须分别成立。
- 把 `approval.request` 当作唯一授权防线，或未证明可拦截/可约束的原生工具默认开放给受控工作。
- 为套用国际化把模型生成正文、用户输入、历史原文或交付物改写为 `copyId`（`copyId + values` 仅用于宿主产生的状态与界面文案）。
- 在完成 OI-0 依赖核验与 Codex 垂直切片前，承诺一次性全量搬迁 ACP、共享 Journal 与进程池闭包。
- 用 sidecar 进程内锁保护多进程共享的 CLI 登录目录，或假定环境变量注入可替代 CLI OAuth 登录态目录。
- 一次性翻译所有历史硬编码、模型回答、成员交付、错误原文和既有业务模块；本期只保证新增展示层及其基础设施可国际化。

## 4. 术语

| 术语 | 定义 |
|---|---|
| 事实层 | `bot_messages`、`team_messages`、`manager_action_ledger`、`manager_obligations`、`agent_session_events`、审计与运行日志 |
| 投影层 | `conversation-message-reader` 与 `ChatMessageProjector` 将事实转换为 `ChatMessage` / `ChatBlock` 的过程 |
| 工作回合 | 同一个 `obligationId` 下的请求、邀请、派工、成员交付、Manager 复核；无义务时退化为 `turnId` |
| 活动组 | 默认折叠的执行过程摘要，例如“已邀请文案替补并完成派工” |
| 诊断详情 | 脱敏后的原始错误、动作 ID、协议方法和 provider frame；不改变事实，仅改变默认可见性 |
| 展示去重 | 在同一工作回合内隐藏完全相同且已可见的重复正文；数据库记录不变 |

## 5. 设计原则

1. **事实只写一次，多种视图按需读取。** 账本继续保存 ID 与原文，CEO 正文不再承担审计序列化职责。
2. **正文、活动、审批、诊断分离。** 每类信息有独立 Block 和默认视觉权重。
3. **失败先讲影响和下一步。** 技术细节必须可展开，不能简单删除。
4. **折叠不等于降权。** `result_unknown`、`permission_denied`、审批请求和停止未确认始终保持可见状态摘要。
5. **无结构证据时不猜测。** 无法识别的旧文本原样显示，禁止投影后变成空消息。
6. **分页与权限先于聚合。** 不重排持久化 `seq`，不跨受众合并，不为凑组读取当前查看者不可见的消息。
7. **先读侧，后评估持久化。** 本期不新增数据库字段，不提升 `SCHEMA_VERSION`。
8. **协议语言中立。** 共享类型、utility 投影和宿主分类器只输出 `copyId + values`；中文与英文均属于 renderer 翻译资源。
9. **先直接搬代码，再做行为优化。** 第一阶段保留 Orca 内部接口、状态机和 fixture；只有通过对应测试后才调整背压、重试、恢复或缓存策略。

## 6. 目标架构

```mermaid
flowchart TD
    A[ManagerTurnResult / Receipts] --> F[事实层]
    B[Team messages / Member turns] --> F
    C[Obligations / Session events / Audit] --> F
    F --> R[ConversationMessageReader 批量装配]
    R --> P[ChatMessageProjector]
    P --> N[正文 Block]
    P --> G[活动组 Block]
    P --> D[失败与诊断 Block]
    P --> K[审批 / 计划 / 交付卡]
    N --> V[项目聊天与私聊视图]
    G --> V
    D --> V
    K --> V
```

关键约束：

- `manager-runtime.ts` 可以继续生成兼容文本，供旧客户端、搜索和导出使用。
- 新展示逻辑集中在投影层；React 不直接读取 Manager 账本或数据库。
- 后续若增加 `presentation_json` 持久化，必须另立迁移规格；本期不依赖它。

### 6.1 直接迁移 Orca TS 的整体结构

```mermaid
flowchart TD
    H[TK-Money Host / Manager] -->|agent-interaction/v1| C[AgentInteractionClient]
    C --> S[Independent Sidecar]
    S --> R[Orca Registry + Router]
    R --> X[CodexStructuredSessionAdapter]
    R --> A[AcpStructuredSessionAdapter]
    X --> J[Orca Journal / Backpressure / Process]
    A --> J
    J --> M[HostBridge]
    M -->|events / approvals / projections| H
    H --> P[ConversationMessageReader + Projector]
    P --> V[CEO 对话 UI]
```

约束：

- `CodexStructuredSessionAdapter` 直接走 Codex App Server；`AcpStructuredSessionAdapter` 负责 ACP 引擎及 dialect。两条路径并存。
- Sidecar 内部保留 Orca `StructuredAgentSessionAdapter`、Registry 和 Router，不先改造成一套新的简化接口。
- `agent-interaction/v1` 只暴露宿主需要的窄协议，使未来 Rust 实现无需复制 Orca 的全部内部类型。
- Sidecar 源码、依赖和 conformance 位于独立 `agent-interaction` 仓库；TK-Money 只消费版本化发布物。

## 7. 共享展示契约

在 `src/shared/chat/contracts.ts` 增加以下只读展示类型。字段命名可在实施时按仓库风格调整，语义不得削弱。

```ts
export type ChatCopyValue = string | number
export type ChatCopyId = `chat.${string}`

export interface ChatCopy {
  id: ChatCopyId
  values?: Readonly<Record<string, ChatCopyValue>>
}

export type ChatActivityStatus =
  | 'succeeded'
  | 'pending'
  | 'failed'
  | 'unknown'

export interface ChatActivityItem {
  key: string
  label: ChatCopy
  status: ChatActivityStatus
  summary: ChatCopy
  detail: string | null
  source: {
    kind: 'manager_action' | 'team_message' | 'member_turn'
    id: string
  }
}

export interface ChatFailurePresentation {
  failureKind: import('../engine-failure').EngineFailureKind
  title: ChatCopy
  summary: ChatCopy
  nextAction: ChatCopy | null
  detail: string | null
}

export type ChatPresentationAnchor =
  | { kind: 'obligation'; id: string; role: 'request' | 'delegation' | 'reply' | 'review' | 'activity' }
  | { kind: 'turn'; id: string; role: 'delegation' | 'reply' | 'review' | 'activity' }
```

新增 Block：

```ts
| {
    kind: 'activity_group'
    title: ChatCopy
    items: ChatActivityItem[]
    collapsedByDefault: true
  }
| {
    kind: 'failure_notice'
    failure: ChatFailurePresentation
    diagnosticCollapsedByDefault: true
  }
```

`ChatMessage` 增加可选读侧锚点：

```ts
presentationAnchor?: ChatPresentationAnchor | null
```

### 7.1 契约约束

- `source.id` 和 `key` 用于展开状态、测试和定位，不默认显示。
- `label`、`summary`、`title` 和 `nextAction` 均为语言中立的 `ChatCopy`，不得在 utility 中填中文或英文句子。
- `ChatCopy.id` 使用稳定命名空间，例如 `chat.activity.memberInvite.label`、`chat.failure.modelUnavailable.title`。
- `values` 只放可核对的业务参数，如成员显示名、数量和重置时间；不得放 HTML、密钥或整段原始错误。
- 翻译后的 summary 只写状态与业务对象，不写内部 ID。
- `detail` 可以包含 ID 和技术原因，但必须已经脱敏。
- `failureKind` 使用现有 `EngineFailureKind`，不得另建一套平行错误枚举。
- `presentationAnchor` 只存在内存投影和 IPC 视图，不写回事实表。
- 所有新 Block 必须加入 `assertNever`、preview、presentation、renderer 和测试样例的完整分派。

### 7.2 国际化基础设施与 locale 解析

当前仓库没有统一 i18n 框架或翻译资源目录。本期建立轻量、类型化的基础设施，不新增运行时依赖：

```text
src/shared/chat/copy.ts                  # ChatCopy / ChatCopyId / values 类型
src/renderer/src/i18n/catalog.ts         # 资源键与 locale 类型
src/renderer/src/i18n/locales/zh-CN.ts   # 中文资源
src/renderer/src/i18n/locales/en-US.ts   # 英文资源及最终回退
src/renderer/src/i18n/translate.ts       # 插值、复数与缺失键回退
src/renderer/src/i18n/I18nProvider.tsx   # React locale 上下文
src/renderer/src/i18n/locale-settings.ts # 用户语言设置与持久化
```

规则：

1. `translate(copy, locale)` 接收完整 `ChatCopy`，utility 和 shared 不 import React 或 locale 资源。
2. 初始 locale：用户显式设置优先，其次 `navigator.language`；中文区域映射 `zh-CN`，其它区域使用 `en-US`。
3. 设置页提供“Language / 语言”选择，切换后无需重启或重新发送消息。
4. 设置保存在 renderer 本地用户偏好中，不写项目数据库，不影响项目成员各自的语言。
5. 缺失翻译时按“当前 locale → `en-US`”回退；开发环境记录缺失 `copyId`。两个目录都缺键属于测试失败，不允许把中文硬编码作为隐藏兜底。
6. 文案插值只替换 `{{name}}` 形式的参数；React 以纯文本渲染 values，不解析其中 HTML。
7. 日期、时间、数字和货币分别使用 `Intl.DateTimeFormat`、`Intl.NumberFormat` 与显式币种；复数使用独立资源键和 `Intl.PluralRules`。
8. 所有可访问性文案、按钮、展开状态、预算提示和错误建议同样使用 `ChatCopy` 或同一 catalog。
9. 原始诊断详情保留源语言，不做机器翻译；其标题和操作按钮仍本地化。
10. 历史消息、模型自然语言回答、成员交付和用户输入保持原文，不做静默翻译或覆盖。

## 8. Manager 文本投影规则

新增纯函数模块，建议为：

- `src/utility/chat/manager-turn-presentation.ts`
- `src/shared/chat/engine-failure-copy.ts`

### 8.1 可识别的宿主段落

仅识别宿主固定标题：

- `【本回合宿主记录】`
- `【需要你确认】`
- `【需要说明】`
- `【本回合预算耗尽：...】`
- `【回合中止】...`

处理规则：

| 段落 | 默认投影 |
|---|---|
| 首个自然语言段 | `text(format='markdown')` |
| 本回合宿主记录 | `activity_group`，默认折叠 |
| 需要你确认 | 保持可见；已有审批/决策卡时避免重复长文 |
| 需要说明 | 保持可见，视觉权重低于正文 |
| 本回合预算耗尽 | `failure_notice` 或警告摘要，不能隐藏未完成事项 |
| 回合中止 | `failure_notice`，诊断默认折叠 |

无法完整识别的段落保留为原始 `text`，不得丢弃或重排。

### 8.2 活动条目映射

| 原始 action kind | label copyId | summary copyId |
|---|---|---|
| `team_member_invite` | `chat.activity.memberInvite.label` | `chat.activity.memberInvite.applied` |
| `delegate_member_work` | `chat.activity.delegateWork.label` | `chat.activity.delegateWork.applied` |
| `assign_member_work` | `chat.activity.assignWork.label` | `chat.activity.assignWork.applied` |
| `review_delivery` | `chat.activity.reviewDelivery.label` | `chat.activity.reviewDelivery.applied` |
| `request_approval` | `chat.activity.requestApproval.label` | `chat.activity.waitingCeo` |
| `request_decision` | `chat.activity.requestDecision.label` | `chat.activity.waitingCeo` |
| 其它 kind | `chat.activity.generic.label` | `chat.activity.generic.status`，通过 values 传动作标签与状态 |

状态映射：

- 已生效且无需等待：`succeeded`。
- 等 CEO、等在途回合结束：`pending`。
- rejected/conflict/执行失败：`failed`。
- 无法确定：`unknown`，摘要使用 `chat.activity.status.unknown`，翻译资源表达“结果待核对”。

### 8.3 旧消息兼容

- 含完整宿主段落的旧 `bot_messages.text` 同样拆分。
- 模型自己伪造的 `【管理动作回执】` 仍由现有 `stripMachineReceiptText()` 处理。
- 投影拆分只作用于宿主已生成的固定标题；普通 Markdown 标题不触发。
- 复制正文默认只复制自然语言；活动详情提供单独“复制诊断”。
- 全文搜索和导出仍读取原始事实文本，不因折叠丢数据。

## 9. Team 消息投影修正

在 `ChatMessageProjector.projectTeamMessage()` 中，按 `sourceKind` 显式分派，禁止继续落入统一 `status` 兜底。

| sourceKind | 新投影 |
|---|---|
| `member_reply` | `text(markdown)` + artifact refs；作者必须为真实 Agent 成员 |
| `manager_delegation` | Manager 作者的精简委派活动；@ 目标保持可见，完整 instruction 放详情 |
| `team_member_joined` | 单行系统里程碑，可并入同义务活动组 |
| `team_member_deactivated` | 单行系统里程碑；停止未确认时保持警告 |
| `delegation_failed` | `failure_notice`，作者保持系统，回复关系不变 |
| `bot_message` | 按第 8 节处理 Manager 文本与卡片 |
| `message` / `quote` | 保持现有正文行为 |
| 其它系统事实 | 保持安静状态行，不自动改成成员发言 |

必须保留：

- `authorKind`、`authorMemberId` 和成员显示名。
- `replyToId`、mentions、taskId、runId、artifact refs。
- restricted/private/control 的受众过滤。
- 原始 `seq` 与增量游标。

## 10. 工作回合聚合与展示去重

### 10.1 锚点解析优先级

1. 通过 `manager_obligations` 及其 links 批量解析 `obligationId`。
2. 无义务时，通过 `member_work_turns`、`sourceId` 或会话事件解析 `turnId`。
3. 两者都不可核对时不分组。

`conversation-message-reader` 必须批量加载关联记录，禁止每条消息一次 SQL 或一次 IPC。

### 10.2 分组规则

- 只组合同一项目、同一会话、同一受众且相邻的可见消息。
- 分组不改变源消息顺序；同一义务可形成多个相邻组段。
- 不跨分页移动消息，不改变 cursor、hasMore 或增量同步。
- 深链指向折叠消息时，自动展开目标组并滚动到目标行。
- 用户请求、正式卡片和需要 CEO 处理的事项不能仅存在于折叠详情中。
- “讨论”过滤显示自然语言、成员回复和可见结论。
- “任务动态”显示完整活动组和系统里程碑。
- “全部”显示正文、成员交付、正式卡片及折叠活动组。

### 10.3 重复交付正文

仅当全部条件满足时允许展示去重：

1. 同一 `obligationId`。
2. 成员完整回复已在当前可见时间线出现。
3. Manager 后续正文包含逐字完整的成员正文。
4. 成员正文长度至少 80 个字符。
5. 替换后保留 Manager 自己的验收结论和指向成员回复的链接。

替换内容使用 `ChatCopy { id: 'chat.delivery.fullTextAbove', values: { messageId } }`，由 renderer 输出带链接的本地化提示。

禁止：

- 模糊匹配、相似度匹配或删除普通引用。
- 跨义务、跨任务、跨受众去重。
- 修改数据库正文。
- 因去重隐藏失败差异、修订版本或 artifact refs。

## 11. 失败文案与诊断

新增共享纯函数：

```ts
presentEngineFailure(
  failure: Pick<EngineFailureSummary, 'kind' | 'message' | 'code' | 'retryable'>
): ChatFailurePresentation
```

每个 kind 至少生成 `chat.failure.<kind>.title`、`chat.failure.<kind>.summary`、`chat.failure.<kind>.nextAction` 三组 `ChatCopy`。下表列出 `zh-CN` 资源要求；`en-US` 必须提供语义等价的完整资源，而不是在代码中保留中文字符串。

| failureKind | zh-CN title 资源 | zh-CN nextAction 资源 |
|---|---|---|
| `schema_incompatible` | 引擎输出格式不兼容 | 宿主将保留结构校验；可查看诊断后重试兼容输出 |
| `rate_limited` | 引擎暂时限流 | 按提示等待；已有退避计划时显示下次时间 |
| `engine_not_installed` | 未找到所需引擎 | 选择已安装引擎或完成安装 |
| `engine_unavailable` | 当前引擎不可用 | 查看可用替代引擎或检查连接 |
| `quota_exhausted` | 引擎账号额度已用完 | 选择其他已授权引擎，或等待额度恢复 |
| `auth_required` | 需要重新登录或配置密钥 | 打开对应引擎设置完成认证 |
| `permission_denied` | 当前操作需要额外授权 | 查看审批或决策卡 |
| `model_unavailable` | 所选模型不可用 | 选择可用模型；保留原请求供替代成员接手 |
| `agent_execution_failed` | 成员未能完成本次执行 | 查看失败原因、重新派工或选择替代成员 |
| `result_unknown` | 请求结果尚未确认 | 先核对执行记录，确认前不要重发 |
| `timeout` | 本次调用超时 | 确认原回合已停止或隔离后再重试 |
| `cancelled` | 本次请求已取消 | 需要时由用户明确重新发起 |
| `unknown` | 引擎未能完成本次请求 | 展开诊断或交由 Manager 继续核对 |

规则：

- `result_unknown` 永不显示“直接重试”。
- `cancelled` 使用中性样式，不显示成系统故障。
- `permission_denied` 和认证失败必须提供实际入口。
- `detail` 使用宿主脱敏摘要；renderer 不接收未脱敏 token、Authorization、Cookie 或 API Key。
- 技术诊断默认可展开，包含 runtime、kind、code、协议方法和原始脱敏原因。

## 12. 预算状态展示

### 12.1 状态拆分

将“项目生产预算未确认”和“当前动作需要 CEO 处理费用授权”分开：

```ts
type ConversationBudgetAttention =
  | { state: 'none' }
  | { state: 'informational'; copy: ChatCopy }
  | { state: 'action_required'; copy: ChatCopy; approvalId?: string }
```

### 12.2 展示规则

- `informational`：在项目头部或状态栏显示低权重标记，不在输入框上方持续显示黄色横幅。
- `action_required`：保留输入框上方警告，并提供审批/设置入口。
- 只有真实费用门禁拒绝、待审批费用动作或当前付费请求才能进入 `action_required`。
- 免费/订阅问询、零额外消费替代流程和已完成的无花费请求保持 `informational`。
- S9 成功交付后默认不出现预算横幅。
- 不修改宿主费用闸；隐藏横幅不得让被阻断动作看似已执行。

## 13. UI 与交互要求

新增组件建议：

- `ActivityGroupDisclosure.tsx`
- `FailureNotice.tsx`
- `DiagnosticDisclosure.tsx`

要求：

- 活动组默认一行，使用 `chat.activity.groupSummary` 和 `{count}` 等参数；`zh-CN` 示例为“执行过程 · 邀请成员并派工 · 2 项”，`en-US` 示例为“Activity · Member invited and delegated · 2 items”。
- 展开后可查看每条动作的状态、业务摘要和脱敏详情。
- 失败摘要保持可见，诊断详情默认折叠。
- 成员回复使用正常成员身份和正文排版，不再使用“任务动态”标签。
- 正式卡片保持现有视觉层级和按钮状态。
- 展开状态按 group/block key 记住；消息 revision 改变不能错误复用到另一义务。
- 支持键盘展开、Escape/Tab 正常导航、`aria-expanded`、可见焦点和屏幕阅读器摘要。
- 折叠时屏幕阅读器也不朗读内部 ID 和详情。
- 1083px 最小窗口宽度下不遮挡输入框、审批按钮和群成员侧栏。

## 14. 权限、安全与数据保留

- 投影在受众过滤之后执行；禁止先聚合再过滤导致私密信息进入团队视图。
- `private` 仅 CEO 与 Manager 可见的规则不变。
- restricted task 的引用、交付、诊断和活动详情沿用现有撤权逻辑。
- 原始诊断可以包含 ID，但不能包含密钥、token、Cookie 或未脱敏认证头。
- 折叠、去重和分组只影响 UI，不改变审计、导出、搜索、回执核对和重试输入。
- 停止未确认、结果未知和经营指标待核验不能因视觉简化改成成功。
- 发生投影异常时回退该条消息的原始可见文本，并记录脱敏诊断，不能清空整个时间线。

## 15. 工作包与文件边界

### CP-0：共享 Block 与 Manager 文本拆分

主要文件：

- `src/shared/chat/contracts.ts`
- `src/shared/chat/copy.ts`
- `src/shared/chat/presentation.ts`
- `src/shared/chat/preview.ts`
- `src/renderer/src/i18n/`（provider、catalog、locales、translate、locale settings）
- `src/utility/chat/manager-turn-presentation.ts`
- `src/utility/chat/chat-message-projector.ts`
- `src/renderer/src/components/chat/MessageBlockRenderer.tsx`

交付：语言中立的活动组与失败 Block、旧 Manager 文本投影、完整分派与 preview；`zh-CN` / `en-US` catalog、语言切换、插值和回退。

### CP-1：成员身份、错误文案与预算状态

主要文件：

- `src/shared/chat/engine-failure-copy.ts`
- `src/shared/engine-failure.ts`（仅复用类型，不另建分类）
- `src/utility/chat/conversation-message-reader.ts`
- `src/renderer/src/components/board/ProjectTeamChatPanel.tsx`
- 新展示组件及现有状态选择器

交付：`member_reply` / `manager_delegation` 正确身份、13 类失败文案、预算信息与行动状态分离。

### CP-2：义务聚合与精确去重

主要文件：

- `src/utility/chat/conversation-message-reader.ts`
- `src/utility/chat/chat-message-projector.ts`
- `src/shared/chat/contracts.ts`
- 项目聊天分组选择器与展示组件

交付：obligation/turn 锚点、相邻分组、深链展开、同义务完整正文精确去重。

### CP-3：真机 UX 验收

主要文件：

- 复用现有 S9 Playwright 验收脚本或新增独立 UX 场景脚本。
- 证据输出到 `artifacts/ceo-chat-presentation-v1/`，不跟踪大型二进制文件。

交付：默认视图、展开详情、讨论过滤、任务动态、预算阻断和无花费完成等截图及机器断言；核心场景分别提供 `zh-CN` 与 `en-US` 证据。

## 16. Orca TS 直接迁移与协作低时延工作包

这些工作包与 CP-0～CP-3 组成同一交付计划。直接迁移和展示分层分别验收，授权、预算、成员、任务及业务数据库仍归 TK-Money。展示分层（CP-0～CP-3）不依赖 sidecar，先行实施与独立验收。

### 16.0 V1.1 五条硬性契约（OI 系列实施前置门禁）

以下五条适用于所有 backend（`legacy` / `agent-interaction-ts` / 未来 `agent-interaction-rs`）。**Sidecar 是能接触敏感数据、持有受限能力的执行组件，不因“不属于业务层”而被视为天然可信或无副作用。**

#### H1. 实际访问隔离（不只是“不写库”的约定）

> TK-Money 是业务数据库的唯一权威写入方。Sidecar 和底层 Agent 只获得完成当前会话所必需的文件、工具与网络权限，**不直接持有业务数据库路径、数据库连接或通用业务目录写权限**。

落地与验收要求：

- Sidecar 进程启动参数、环境变量与可读工作目录中**不下发 `ade.sqlite` 路径**；sidecar 进程的工作目录限定为独立技术运行目录，项目文件访问通过受控 cwd 与沙箱策略按会话授予。
- 每个会话明确隔离的工作目录；不同项目/成员的原生会话不得默认共用可写工作区或共享可写配置目录。
- 临时 MCP 凭证限定 **sessionId + generation/attemptId + 工具范围 + 有效期**；延续当前 TK-Money 已有实践：每次新建/续接随线程配置重签 HTTP MCP 令牌（内存持有，不写日志、不落库），不修改用户全局 `config.toml`。
- 原生 shell、文件、网络工具与引擎自带 MCP 的绕过路径必须显式处置：
  - 当前 Codex 会话基线（`codex-app-server-session.ts`）：线程配置固定 `approvalPolicy: 'never'` + `sandbox: 'read-only'`，并通过 `CODEX_TRIM_BUNDLED_TOOLS_ARGS`（`mcp_servers={}`、`features.apps=false`）裁剪自带 MCP/apps，宿主工具仅经宿主签发的 HTTP MCP 注入；`handleApprovalRequest` 经 `onPermission` 回调宿主，无回调、回调异常或 optionId 不匹配一律 fail-closed 拒绝（源码顶部“审批一律拒绝”注释早于回调实现，以实际 fail-closed 回调行为为准）；`codex-workspace-adapter-probe.ts` 实测模型可见工具，发现未授权原生工具即判失败。
  - 迁移后 sidecar 与候选 adapter **必须保留上述沙箱、裁剪、令牌重签、fail-closed 审批与工具探测**，并用真实 Codex 版本复测（不得仅因上游 Orca 默认配置不同而退回更宽权限）。
- 操作系统级强制机制按平台如实记录（macOS Seatbelt/沙箱参数、Linux namespace/seccomp 或引擎自身沙箱、Windows 受限令牌/ACL）；没有 OS 强制能力的平台不得宣称“已硬隔离”，须通过关闭原生工具或宿主代理执行弥补。
- 跨平台复测项：原生 shell 尝试读取 `ade.sqlite`、读取其它项目目录、写入未授权路径、直连未授权网络、调用引擎自带 MCP，均应被阻断或未被暴露。

#### H2. 原生工具与 MCP 的双层授权

`approval.request` / `host/approval` 只是授权链的一环。引擎原生工具（shell、文件、网络）与 TK-Money MCP 工具分两层控制：

| 调用层 | 强制控制点 | 不可依赖的假设 |
|---|---|---|
| 引擎原生工具 / 原生 shell / 原生文件 | 沙箱策略（read-only 或显式工作区写范围）、可用工具白名单、原生审批请求回调、真实工具暴露探测 | 不能假设引擎会为所有操作发审批请求；不能假设所有引擎支持可拦截审批协议 |
| TK-Money MCP 工具 | **MCP 入口每次调用独立校验**成员身份、项目、资源范围、Grant、参数、预算与有效期，并核对回执 | 不能因 sidecar 已批准或宿主曾收到 `approval` 请求就跳过 MCP 入口复检 |

硬性规则：

1. **未证明能够拦截或约束的原生能力，默认不得用于受控工作**（fail-closed）。
2. 受保护业务动作只能由宿主 MCP 执行；原生工具若存在等价副作用能力（例如原生写文件绕过审批直接改交付物），要么沙箱阻断，要么按工具契约显式建模并重新核验。
3. 审批决定绑定并校验：`sessionId`、`generation`、`attemptId`、工具名、资源标识、参数摘要（digest）、授权版本（grant/authz version）、签发时间与过期时间。旧回合、旧 generation、参数被修改或已撤销的批准一律无效；`allow_session` 也必须受 `generation` 与授权版本约束。
4. 引擎不支持原生审批拦截时，只能通过收窄沙箱/关闭原生工具达到等价控制，协议中如实声明能力限制。

#### H3. API Key、CLI 登录态、共享目录与 Home 锁的真实所有权

区分三类凭据与状态，不能用“密钥全部由宿主保管”一刀切：

| 凭据 / 状态 | 所有权与生命周期 | 存储与下发方式 |
|---|---|---|
| TK-Money 自建 API Key、Base URL、第三方模型服务凭据 | TK-Money 密钥存储独占写入与轮换 | 按会话/runtime 下发到 sidecar 受控环境，不进入事件正文、日志或诊断 |
| TK-Money HTTP MCP 短期凭证 | TK-Money 每次会话/续接签发与吊销 | 线程级内存配置下发，绑定会话与有效期 |
| CLI 自管 OAuth 登录态（Codex `auth.json`、Claude 凭据等） | CLI 自身读写与刷新；宿主负责**使用范围、隔离目录、文件权限与生命周期**，不假设可完全由宿主环境变量替代 | 明确 `CODEX_HOME`（或引擎对应 home）是按项目隔离还是受控共享；由宿主指定目录、权限位与清理策略 |

Home 锁与常驻会话规则：

- 当前 TK-Money `codex-home-lock.ts` 使用原子 `wx` 锁文件 `.tk-money-exec.lock`（PID 存活判定 + token 校验防误删，已具备**跨进程**互斥），但**只覆盖一次性 `codex exec` spawn，明确不锁常驻 app-server/ACP 会话**。
- 迁移后必须满足：
  1. 锁协议、锁文件目录与文件名由 TK-Money 与 sidecar **共同遵守同一套实现与路径**，禁止 sidecar 另建私有锁文件目录导致 legacy 与 sidecar 互相看不见。
  2. 一次性 `exec`、常驻 app-server/ACP 的**令牌刷新窗口**都纳入互斥策略（例如常驻进程启动/刷新凭据前获取同一 Home 锁，或统一由单一 owner 进程串行执行刷新）；若引擎不支持刷新前外部加锁，须通过单 owner 代理或隔离 Home 避免并发刷新 `refresh_token_reused`。
  3. 常驻进程共享 `CODEX_HOME` 时必须声明共享矩阵：哪些进程可共享、谁负责刷新、sidecar 重启后如何接管、legacy 与 sidecar 双轨并存期间如何避免同时刷新同一账号。
  4. 锁超时返回明确错误（如 `CODEX_HOME_LOCK_TIMEOUT`），绝不无锁裸跑并发刷新。

#### H4. Journal 敏感内容、`journalAck` 语义与恢复核验

“技术 Journal”不等于“不含业务敏感信息”。prompt、模型回复、工具参数、文件路径、网页内容与个人信息都可能进入事件流。

数据分级与存储规则：

- **实时流专用（默认不落盘）**：高频 text/thought delta（`durable=false`）、临时光标、可合并的进度事件。仅在宿主内存做 50～100ms 合并与 checkpoint。
- **协议控制事实（持久化最小集）**：turn 状态变迁、工具请求/回执索引与状态、审批决定元数据、错误分类、终态、停止回执、ID 映射与恢复游标。
- **可能含敏感正文的 durable 事件**：默认只存**脱敏摘要 + 内容哈希 + 受控引用（ref）**；确需持久化原始内容时，写入受限诊断存储而非默认业务库正文，并遵守下述访问与保留规则。

`agent-interaction.sqlite` 治理要求：

- 文件与目录权限 `0600`/`0700`（POSIX）；静态加密优先使用 OS 密钥环/宿主信封密钥保护敏感字段，或在威胁模型中说明未加密原因与文件权限边界。
- sidecar 只写协议必需字段；宿主侧业务正文仍由宿主写 `ade.sqlite`。禁止两边重复落全量敏感正文。
- 明确保留期限（默认技术 Journal 短于业务账本，例如 7～30 天滚动清理，可配置），提供清理任务与积压上限。
- **项目删除、账号退出登录、用户数据导出与备份**四类入口必须有显式行为：项目删除同步清理该项目关联 Journal 与诊断引用（或匿名化并记录）；退出登录吊销会话凭证并停止关联会话；导出/备份默认不包含未脱敏技术 Journal，除非用户显式选择诊断导出。

`journalAck` 与 `host/event/append` ack 的精确语义：

> ack 只表示**宿主已按规则持久化（或已接收并登记去重游标）该协议事件**。它不表示业务交付已签收、任务已完成、费用已确认或经营目标已达成。

身份映射与恢复核验分工：

| 身份 | 生成/负责方 |
|---|---|
| 项目、任务、成员、`hostSessionId`、业务消息 ID | TK-Money |
| 宿主回合 `attemptId`、`generation` | TK-Money（单调/随机唯一，重启不重用） |
| 引擎原生 thread / session / turn ID | 对应引擎生成，经事件回传 |
| 双方 ID 映射、恢复游标、`nativeHandle` 与 generation 绑定 | sidecar 维护并在 `session/open`/`recover` 响应中完整上报宿主核对 |
| 事件能否影响当前业务回合 | **宿主**按 `sessionId + generation + attemptId + 来源归属` 判定；`attribution=unknown` 或旧 generation 事件只进诊断，不改业务状态 |

sidecar 重启后恢复规则：

- 不能因为 `nativeSessionId` 字符串相同就认定恢复成功。`session/recover` 必须返回 `resumeProof`：原生线程存在性核验结果（如 `thread/resume` 成功回执或等价 RPC 证据）、最后确认的 turn ID / 终态、已消费游标与未闭合工具调用列表。
- 区分 `resumed`（确认续接同一原生线程）与 `recreated`（原线程失效后新建）与 `unrecoverable`；后两者不得把旧 `threadId` 伪报为新会话记忆连续，宿主决定是否以摘要重建上下文。
- 恢复后发现的“在途未确认外部动作”保持 `result_unknown`，先对账后处理，绝不自动重放。

#### H5. 跨 backend 契约回归与真实 S9 门禁

上一轮在 `dev` 已修复的能力必须沉淀为**跨 backend conformance 契约测试**，在 `legacy` 与 `agent-interaction-ts`（未来含 `-rs`）上跑同一套场景，防止切换 backend 后回退：

| 能力 | 必须保留的行为（测试断言） |
|---|---|
| 取消时机 | 请求发送前已取消时，绝不派发 `session/send` 或 `turn/start`；已发送则按协议 cancel 并跟踪回执 |
| 回合隔离 | 旧 turn / 旧 generation 的事件与迟到回复不能结束或污染新回合正文与状态 |
| 会话恢复 | 区分实际续接（`resumed`）与新建（`recreated`），不能仅凭 ID 字符串判定；续接配置（MCP 令牌等）重新下发并核实 |
| MCP 握手就绪 | 按**真实工具发现结果**（列出预期工具）判定就绪，处理 MCP 通知时序竞争与轮询超时预算；未就绪不得静默发送需要工具的提示词 |
| 错误分类 | 优先使用结构化终态/结构化错误码判定原因，普通 stderr 警告或启动横幅不得掩盖真实失败（quota、auth、model_unavailable 等） |
| 结果未知与恢复 | 结果不明先对账；重试/恢复不越过模型指定、工具权限和预算约束；`result_unknown` 不自动重发有副作用请求 |
| 日志与诊断脱敏 | 日志与错误事件默认脱敏 API Key、Bearer token、Cookie、`auth.json` 内容；原始诊断访问受权限控制且限长 |
| 预检与派工同源 | 计划预检、任务选择、实际派工与恢复阶段使用同一套成员及 Runtime 解析规则（消除 G14 双轨） |
| 停止判决 | 未确认停止（根回合未确认结束或进程树未清空）时，UI 与状态机均不得显示“已安全停止”；协议返回四级停止状态 |

跨 backend 业务门禁：迁移后的候选 backend 必须重跑**真实 S9 九项自主替补验收**（原文案写手失效 → 管家诊断 → 查团队/引擎 → 授权内创建替代 Agent → 群内 @ → 交付 → 管家复核 → 原请求关闭 → 幂等不重复建人派工），并覆盖授权、MCP 工具握手、跨重启记忆与原生 session 连续性核验。仅通过假引擎协议单元测试不得视为通过。

### OI-0：独立项目、上游快照与可核验迁移清单（先核验后搬码）

在独立 `agent-interaction` 仓库中：

- 固定 Orca `99f17c31cc7728076669424de344a822e7bd67e1` 作为首个上游快照，保存 commit、来源路径和文件 SHA-256 清单；本地只读参照 `/Users/em/tools/refs/orca`。
- 保留 MIT License（`Copyright (c) 2026 Lovecast Inc.`，已核对 LICENSE 原文）、`THIRD_PARTY_NOTICES` 和修改标记。
- 建立独立 `package.json`、锁文件、CI、测试和版本发布；禁止 submodule、`file:`、相对路径源码 import 或源码 symlink 引入 TK-Money。

**OI-0 必须产出的五张可执行清单（未完成不得进入 OI-1 批量搬码）**：

1. **许可证与第三方包清单**：Orca MIT 许可覆盖范围、`src/packages/*`（如 `@orca/process-host` 为 `private: true` 工作区包）及 npm 外部依赖许可证（含传递依赖）。
2. **纯协议依赖 vs 桌面/状态耦合清单**：标注每个候选文件依赖的是纯协议类型，还是 Orca 桌面状态（Electron IPC、BrowserWindow、PTY/xterm、SSH）、Orca 数据库/ai-vault、托管账户（managed home）、hooks/trust、遥测或全局设置。
3. **与 TK-Money 现有能力重叠对照表**：逐项标出 `替换` / `适配` / `暂时保留 TK-Money 现有实现`，覆盖 Codex App Server 会话、MCP HTTP 宿主与令牌重签、Home 锁、工具暴露探测、错误分类、停止判决、跨重启记忆。不得因迁移而丢失 §16.0 H5 已列的已修复行为。
4. **替换/适配决策表与回退策略**：每个迁入模块指明替代 legacy 的哪部分，哪些暂时由 legacy 承载（例如第一阶段 One-shot CLI 继续走 `RuntimeInteractionSpec`）。
5. **fixture 可运行清单**：每项迁入测试 fixture 在独立仓库 lockfile 下能否直接 `vitest run` 通过，列出环境依赖（真实 Codex 二进制、平台、shell）和跳过原因。

**V1.1 已实测的依赖闭包事实（OI-0 输入证据，非最终结论）**：

在 `/Users/em/tools/refs/orca`（HEAD = `99f17c31...`）按相对 import 静态追踪实测：

| 起点 | 含 `import type` 全图闭包 | 剔除 `import type`/`export type` 的运行时闭包 | 运行时外部包 | `electron` 引用 |
|---|---:|---:|---|---:|
| `StructuredAgentSessionAdapter` + `StructuredAgentRegistry` + `adapter-router` | 13,158 文件（含 203 个文件 import electron、`node-pty`、`ssh2`、xterm 等） | **51 个文件** | 仅 `zod` | **0** |
| `codex-structured-agent-definition.ts`（launch 定义） | 1,440 文件 | **67 个文件** | `@orca/process-host`（3 个子路径）、`ws`、`zod` | **0** |
| `acp-structured-session-adapter.ts` | 更大（含大量跨域类型与值依赖） | **1,639 个文件** | `@orca/process-host` 多个子路径、`ws`、`diff`、`jsonc-parser`、`smol-toml`、`@noble/hashes` 等 | 直接闭包 0（含 `acp-shared-server-pool`） |

由实测得出三条硬性迁移规则：

1. **闭包分析必须区分 `import type` / `export type` 与运行时 import**。1,141～13,156 的膨胀主要来自类型引用图（如 `journal-types.ts` 全图 1,141 文件，剔除 `import type` 后仅 **4 文件**），编译期 `import type` 会被擦除；OI-1 的文件复制脚本和依赖清单以运行时闭包为搬码基线，类型声明按需抽取最小类型子集，不按全图复制文件。
2. **`@orca/process-host` 不能假设 npm 可装**：它是 Orca 内部 `private: true` 工作区包（`src/packages/process-host`），package.json 使用自定义 `exports` 条件 `orca-source`（开发源码）与 `default`（`dist/` 构建产物）。迁移时二选一并在清单登记：将其所需纯 TS 子集一并 vendor（连带自身闭包与进程树终止测试），或在 sidecar 进程桥中映射到经过验证的进程 spawn/tree-kill 端口；不得直接裸 `import '@orca/process-host'` 而不声明产物解析方式。
3. **ACP adapter 直接值引用 `../shared-server/acp-shared-server-pool`（共享 Server 池）**，这正是第一版非目标却要拉入 1,639 文件的原因之一。因此 ACP 不在第一批直接搬闭包；先做 Codex 垂直切片，ACP 迁移前须先用依赖注入端口替换共享池/托管启动耦合，再重测运行时闭包规模。

### OI-1：分阶段按“运行时闭包 + 显式端口”迁入（Codex 切片优先）

**第一阶段只迁 Codex 最小端到端切片所需集合**（以 §16.0 与 AC-11/AC-13 为准）：

- `StructuredAgentSessionAdapter`、`StructuredAgentRegistry`、Router（`structured-agent-session-adapter-router.ts`）与 definition/capability 类型（实测基础运行时闭包 51 文件、仅依赖 `zod`）；
- Codex 会话所需 `launch`、`session-lifecycle`、`threads`、`turns`、`prompts`、必要 `app-server` 传输与 `items` 子集（以 Codex adapter 实际 factory 入口计算运行时闭包，在 OI-0 清单锁定文件数）；
- 对应 provider process、record reader、process close/tree kill 必要实现（含 `@orca/process-host` 处置方案）；
- 支撑上述代码运行的上游 fixture 与测试。

第一阶段**不直接搬入**：ACP 全闭包（待 `acp-shared-server-pool` 等耦合端口化后单独立项）、Orca 完整共享 Journal SQL/SQLite worker 与 desktop 持久化栈（先用宿主协议事件流 + sidecar 最小本地技术状态实现窄协议所需持久化，再按 OI-0 证据决定 Journal 子集迁移规模）、rewind/copyConversation/managed home/multi-account 等非目标接口（在桥接类型层裁剪或抛 `capability_unsupported`）。

允许为编译通过做 import path、端口注入与类型最小化适配，但 OI-1 初始搬运提交不得顺手重写：

- turn echo / dispatch 状态机；
- resume 特殊分支（`thread/resume` 失败后退回新开的语义与标记）；
- 进程退出与 treeCleared 证明语义；
- 已通过保留测试覆盖的错误与权限映射。

**“只新增薄接入层”是架构目标，不是文件数或代码行数限制**：`recovery.ts`、`approval-bridge.ts`、`event-bridge.ts` 承担真实业务边界（对账、generation 判定、参数摘要绑定与脱敏投影），必须写足测试；真正的验收标准是宿主侧**不出现第二套 CLI wire 状态机**、sidecar **不 import 任何 TK-Money 业务表/业务状态机代码**。

### OI-2：宿主桥接层

在 sidecar 内部实现薄桥接，而不是修改业务归属：

- `OrcaSessionStoreBridge`：维护 `hostSessionId/generation/attemptId ↔ coreSessionId/nativeSessionId/nativeHandle/游标` 映射，提供重启恢复核验事实（见 H4）；
- `OrcaJournalBridge`：协议事件与宿主持久化 ack；**仅表示协议事件已持久化**，按 H4 过滤敏感正文与实时流事件；
- `OrcaProcessBridge`：管理 sidecar 内部引擎子进程、进程组与退出判决；与宿主 `process-manager.ts` 的所有权边界见 §16.0 H3 与 `TK_MONEY_AGENT_INTERACTION_TS_TO_RUST_MIGRATION_SPEC_V1.0.md` §8；
- `OrcaPermissionBridge`：转发可拦截的原生审批请求并绑定参数摘要/有效期/generation；**原生工具首道防线是沙箱与工具白名单**，MCP 工具由宿主 MCP 入口每次复检（见 H2），不把所有授权寄托于此桥；
- `OrcaMcpBridge`：MCP 配置由宿主组装，短期凭证每次会话/续接由宿主签发；原生自带 MCP 默认关闭或按白名单审批；
- `OrcaEventBridge`：Orca Journal item 转换为公共 `AgentInteractionEvent`；
- `OrcaFailureBridge`：错误映射到现有 `EngineFailureKind` 与协议错误。

### OI-3：外部窄协议 `agent-interaction/v1`

- 外部协议参考 `docs/TK_MONEY_AGENT_INTERACTION_TS_TO_RUST_MIGRATION_SPEC_V1.0.md`。
- 外部只暴露 initialize/capabilities（含能力协商与字段信任声明）、models、session open/send/steer/cancel/close/recover、process stop、shutdown；事件流覆盖流式片段、工具请求/回执、审批请求/撤销、错误、终态、停止四级回执与重放游标。完整最小协议矩阵见 `TK_MONEY_AGENT_INTERACTION_TS_TO_RUST_MIGRATION_SPEC_V1.0.md` §9。
- 宿主分配 sessionId、attemptId 和 generation；Orca 的 threadId/fence/record 通过桥接映射。
- 控制、审批、错误和终态事件必须持久化 ack；流式正文可 live + checkpoint。
- sidecar 崩溃后禁止在途请求自动重发；先执行 recover 与对账。
- 未来 Rust 只需实现外部窄协议，不实现 Orca TS 内部接口。

### OI-4：双轨、后端切换与回滚

- 配置 backend：`legacy` / `agent-interaction-ts` / 后续 `agent-interaction-rs`（**双轨并存时 legacy 与 sidecar 共享同一 Home 锁路径与登录态互斥规则**，见 H3）。
- 默认从 `legacy` 开始，按 runtime 和隔离项目启用 TS。
- `configDigest` 纳入 backend、coreVersion、adapterVersion 和 protocolVersion。
- 只在第一次 dispatch 前允许更换 backend。
- Shadow mode 不重复执行工具、不重复消耗模型额度。
- 任何外部动作完成后或结果未知时，不跨 backend 重放。

### OI-5：Orca 代码问题的独立加固项

先通过兼容迁移，再逐项修复，每项独立提交：

1. 背压队列增加字节预算，不只限制事件条数；
2. 每 session mailbox，避免单会话背压暂停所有共享传输；
3. Journal bulk aging，避免后台长期饥饿；
4. Home 锁升级为跨进程文件锁；
5. 统一进程 owner 和 treeCleared 判决；
6. 协议边界增加运行时 schema 校验；
7. 减少重复 JSON.stringify 与 O(n) `shift()`。

这些加固不得夹进 OI-1 初始代码搬运提交。

### OI-6：协作低时延专项

低时延目标是减少端到端模型往返、阶段等待和不可见正文，不是只追求协议解析速度。

#### 6.1 完整协作时间链

每次请求生成 `collaborationTraceId`，记录：

```text
request_received
manager_turn_start
manager_model_call_start / end
tool_call_start / end
substitute_decided
delegation_created
member_process_start
member_session_ready
member_first_token
member_first_visible_text
member_turn_completed
review_started
obligation_closed
```

同时记录模型调用次数、进程冷启动次数、累计 prompt 字符/估算 token、每次排队时长和 backend。调试 trace 只在详情中展示，不进入 CEO 默认正文。

#### 6.2 确定性恢复前移

当失败事实明确为 `model_unavailable`、`engine_not_installed` 或受授权策略覆盖的 `engine_unavailable` 时：

- 宿主先按预授权策略计算替代方案；
- 校验 runtime、工具权限、预算、原义务和幂等键；
- 优先复用兼容成员；
- 候选明确且授权允许时，直接生成委派并通知 Manager；
- 存在业务取舍、权限变化、费用变化或无候选时再进入 Manager 模型决策。

不把 `result_unknown`、权限拒绝和停止未确认归入确定性替代。

#### 6.3 组合动作减少模型往返

新增宿主组合动作 `ensure_and_delegate_work`：

- 一次完成候选选择/创建、回合登记、obligation link 和群内 @；
- 同一事务或等价幂等边界提交；
- 回执提供 `memberId`、`turnId`、`messageId` 和是否复用；
- 内部复用既有 `team_member_invite` 与 `delegate_member_work` 校验，不复制授权逻辑。

Manager 不再必须经历“邀请一轮 → 思考 → 委派一轮”。

#### 6.4 流式可见正文

- 成员收到首个 text delta 即产生 `seq<0` 临时消息；
- 每 50～100ms 合并更新临时正文；
- 终态用最终正文和真实 turn 引用替换；
- 失败保留部分输出但明确标失败；
- 不做每个 token 一次 SQL INSERT；
- Manager 展示真实阶段状态，不用假进度文案。

#### 6.5 热路径复用与上下文控制

- 常驻引擎进程按 runtime + account + configDigest 复用；
- 原生会话/线程仍按成员和业务隔离，不跨成员共享上下文；
- `configDigest` 相同的适配器验证记录复用；
- discussion-only 不执行不必要的交付实测；
- 静态动作说明和权限规则保持稳定前缀；
- 已完成工具结果用结构化摘要替代完整原始 JSON；
- 团队/runtime 事实每回合预取一次并跨工具轮共享。

#### 6.6 简单问询与任务复核分流

- 无工具、无发布、无预算影响的信息问询，在结构、来源和受众校验通过后先交付可见回复，再异步复核。
- 任务交付物、验收标准、经营影响或结果未知仍走完整复核与签收。
- 分流只改变用户看到答案的顺序，不放宽 `task-lifecycle` 的完成规则。

### OI-7：后续 Rust 替换边界（不绑定替换时间）

- Rust 保留为可选演进方向，**不预先承诺替换日期或替换比例**。只有当独立 TypeScript sidecar 已满足可靠性目标，且测量证明存在明确未解决问题（例如常驻 RSS/CPU、冷启动耗时、跨平台部署、原生崩溃隔离或长期维护成本）足以证明收益大于双实现一致性成本时，才立项。
- 若 Rust 立项：只实现 `agent-interaction/v1` 与 conformance；不逐行翻译 Orca TS 内部类型；每个替换切片先过双实现 conformance、无外部副作用 shadow 与真实隔离项目 S9。
- 未达低时延或可靠性收益前，停留在 `agent-interaction-ts` 也是合规终态。

### 16.1 V1.1 调整后的实施顺序与门禁

| 阶段 | 内容 | 完成标准（不过门不进下一阶段） |
|---|---|---|
| 1 | **CEO 聊天展示收敛（CP-0～CP-3）** | 与 sidecar 解耦先行；原始业务事实、受众与授权不变；真实 S9 默认视图与 `zh-CN`/`en-US` 截图验收通过 |
| 2 | **OI-0 依赖、许可与协议事实核验** | OI-0 五张清单产出；Codex 切片运行时闭包文件数、端口替换点、`@orca/process-host` 处置方案锁定且可复现 |
| 3 | **Codex sidecar 最小端到端切片** | 在独立仓库实现 Codex open/send/cancel/close/recover、MCP 桥与原生沙箱/审批双层授权、停止四级回执、进程回收；通过 AC-11（Codex 部分）、AC-13 与隔离环境真实 S9 |
| 4 | **legacy 与 sidecar 双轨对照** | 同一 conformance 场景集（AC-13）在两个 backend 全绿；同一隔离项目真实 S9 与崩溃恢复对比通过；双轨期间 Home 锁与登录态刷新无并发冲突 |
| 5 | **逐步扩展 ACP 与其他引擎** | 先解除 `acp-shared-server-pool` 等耦合再测 ACP 运行时闭包；按引擎分别记录真实能力、沙箱/审批限制与未支持项（允许 ZCode、One-shot CLI 暂由 legacy 承载） |
| 6 | **按证据决定是否引入 Rust** | 有明确测量问题与收益证明才立项，否则长期维护 TS sidecar |

> **V1.1 执行补充决议（2026-12-27，产品负责人确认）**：①业务 legacy 的终态定为**分阶段物理清理**而非代码内永久保留 `legacy` 开关，过渡期用隔离区与边界守卫管理，回滚走版本回退（细则与门禁见 `docs/TK_MONEY_BUSINESS_LEGACY_RETIREMENT_SPEC_V1.0.md` V1.1 和迁移规格 V1.2）；②AIE 引擎层改为 `RuntimePlugin` 注册表适配架构，后续接入更多 Agent 在引擎层 adapter 内完成，业务层不写新的会话 wire 状态机；③`cli_mcode` 纳入 ACP profile 扩展，`cli_zcode` 单独立 ZCode adapter 工作包；One-shot CLI 按上游 §6 D4 蓝图在 M5 正式迁移；④协议增加 `host/mcp/handshake` 以支撑 ACP `session` 通道的真实 MCP 握手就绪（直接关系 `ade_context_search` 等宿主检索工具是否可用）。**上表的安全实测门禁（阶段 3/4/5 的真实 S9、AC-14 与 Home 锁无冲突）不因本条优先级调整而豁免：实测未通过前，TK-Money 生产业务默认仍保持 `legacy`，且禁止在途跨 backend 重发。**

## 17. 验收用例

### AC-01：Manager 正文与账本分离

给定一段含两个动作回执的 Manager 文本：

- 默认正文包含自然语言结论。
- 默认可见摘要不包含 `team_member_invite`、`delegate_member_work`、`proj_`、`tmm_`、`mwt_`。
- 活动组显示 locale 对应的摘要与 2 项计数。
- 展开后能看到脱敏原始回执和 ID。

### AC-02：旧消息与异常文本

- 旧格式宿主记录可拆分。
- 标题缺行、截断或未知段落时原文回退。
- 普通用户 Markdown 中含相同字样时不被当作宿主账本。
- 任何分支不产生空消息。

### AC-03：成员回复和委派身份

- `member_reply` 显示真实成员名、角色和正文。
- `manager_delegation` 显示 Manager 与 @ 目标，完整 instruction 可展开。
- 两者均不再显示为灰色“任务动态”正文。

### AC-04：错误分层

逐类覆盖 13 个 `EngineFailureKind`：

- 当前 locale 的标题和下一步正确。
- `result_unknown` 不出现直接重试。
- `cancelled` 为中性提示。
- 原始错误仅在详情中可见。
- API Key、Bearer、Cookie 不出现在 IPC 视图或截图。

### AC-05：S9 自主替补默认视图

真实走通 `@文案写手 请给我个文案` 与失效模型场景：

- 默认时间线可读懂“原成员失败 → 文案替补接手 → 交付 → 验收”。
- 完整文案默认只出现一次。
- Manager 最终回复保留验收结论。
- 活动详情仍可证明邀请、派工、turn 和 message 的对应关系。
- 重复事件仍不重复建人、派工或发消息。

### AC-06：预算状态

- 未授权预算 + 无花费成功问询：无黄色横幅，仅低权重状态。
- 未授权预算 + 实际付费动作被拦截：显示警告与设置/审批入口。
- 授权后状态消失。
- 宿主费用审计和阻断结果不变。

### AC-07：过滤器、分页与深链

- 讨论、正式卡片、任务动态过滤结果符合第 10 节。
- 分组前后源 seq、cursor、增量同步一致。
- 跨页义务不错误合并。
- 深链能展开并定位目标消息。

### AC-08：权限与隐私

覆盖 team/private/restricted：

- 折叠详情不越过原消息受众。
- 撤权后引用和诊断重新收敛。
- 不跨项目、任务、义务去重。

### AC-09：可访问性与窗口

- 键盘可展开活动与诊断。
- `aria-expanded` 和焦点状态正确。
- 折叠摘要不朗读 ID。
- 1600×950 与 1083×900 视口无遮挡、无横向正文溢出。

### AC-10：国际化与回退

- `zh-CN` 与 `en-US` catalog 键集合完全一致，所有新增 Block、按钮和可访问性文案都有资源。
- 切换语言后，新活动、失败、预算和去重提示立即更新，无需重启或重发消息。
- 英文模式下，新增 UI 不出现硬编码中文；中文模式下不出现硬编码英文占位。
- 成员名、项目名、用户输入、模型回答和成员交付保持原文。
- 缺失当前语言键时回退 `en-US`；缺失键被记录且测试失败。
- 插值参数按纯文本显示，日期、数字、复数随 locale 变化。
- 原始诊断保留源语言，标题和按钮仍随 locale 切换。

### AC-11：Orca 代码迁移与 Codex 切片 parity

- OI-0 五张清单入库，迁移清单包含上游 commit、文件 SHA-256、运行时闭包脚本输出、`@orca/process-host` 处置方式、本地 bridge 和测试结果。
- 第一阶段 Codex 切片在 Sidecar 内部使用 `StructuredAgentSessionAdapter`、Registry 和 Router；ACP 未迁入前返回显式 `capability_unsupported`，不伪造接入成功。
- 上游保留 fixture 在未改语义下通过；因端口注入或裁剪非目标接口而修改的 fixture 逐项说明原因。
- 迁移保留 Codex 既有安全基线：固定 `approvalPolicy: 'never'` + `sandbox: 'read-only'`（或经批准的更严/等价显式策略）、自带 MCP/apps 裁剪、宿主 MCP 令牌每次新建/续接重签、fail-closed 审批回调与真实工具暴露探测复测通过。
- `journalAck` 语义测试：宿主返回 ack 后不会触发任何业务任务自动 completed 或义务 satisfied。

### AC-12：协作时延改善（样本口径修正）

**样本量与统计规则（替代旧版“≥5 次报 p95”）**：

- **n ≥ 5 仅用于冒烟与管线排障**，不得用 5 个样本计算并宣称 p95 达标。
- **假引擎 / 假模型确定性基准**：固定模型输出与工具时延，每组至少 **100 次**，报告 p50、p95、min/max 与完整原始 trace，用于消除框架/进程/队列开销方差。
- **真实模型 S9 对比**：legacy 与候选 backend 在相同模型、账号、机器、网络时段和测试输入下各跑**建议不少于 20 次**（若成本受限少于 20 次，必须完整披露全部逐次数据，只报告 **p50、IQR/区间、失败率与模型调用次数**，不报告伪精确 p95 结论）。30% 目标仍作为产品目标保留，但以 **p50（中位数）改善 ≥ 30%** 为主判定指标，并结合置信区间或分布重叠情况说明。

每次请求必须满足：

- `collaborationTraceId` 覆盖从请求到义务关闭的完整阶段，无时间断档；同时导出模型调用次数、进程冷启动次数、prompt 估算 token 与费用（未知费用标未知，不伪造 0）。
- 热路径在进程池已预热时不发生新的引擎进程冷启动。
- 明确的 `model_unavailable` 走授权内确定性恢复时，Manager 模型调用次数较 baseline 至少减少 1 次。
- 组合委派动作在一次模型决策后完成邀请/复用与派工，不额外增加一轮确认模型调用。
- 成员首个 text delta 在终态前即可在群内看到；默认最终完整交付仍只出现一次。
- 发布目标：S9 总耗时 **p50** 降低至少 30%，首个可见成员正文 **p50** 提前至少 30%；结论必须同时解释模型调用次数变化与外部网络波动。
- 若未达到发布目标，继续分析 trace 并优化，不标记低时延目标完成；同时保持 S9 九项业务结果与权限测试通过。

### AC-13：跨 backend 契约回归（对应 H5 九项）

`conformance` 测试套件以参数化方式分别在 `legacy` 与 `agent-interaction-ts` 上运行（同一断言代码、不同 backend driver），覆盖 §16.0 H5 表格全部九项：取消时机、回合隔离、会话恢复（`resumed` vs `recreated` 与配置重签）、MCP 真实工具发现与通知竞争、结构化终态优先于 stderr 噪音的错误分类、未知结果先对账且受模型/权限/预算边界约束、日志脱敏、预检与派工 Runtime 解析同源、停止四级状态未确认不显示安全停止。声明 `unsupported` 的能力必须有协议级能力位与对应显式拒绝测试，不得静默跳过。

### AC-14：五条硬性安全契约实测

在真实 Codex（以及后续接入的真实引擎）上验证：

- **H1**：从引擎原生 shell 尝试读取 `ade.sqlite`、访问其它项目目录、写授权外路径、调用未授权自带 MCP，均被沙箱阻断或未暴露；sidecar 进程环境不含 `ade.sqlite` 路径；受控 MCP 令牌过期或跨会话复用被拒绝。
- **H2**：不支持原生审批拦截的工具不会出现在受控工具集；MCP 入口在 sidecar 放行/无审批回调情况下仍独立拒绝越权 Grant、超预算、过期令牌或参数篡改；旧 `generation` 或旧 `attemptId` 的审批决定被丢弃。
- **H3**：legacy 与 sidecar 并发触发同一 `CODEX_HOME` 凭据刷新时不出现 `refresh_token_reused` 竞态（按所选互斥/隔离策略验证）；锁超时显式报错且不裸跑。
- **H4**：Journal 文件权限符合 `0600`；默认无未脱敏全量 prompt/密钥落盘；项目删除与退出登录触发约定清理/吊销；`journalAck` 不触发业务签收；sidecar 重启后 `recover` 返回 `resumeProof` 并区分 `resumed`/`recreated`/`unrecoverable`，旧 generation 事件被宿主拒绝入正文。
- **H5**：在候选 backend 上真实 S9 九项、跨重启记忆、原生 Session ID 一致性核验与崩溃恢复全部通过。

## 18. 测试与验证要求

### 18.1 定向自动化

- 纯函数：Manager 段落拆分、活动映射、失败文案、精确去重。
- Projector：所有新旧 sourceKind、Block 分派、权限回退。
- Reader：批量装配、锚点归属、无 N+1 查询。
- Renderer：折叠摘要、详情、成员身份、预算状态和可访问性属性。
- i18n：双 locale 键集合、插值、复数、语言切换、缺失键回退；扫描新增 shared/utility 展示代码，禁止直接产出面向用户的中英文字符串。
- Orca 迁移：上游保留 fixture、Registry 能力核对、Router 路由、Journal 背压、stream coalescing、resume 特殊分支和协议 golden。
- 桥接层：宿主 session/generation、审批、MCP、Journal ack、错误映射与 adapter 进程崩溃恢复。
- 低时延：组合动作幂等、确定性替代权限边界、临时正文合并与终态替换、无重复持久化、后端不跨在途切换。
- 对关键断言执行变异：删除拆分、恢复统一 status、取消脱敏、放宽去重条件、移除英文资源、跳过宿主授权、结果未知时重发或在投影中硬编码中文时测试必须变红。

### 18.2 项目标准验证

```bash
pnpm run typecheck
pnpm run build
pnpm test <本包定向测试文件>
pnpm test
```

交付记录必须列出实际命令、通过/失败/跳过数和未实测项。最终合并提交上重新运行全量回归。

Agent Interaction 独立仓库单独运行其 lockfile 对应的 typecheck、build、Orca 保留测试、conformance 和打包检查；TK-Money 记录所消费的精确发布版本和 SHA-256。

### 18.3 真机验证

- 使用真实 Electron 构建，不仅截取组件静态图。
- 使用独立隔离项目与测试账号。
- 真实发送消息并等待数据库终态，不用手工插入最终截图数据。
- 截图同时保留默认视图和展开详情，证明“简洁”与“可审计”同时成立。
- 至少一个完整场景分别以 `zh-CN`、`en-US` 操作并截图，验证切换语言不需要重发请求。
- 时延对比记录 backend、模型、版本、网络与机器负载，附原始 trace 导出，不能只提供单次最好成绩。

## 19. 性能与可靠性约束

- Reader 关联查询数量随消息页大小保持常数级，不出现逐消息 N+1。
- 投影模块不启动引擎、不写数据库、不发送网络请求。
- 分组和去重仅使用当前已装配的只读事实。
- 大详情按需渲染；折叠时不执行 Markdown 代码高亮或大段 diff 工作。
- 500 条混合消息夹具下记录投影耗时与内存基线；若出现明显回归，优先优化批量装配和 memo，不减少权限检查。
- 流式临时正文使用合并更新，不以 token 级 SQL 写入换取表面速度。
- Sidecar 额外进程和 IPC 纳入低时延基线；若总时延反而劣于 legacy，必须如实记录并保留 legacy backend。
- 预热后热路径不得为了每轮模型调用重新启动 app-server/ACP 进程。
- 性能优化不得通过减少权限核对、跳过签收或提前伪造 satisfied 达成。

## 20. 发布与回滚

- 无需数据库迁移，旧版本仍可读取原始事实。
- 可按 CP-0、CP-1、CP-2 与 OI-0～OI-6 分包提交；每个提交独立完成 typecheck、build 和对应定向测试。
- Agent Interaction 独立仓库先行发布版本化 sidecar；TK-Money 按 lock 文件获取并校验，不在主仓库编译其源码。
- 新 Block 未识别时客户端应回退原始文本；如需旧客户端兼容，可在同一 IPC 响应中保留原 `text`。
- 回滚展示代码不影响 Manager 已执行动作、消息历史、账本和审批状态。
- CP-3 真机证据通过后才将默认展示标记为验收完成；CP-0～CP-3 可独立于 OI 阶段先行发布。
- OI 阶段严格按 §16.1 六道门禁推进：Codex 垂直切片（阶段 3）与双轨对照（阶段 4）未全过前，不将 `agent-interaction-ts` 默认开启，也不启动 ACP 大规模搬迁。

## 21. 完成定义

全部满足才可关闭本规格：

- [ ] Manager 默认正文无内部 ID 和原始动作账本。
- [ ] 原始回执与诊断仍可展开核对。
- [ ] 成员回复与 Manager 委派不再错误显示为任务动态。
- [ ] 13 类失败均有语言中立的 copyId、双语言摘要、正确下一步和脱敏详情。
- [ ] 新增 UI 在 `zh-CN` 与 `en-US` 下均无硬编码语言字符串，语言切换与回退测试通过。
- [ ] S9 默认视图只出现一次完整交付，且九项业务验收保持通过。
- [ ] 无花费成功流程不显示醒目预算横幅；真实费用阻断仍明确可见。
- [ ] team/private/restricted、分页、增量同步和深链回归通过。
- [ ] 键盘与最小窗口验收通过。
- [ ] Orca TS 代码与必要依赖在独立项目完成迁移，内部保留 Registry/Router 和原生 Adapter，许可与来源清单完整。
- [ ] Codex App Server 先经 `agent-interaction/v1` 完成垂直切片与双轨对照验收；ACP 在耦合端口化后单独验收（未验收引擎允许继续走 legacy 并如实标注，不阻塞 Codex 切片独立交付）；TK-Money 不包含其源码工作区。
- [ ] §16.0 五条硬性契约（H1～H5）全部落地，AC-13 跨 backend conformance 与 AC-14 真实引擎安全实测通过。
- [ ] legacy 与 agent-interaction-ts parity、崩溃恢复、结果未知与后端切换测试通过。
- [ ] 组合派工、确定性恢复、流式正文与热进程复用测试通过，权限与 S9 结果不降低。
- [ ] AC-12 的时延目标通过真实多轮 trace 验证，或明确标记低时延目标未达而不关闭本规格。
- [ ] typecheck、build、定向测试和最终提交全量回归通过。
- [ ] 真机截图、命令、结果、跳过项和未实测引擎如实入库。

## 22. 已作决策

1. 采用读侧投影优先，本期不迁移数据库。
2. 保留 Manager 兼容文本，不在本期重写执行结果协议。
3. 使用现有 `EngineFailureKind` 驱动错误展示。
4. 活动详情默认折叠，风险状态和待办事项保持可见。
5. 只按 obligation/turn 聚合相邻消息，不跨页重排。
6. 仅对同义务、逐字完整、已可见的长交付做展示去重。
7. 预算信息与费用行动阻断分离，宿主授权规则不变。
8. 直接迁移 Orca TS 代码，但**以剔除 `import type` 后的运行时闭包 + 显式依赖注入端口为搬码边界**（OI-0 实测基础 51 文件/Codex definition 67 文件），先迁 Codex 最小切片，保留内部 Adapter、Registry、Router 和上游状态机；加固改动独立提交。
9. Agent Interaction 在独立 Git 仓库开发，TK-Money 只通过固定版本发布物和 `agent-interaction/v1` 接入。
10. 新展示协议只传 `copyId + values`；renderer 统一翻译，提供 `zh-CN` / `en-US`，缺失资源回退 `en-US`。
11. 本期不引入第三方 i18n 运行时依赖，使用类型化 catalog、参数插值和 `Intl`；旧消息与模型正文保持原文。
12. 项目主线同时包含协作低时延：减少模型往返、确定性恢复前移、组合派工、流式正文与热进程复用。
13. 授权、预算、权限、结果未知和任务签收语义不因低时延目标放宽；未达 30% 发布目标不宣称完成。
14. Rust 不绑定替换时间：后续若立项只替换 `agent-interaction/v1` 的实现，不逐行翻译 Orca 内部 TS 类型；若 TS sidecar 持续达标可不引入 Rust。
15. Sidecar 按“可能接触敏感数据的受限执行组件”对待：H1 实际访问隔离、H2 原生/MCP 双层授权、H3 CLI 登录态与共享 Home 锁真实所有权、H4 Journal 最小敏感持久化与精确 ack/recover 语义、H5 跨 backend conformance 与真实 S9 是实施硬门禁。
16. `journalAck` 仅表示协议事件已持久化；业务签收、任务完成与目标达成只由 TK-Money 判定。
