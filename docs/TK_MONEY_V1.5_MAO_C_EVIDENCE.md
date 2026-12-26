# TK-Money V1.5 管家自主运营 · 包 C 证据文档

范围：真实委派动作 `delegate_member_work`（MAO-05）、群聊可见动态（MAO-10）与迁移 61（MAO-07 数据层）。
基线：`dev` `25666e8` + 规格提交 `27acb00`；分支 `feat/v1.5-mao-c-delegation`；`SCHEMA_VERSION` 60 → 61。
规格依据：`docs/TK_MONEY_V1.5_MANAGER_AUTONOMOUS_OPERATIONS_SPEC_V0.1.md`（§5.4、§5.5、§5.6、§7 包 C、§8 D/H/E5/M13–M16/M20–M21）。未修改规格文档。

## 1. 提交

| 提交 | 内容 |
|---|---|
| `d04e88d` feat(v1.5) | 迁移 61（两张义务表 + `member_work_turns` 五列）、`db/manager-obligations.ts`、`db-migration-v61` 用例、版本钉子更新 |
| `8d3566e` feat(v1.5) | `delegate_member_work`：契约 / zod / 策略 / 执行器（校验、引擎门、来源消息、任务执行人、成员回合、宿主渲染 @ 群消息、义务链接与状态）/ 提示词清单与 payload 说明 / reply-quote 任务级清单 / 宿主委派消息写入 helper |
| `3e654b3` feat(v1.5) | 成员回复写回与失败系统消息；`team_member_invite` / `team_member_deactivate` 系统动态；义务失败推进（基础） |
| `fab8046` test(v1.5) | 用例 D1–D6、E3、E3b、H1–H3、契约与授权（`v1.5-manager-delegation.test.ts`） |
| `7dfa550` test(v1.5) | v61 迁移用例补源表行数不变断言 |

## 2. 改动文件

- `src/utility/db/schema.ts`：`SCHEMA_VERSION = 61`；迁移 `manager_autonomous_operations_v61`：
  - 建表 `manager_request_obligations`（状态 CHECK 含 `open|answered|in_progress|needs_followup|waiting_ceo|satisfied|closed`，`UNIQUE(project_id, source_message_id)`，索引 `idx_manager_obligations_project_state`）；
  - 建表 `manager_obligation_links`（`link_kind` CHECK 含 `task|member_turn|delegation_message|artifact`，`UNIQUE(obligation_id, link_kind, link_ref)`）；
  - `member_work_turns` 加列：`source_message_id TEXT`、`expected_result TEXT`、`reply_to_conversation INTEGER NOT NULL DEFAULT 0`、`obligation_id TEXT`、`delegation_message_id TEXT`（任务书允许按需增加，用于记录委派消息 id）；已有行保持 null / 0；
  - 升级前备份 `*.before-manager-obligations-v61.sqlite`。
- `src/utility/db/manager-obligations.ts`（新，纯数据层）：
  - 类型 `ManagerRequestObligation` / `ManagerObligationLink` / `ManagerRequestObligationState` / `ManagerObligationLinkKind`；
  - `ensureObligationForSourceMessage`（有则返回、无则建；缺省初始 `open`，委派传 `in_progress`；`designatedMemberId` 缺省取来源消息 `mention_ids_json` 里第一个本项目 active Agent）、`addObligationLink`（幂等）、`getObligationBySourceMessage`、`getObligationById`、`listObligationLinks`、`markObligationInProgress`、`markObligationNeedsFollowup`（后两者不覆盖 `satisfied` / `closed`）。
