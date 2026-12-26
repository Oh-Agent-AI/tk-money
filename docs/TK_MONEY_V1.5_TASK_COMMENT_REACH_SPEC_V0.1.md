# 任务卡评论的可达性 规格 V0.1（唤醒管家、管家必读、成员默认可见、按需读取）

状态：规格定稿，待开发。开发基线：`dev b113a98`。本文行号以 `b113a98` 为参照，动手前以实际代码为准。

## 0. 一页看懂

**依据**（用户，2026-12-26）：

- 管家必须看得到任务卡上的评论；任务卡上的新评论**自动唤醒管家**，因为管家是默认兜底处理问题的人。
- 「同步到项目聊天」默认勾选；没勾选，管家也要知道。
- 成员**默认看自己被授权任务的评论**（宿主每回合自动带上）；可以经 MCP 查项目里其他任务的评论，由成员自己决定查不查。

**现状（读代码与真实库）**：评论是 `team_messages` 里挂在任务上的行（`source_kind='message'`、`origin_surface='task'`、`task_id`）。发评论走 `IPC_CHANNELS.TEAM_SEND` → `routeTeamSend` → `sendTeamMessage`（`src/utility/db/team-collaboration.ts:1161`），这条路不产生任何管家事件——只有项目聊天输入框里的消息才入队 `ceo_request`（`src/utility/bot/runtime.ts:1134`）。管家只能读到同步进群的那部分；成员的提示词里没有评论；留言框写着「不表示 Agent 已收到或已读」。

**本包做四件事**：

1. **唤醒**：用户在任务卡上发评论后入队一条 `task_comment_added` 事件，并立即处理（不受后台事件的 10 分钟频控）。
2. **管家必读**：项目状态的任务行带评论数与最近一条；新增只读工具 `get_task_discussion` 看全量。
3. **成员默认可见**：成员执行任务的提示词末尾带上这个任务的评论。
4. **按需读取**：成员工具 `ade_task_discussion_read`。

**不做的**：不改评论的存储与同步规则；不改成员发消息的工具；不升 `SCHEMA_VERSION`；不给管家做任务卡回写（见 §6 第 4 条）。

## 1. 目标与非目标

目标：

- CEO 在任务卡上写的每一句话管家都会被叫醒看到，无论是否同步到项目聊天。
- 管家在每一轮里都能看到每个任务有几条评论、最近说了什么，并能读全。
- 成员执行任务时看得到这个任务上的评论，不用自己调工具。
- 成员想看别的任务的评论时有一个受管的工具。

非目标：

- 不改频控本身（其它事件类型的 10 分钟窗口不变）。
- 不改 `canMemberSeeMessageRow` 的可见性口径。
- 不让成员的留言唤醒管家（成员回合结束已有 `member_turn_finished`）。
- 不改评论在界面上的展示。

## 2. 设计

### 2.1 什么叫「任务评论」

本文统一指 `team_messages` 里满足 `task_id = 任务 AND source_kind = 'message'` 的行：用户在任务卡上发的，以及成员经 `ade_team_send_message` 带 `taskId` 发的。bot 投影（`source_kind='bot_message'`）与系统行（`source_kind` 为系统类）不算。

受众列 `audience`（迁移 v54，`team` / `control` / `private`）：管家读评论时 `team` 与 `private` 都算、`control` 不算；成员永远读不到 `control` 与 `private`（沿用 `canMemberSeeMessageRow`，`src/utility/db/team-deliveries.ts:323-361`）。

在 `team-collaboration.ts` 加查询函数，三处（管家摘要、管家工具、成员提示词）都从它取行，不要再各写一份 SQL。按任务取用 `listTaskCommentRows`；管家摘要是每回合预取的，用同一判定条件的按项目取（`listProjectTaskCommentRows`）一次取齐后在内存里归并，不在每个任务上各查一次：

```ts
export function listTaskCommentRows(store: AdeStore, projectId: string, taskId: string): SqlRow[]
// WHERE project_id = ? AND task_id = ? AND source_kind = 'message' AND audience IN ('team', 'private')
// ORDER BY seq ASC
```

### 2.2 唤醒管家

