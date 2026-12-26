# TK-Money V1.5 管家自主运营 · 包 D 证据（请求义务、失败再入、提示词注入、MAO-11 审计）

分支：`feat/v1.5-mao-d-obligation`；基线：`8fedb48`；本包不升 schema（沿用迁移 61）。
规格依据：`docs/TK_MONEY_V1.5_MANAGER_AUTONOMOUS_OPERATIONS_SPEC_V0.1.md`（未修改）。

## 一、改动

| 文件 | 改动 |
|---|---|
| `src/utility/db/manager-obligations.ts` | 包 D 状态机与读侧：`resolveCeoRequestSourceMessageId`、`findObligationForCeoEvent`、`recordObligationReply`、`markObligationSatisfied`、`syncObligationsForTask`、`syncObligationsForTurn`、`buildObligationView`、`listUnfinishedObligationViews`、`listObligationsForLink`、`isObligationSourceReadableInTurn` 等 |
| `src/utility/bot/runtime.ts` | `ceo_request` 入队同事务建 `open` 义务（`source_event_id = ceo_request:<id>`、映射后的团队消息 id、默认 `deriveDesignatedMemberId`）；payload 在 `{ text }` 之外带 `obligationId`；建义务失败记审计 `manager.obligation_create_failed` 后照旧入队；`completed` 收尾时调用 `recordObligationReply`（失败 / 重试不写） |
| `src/utility/bot/manager-events.ts` | 事件文本：按事件关联义务输出【原 CEO 请求】段（摘录 / 指定成员 / 状态与关联任务 / 最近失败原因 / 继续跟进句）；删重、无义务时保持原输出。后台事件回合完成时若批次含 `ceo_request`（失败重试）按同一规则推进义务 |
| `src/utility/db/member-work-turns.ts` | `enqueueTurnFinished` payload 增加 `obligationId` / `sourceMessageId` / `expectedResult`；`advanceObligationOnTurnClosure` 改调 `syncObligationsForTurn`（补「是否还有其它未结束关联」判定，问询成功可 `satisfied`） |
| `src/utility/db/task-lifecycle.ts` | `transitionTask` 到 `done` / `failed` / `cancelled` / `needs_you` / `review` 时调用 `syncObligationsForTask`；`reviewTask(approve)` 签收后同步 |
| `src/utility/db/tasks.ts` | `updateTaskStatus` 原始状态入口同样在当前事务内同步义务 |
| `src/utility/db/publish.ts` | 发布审批置 `needs_you`、登记发布置 `done` 后同步义务（不走 `transitionTask` 的直接写入入口） |
| `src/utility/db/sprints.ts` | 周期结算按取消处置任务后同步义务 |
| `src/utility/bot/management-context.ts` | `buildManagementContext` 读取未完成义务并做本回合受众过滤（`options.turnAudience ?? currentTurnAudience ?? 'team'`）；`renderManagementContextAsText` 末尾新增【未完成的 CEO 请求（宿主记录）】节（最多 5 条，无请求不输出） |
| `src/utility/bot/opening-brief.ts` | 新增「未完成的 CEO 请求（宿主记录）」节（同源数据、同受众过滤、最多 5 行、走既有 4,000 字符上限截断；无请求时整节省略） |
| `src/utility/__tests__/v1.5-mao-d-obligations.test.ts`（新） | E1、E2（questions / request_approval）、E3（transitionTask 与 reviewTask 两条签收入口、review 不 satisfied、回复宣称不算）、E4（failed / cancelled、提示词与真实 `buildManagerPrompt`、team/private 受众、开场简报、无请求不输出）、E6、F1–F3、同步幂等，共 13 条 |
| `src/utility/__tests__/v1.5-manager-delegation.test.ts` | D2 预期随包 D 规格更新：问询回合 `succeeded` 且无其它未结束关联 → 义务 `satisfied`（写 `satisfiedAt`），不再断言 `in_progress` |
| `src/utility/__tests__/manager-event-recovery.test.ts` | `ceo_request` 失败事件 payload 断言随 §5.6 更新为 `{ text, obligationId: expect.any(String) }` |