- `src/shared/manager-contracts.ts`：`ManagerAction` 加 `delegate_member_work`；新增 `DelegateMemberWorkPayload`；`MANAGER_ACTION_TIER.delegate_member_work = 'pre_authorized'`。
- `src/utility/bot/manager-actions.ts`：zod `.strict()` 分支（`memberId` / `instruction` / `expectedResult` 非空，`sourceMessageId?` / `taskId?` 可选，`replyToConversation?` 布尔）。
- `src/utility/bot/manager-policy.ts`：`preAuthorizedDenial`：带 `taskId` 时看 `autoDispatchApprovedTasks`（关闭 → denied），问询型返回 null。
- `src/utility/bot/manager-executor.ts`：
  - `MANAGER_ACTION_KINDS` / `actionTaskId` / `createActionHost` 的 target 与 version 两个 switch 加 `delegate_member_work`（口径同 `assign_member_work`：有 taskId 用 taskId + 任务 stateVersion；否则 memberId + 成员 version）；perform 分发与 `exhaustive: never` 通过；
  - `performDelegateMemberWork`：同事务内校验 `instruction` / `expectedResult` 非空 → 成员存在/本项目/active/agent → 引擎门（`resolveMemberRuntimeForMember` + `buildRuntimeCapabilityProfile`；`verdict.member === 'unavailable'` → `MEMBER_RUNTIME_UNAVAILABLE`；`liveTest.status !== 'passed'` → `MEMBER_RUNTIME_NOT_VERIFIED`；回执带原因、原因码与 `repairSuggestions`「验证引擎 / 换引擎 / 换成员 / 新建可用成员」；不因 degraded 拒绝）→ 来源消息（显式校验属于本项目 `team_messages`；缺省从 `options.turnId` 查 `manager_events` `turn_id = ? AND type = 'ceo_request'` 的 `ref`，先按团队消息 id 匹配，再按 `source_kind='message' AND source_id = ref` 映射；都没有 → `SOURCE_MESSAGE_REQUIRED`）→ 任务型校验（todo、已确认计划、依赖满足、`automaticRunAllowed`；仅当当前负责人不是该成员时调 `assignTeamMemberTask`）→ 建义务 → 建成员回合（新列全部写入）→ 写委派群消息 → 回填 `delegation_message_id` → 写 links（delegation_message / member_turn / task）→ 义务 `in_progress`；
  - 回执 `data = { turnId, messageId, taskId, obligationId, memberId, engine: { runtimeId, verdict, liveTestStatus } }`；任务型 `wakeWorkflow = true`，问询型回执后 `pumpMemberWorkInquiries`；
  - `recordMemberLifecycleNotice`：`team_member_invite` / `team_member_deactivate` 回执 applied 后写系统消息。
- `src/utility/db/team-collaboration.ts`：
  - 导出 `recordManagerDelegationMessage`（复用私有 `insertTeamMessage` + `appendTeamChange`；`author_kind` 由 manager 成员行解析为 `manager`，`author_member_id` / `principal_id` = 默认管家成员 id，`origin_surface='project'`，`source_kind='manager_delegation'`，`visibility='project'`，`mention_ids_json=[memberId]`，`reply_to_id` = CEO 原消息，`mode='discuss'`，`revision=1`，`request_reply=0`，不建 `team_deliveries`；正文模板 `@<displayName> <instruction>\n预期结果：<expectedResult>`）；
  - 导出 `recordMemberReplyMessage`（`author_kind='agent'`、`author_member_id=memberId`、`source_kind='member_reply'`、`reply_to_id` 指向委派消息；可见性照 `recordTeamSystemEvent`：受限任务 `restricted` / 团队同步开启 `project` / 否则 `task`）；
  - `recordTeamSystemEvent` 增加可选 `replyToId`（缺省 null，旧调用形状不变），失败系统消息可指向委派消息。