新事件类型 `task_comment_added`，加进 `MANAGER_EVENT_TYPES`（`src/utility/db/manager-events.ts:141-151`）与 `src/shared/manager-contracts.ts` 的事件类型联合。表列没有类型约束，**不需要迁移**。

新文件 `src/utility/bot/task-comment-wake.ts`：

```ts
/** 任务卡上的用户评论落库后叫醒管家。返回是否发起了立即处理。 */
export function wakeManagerForTaskComment(
  store: AdeStore,
  bot: { processManagerEvents(projectId: string, drainOptions?: { force?: boolean }): Promise<unknown> },
  projectId: string,
  messageId: string
): Promise<boolean>
```

步骤：

1. 按 `id + project_id` 取行；取不到、或不满足「用户评论」（`source_kind='message'`、`origin_surface='task'`、`task_id` 非空、作者是项目负责人或为空）→ 返回 false，不入队。
2. 项目没开管家 → 返回 false，不入队。
3. 入队，用既有的 `emitManagerDomainEvent`（`src/utility/db/manager-event-emit.ts:9`）：

   | 字段 | 值 |
   |---|---|
   | `eventId` | `task_comment_added:<messageId>` |
   | `type` | `task_comment_added` |
   | `ref` | 任务 id |
   | `occurredAt` | 行的 `created_at` |
   | `stateVersion` | `managerTaskStateVersion(task)` |
   | `payload` | `{ messageId, taskId, taskTitle, text, mode, synced, createdAt, author: '用户' }` |

   `text` 是评论正文，超过 2000 字截到 2000 字并加「…（已截断）」；`synced` 是 `published_to_project_at` 是否非空。
4. 没有新插入（同一条评论重复提交）→ 返回 false。
5. 新插入了 → `await bot.processManagerEvents(projectId, { force: true })`，返回 true。处理失败不抛给调用方（与 `runtime.ts:507` 的后台唤醒同一口径：记日志，事件留在表里等下一轮或启动检查）。

调用点：`src/utility/index.ts` 的 `IPC_CHANNELS.TEAM_SEND` 分支，在 `routeTeamSend` 返回之后、`triggerAutoTeamPump` 之前：

```ts
const taskId = String(asRecord(params).taskId ?? '').trim()
if (projectId && taskId && receipt.status !== 'blocked') {
  void wakeManagerForTaskComment(store, bot, projectId, receipt.messageId).catch(() => undefined)
}
```

- 接口不等管家回合结束，回执照旧立即返回。
- `routeTeamSend` 自身不变（任务评论路径仍是零管家调用）；更新它和这个分支上的注释，说明唤醒在接口处理函数里。
- 这个分支只有界面会走；成员的 MCP 发消息不经过它。步骤 1 的作者判断是第二道防线。

为什么用 `force`：`drain` 在距上次处理不足窗口时只延后（`manager-events.ts:683-694`），`force` 跳过窗口并把退避中的事件一并领走（人工触发的口径）。CEO 消息也不受这个窗口限制，评论与它同类。

事件批的提示词（`src/utility/bot/manager-events.ts` 的 `renderManagerEventBatch`，`member_turn_finished` 的指引在 `:488`）加一条：

> CEO 在任务卡上留了评论。先读评论和任务现状再决定：需要返工就退回或改派，需要回答就回答并说明你做了什么，不需要处理就说明理由。评论没有同步到项目聊天时，不要把原文复述到项目聊天里。

### 2.3 管家必读

**任务摘要**（`src/utility/bot/management-context.ts`，`ManagementTaskSummary` 在 `:206-232`）加两个字段：

- `commentCount`：这个任务上的评论行数（按项目一次取齐后归并，见 §2.1）。
- `latestComment: { text, createdAt, synced } | null`：`seq` 最大的一行，`text` 截到 120 字。

渲染（`renderManagementContextAsText`，任务行在 `:1199` 附近）在任务行末尾加「，评论 {n} 条，最近：{text}」；`commentCount` 为 0 时任务行与改动前逐字一致。

**新只读工具 `get_task_discussion`**：