## 二、用例与覆盖

- **E1** `ceo_request` 入队同流程建 `open` 义务：经真实 `routeTeamSend → Manager 回合`，在模型调用时断言义务 `state = open`、`source_message_id = 团队消息 id`、`source_event_id = ceo_request:<bot 用户消息 id>`、`designated_member_id` 取首个 active agent mention、事件 payload 含 `obligationId`；完成后同一行不重复建义务。
- **E2 / E6** 只回复无委派 → `answered` + `replied_at`，`satisfied_at` 为空；含 `questions` 或 applied `request_approval` → `waiting_ceo`；`answered` 不出现在提示词 / 开场简报。
- **E3** `delegate_member_work`（任务型）→ `in_progress` 且 links 为 `delegation_message` / `member_turn` / `task`；管家回合完成（链接存在时）不会变 `answered` / `satisfied`；任务 `review` 仍 `in_progress`；`transitionTask(done)` 与 `reviewTask(approve)` 两条签收入口都写 `satisfied` + `satisfied_at`。
- **E4** 关联任务 `failed` / `cancelled` 且无其它未结束关联 → `needs_followup`；管理上下文 / 真实 `buildManagerPrompt` 输出【未完成的 CEO 请求（宿主记录）】含原请求摘录、指定成员、状态、关联任务与失败原因；`team` 回合不出现 private 请求、`private` 回合出现；开场简报同口径；无未完成请求（含全新项目）不输出该节。
- **F1** 问询回合失败入队的 `member_turn_finished` payload 含 `obligationId` / `sourceMessageId` / `expectedResult`（与回合列一致）；`renderManagerEventBatch` 文本含【原 CEO 请求】、请求摘录、失败原因与「继续解决」职责句。
- **F2** `task_failed` 事件按 `ref`（task link）找到义务并附原请求与 payload `reason`；无义务时输出与不带 store 的渲染逐字一致。
- **F3** 失败后再 `delegate_member_work` 同一来源请求：复用同一义务，新增 member_turn link，`needs_followup → in_progress`，新问询成功后 `satisfied`；改派收口旧回合为 `cancelled` 时任务仍在办，不会误判 `needs_followup`。
- **E5** 迁移 61（两表与四列、旧库升级）在基线包 C 已落地并有迁移用例；本包不升 schema，未重复新增迁移用例。

## 三、实际运行的命令与结果

（PATH 均先 `export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"`，在 `/Users/em/project/tk-money/.worktrees/mao-d` 执行。）

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node + web 两次 `tsc --noEmit`） |
| `pnpm test v1.5-mao-d-obligations bot-manager-events bot-turn bot-runtime v16-manager-member-loop opening-brief bot-management-context v1.5-manager-delegation bot-manager-runtime` | 11 个测试文件、184 条全部通过（含 `v1.5-mao-d-obligations` 13 条） |
| 定向补充（因改了 `member-work-turns` / `task-lifecycle` / `tasks` / `publish` / `sprints` / `manager-events`）：`pnpm test v1.5-manager-defaults v1.5-work-brief v1.5-work-brief-read v1.5-task-control-cancel v1.5-task-control-reassign v1.5-task-comment-reach core-05-manual-publishing board-and-lifecycle v15-02-delivery-check v1.5-manager-receipt-facts manager-event-recovery v1.5-manager-team-roster` | 初次：10 通过 / 2 失败。`manager-event-recovery` 因本包新增 `obligationId` 的旧 payload 断言失败，已更新该断言后单跑 `pnpm test manager-event-recovery` 18/18 通过。`v1.5-manager-team-roster` 的 C1 失败（`get_team` 成员多出 `engineLiveTest` 字段，而 `buildManagementContext` 团队名册没有）是基线 `8fedb48` 已存在的不一致：`git show 8fedb48:src/utility/bot/management-tools.ts` 已有 `engineLiveTest`，同基线 `management-context.ts` 没有；非本包引入，未修改 |
| `pnpm run build` | 通过（electron-vite 主进程 / preload / renderer 均 build 成功；仅既有动态导入提示） |
| `git diff --check` | 通过（无输出） |
| **未运行**：全量 `pnpm test` | 按任务书约定跳过，由集成方在合并后的树上运行 |