- `src/utility/db/member-work-turns.ts`：
  - `MemberWorkTurn` / `AssignMemberWorkInput` 新列读写；`createMemberWorkTurn` 写 `source_message_id` / `expected_result` / `reply_to_conversation`（缺省 0）/ `obligation_id` / `delegation_message_id`；新增 `setMemberWorkTurnDelegationMessage`；
  - `buildMemberWorkPrompt` 加可选 `expectedResult` 行「预期结果：…」（旧回合为空时逐字不变），`pumpMemberWorkInquiries` 与 `assignedTaskPromptSuffix` 也传入；
  - 收口 `postConversationOutcome`：`reply_to_conversation=1` 成功写 `member_reply`（正文取 `result_summary`，空则 `status`；任务型附一行 `任务：<title>`）；失败/取消/结果不明写 `delegation_failed` 系统消息（含成员名、回合标题、失败原因，`reply_to_id=delegation_message_id`）；`reply_to_conversation=0` 保持既有 `postTurnNotice`。`reply_to_conversation=1` 时不再额外发通用 `member_work_turn` 提示（同一收口只有一条）；
  - 收口失败/取消/结果不明且带 `obligation_id` 时调用 `markObligationNeedsFollowup`（基础推进，见第 6 节）。
- `src/utility/bot/manager-runtime.ts`：只在 `OUTPUT_CONTRACT` 的 kind 清单加 `delegate_member_work`，`ACTION_PAYLOAD_GUIDE` 加一行说明；未改 `MANAGER_DUTY`、`READ_TOOL_GUIDE`。
- `src/utility/bot/manager-reply-quote.ts`：任务级 `action_kind IN (...)` 加 `delegate_member_work`。
- 测试：新增 `src/utility/__tests__/db-migration-v61.test.ts`、`src/utility/__tests__/v1.5-manager-delegation.test.ts`；更新版本钉子。
- 未触碰任务书列出的禁改区域：`bot/runtime.ts`、`bot/manager-events.ts`、`management-context.ts`、`opening-brief.ts`、`runtime-*`、`team-member-lifecycle.ts`、`management-tools.ts`、`skills/management/*`、`manager-runtime.ts` 的其它部分（`MANAGER_DUTY` / `READ_TOOL_GUIDE`）。

### 版本钉子

- 基线实测：`grep -rl 'toBe(60)' src --include='*.test.ts' | wc -l` = **39**；`grep -rl 'context_search_index_v60' src --include='*.test.ts' | wc -l` = **19**；另有 3 个 `toMatchObject({ version: 60 })` 与 8 个 `toMatchObject({ v: 60 })`。
- 本次共更新 **44 个既有测试文件**（`.toBe(60)` → 61、`MAX(version)` 61、`schema_migrations` 末行改为 `{ version: 61, name: 'manager_autonomous_operations_v61' }`、迁移行数组末尾补第 61 行、`[60, 'context_search_index_v60']` 后补 `[61, 'manager_autonomous_operations_v61']`），新增 v61 迁移用例 1 个（`db-migration-v61.test.ts`）。
- 复核：`grep -rn "toBe(60)\|toMatchObject({ v: 60 })\|toMatchObject({ version: 60 })" src --include='*.test.ts'` 为 0；`context_search_index_v60` 仅剩历史迁移数组中的第 60 行条目（5 处）。

## 3. 用例覆盖

`src/utility/__tests__/v1.5-manager-delegation.test.ts`（12 个用例）：