- 入参 `{ taskId: string, afterSeq?: number, limit?: number }`（strict）。`limit` 缺省 20、最大 50。
- 返回 `{ taskId, title, status, total, items: Array<{ seq, id, authorName, authorKind, createdAt, text, mode, visibility, publishedToProject, replyToId }>, nextAfterSeq, hasMore }`，按 `seq` 升序。
- 任务不存在或不属于当前项目：沿用 `get_task_briefs` 对这两种情况的错误码，不出数据。
- 只读：调用前后库不变。
- 登记（动手前 grep `get_task_briefs` 找全）：
  1. `MANAGER_READ_TOOL_IDS`（`src/shared/manager-contracts.ts:362`）
  2. `src/utility/bot/management-tools.ts`：`MANAGEMENT_TOOL_IDS`、zod schema、工具定义、`MANAGEMENT_TOOLS`、`MANAGEMENT_TOOL_MAP`（`GET_TASK_BRIEFS_TOOL` 约 `:885` 当模板）
  3. `src/utility/bot/manager-runtime.ts` 三处：回合输出 JSON Schema 的 `tool` 枚举（`:153`）、`OUTPUT_CONTRACT` 的「tool 只能是 …」（`:194`）、`READ_TOOL_GUIDE`（`:251`）
  4. `src/utility/bot/manager-read-tools.ts` 按 `MANAGER_READ_TOOL_IDS` 自动生效，核对即可
- 不进每回合预取（预取仍是三个）。
- 工具说明与 `READ_TOOL_GUIDE` 那一行写明：任务摘要里有评论数，处理任务卡评论前用它可以读全，包括没有同步到项目聊天的。

### 2.4 成员默认可见

`assignedTaskPromptSuffix`（`src/utility/db/member-work-turns.ts:698`）现在返回「派工指令 + 最近的工作简报」。在它后面再拼一段评论：

```
这个任务上的评论（从旧到新）：
[1] {YYYY-MM-DD HH:mm} {作者显示名}：{正文}
```

- 任务执行的两条车道（一次性推理、原生会话）用的是同一处装配的提示词（`src/utility/agent-session/generic-agent.ts:688-696`），改这一处两条车道都覆盖。
- 取行：`listTaskCommentRows`，再按 `canMemberSeeMessageRow`（用这个回合的 `memberId`、`getMemberAuthorizedTaskIds`、`getMemberGrantedRestrictedTaskIds`，`boundTaskId` 传任务 id）逐行过滤。**不新写可见性规则**；如果从 `member-work-turns.ts` 引它会形成循环依赖，就把过滤放进 `team-deliveries.ts` 导出的一个小函数里，在证据文档写明。
- 最多带最近 5 条（取 `seq` 最大的 5 条，输出仍从旧到新）；单条正文截到 500 字并加「…（已截断）」；这一段总长不超过 1500 字，超出从最旧的开始丢。
- 没有可带的评论时，`assignedTaskPromptSuffix` 的返回值与改动前逐字一致（简报段不受影响）。
- 任务没有进行中的成员回合时，这个函数照旧返回空串，评论不会凭空进任何提示词。
- 成员工作回合的提示词（`buildMemberWorkPrompt`，`:76`）不动。

### 2.5 成员按需读取：`ade_task_discussion_read`

加进 `src/utility/mcp/team-tools.ts`：

- `TEAM_MCP_ACTIONS.taskDiscussion = 'mcp.ade.team.discussion.read'`，工具名 `ade_task_discussion_read`，加进 `TEAM_MCP_TOOL_NAMES`、`TEAM_MCP_TOOL_DEFINITIONS`、`ALLOWED_KEYS`、`SCHEMAS`，在 `executeTeamMcpTool` 里加分支。
- 入参 `{ taskId: string, afterSeq?: number, limit?: number }`（strict；`limit` 缺省 20、最大 50）。
- 身份与项目由宿主派生（`resolveMcpTeamPrincipal`），沿用 `HOST_DERIVED_KEYS` 的拒绝规则。
- 范围检查沿用 `checkTaskAndRunScope`（`team-tools.ts:361`）：任务要在本项目内；非受限任务不需要授权，受限任务（挂了工单的）要有授权，当前会话有活动工单范围时不能跨工单读。拒绝沿用既有错误码，并写审计。
- 取行：`listTaskCommentRows`，再按 `canMemberSeeMessageRow` 用调用成员的身份过滤。结果是：成员看得到自己被授权任务的全部评论（含没同步的）；别的任务上只看得到已同步到项目的评论，除非他也授权在那个任务上。
- 返回 `{ taskId, items: Array<{ seq, id, authorName, authorKind, createdAt, text, mode, visibility, replyToId }>, nextAfterSeq, hasMore, consumptionAdvanced: false }`。读取不确认消费。成功读取不写库也不记审计（与 `ade_team_read_messages` 同口径）；被拒的读取记审计。
- 工具说明写明：读指定任务上的评论；没同步到项目聊天的评论只有该任务的授权成员看得到。
- 团队工具不进会话适配器的指纹名单（`agent-session/service.ts:3450-3461` 只吃 `ADE_MCP_TOOL_DEFINITIONS`、`ADE_BOT_TOOL_NAMES`、Workflow 工具名），已验证的握手不作废。