## 四、变异检查

脚本 `/tmp/mao-d-mutations.mjs`（临时脚本，不提交）：显式 PATH、读取文件内容并在 `finally` 恢复原内容、先跑未变异树确认本包测试全绿；每个变异执行 `pnpm test src/utility/__tests__/v1.5-mao-d-obligations.test.ts`。基线：PASS；全部变异均被杀死，运行后 `git status` 仅剩基线就有的 `?? resources`。

| 编号 | 变异 | 结果 | 失败用例 |
|---|---|---|---|
| M17a | `runtime.ts` 入队时抛出异常跳过建义务（入队退回无 `obligationId`） | KILLED | E1、E2/E6（3 条 runtime 用例） |
| M17b | `recordObligationReply` 有 links 时写 `satisfied`（回复文本即可满足） | KILLED | E3（declared in_progress / review 路径） |
| M18 | `markObligationNeedsFollowup` 不写状态（任务 / 回合失败不推进） | KILLED | E4、F3 |
| M19a | `member_turn_finished` payload 去掉 `obligationId` | KILLED | F1 |
| M19b | `renderManagerEventBatch` 不输出【原 CEO 请求】段 | KILLED | F1、F2 |
| D-C1（自定） | 未完成义务列表不过滤受众（team 回合泄漏 private） | KILLED | E4 |
| D-C2（自定） | 开场简报漏掉未完成请求节 | KILLED | E4 |
| D-C3（自定） | 任务 `review` 就写 `satisfied` | KILLED | E3（两条签收用例） |

## 五、MAO-11 审计清单（只读代码，未改任何门禁，未真机验证）

依据：`src/shared/manager-contracts.ts` 的 `MANAGER_ACTION_TIER` / `DEFAULT_MANAGER_POLICY`；`src/utility/bot/manager-policy.ts`（受保护操作与 `preAuthorizedDenial` / `ceo_confirm` / `host_gate` 判定）；`src/utility/db/manager-policy.ts` 的 `defaultManagerPolicy()` 与最小权限回落；`src/utility/bot/manager-executor.ts`；`src/utility/db/task-lifecycle.ts`、`src/utility/db/agent-session/*`、`src/utility/db/browser-source-authorizations.ts`。

默认项目（无 `manager_settings` 行）策略全开（`defaultManagerPolicy()`：派发 / 重排 / 自动验收 / 自动恢复（上限 3）/ 新增任务（上限 20）/ 组队生命周期 / 计划自动确认 / 改派 / 取消 / 写记忆）；`MANAGER_ACTION_TIER` 中 `pre_authorized` 动作按开关决定是否自动；`auto` 动作（`propose_plan`、`request_approval`、`propose_memory`、`propose_work_order`、`record_metrics`）自动放行。