| 编号 | 断言要点 |
|---|---|
| 契约与授权 | `pre_authorized`；`taskId` 受 `autoDispatchApprovedTasks` 门、问询不受；zod `.strict()` 拒绝空 `instruction` / `expectedResult` / 多余字段 / 非布尔 `replyToConversation` |
| D1 | 任务型 applied：`tasks.assignee_member_id = memberId`（`assignee` 同步）；`member_work_turns` 新行（kind task、source_message_id、expected_result、reply_to_conversation=1、obligation_id、delegation_message_id、status queued）；提示词模板含「预期结果：」；`team_messages` 一行（`author_kind=manager`、`author_member_id` = 默认管家、`principal_id` 同源、`origin_surface=project`、`source_kind=manager_delegation`、`source_id=member_work_turn:<turnId>`、`mention_ids_json` 恰为 `[memberId]`、`reply_to_id=sourceMessageId`、`task_id`、`visibility=project`、`request_reply=0`、正文逐字为 `@文案写手 …\n预期结果：…`）；无 `team_deliveries`；`manager_action_ledger` 记账；`startWorkflow` 被调 1 次；E3 links 三行（delegation_message / member_turn / task）与义务 `in_progress` |
| D2 | 问询型：kind inquiry、taskId null、`startWorkflow` 未被调；`pumpMemberWorkInquiries` 经假 driver 派发（prompt 含 instruction 与预期结果）；回合 succeeded；无关任务状态 / 负责人不变；成员回复写入（`author_kind=agent`、`author_member_id=memberId`、`source_kind=member_reply`、`reply_to_id=委派消息 id`、`source_id=member_work_turn:<turnId>:reply`）；无 `member_work_turn` / `delegation_failed` 行；links 只有 delegation_message + member_turn；义务 `in_progress` |
| D3 | 校验失败均 rejected 且 messages / turns / obligations / links 计数不变：成员停用、成员不存在、任务不是 todo、未确认计划、依赖未满足、引擎未实测（`MEMBER_RUNTIME_NOT_VERIFIED`）、引擎不可用（`MEMBER_RUNTIME_UNAVAILABLE`）、`sourceMessageId` 不存在（`SOURCE_MESSAGE_NOT_FOUND`）、`instruction` / `expectedResult` 为空（zod 拒绝）与纯空白（`DELEGATION_PAYLOAD_INVALID`） |
| D4 | 缺省取 `ceo_request` ref：按真实链路把 `ref` 设为 bot 用户消息 id、团队消息 `source_id` 指向它，`manager_events.turn_id = options.turnId` → 委派消息 `reply_to_id`、回合 `source_message_id`、义务 `source_message_id` 都是团队消息 id；没有 turnId 也没有值 → rejected `SOURCE_MESSAGE_REQUIRED`，零新增 |
| D5 | `replyToConversation=false`：回合成功收口后无 `member_reply`、无 `delegation_failed`，既有 `member_work_turn` 系统提示保留 1 条，回合结果落库 |
| D6 | 回合失败：无 `member_reply`；一条 `delegation_failed` 系统消息（`author_kind=system`、`reply_to_id=委派消息 id`、正文含成员名、回合标题、失败原因）；无额外 `member_work_turn` 提示；义务 `needs_followup` |
| E3b | 已 `satisfied` 的义务不被 `markObligationInProgress` / `markObligationNeedsFollowup` 覆盖；同一 link 幂等 |
| H1 | `team_member_invite` applied → `team_member_joined` 系统消息（「项目管家邀请了「文案写手」加入项目」）；`team_member_deactivate` applied → `team_member_deactivated`（「「文案写手」已停用」）；`author_kind=system`、`source_id=memberId` |
| H2 | 一次委派 → 群聊顺序 `manager_delegation` → `member_reply`（seq 递增、回复指向委派消息、作者 agent+memberId、@ 恰好是目标成员）；无第三种收口提示 |
| H3 | 模型回复写「已派给…并已创建…任务」但无生效回执：无 `manager_delegation` / `member_reply` / `delegation_failed`，无 `member_work_turns`；既有管家回复的 `bot_message` 投影可以存在但 `mention_ids_json=[]`、`reply_to_id=null`（沿用既有宣称核对逻辑，相关既有覆盖见 `v1.5-team-lifecycle-claim-guard.test.ts` / `v1.5-manager-receipt-facts.test.ts`） |

`src/utility/__tests__/db-migration-v61.test.ts`（1 个用例，E5）：从 schema 60 升级两次：两表 + 五列存在；旧回合新列为 null / 0 且既有字段不变；`projects` / `team_members` / `team_messages` / `tasks` / `member_work_turns` 行数不变、抽样行内容不变；`schema_migrations` 末行 `{ 61, 'manager_autonomous_operations_v61' }`；新表可写；首次升级生成备份文件。