### 2.6 留言框文案

`src/renderer/src/components/task-card/TaskDiscussionPanel.tsx:256` 那句话改成按同步开关区分：

- 勾选时：「管家会看到这条留言并处理；同步后也会出现在项目聊天里。」
- 没勾选时：「管家会看到这条留言并处理，不会出现在项目聊天里。」

### 2.7 不变量

1. **不升 schema**：`SCHEMA_VERSION` 仍是 59。
2. **频控不变**：其它事件类型仍受 10 分钟窗口约束。
3. **可见性口径不变**：成员读评论只用 `canMemberSeeMessageRow`；`control` 与 `private` 永不进成员提示词与成员工具。
4. **指纹不变**：新增的管家工具只进信封，新增的团队工具不在指纹名单里。
5. **无评论时逐字不变**：任务摘要、任务行、成员提示词在没有评论时与改动前一致。
6. **只有用户评论唤醒**：成员留言、bot 投影、系统行、项目聊天里的消息都不产生这个事件。
7. **只读工具不写库**（审计记录除外）。

## 3. 用例（必交）

新测试文件 `src/utility/__tests__/v1.5-task-comment-reach.test.ts`。造评论照 `task-discussion-controller.test` / `task-discussion-publish.test` 的写法；成员回合与简照 `v1.5-work-brief.test.ts` 的写法；管家事件照 `bot-manager-events.test` 的写法。

**A. 唤醒**

- A1 用户在任务卡发评论（同步）→ `manager_events` 里有一条 `task_comment_added:<messageId>`，`ref` 是任务 id，`payload` 含 `messageId`、正文、`synced: true`、任务标题。
- A2 不勾同步 → 同样入队，`synced: false`。
- A3 立即处理：项目的管家回合刚处理过一条事件（`lastProcessedAt` 是现在）时发评论 → 评论事件被领走并处理完；`wakeManagerForTaskComment` 返回 true。经 `IPC_CHANNELS.TEAM_SEND` 的处理函数触发，不直接调内部函数。
- A4 项目没开管家 → 不入队，返回 false。
- A5 同一条评论用同一个 `clientRequestId` 提交两次 → 表里只有一条事件，第二次返回 false、不调用 `processManagerEvents`。
- A6 成员经 `ade_team_send_message` 带 `taskId` 留言 → 不入队；直接拿这条消息 id 调 `wakeManagerForTaskComment` 也不入队。
- A7 正文 3000 字 → `payload.text` 是 2000 字加截断标记。
- A8 bot 投影行与系统行不入队。
- A9 唤醒的提示词里有评论正文、任务标题和 §2.2 那条指引。
- A10 处理过程抛错 → `wakeManagerForTaskComment` 不抛，事件仍在表里待处理。

**B. 管家必读**

