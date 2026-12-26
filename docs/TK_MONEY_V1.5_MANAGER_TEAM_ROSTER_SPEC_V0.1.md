# 管家团队名册 规格 V0.1（项目状态加团队层与 `get_team`）

状态：规格定稿，待开发。开发基线：`dev b113a98`。本文行号以 `b113a98` 为参照，动手前以实际代码为准。

## 0. 一页看懂

**依据**（用户，2026-12-26）：管家负责规划、招人与跟进；真机上管家派工、改派时只能从历史回执里找成员 id。

**现状（读代码）**：管家的项目状态（`src/utility/bot/management-context.ts`）有八层，没有团队层。任务摘要只带 `assigneeMemberId`，渲染出来是裸 id（`:1199`，`执行人 tmm_…`）。把全队「显示名 ↔ 成员 id」列给模型的地方一处都没有：`listTeamMemberDirectory`（`src/utility/db/team-member-lifecycle.ts:395`，已有 memberId、shortId、displayName、role、responsibility、runtimeId、status）只供界面与 MCP 的 `ade_team_list_members` 用，不进管家提示词。管家用到成员 id 的六个动作（派工、暂停、继续、改派、停用等）现在只能靠邀请回执里的 `ID …` 或近期对话。

**本包做两件事**：

1. **项目状态加团队层**：每个成员一行——显示名、成员 id、种类、角色、职责、状态、引擎、在办任务数、进行中的回合数、最近一条简报的结果；任务行上的执行人显示名字。
2. **新增只读工具 `get_team`**：省略参数列全队；传成员 id 看单个成员的在办任务。

**不做的**：不改任何动作的契约与执行器；不改成员的创建、停用、归属；不改 `ade_team_list_members`；不升 `SCHEMA_VERSION`。

## 1. 目标与非目标

目标：

- 管家每次被叫醒都能看到团队里有什么人、各自绑哪个引擎、手上有多少活。
- 派工、改派、暂停、继续之前能拿到可靠的成员 id，不用从回执里翻。
- 任务上看得出执行人是谁。

非目标：

- 不改动作契约（`memberId` 仍是必填）。
- 不做成员负载均衡或自动选人建议（结论由模型自己下，宿主只给事实）。
- 不改 MCP 工具 `ade_team_list_members`。
- 不升 schema，不写迁移。

## 2. 设计

### 2.1 团队层

`ManagementContext`（`src/utility/bot/management-context.ts:463-474`）加一层 `team`：

```ts
export interface ManagementMemberSummary {
  memberId: string
  shortId: string
  displayName: string
  /** agent 是执行成员，user 是项目负责人；管家自己不列 */
  kind: 'agent' | 'user'
  role: string | null
  responsibility: string | null
  status: 'active' | 'inactive'
  runtimeId: string | null
  /** 未到终态（todo / running / needs_you / review）且归属这个成员的任务数 */
  openTasks: number
  /** queued 与 running 的回合数 */
  openTurns: number
  /** 这个成员名下任务最新的一条简报；没有为 null */
  latestBrief: WorkBriefSummary | null
}

export interface ManagementTeamLayer extends ManagementLayerBase {
  members: ManagementIndex<ManagementMemberSummary>
}
```

- 在 `buildManagementContext`（`:691-1041`）里装配，位置在资源层之后。数据只来自既有函数，不在这里算新事实：
  - 名册：`listTeamMemberDirectoryReadOnly(store, projectId)` 加 `listTeamMembersReadOnly(store, projectId)`（不带默认团队补建的只读目录；原 `listTeamMemberDirectory` 每次调用都会开写事务，读路径不用它），去掉 `kind` 为 `manager` 的那一行（管家是读这份状态的人）。
  - 在办任务：项目里 `assigneeMemberId` 等于这个成员、且状态是 `todo`、`running`、`needs_you`、`review` 的任务数。
  - 进行中的回合：`listOpenMemberWorkTurnsForMember(store, projectId, memberId)`（`src/utility/db/member-work-turns.ts:154`）的条数。
  - 最近简报：复用同文件里给任务摘要用的 `latestBriefSummaries`（`:574-603`，现在不导出，同文件内直接用），取这个成员在办任务里最新的一条。
- 上限：`MANAGEMENT_CONTEXT_LIMITS` 加 `members: 50`，`BuildManagementContextOptions` 加 `memberLimit?`；超限按既有索引的写法标 `truncated` 并写「更早的没有带」。排序：`user` 在最前，其余按 `displayName`。
- 没有任何成员时 `members.items` 是空数组。

### 2.2 渲染

`renderManagementContextAsText`（`:1106-1393`）在【资源】之后、【财务】之前加一段：

```
【团队】
- {displayName}（id={memberId}，#{shortId}，{agent|负责人}，角色 {role}，状态 {status}，引擎 {runtimeId}，在办任务 {openTasks}，进行中回合 {openTurns}，最近简报 {结果|无}）：{responsibility}
```