## 4. 实跑命令与结果

所有命令在 worktree `/Users/em/project/tk-money/.worktrees/mao-c`，PATH 前缀：
`export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"`

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node + web 两次 tsc 均无错误） |
| `pnpm test db-migration-v61 db-migration-v59 context-index` | 3 文件 / 12 用例通过 |
| `pnpm test db-migration-v29 db-migration-v42 db-migration-v44 db-migration-v45 db-migration-v46 db-migration-v47` | 6 文件 / 10 用例通过（旧库升级与钉子） |
| `pnpm test bot-manager-actions bot-manager-policy v1.5-team-lifecycle-prompt v1.5-task-control-contract bot-manager-executor` | 5 文件 / 48 用例通过 |
| `pnpm test v16-manager-member-loop v1.5-team-lifecycle-claim-guard v1.5-team-lifecycle-policy-switch v1.5-manager-team-roster` | 4 文件 / 47 用例通过 |
| `pnpm test v1.5-manager-team-roster v1.5-work-brief quote-reply-manager-control v1.5-manager-receipt-facts v1.5-task-control-turn v1.5-task-control-reassign` | 7 文件 / 132 用例通过 |
| `pnpm test v1.5-member-runtime-by-profile v15-05d-d5-e03-team-lifecycle v1.5-team-lifecycle-prompt` | 3 文件 / 38 用例通过 |
| `pnpm test bot-manager-actions bot-manager-executor bot-manager-policy bot-manager-runtime bot-manager-events bot-management-turn db-migration-v61 db-migration-v59 v1.5-manager-delegation` | 9 文件 / 107 用例通过（最终复核） |
| `pnpm run build` | 通过（electron-vite main / preload / renderer；仅既有 task-selection 动态/静态导入 warning） |
| `git diff --check` | 通过（无输出） |

说明（命令与任务书验证清单的差异）：
- 任务书的 `db-migration-v60` 与 `bot-management-turns` 在基线树里没有对应测试文件（实际为 `bot-management-turn.test.ts`；v60 索引迁移断言在 `context-index.test.ts` I5），上面按实际文件名运行；
- 按任务书要求**未跑全量 `pnpm test`**（由集成方在合并后的树跑全量）；**未做真机验收**；未新增依赖、未 add `resources` 软链、未 push / stash / 切分支 / reset。

## 5. 变异检查（M13–M16、M20–M21）

脚本 `/tmp/mao-c-mutations.cjs`（不在仓库内）：先确认未变异树 `pnpm test v1.5-manager-delegation` 全绿（exit 0），逐项修改 → 运行同测试文件 → `finally` 还原原文件；子进程 PATH 显式含任务书要求的三个路径前缀。运行后 `git status --short` 仅剩既有的 `?? resources`（全部还原）。

| 编号 | 变异 | 结果 | 应失败/实际失败用例 |
|---|---|---|---|
| M13 | `delegate_member_work` 不设 `assignee_member_id`（跳过 `assignTeamMemberTask`） | 杀掉（exit 1） | D1 |
| M14a | 委派消息 `mention_ids_json` 写成 `[]` | 杀掉（exit 1） | D1、H2 |
| M14b | 委派消息正文改为模型自由文本 `instruction`（不用宿主模板） | 杀掉（exit 1） | D1 |
| M15 | 引擎校验失败时仍写委派群消息（用 rejected 返回让事务提交该写入） | 杀掉（exit 1） | D3 |
| M16 | 缺 `sourceMessageId` 时不拒绝、随便取项目第一条群消息 | 杀掉（exit 1） | D4 |
| M20 | 成员回复作者写成 `authorKind='user'` + `author_member_id: null` | 杀掉（exit 1） | D2、H2 |
| M21 | `team_member_invite` 生效后不写 `team_member_joined` 系统动态 | 杀掉（exit 1） | H1 |