- B1 任务有 3 条评论 → `commentCount` 是 3，`latestComment` 是 `seq` 最大的那条；bot 投影不计入。
- B2 任务行文本含「评论 3 条，最近：」与摘录；`latestComment.text` 截到 120 字。
- B3 没有评论的任务 → 摘要与任务行与改动前逐字一致。
- B4 `get_task_discussion` 返回全部评论（含没同步的与 `private` 受众的），`seq` 升序，`control` 行不在里面。
- B5 `afterSeq` / `limit` / `hasMore` / `nextAfterSeq` 正确；`limit` 越界被拒。
- B6 同源登记，对 `MANAGER_READ_TOOL_IDS` 的每一项断言（`v1.5-work-brief-read.test.ts` C5 的遍历）：`getManagementTool(id)` 存在且 `risk` 为 `read`；`buildManagerPrompt` 的文本、回合输出 JSON Schema 的 `tool` 枚举、`OUTPUT_CONTRACT`、`READ_TOOL_GUIDE` 里都有它。
- B7 调用前后库不变。
- B8 预取仍是三个。

**C. 成员默认可见**

- C1 任务有进行中的成员回合、有 2 条评论 → `assignedTaskPromptSuffix` 的输出以「这个任务上的评论（从旧到新）：」结尾，两条正文都在；简报段仍在。
- C2 没有评论 → 输出与改动前逐字一致（同时造一条 bot 投影与一条系统行，仍一致）。
- C3 有 7 条评论 → 只带最近 5 条，从旧到新；单条 800 字 → 截到 500 字加标记；这一段总长不超过 1500 字。
- C4 `private` 与 `control` 行不进提示词。
- C5 `visibility='task'` 的评论：回合成员是该任务的授权成员 → 进提示词；把成员的授权去掉 → 不进。
- C6 任务没有进行中的成员回合 → 返回空串。
- C7 一次性推理车道的最终提示词里看得到评论（经 `executeGenericAgentTask` 的测试夹具，取发给引擎的 prompt）。

**D. `ade_task_discussion_read`**

- D1 成员查自己被授权、也不受限的任务 → 返回全部评论，含没同步的。
- D2 成员查别的未受限任务 → 只返回已同步到项目的评论。
- D3 受限任务且成员无授权 → 拒绝，不出数据。
- D4 受限任务且成员有授权 → 返回。
- D5 `private` 与 `control` 行不返回。
- D6 任务不属于本项目 → 拒绝。
- D7 参数带 `projectId` / `memberId` → `HOST_DERIVED_FIELD_FORBIDDEN`；缺 `taskId` 被拒。
- D8 读取不确认消费；成功读取库不变、不记审计；被拒的读取留审计。
- D9 登记：`TEAM_MCP_TOOL_NAMES` 含它；`tools/list` 对有成员身份的会话可见、对没有身份的会话不可见。

**E. 不变量**

- E1 `SCHEMA_VERSION` 仍是 59。
- E2 `sessionAdapterFingerprint(...).configDigest` 与改动前相同（在同一份种子上把团队工具名单加一个，摘要不变）。
- E3 其它事件仍受频控：管家刚处理过的项目上入队一条 `task_failed` 再不带 `force` 地 drain → 得到 `rate_limited`，事件仍是 pending。
- E4 `canMemberSeeMessageRow` 的既有用例全部仍通过。
- E5 留言框两个状态各显示对应的那句话（界面用例）。

**变异检查必做**。脚本每次从备份拷回并比对 md5，备份只在最后退出时清理；开变异前先确认未变异的树全绿。

| 编号 | 变异 | 应失败 |
|---|---|---|
| M1 | 唤醒时不带 `force` | A3 |
| M2 | 步骤 1 去掉 `source_kind` 判断 | A8 |
| M3 | 管家没开也入队 | A4 |
| M4 | `eventId` 里加上时间戳（去重失效） | A5 |
| M5 | 步骤 1 去掉作者判断 | A6 |
| M6 | `payload.text` 不截断 | A7 |
| M7 | 成员提示词去掉 `private` 过滤 | C4 |
| M8 | 成员提示词不带「最多 5 条」 | C3 |
| M9 | `ade_task_discussion_read` 受限任务不查授权 | D3 |
| M10 | 新管家工具漏登记（三处至少各试一次） | B6 |
| M11 | `commentCount` 不排除 bot 投影 | B1 |
| M12 | `ade_task_discussion_read` 不做范围检查 | D6 |
| M13 | 去掉事件批里那条指引 | A9 |
| M14 | 成员提示词不走 `canMemberSeeMessageRow`（全部放行） | C4、C5 |