| 仍停在人工确认的路径 | 代码位置（读代码） | 是否建议保留 | 理由 / 可议点 |
|---|---|---|---|
| 受保护操作（对外发布 `publish`、实际扣费 `spend`、预算变更 `budget_change`、主要经营目标变更 `goal_change`） | `bot/manager-policy.ts` 30–44、298–310；`bot/manager-executor.ts` 384–397 对发布类任务的 review_delivery/resolve_blocker 标注 `publish` | **保留** | AGENTS.md 与规格不变量：发布、对外花费、预算与目标变更须 CEO 明确决定；不应自动放行 |
| `propose_plan` 带新周期目标提案（`preview.objectiveProposal`） | `bot/manager-executor.ts` 1858–1870 | **保留** | 创建/变更经营目标与 KR 属于目标变更；计划卡需 CEO 确认后才建目标与任务 |
| `propose_plan` 在 `autoConfirmPlan=false` 时 | `bot/manager-executor.ts` 1834–1849 | **保留** | 项目策略显式关闭；默认项目已为 true 自动确认，不是默认阻力 |
| `propose_plan` 自动确认失败（契约 / 预算 / 前置校验不过）回退计划卡 | `bot/manager-executor.ts` 1926–1955 | **保留** | 宿主校验失败必须让 CEO 看到；不是人为门槛 |
| `propose_plan_patch` 触发人工确认：新增能力范围、预估费用超预算、取消可能移除发布/必需门禁的任务、删除显式依赖、删除/改写验收标准、修改输入绑定等 | `bot/manager-executor.ts` 283–371、327–335（`planPatchApprovalReason`） | **保留** | 涉及合同/范围/预算/门禁削弱，属重大变更；如要放宽可只讨论「同预算内的预估费用微调」但本轮不建议 |
| `review_delivery`：发布任务门禁、需要人工验收的交付（工作流任务、剪映草稿/商品复刻、多输出、内容包、结构化/图片交付等）、`autoReviewInternalDeliveries=false` | `bot/manager-executor.ts` 2015–2055；`db/task-lifecycle.ts` 378–385、1392–1394 | **保留** | 质量责任与 AGENTS「产物签收」证据要求；可议点是内部草稿类人工验收是否分层，但需另案 |
| 发布审批（`publish_confirm` 待审批；`tasks` 处于 `needs_you` 等待发布审批；发布登记后才能 `done`） | `db/publish.ts` 98–128、382–395；`db/task-lifecycle.ts` 1031–1043、1368–1375、706 | **保留** | 对外发布是受保护操作，且发布登记是真实结果证据 |
| 费用授权 / 模型调用预算门禁（`authorizeManagerModelCall`，新增成员交付实测自动跑一次；超预算或未授权 → `approval_required` + 待办卡） | `bot/manager-executor.ts` 880–940；`bot/manager-runtime.ts` 模型调用前费用门禁 | **保留** | 真实扣费必须受已有费用授权与预算约束；规格 §12 第 1 项建议的自动实测仅在授权内自动，未授权仍交 CEO |
| 组建成员预检：Manager 显式关闭、Runtime 不可用、预算/计费授权待批 → `approval_required` | `bot/manager-executor.ts` 770–860 | **保留** | 能力与预算前提不满足时不应偷偷建人；默认项目开关全开时仅真实能力/预算问题触发 |
| 浏览器研究来源：模型/提案提出的未授权公开 origin 只记 `pending` 候选，需 CEO 在项目设置明确批准；仅有有效项目级来源授权才推导浏览器工具能力 | `bot/manager-runtime.ts` 235；`db/browser-source-authorizations.ts` 281–360、468–640；`bot/manager-executor.ts` 252–278 | **保留** | 外部来源访问是授权范围问题（AGENTS 要求覆盖候选、CEO 批准、撤权后再访问）；模型不得自授权 |
| `reassign_task` / `cancel_task` 在 `autoReassignTasks` / `autoCancelTasks` 关闭时返回 `approval_required` | `bot/manager-policy.ts` 253–268 | **保留** | 显式策略开关；默认项目已开启，只有 CEO 关掉才会停人工 |
| 项目暂停或 Manager 关闭时，非 `ceo_confirm` 动作返回 `approval_required` | `bot/manager-executor.ts` 2279–2297、2364–2367 | **保留** | 暂停 / 关闭语义，必须由 CEO 恢复 |
| `team_member_invite` / `team_member_deactivate` 在 `autoTeamMemberLifecycle` 关闭时 `denied`（非 `approval_required`） | `bot/manager-policy.ts` 239–252 | **保留** | 不是停在人工确认，而是明确拒绝；默认开启后仅在策略关闭时生效 |
| `request_approval` 动作本身（`auto` 档）只登记待办 / 审批请求 | `bot/manager-executor.ts` 2098–2105；`bot/manager-policy.ts` 298–300 | **保留** | 这是管家请求 CEO 决定的出口，`auto` 只表示允许登记请求，不等于执行受保护操作 |
| `propose_memory` 在 `autoWriteMemory=false` 时只登记提案等待 CEO 确认 | `bot/manager-executor.ts` 2107–2115 | **保留** | 显式策略开关；默认开启后直接写入 / 去重 |
| 发布类任务的 `resolve_blocker` 重试与 `review_delivery` 被拒 | `bot/manager-executor.ts` 2021–2023、2064–2066 | **保留** | 发布门禁不可绕过 |
| 人工验收路径：`requiresHumanArtifactReview` 的交付只允许 `actor === 'user'` 验收；`updateTaskStatus` 置 `done` 对内容/研究/人工验收/工作流/质检等有门禁 | `db/task-lifecycle.ts` 1027–1061、1392–1394；`db/tasks.ts` 537–583 | **保留** | 与 AGENTS「任务完成、产物签收、经营目标达成各有对应证据」一致 |