## 6. 解读与待确认

- **`manager_obligations.ts` 函数名 / 状态推进边界**：按任务书允许调整命名；`ensureObligationForSourceMessage` 缺省新建为 `open`（对齐规格 §5.6 的 ceo_request 入队语义、供包 D 复用），委派路径显式传 `initialState: 'in_progress'` 并在写 links 后调用 `markObligationInProgress`；`markObligationInProgress` / `markObligationNeedsFollowup` 均不覆盖 `satisfied` / `closed`。
- **`delegation_message_id` 额外列**：为让成员回复 / 失败系统消息的 `reply_to_id` 精确指向委派消息，迁移 61 在规格四列之外多加了 `delegation_message_id TEXT`（任务书允许；旧行保持 null）。
- **成员回合失败推进义务**：回合收口为 `failed` / `cancelled` / `uncertain` 且带 `obligation_id` 时推进到 `needs_followup`（不覆盖终态）；未实现「是否还有其它未结束关联」的条件与任务失败 / 取消侧的推进，留给包 D。成功回合不写 `satisfied`（问询成功 / 任务签收的 satisfied 判定留给包 D）。
- **`ceo_request` 的 ref 映射**：真实链路 `bot/runtime.ts` 入队 `ceo_request` 时 `ref` 是 bot 用户消息 id，不是团队消息 id；`resolveDelegateSourceMessageId` 先按团队消息 id 直接匹配，再按 `team_messages(source_kind='message', source_id=ref)` 映射（与 `manager-reply-quote.ts` 同口径），仍无匹配才 `SOURCE_MESSAGE_REQUIRED`。显式给了但不存在用独立码 `SOURCE_MESSAGE_NOT_FOUND`（任务书未指定该码）。
- **引擎门**：按任务书只用现有 `buildRuntimeCapabilityProfile`：`verdict.member === 'unavailable'` → `MEMBER_RUNTIME_UNAVAILABLE`，`liveTest.status !== 'passed'` → `MEMBER_RUNTIME_NOT_VERIFIED`（回执带 `reasons` / `liveTestDetail` / `repairSuggestions`「验证引擎 / 换引擎 / 换成员 / 新建可用成员」）；不因 degraded 拒绝。包 B 合入后过期实测变 `not_run` 会由 `liveTest.status !== 'passed'` 自然拒绝，未引用包 B 新导出。
- **任务型归属**：仅在 `task.assigneeMemberId !== memberId` 时调用 `assignTeamMemberTask`（设置 `tasks.assignee_member_id` / `assignee`、授予 `team_member_task_grants`、写审计）；不绕过其逻辑。
- **问询标题**：payload 没有 title 字段；问询回合的 `title` 取 `instruction` 第一行（≤80 字 + `…`，空则「委派指令」）；任务型用任务标题。
- **委派消息 `source_id`**：用 `member_work_turn:${turn.id}`；`visibility` 按任务书固定 `'project'`，`published_to_project_at` 同时间；`origin_surface='project'`、`principal_id` 与 `author_member_id` 都是默认团队 manager 成员 id（`ensureDefaultTeam`）。未对 work-order 受限任务另做可见性收窄（任务书明确要求 `visibility='project'`；如后续希望受限任务不公开，需要与规格确认）。
- **成员回复形状**：`origin_surface='project'`、`mode='discuss'`、`mention_ids_json=[]`、`request_reply=0`；`visibility` / `published_to_project_at` 照 `recordTeamSystemEvent`（受限任务 restricted；团队同步开 project；否则 task）。任务型正文在 `result_summary` 后附一行 `任务：<title>`；未附产物引用（artifact refs 形状未统一，避免编造 / 错误引用）。
- **同一收口只保留一条**：`reply_to_conversation=1` 时成功写 `member_reply`、失败写 `delegation_failed`，不再写通用 `postTurnNotice`（`member_work_turn`）；`reply_to_conversation=0`（含 `assign_member_work` 等旧回合）保持既有 `postTurnNotice`，不写成员回复。冲突收口（同一回合互相冲突的回执）同样走该规则（失败/不确定 → `delegation_failed`）。
- **`delegation_failed` 的 `reply_to_id`**：扩展 `recordTeamSystemEvent` 可选 `replyToId`（旧调用缺省 null 形状不变），失败消息指向委派消息；正文模板 `「<成员名>」的委派「<回合标题>」未完成（<status>）：<原因>`。
- **建成员 / 停用动态条件**：严格按任务书放在回执 applied 之后；`team_member_invite` 仅在 `data.created === true` 时写「项目管家邀请了「X」加入项目」（复用 / 重放不写）；`team_member_deactivate` 仅在 `data.status === 'inactive'` 时写「「X」已停用」（outcome=waiting 仍 active 时不写）。群动态写失败不改变已生效动作的回执。
- **H3 的口径**：跑完整 Manager 回合时，既有 `appendBotMessage` 仍会把管家回复投影为 `team_messages` 的 `source_kind='bot_message'` 行（body 为空、无 @、无 reply_to），这是既有行为；本包不变量断言的是不产生 `manager_delegation` / `member_reply` / `delegation_failed`、任何行都不带 @ 且无 `member_work_turns`。既有成员/计划/记忆宣称核对用例保持通过。
- **版本钉子与 v60**：44 个既有测试文件更新（39 个含 `.toBe(60)`、19 个含 `context_search_index_v60`，另有数组 / `MAX(version)` / `toMatchObject` 条目）。`v1.5-member-runtime-by-profile.test.ts` 的用例标题仍写「59 之后只有检索层升上来的第 60 号迁移」，但期望数组已补第 61 行（标题未改，避免触碰包 B 文案；如实记录）。