- 没有成员时只有一行 `- （暂无）`。为空的字段（角色、职责、引擎）不写那一项。
- 任务行（`:1199`）的执行人改成 `执行人 {displayName}（{memberId}）`；按 `assigneeMemberId` 找不到成员时退回只写 id。`ManagementTaskSummary` 加 `assigneeName: string | null`。
- 既有的八个标题与它们的顺序不变；没有成员、也没有执行人的项目，渲染文本与改动前相比只多一个【团队】段。

### 2.3 新增只读工具 `get_team`

- 入参：`{ memberId?: string }`（strict）。
- 省略 `memberId`：`{ members: ManagementMemberSummary[], total, truncated, truncationNote }`，与团队层同一份摘要。
- 给了 `memberId`：`{ member: ManagementMemberSummary, openTasks: Array<{ taskId, title, status, stateVersion }>, total, truncated, truncationNote }`。`openTasks` 最多 20 条，按状态版本从新到旧。
- `memberId` 不是这个项目的成员（不存在、属于别的项目、或是管家自己那一行）：返回新错误码 `MANAGEMENT_MEMBER_NOT_FOUND`，文案「成员不存在或不属于当前项目」，不出数据。
- 只读：调用前后库不变。
- 登记在既有只读工具出现的地方（动手前 grep `get_task_briefs` 再找全）：
  1. `MANAGER_READ_TOOL_IDS`（`src/shared/manager-contracts.ts:362`）
  2. `MANAGEMENT_TOOL_IDS`、zod schema、工具定义与 `MANAGEMENT_TOOLS`、`MANAGEMENT_TOOL_MAP`（`src/utility/bot/management-tools.ts`；`GET_TASK_BRIEFS_TOOL` 约 `:885` 可当模板，含不存在与跨项目两个拒绝分支）
  3. `src/utility/bot/manager-runtime.ts` 三处：回合输出 JSON Schema 的 `tool` 枚举（`:153`）、`OUTPUT_CONTRACT` 的「tool 只能是 …」（`:194`）、`READ_TOOL_GUIDE`（`:251`）
  4. `src/utility/bot/manager-read-tools.ts` 按 `MANAGER_READ_TOOL_IDS` 自动生效，核对即可
- 它是按需调用的工具，不进每回合的预取（预取仍然只有三个）。
- 工具说明与 `READ_TOOL_GUIDE` 那一行写明：派工、改派、暂停或继续成员的工作之前先看团队，用这里的成员 id；不要凭印象写成员 id。

### 2.4 不变量

1. **只读**：团队层与工具都不写库。
2. **事实不加工**：在办任务数、回合数、简报结果都来自既有函数；不做排序建议、不打分。
3. **既有段落不变**：八个既有标题与顺序不变；任务行只多执行人的名字。
4. **指纹不变**：新工具只进信封，不进 MCP 工具名单，会话适配器的 `configDigest` 与改动前一致。
5. **不升 schema**：`SCHEMA_VERSION` 仍是 59。

## 3. 用例（必交）

新测试文件 `src/utility/__tests__/v1.5-manager-team-roster.test.ts`。造数据照既有测试的写法（成员用 `inviteTeamMember` 或 `listTeamMemberDirectory` 相关用例里的办法，回合用 `createMemberWorkTurn`，简报导入 `v1.5-work-brief.test.ts` 的写法）。

**A. 团队层**

- A1 两个执行成员加一个负责人 → `ctx.team.members.items` 有三行，`kind`、`displayName`、`memberId`、`runtimeId` 与库里一致；负责人排最前，其余按显示名。
- A2 管家那一行不在名册里。
- A3 在办任务数：归属这个成员、状态是 `todo`、`running`、`needs_you`、`review` 的各算一个；`done`、`cancelled`、`failed` 的不算；归属别的成员的不算。
- A4 进行中回合数：`queued` 与 `running` 各算一个，`succeeded` 的不算。
- A5 最近简报：成员名下两个任务各有简报时，取时间较新的那条；都没有时为 null。
- A6 超过上限（`memberLimit` 设为 2，造 3 个成员）→ `truncated` 为真，`truncationNote` 写「更早的没有带」，`total` 是 3。
- A7 没有任何执行成员、只有负责人 → 名册只有负责人一行。
- A8 停用成员照常列出，`status` 是 `inactive`，在办任务与回合按实际数。

**B. 渲染**

- B1 文本里有【团队】，三个成员各一行，行里有显示名、成员 id、引擎、在办任务数。
- B2 任务行写 `执行人 {显示名}（{成员 id}）`；执行人成员被删掉时退回只写 id。
- B3 没有成员时【团队】下只有 `- （暂无）`；角色、职责、引擎为空时那一项不出现。
- B4 八个既有标题仍都在，且相对顺序不变。
- B5 `ctx` 对象里没有 `team` 属性时（旧数据形状），渲染不抛错、也没有【团队】段——如果渲染函数的入参类型不允许缺这一层，这条改成「类型上必须有」，在证据文档里说明。

**C. `get_team`**