结论：**本轮不建议放开任何门禁**。常规流程里真正会拦下默认项目管家的是：受保护操作（发布 / 花费 / 预算 / 目标）、需要人工验收的交付、发布审批、费用/预算未授权、浏览器来源未批准、计划补丁触及范围/预算/合同削弱。这些与 AGENTS.md 和规格不变量一致；其余多数是显式策略开关或暂停态。以上均为读代码结论，未在真机运行验证。

## 六、解读与待确认

1. **来源消息映射补充**：`resolveCeoRequestSourceMessageId` 在包 C 既有映射（`team_messages.id = ref` → `source_kind='message', source_id=ref`）之外，先取团队群聊触发的 `teamSourceMessageId`（`routeTeamSend` 发送期间占位团队消息 id，`source_id` 在发送完成后才回填），并在最后补查 `source_kind='bot_message', source_id=ref` 的投影行（私聊 / 直接 `bot.send` 场景的团队消息 id，正文在 `bot_messages`）。前者保证真实群聊路径义务的 `source_message_id` 是团队消息 id；后者让义务仍指向团队消息（读侧会经 `source_id` 回退取 `bot_messages` 正文）。若只按包 C 字面映射，群聊发送中 `source_id` 尚未回填会退回 bot 消息 id。
2. **`request_approval` 的判定依据**：用 `manager_action_ledger` 按 `turn_id` 查 `action_kind = 'request_approval'`（账本只记 applied），`questions` 取 `ManagerTurnResult.questions`；二者任一为真且无 links → `waiting_ceo`。同一 `ceo_request` 重试复用同一 `turnId`，早先尝试已 applied 的审批请求也会被算到。
3. **终态写 `replied_at`**：`recordObligationReply` 对 `satisfied` / `closed` 只补写 `replied_at`（若原为空），不改状态与 `satisfied_at`；`in_progress` 不会被降回 `answered`；失败 / 重试路径不调用该函数。
4. **`syncObligationsForTask` 规则**：`review` 保持 `in_progress`；`done` 且无未结束关联（todo/running/review 任务或未结束成员回合）→ `satisfied`；`failed` / `cancelled` / `needs_you` 且无未结束关联 → `needs_followup`。未结束回合判定会跳过「所属任务已到终态」的排队/运行中回合，避免 `updateTaskStatus` 等未调用 `noteTaskMemberWork` 的入口被陈旧回合挡住。旧的终态失败关联不阻止后续 `done` 写 `satisfied`（与「旧失败回合不再挡路」一致）；若同一义务有「已完成 + 已失败」两条终态任务，按当前触发任务的终态推进（未做跨终态冲突的特殊合并，规格未定义）。
5. **后续任务重新打开（todo/running）不主动把 `needs_followup` 改回 `in_progress`**：按任务书只在 `done / failed / cancelled / needs_you / review` 挂同步；`resolve_blocker` 重试把任务转 `todo` 后义务仍为 `needs_followup`，直到再次委派 / 任务完成；是否需要在 `todo` 时自动回 `in_progress` 待确认。
6. **后台事件回合**：`manager-events.ts` 的 dispatcher 在 completed 后，若本批事件含 `ceo_request`（例如首回合失败后由后台重试）按与 CEO 回合相同规则推进义务（任务书说后台事件回合不需要改，但这是「后台事件回合也能关联义务」的实际路径）。另外后台事件回合沿用既有 `runWithTurnId` 默认受众 `team`，因此 `private` 来源请求不会注入后台事件回合提示词；这是保守口径，是否符合预期待确认。
7. **提示词与简报受众**：`buildManagementContext` 增加可选 `turnAudience`，缺省按 `currentTurnAudience(projectId)`，再缺省按 `team`；`get_project_state` 的模型参数 schema `.strict()` 不含该字段，模型不能自报受众。来源消息缺失时按不可读处理（不展示）。
8. **开场简报独立成节**：没有并入「等 CEO 决定的事」，而是新增「未完成的 CEO 请求（宿主记录）」节（最多 5 行，`BRIEF_OBLIGATION_MAX_LINES`），无请求时整节省略，现有无请求基线逐字不变。
9. **事件文本**：【原 CEO 请求】按每个关联义务一段（含【原 CEO 请求】标题、来源摘录 ≤200 字含省略号、指定成员、义务状态 + 关联任务标题/状态 + 已尝试回合数、最近失败原因、继续跟进句）。除 `task_failed` 外也支持 `task_review_ready` / `task_accepted`；失败原因按 `blockerText` / `reason` / `resultSummary` / `errorMessage` / `error` 取最近一条非空值（≤300 字）。
10. **任务型成员回合的 `member_turn_finished` 发射条件未改**：`noteTaskMemberWork` 收口任务型回合时 `emitInquiryEvent: false`，任务失败/待验收仍走 `task_failed` / `task_review_ready` 事件；`enqueueTurnFinished` 的新 payload 字段对所有实际入队的回合（问询回合、显式 `emitInquiryEvent: true` 的回合）生效。任务书 F1 写「问询 / 任务」，若需要任务型回合也单独入队 `member_turn_finished`，需另行确认是否接受与任务事件重复。
11. **包 C 真实群聊委派来源解析缺口（未改，待确认）**：`routeTeamSend` 的团队消息 `source_id` 在 `bot.send` 返回后才回填，而 `bot/manager-executor.ts` 的 `resolveDelegateSourceMessageId` 缺省只按 `team_messages.id = ref` 或 `source_kind='message', source_id = ref` 查找；真实群聊首回合中 `ceo_request.ref` 是 bot 用户消息 id，若模型不显式传 `sourceMessageId`，委派可能被拒 `SOURCE_MESSAGE_REQUIRED`。本包按任务书未改包 C 校验逻辑，但义务创建侧已优先使用 `teamSourceMessageId` 以避免义务重复；建议在后续小包把同一个 `teamSourceMessageId` 传入 `createManagerActionTool` / 来源解析或在回执中给出团队消息 id。
12. **MAO-11** 只做审计清单（见上），未改任何门禁。

## 七、未验证范围

- 未运行全量 `pnpm test`（任务书明确不跑，由集成方执行）。
- 未真机运行 Electron / 真实模型 / 真实团队群聊委派与失败再入；提示词实际模型策略效果未验证（依赖规格 §10 真机验收）。
- 未新增 E5 迁移升级用例（迁移 61 与版本钉子属基线包 C，已在那批用例覆盖）。
- 未验证 `v1.5-manager-team-roster` 基线既有失败（`engineLiveTest` 字段在 `get_team` 与 `management-context` 团队层不一致），非本包范围。