## 7. 没验证的

- 未跑全量 `pnpm test`（按任务书由集成方在合并后的树运行；合并后需确认包 A/B/D 的同文件改动与版本钉子）。
- 未做真机验收（无真实模型委派、无真实引擎交付实测、无桌面 UI 渲染检查）。
- 新 `source_kind`（`manager_delegation`、`member_reply`、`delegation_failed`、`team_member_joined`、`team_member_deactivated`）在现有聊天列表 / 渲染层的展示未核对。
- 与包 A 的提示词共存（`MANAGER_DUTY`、`READ_TOOL_GUIDE`）、与包 B 的绑定门 / stale 判定、与包 D 的义务状态机和提示词注入的联调未验证。
- 真实项目数据升级未验证（仅用文件库夹具做 v60 → v61 两次升级）。
- 未验证 `sourceMessageId` 指向 task 内消息 / restricted 消息时的可见性细节。

## 8. 留给包 D 的状态机部分

- `ceo_request` 入队同事务建 `open` 义务（`source_event_id`、`payload.obligationId`）；
- 管家回合完成写 `replied_at`，按 applied 动作 / questions 推进 `answered` / `in_progress` / `waiting_ceo`；
- `satisfied` 判定（关联任务 `task_accepted` / `done` 且有交付，或问询回合成功，写 `satisfied_at`）；
- 任务失败 / 取消推进 `needs_followup`，以及「没有其它未结束关联」的完整条件；任务侧链接推进；
- `closed` 状态、`resolution_note` 等字段的写入；
- `member_turn_finished` payload 增加 `obligationId` / `sourceMessageId` / `expectedResult`（本包已把三列落到回合上，可直接读取）；
- 提示词【未完成的 CEO 请求（宿主记录）】与开场简报接线（未新增 `renderOpenObligationsForPrompt`，接口可基于 `manager-obligations.ts` 的查询函数扩展）。