## 4. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm test v1.5-task-comment-reach
pnpm test task-discussion TaskDiscussionPanel v15-a1-audience-readers
pnpm test bot-manager-events manager-event-recovery
pnpm test bot-management-context bot-management-tools bot-manager-read-tools structured-repair
pnpm test v1.5-work-brief v1.5-work-brief-read
pnpm test v15-05d-d5-e04-deliveries v15-05d-d5-e-review-fixes bot-tools real-machine-dsh02-ade-mcp rel-04-ade-mcp
pnpm test v16-manager-member-loop
pnpm run build
git diff --check
```

这个包不升 schema。全量由集成方统一补跑；工人不跑全量。

## 5. 既有测试与文档的处置

- `v15-05d-d5-e04-deliveries.test.ts:1046-1054` 钉了「四个团队工具」→ 改成五个，评论与断言一起改。
- `bot-tools.test.ts`、`v15-05d-d5-e-review-fixes.test.ts` 引用了团队工具名：核对有没有枚举断言，有就按新增补期望。
- `v1.5-work-brief*` 对「没有简报的任务提示词」有逐字断言：没有评论时应逐字不变；若有用例的种子里带了任务评论，按「形状随宿主读出形状变化」处置，逐条写进证据文档。
- `bot-management-context.test.ts` 对任务行的断言：没有评论的任务行应逐字不变。
- `bot-manager-events.test.ts` 若有枚举全部事件类型的用例，补上新类型。
- `task-discussion-controller.test`、`task-discussion-publish.test` 若钉了旧文案，按 §2.6 改。
- `v1.5-work-brief.test.ts:1070-1078` 断言「id 含 brief 的工具只有 `get_task_briefs」：新工具 id 不含 brief，不受影响，跑一遍确认。
- 文档：`docs/TK_MONEY_AGENT_CAPABILITY_GAP_AND_MCP_PLAN_V0.1.md`（未入库的方案草案）不动。

## 6. 解读与待确认

1. **立即处理的范围**。`force` 会把这个项目里所有待处理事件（含退避中的）一并领走处理，不只是这条评论。这和「人工触发」是同一个口径；我只保证评论本身不等待。
2. **成员查别的任务，只看得到已同步的**。`visibility='task'` 的评论按现有口径只对该任务的授权成员可见。用户要的是「成员可以通过 MCP 查其他任务的评论」；没同步的评论要不要对未授权成员开放是可见性规则的决定，本包不放宽，**已向用户标明**。
3. **管家对未同步评论的回应只能出现在项目聊天**。管家没有往任务卡回写的工具（「Agent 进展回写任务卡」另包）；所以事件批指引里要求它不要把没同步的评论原文复述到群里。
4. **Manager 关闭时评论不入队**。与其它管理事件同一口径（`emitManagerDomainEvent`）。
5. **重复提交不重复唤醒**。同一条评论的事件已存在时不再触发处理；第一次入队后若进程在处理前退出，事件由启动检查或定时检查接手。
6. **真机验收**（打包后）：
   1. 在一个任务卡上不勾同步写「这个任务的受众再想一下，太宽了」→ 管家在十几秒内被叫醒，在项目聊天里回应处理方式，且不复述原文；`manager_events` 里这条事件 `processed_at` 距 `occurred_at` 很近。
   2. 勾选同步再发一条 → 管家被叫醒，评论同时出现在项目聊天。
   3. 给一个有评论、有成员的任务派工，让成员复述「任务卡上 CEO 说了什么」→ 成员说得出。
   4. 让成员经 `ade_task_discussion_read` 查另一个任务的评论 → 返回已同步的那几条；查一个没授权的受限任务 → 被拒。

   截图与记录放 `artifacts/`，不入库；真实项目、成员、任务、消息 id 不进任何入库文件。

## 7. 与其它包的关系

与「运行时能力档案」「管家团队名册」并行：三个包各新增一个信封里的只读工具，登记清单会有文本冲突，由集成方处理。「被动进度」（B3）与本包改同一批文件，排在本包之后。「成员提问」（B2）的提问事件要沿用本包「立即处理」的接法，并去掉评论事件这条指引里「需要回答就回答」与它的重叠。