- C1 省略 `memberId` → 返回全队摘要，与团队层逐项相同。
- C2 给了 `memberId` → 只返回这一个，带在办任务清单（id、标题、状态、状态版本），最多 20 条。
- C3 `memberId` 不存在、属于别的项目、是管家那一行 → `MANAGEMENT_MEMBER_NOT_FOUND`，不出数据。
- C4 多传一个键被拒（strict）。
- C5 调用前后库不变。
- C6 同源登记，对 `MANAGER_READ_TOOL_IDS` 的每一项断言：`getManagementTool(id)` 存在且 `risk` 为 `read`；`buildManagerPrompt` 的文本里出现这个 id；回合输出 JSON Schema 的 `tool` 枚举包含它；`OUTPUT_CONTRACT` 里「tool 只能是 …」那句包含它；`READ_TOOL_GUIDE` 里有它。既有的 `v1.5-work-brief-read.test.ts` C5 已遍历这份清单，新工具只登记一部分时必有一条失败——跑它并确认。
- C7 不在预取里：`buildManagerPrompt` 返回的 `toolReceipts` 仍是三个。
- C8 `READ_TOOL_GUIDE` 里有指引（钉关键词：成员 id）。

**D. 不变量**

- D1 `sessionAdapterConfigDigest` 的输入名单与改动前相同。
- D2 `SCHEMA_VERSION` 仍是 59，没有新迁移。
- D3 既有的管理上下文用例与只读工具用例仍通过。

**变异检查必做**。脚本每次从备份拷回并比对 md5，备份只在最后退出时清理；开变异前先确认未变异的树全绿。

| 编号 | 变异 | 应失败 |
|---|---|---|
| M1 | 名册不去掉管家那一行 | A2、C3 |
| M2 | 在办任务数把 `done` 也算进去 | A3 |
| M3 | 回合数不算 `queued` | A4 |
| M4 | 最近简报取较旧的那条 | A5 |
| M5 | 超限不标 `truncated` | A6 |
| M6 | 任务行仍只写 id | B2 |
| M7 | 新工具漏登记某一处（三处至少各试一次） | C6 |
| M8 | `get_team` 对不属于本项目的成员照常返回 | C3 |
| M9 | 渲染里去掉【团队】段 | B1 |
| M10 | 上限对 `get_team` 不生效（返回全部） | C1（配合 `memberLimit` 为 2 的种子） |

## 4. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm test v1.5-manager-team-roster
pnpm test bot-management-context v1.5-work-brief-read v1.5-work-brief
pnpm test bot-management-tools bot-manager-read-tools structured-repair bot-manager-runtime bot-management-turn
pnpm test v15-05d-plan-entry-points v16-manager-member-loop
pnpm run build
git diff --check
```

这个包不升 schema。全量由集成方统一补跑；工人不跑全量。

## 5. 既有测试与文档的处置

- `bot-management-context.test.ts:216-219` 逐个标题的包含断言：新增的【团队】不在这份清单里，补一项；既有八项不动。
- `v1.5-work-brief-read.test.ts` 里对「没有简报的任务行」有逐字相等断言：任务行现在多了执行人的名字（有执行人时），按「形状随宿主读出形状变化」处置，逐条写进证据文档；没有执行人的任务行应逐字不变。
- `bot-management-tools.test.ts` 里按 `toolId` 逐个喂空入参的穷举：新工具会被自动枚举到，省略 `memberId` 是合法入参，按既有口径补期望。
- `bot-manager-read-tools.test.ts` 第 27 行标题里的数字如果与实际不符就改掉。
- 文档：`docs/TK_MONEY_AGENT_CAPABILITY_GAP_AND_MCP_PLAN_V0.1.md`（未入库的方案草案）不动。

## 6. 解读与待确认

1. **管家自己不列**。它就是读这份状态的人；它绑哪个引擎在【资源】的运行时绑定里。
2. **负责人列在名册里**。管家需要知道项目里有一个人可以接人工任务。
3. **上限 50 是我定的**。与其它索引同一量级；真机上成员远不到这个数。
4. **不做选人建议**。名册给事实，选谁由模型判断；宿主不打分。
5. **未验证范围**：管家拿到名册后会不会真的用它派工、不再凭印象写 id，只能真机看。本包保证的是名册在、id 对。
6. **真机验收**（打包后）：
   1. 让管家「看看团队里都有谁」→ 它调用 `get_team` 或直接读项目状态，说得出每个成员的名字、角色与引擎。
   2. 让管家把一个任务改派给某个成员（只说名字）→ 回执是 applied，用的是名册里的成员 id。
   3. 事件叫醒管家的一轮里，任务行看得出执行人名字。

   截图与记录放 `artifacts/`，不入库。
7. **「只读」的边界**（复核时查明）：团队层与 `get_team` 自身不写库；项目状态的首次装配仍会写一次管家的成员画像，是业务层 `getManagerAuthorityBotProfile` 的既有行为，不在本包范围。

## 7. 与其它包的关系

与「运行时能力档案」「任务卡评论」并行，三者都只新增一个信封里的只读工具，登记处相同，合并时登记清单会有文本冲突，由集成方处理。本包不改任何动作；「按档案建成员」会用到名册里的 `runtimeId`。
