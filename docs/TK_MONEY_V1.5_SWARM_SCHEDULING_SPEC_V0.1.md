# 蜂群调度：有界并发与取消语义 规格 V0.2

状态：立包中。基线 `origin/dev` `25666e8`（2026-12-26），`SCHEMA_VERSION` 60，本规格**不升 schema、不写迁移**。分两个包：包 A「取消语义」、包 B「有界并发」。

V0.2 按 CEO 2026-12-26 的四条决策修订（原话见 §3）：失败只阻断依赖它的任务，不再「出事不起新的」；上游取消后先把问题交给管家，无法自行恢复才通知 CEO；会话与工作区独占资源互斥、领取与预算预占原子成为硬约束；并要求核对成员级 runtime 在预检与执行两端是否一致（核对结论见 §1.6，处置见 §12）。§12 里标「请确认」的做法先按本文的建议值实现，并写进各包证据文档的「解读与待确认」。

修订记录：

| 版本 | 日期 | 变化 |
|---|---|---|
| V0.1 | 2026-12-26 | 首版：循环不再自动取消下游；普通任务按上限并发执行 |
| V0.2 | 2026-12-26 | 按 CEO 决策修订：失败只阻断下游、项目级事件才停派；上游取消后不立即发卡，管家处理不了才通知 CEO；互斥键与原子性核对入包；记录成员级 runtime 两端不同源的事实 |

## 0. 一页看懂

Manager 自动推进正式任务的 Project Loop 有两个问题：

1. **串行**。循环每轮只挑一个就绪任务，等它跑完才挑下一个。没有依赖关系的任务也是一个接一个。
2. **替管家做了业务决定**。上游被取消时，只有一个上游的下游任务会被自动取消；有多个上游的却只是等着。两套规则并存，而且前者的本意（跳过废分支）在今天会逼管家重新规划——比如真人素材拿不到、想换 AI 素材，下游已经被取消掉了。同一个策略有三处：循环开头、CEO 卡上的「取消任务」、工单补丁的预览与应用。

还有一个连带的问题：任何一个任务出错，整轮自动推进就停了（§1.4）。

做法：

- **包 A（先做）**：三处自动取消一并去掉。上游取消后，下游一律留在待办，看板卡片上显示「上游已取消」；宿主记一个管家事件，由管家改依赖、补任务，或明确取消。管家主动升级、超出授权或预算、或处理完仍未解决时，才给 CEO 发卡。
- **包 B（后做）**：循环改成有上限的滑动窗口，有空位就开下一个就绪任务。并发数是项目级设置（默认 2）。单个任务出事只影响它自己和依赖它的任务，无关任务继续派发；只有项目级事件（CEO 暂停、引擎不可用或缺少登录授权、预算类拦截、连续失败熔断）才停止新派发。
- 两个包都只改既有的循环、依赖闸、管家事件、卡与看板视图，不新增编排引擎。

## 1. 现状（读代码得出，行号对应 `25666e8`）

### 1.1 串行

- `src/utility/bot/workflow.ts` 的 `runWorkflowLoop`：第 252 行 `pickReadyTask` 每轮挑一个就绪任务，第 271 行 `await ctx.runTask(...)` 等它返回才进下一轮。
- 每个项目同一时刻只有一个循环在跑（`src/utility/bot/runtime.ts` 的 `startWorkflow`，`wf.running` 为真时直接返回）。
- 在跑的任务只有一个槽位 `wf.activeTaskId`：循环开始跑一个任务时写入（`runtime.ts:436`），暂停项目时读它去找正在跑的 Run 去取消（`runtime.ts:656–663`），状态查询里原样给出（`runtime.ts:1571`）。
- 仓库里没有任何并发数的概念。费用闸 `GuardrailEngine.check` 在每个任务执行前照常过。

### 1.2 自动取消的两套规则

- `src/utility/bot/task-selection.ts` 第 28–55 行 `skipCancelledBranches`：待办任务**只有一个**上游、且上游已取消，就把下游改成已取消（执行者 `bot`，理由「上游任务「X」已取消，跳过该任务」），循环到不再有变化，所以是递归级联。`runWorkflowLoop` 在每轮开头调用它一次（`workflow.ts:154`）。
- `src/utility/bot/dependency-gate.ts` 第 84–90 行：上游不是 `done` 就挡住。多上游任务遇到已取消的上游时，说明里明写「多前置任务缺少必需上游，请修改计划补充或替换该依赖；不会自动取消本任务或无关分支」。**单上游任务没有这句**——它等不到这一步，已经被上一条取消掉了。
- 依赖闸对已取消的上游写的短理由是「等待上游任务完成」——对一个已经取消的任务说「等它完成」是误导。
- 看板视图对已取消的上游已经是「上游「X」已取消，请修改计划补充或替换依赖」（`src/utility/db/task-board-views.ts:88`），主理由是「上游已取消」（`task-board-views.ts:291–298`）。

### 1.3 另外两处与「预览」

- **CEO 卡上的「取消任务」**（`src/utility/bot/actions.ts:60–96` 的 `cancelTaskBranch`，调用点 `:429`）：点一个任务的取消，会沿「只有一个上游」的依赖链把后代一起取消（执行者 `bot`）。管家的 `cancel_task` 不这样，只取消登记的那一个任务（`bot/manager-executor.ts:1074–1163`）。
- **工单补丁的预览与应用**（`src/utility/work-order-coverage.ts` 的 `simulateWorkOrderPatch`，其中 `cancelTree`）：把单上游的待开始后代标成 `cascaded_cancelled`（「上游任务已取消，隐式取消待开始后代」）；`applyWorkOrderPatch`（`src/utility/db/work-order-coverage.ts:100–138`）在事务里按模拟结果落实，所以应用时后代真的会被取消。**这一对函数（连同 `previewWorkOrderPatch`）在生产代码里没有调用方**，只有用例在调。
- **计划预览与管家的计划补丁没有级联**：`propose_plan_patch` 里的 `cancel_pending_task` 只取消点名的任务（`coordinator/plan-patch.ts:384,521–526,678–683`），`update_dependencies` 只替换依赖（`:454–459`），计划预览里没有「将被取消」的清单（`coordinator/manager-plan-preview.ts:89–179`）。这一条不用改。

### 1.4 出错就整轮停派

- `runWorkflowLoop` 的结果处理：`runTask` 抛错 → 卡 + `break`（`workflow.ts:280–304`）；运行被取消 → 直接返回（`:306–309`）；`needs_you` / `failed` → 卡 + `break`（`:330–360`）；卡额度用完 → `break`（`:222–226`、`:357–359`、`:392–396` 等）；意外结局 → `break`（`:362–364`）。
- 「同一任务连续失败 2 次才停」（`MAX_CONSECUTIVE_FAILURES`，`:351–354`）在同一轮里走不到：`failureCounts` 按任务计数，而一轮里同一个任务只会执行一次。实际是第一次失败就停。
- 卡额度 `MAX_NEEDS_HUMAN_PER_RUN = 3`：工作流启动卡「额度用完只是不再发卡，不挡调度」（`:184–186`，D2-02）；普通任务的失败卡与待验收指引卡则是额度用完就停整轮。
- 钉着这个旧行为的用例：`bot-runtime.test.ts` 第 847 行「stops with a report when the same task fails twice in a row」、第 1079 行「stops after more than three tasks need the human in one run」。

### 1.5 并发前的事实核对（CEO 决策 2；读代码确认）

- **领取是原子的。** `claimTaskRun`（`src/utility/executor/task-claim.ts:153–190`）经 `claimTaskWithFence` 在同一个事务里做三件事：`lockTaskForRunningClaim` 按「id + 状态 + updated_at + 依赖摘要」条件更新（`:79–99`），再比内容摘要，再在事务内复核「该任务已有执行中的 Run」并创建运行。第二个认领者拿到的是 `TaskClaimConflictError`（`TASK_CLAIM_STALE`）或「该任务已有执行中的 Run…」；入口预检在 `task-executor.ts:779–784`。事务是 `withTransaction` 的 SAVEPOINT（`db/store-shared.ts:202–216`），单进程单连接、`node:sqlite` 同步执行。一次性任务从进入执行器到认领之间没有 `await`（原生会话任务在认领前只有一次会话适配器探测，`task-executor.ts:875–889`，只写验证记录）。
- **预算预占是原子的。** `reserveProduction`（`guardrails/guardrail-engine.ts:88–247`）整体在一个事务里：过期清理 → 同业务键幂等 → `this.check(input)`（`:188`）→ 插入 `production_cost_reservations`。两笔并发预占各自重新过一遍 `check`，不会合计超限。
- **普通任务车道不做预占。** 通用文本执行调的是 `guardrails.check({ …, forecastOnly: true })`（`executor/generic-agent.ts:615–624`）：估价按 0 算（`guardrail-engine.ts:308–309`），预算那一组拦截（预算为 0、未授权、余额不足、熔断、未对账，`:310–323`、`:392–412`）只在「带付费或估价大于 0」时才判断，对这条车道永远不触发，也不产生预占记录。这是既有行为，串行时也一样；本规格不改（§12）。
- **两个任务之间没有共享的独占资源。** 运行目录是 `dataDir/runs/<runId>`，运行 id 是随机 UUID 片段（`task-executor.ts:1146–1149`、`db/store-shared.ts:164–166`）；工作区工具的根就是本次运行目录（`executor/workspace-agent.ts:344–359`）；交付文件写在运行目录内、独占创建（`generic-agent.ts:1128,1140–1146`）。一次性车道每次调用是独立子进程、不建会话记录；原生会话车道每个运行新建一条 `task_run` 会话记录（`agent-session/service.ts:935–1174`），会话服务拒绝让两个未结束的运行共用一条会话（`service.ts:1101–1108`），同一会话的发送串行排队（`service.ts:2001–2022`）。
- **唯一的跨运行租约是账号租约，只在调度器这一侧需要互斥。** 挂了有效工单的通用任务会领 `account:<账号轨道>` 的租约，持有时另一个任务被 `WORKER_LEASE_BUSY` 拒绝（`db/worker-collaboration-wiring.ts:118–139,190–247`）。串行时碰不到；并发后同账号的第二个任务会无故失败，所以循环挑任务时要把同账号的任务错开（§5.5）。
- **没有按成员的互斥**：`pickReadyTask` 不看成员忙闲，一个成员可以同时跑多个任务（CEO 决策：暂不做按引擎、按成员的并发上限）。

### 1.6 成员级 runtime：预检与执行不同源（CEO 要求核对；读代码确认）

- **执行端**（`executor/task-executor.ts:786–843`）：把契约钉的 `task.execution.runtimeId` 作为「任务显式指定」交给 `resolveMemberRuntimeForMember`。解析器 `resolveMemberRuntime`（`members/runtime-resolver.ts:59–112`）按「运行快照 → 任务显式指定 → 成员偏好 → 项目角色绑定 → 全局默认」取**第一个给出引擎的级**。所以：契约钉了引擎，就用契约钉的那个；没钉，用成员偏好；都没有，才用角色绑定。随后 `executionRuntimeGapReason(task, binding.runtimeId, …)` 比对契约与解析结果（`task-executor.ts:910–924`）。
- **预检端**：`bot/task-selection.ts:58–66` `automaticRunAllowed`（挑任务、管家 `assign_member_work` 都用它）、`coordinator/plan-validation.ts:313,443–449`、`review/apply-review.ts:215–227`、`bot/workflow.ts:385–390`。四处一律拿**角色绑定** `store.getRuntimeBinding(task.agentRole, task.projectId).runtimeId` 当「当前引擎」去比契约、查能力，不看成员偏好，也不看契约能不能自己解析出引擎。
- **两端的分歧**：
  1. 契约钉了引擎、角色绑定后来改了：预检判不匹配（「执行契约要求 Runtime X，角色 … 当前绑定 Y」，任务挑不到，转「没有匹配的执行能力」）；执行端如果被直接调用，会按契约钉的引擎跑。自动路径都先过预检，所以实际生效的是预检这套严格口径——2026-12-26 真机看到的「改绑定后重试旧任务被拒」就是它。
  2. 契约没钉、成员设了偏好：预检查的是角色绑定那个引擎的能力，执行用的是成员偏好的引擎。成员偏好的引擎不可用或缺能力时，**预检放行、执行拒绝**（`RUNTIME_UNAVAILABLE…拒绝静默降级` 或能力缺口，任务转 needs_you 并抛错，`task-executor.ts:891–924`）。
- 结论：**不一致**。本规格的两个包都不碰 runtime 解析——统一到哪一端是产品决定（§12 第 7 条）。

## 2. 目标与非目标

目标：

- 没有硬依赖的正式任务可以同时执行；并发数、互斥与预算由宿主限制。
- 上游取消后，下游一律留在待办并显示为阻塞，由管家（或人）决定改依赖、补任务或明确取消。宿主不再按树形传播替管家做这个决定。
- 单个任务失败只阻断依赖它的任务，无关任务继续执行和派发；只有项目级事件才停止新派工。
- 并发上限设为 1 时，成功路径与今天逐字相同；失败路径按 §5.2 的分类改变。
- 同一任务不重复执行；同一账号轨道上的任务不同时执行；领取与预算预占的原子性有用例钉住。

非目标：

- 不改成员工作回合与 Workflow Kit 的并发。
- 不做按引擎、按成员的并发上限（真机实测并发表现后再立包）。
- 不做跨项目的全局并发。
- 不给普通任务车道加预算预占（§12 第 8 条）。
- 不统一预检与执行两端的 runtime 解析（§12 第 7 条）。
- 不改发布、扣费、改预算、改目标四类受保护操作的授权规则。
- 不改项目暂停与关闭 Sprint 时的整体取消。

## 3. 原则

CEO 的核心原则（2026-12-26）：**依赖图是生产约束，不是生产剧本。Manager 可以动态调整组织方式；系统则负责确保每次执行可控、可追踪、不重复。不要为此另建一套 Orca 式 Task 系统。**

- **宿主管并发数、互斥与预算，业务决定归管家。** 要不要取消一个下游任务，是经营上的决定；宿主只负责把「上游没了、下游在等」如实告诉管家，并执行管家或人明确提交的动作。
- **失败只阻断下游。** 一个任务出错，只影响它自己和依赖它的任务。预算耗尽、全局权限问题、CEO 暂停这类项目级事件才停止新派工；一个 Agent 出错不让整家公司停工。
- **先交给管家，处理不了才找 CEO。** 上游取消后看板上显示阻塞、管家收到事件；只有超出授权、预算，或管家处理完仍未解决时，宿主才主动给 CEO 发卡。
- **并发数为 1 是成功路径的基线。** 现有用例在并发数为 1 下，成功路径的断言不变。
- **每次执行可控、可追踪、不重复。** 领取靠围栏、预占靠事务、独占资源靠互斥键；结果不明的外部动作先对账等既有规矩不变。

## 4. 包 A：取消语义

### 4.1 三处自动取消一并去掉

- **循环**：`runWorkflowLoop` 删除开头的 `skipCancelledBranches(store, projectId)`，换成一行信号扫描（4.4）；`skipCancelledBranches` 没有别的调用方，整个函数删除。
- **CEO 卡上的「取消任务」**：`cancelTaskBranch` 不再沿依赖链取消后代，只取消点的那一个任务。函数名改成 `cancelTaskOnly` 之类的实义名。
- **工单补丁**：见 4.3。

下游任务保持待办，由依赖闸挡住（`pickReadyTask` 不会挑到它）。

### 4.2 依赖闸的文案统一

`evaluateUpstream` 里，上游状态是 `cancelled` 时单独一支，单上游与多上游同一句：

- 短理由（写到任务的 `blockedReason`）：`上游已取消`
- 详细说明：`上游任务「{标题}」已取消；本任务不会自动取消，请修改计划补充或替换该依赖`

其余非 `done` 状态（运行中、待验收等）照旧写「等待上游任务完成」。多上游原有那句「不会自动取消本任务或无关分支」并入上面这一句，不再分叉。

### 4.3 工单补丁的预览与应用

- `simulateWorkOrderPatch` 的 `cancelTree` 不再级联：取消一个任务只取消它自己，后代保持原状态。`applyWorkOrderPatch` 按模拟结果落实，随之不再取消后代。
- 契约里的 `cascaded_cancelled` 与 `cascadedTaskIds` 保留，目的是读旧的审计记录（`work_order.coverage_patch_applied` 的 metadata 里存过它）；新产生的模拟结果里 `cascadedTaskIds` 恒为空数组。注释里写明「V0.2 起不再产生」。
- 覆盖缺口检查不变：被取消的任务如果是一个工单的唯一覆盖，照旧报缺口、补丁被拒；后代还在待办，不会被算成缺口。
- 钉着旧行为的三条用例都在 `r4-m5-workorder-coverage.test.ts`：「取消唯一覆盖任务：隐式取消后代、报缺口并拒绝；无关任务仍 ready；同批 link_task 补救后成功」（第 297 行）、「skip_task 与 cancel_task 共用同一级联模拟与缺口门槛」（第 381 行）、「非关键分支失败：另一分支仍 covered…清理失败分支不产生新缺口」（第 405 行）。改写成「后代不被隐式取消；缺口照报；同批补救后照旧成功」，断言的其余部分保留。

### 4.4 信号：看板阻塞、管家事件、兜底升级

上游被取消后，循环在 `syncWorkflow` 之后扫一遍：待办、且依赖里有已取消上游的任务。对每一个：

- **看板**：任务留在 `todo`。看板卡片的主理由由 `task-board-views.ts` 读取时现算，已经是「上游已取消 · 上游「X」已取消，请修改计划补充或替换依赖」（`primaryReasonOf` 的 `upstream_failed`，`task-board-views.ts:291–298`），警告色显示（`BoardCard.tsx:122–134`）。今天单上游的下游等不到显示就被自动取消；去掉之后自然留在待办并显示。渲染层不用改，真机验收核对。
- **管家事件**：每一个这样的任务记一条事件，让管家在事件回合里处理。管家关闭时不记（与既有事件一致）。
  - 类型：`ManagerEventType` 新增 `task_blocked`；`ref` 是下游任务 id；payload 写 `{ upstreamTaskId, upstreamTitle, reason: 'upstream_cancelled' }`。
  - 事件 id 用 `task_blocked:{下游 id}:{上游 id}:{上游的 updatedAt}`：同一个上游同一次取消只记一条，再跑一轮循环不会重复记。
  - 要同步加这一项的地方（穷举位置，漏了编译或运行会出错）：入队白名单 `MANAGER_EVENT_TYPES`（`db/manager-events.ts:141–152`，对不上会抛错）；渲染层的 `MANAGER_EVENT_TYPE_LABEL`（`renderer/src/lib/manager-settings-helpers.ts:605`，`Record<ManagerEventType, string>`）。
  - 事件回合有 10 分钟频控与同项目串行闸门，这类事件可能排到下一次 drain 才被处理，与既有事件一致。
- **管家怎么处理**：唤醒简报里按事件类型加指引的那一段（`bot/manager-events.ts:488–494`）与管家提示词里的「事件决策指引」（`bot/manager-runtime.ts:231`）各加一句，意思相同：有任务因为上游被取消而在等待，宿主不会自动取消它。先看上游为什么取消，再决定：用 propose_plan_patch 提交 update_dependencies 改依赖，或 add_task 补一个替代任务并把下游接上去，或 cancel_pending_task 明确取消下游；超出授权、预算，或需要 CEO 决定时用 resolve_blocker（strategy=escalate）或 request_approval 升级；不要放着不管。
- **什么时候通知 CEO**（三条路，前两条是既有机制，第三条是本包新增）：
  1. 管家主动升级：`resolve_blocker` 的 `escalate` 会把任务转 needs_you 并发一张卡（`bot/manager-executor.ts:1503–1517`）；`request_approval` 发一张审批卡（`:1520–1527`）。
  2. 超出授权或预算：宿主拒绝管家动作时的既有回执与审计（`approval_required` / `rejected`）。
  3. **兜底——管家处理不了**：
     - 管家关闭：没有管家可以自行恢复，扫描到就发卡。
     - 管家开启：事件处理完（`manager_events.status = processed`）之后复核。下游仍是待办、依赖里仍有那个已取消的上游、且没有未处理的同类卡 → 发一张卡。复核放在 `runtime.ts` 的 `processManagerEvents`（`:583–603`）里，drain 返回「已处理」之后对这批事件里的 `task_blocked` 逐个做；逻辑写成一个只读判定加一次写卡的函数，放在新文件里。
     - 事件转 `needs_manual`（自动处理三次失败）：既有的 `postManagerEventBlockedCard` 照旧给卡，本包不改。
- **卡**：标记字符串 `上游已取消`（靠它去重：同一任务没有未处理且带这个标记的卡才发）。文案分两种——管家关闭时：`任务「{下游}」在等：上游「{上游}」已取消，本任务不会自动取消。请修改计划补充或替换依赖，或明确取消它。`；管家处理后仍未解决时：`任务「{下游}」在等：上游「{上游}」已取消，管家处理后仍未解决，本任务不会自动取消。请修改计划补充或替换依赖，或明确取消它。` 按钮：打开任务、取消任务。这张卡不受循环的卡额度约束（一个被阻塞的任务至多一张未处理的卡）。
- 循环发过卡的那一轮 `waitingOnHuman` 为真；只记了事件的那一轮不因此为真（等待原因写进执行报告的「等待前置条件」）。

### 4.5 不改的

- 项目暂停、关闭 Sprint 时的整体取消。
- 管家 `cancel_task`（本来就只取消登记的那一个）与界面上对单个任务的取消。
- 管家提交的计划补丁（只取消显式列出的任务）与计划预览（没有级联，§1.3）。
- Workflow 运行内部的取消与停靠。
- `hasActiveDependents`、`pickWorkflowStartTask`、`bindUpstreamArtifact`。

### 4.6 改动清单

| 文件 | 改动 |
|---|---|
| `src/utility/bot/task-selection.ts` | 删 `skipCancelledBranches` |
| `src/utility/bot/actions.ts` | `cancelTaskBranch` 改成只取消点的那一个任务 |
| `src/utility/bot/dependency-gate.ts` | 已取消的上游单独一支，文案统一 |
| `src/utility/bot/workflow.ts` | 只动开头：删自动取消调用，换成一行信号扫描；新增 `onTaskFinished` 之外的任何调度段改动都不属于本包 |
| `src/utility/bot/upstream-cancelled.ts`（新，名字可调） | 信号扫描、卡去重与文案、事件处理后的复核判定 |
| `src/utility/bot/runtime.ts` | 只在 `processManagerEvents` 末尾加一次复核调用 |
| `src/utility/work-order-coverage.ts` | `cancelTree` 不再级联，`cascadedTaskIds` 恒为空 |
| `src/shared/work-order-coverage-contracts.ts` | 注释写明「V0.2 起不再产生 `cascaded_cancelled`，字段保留以读旧记录」 |
| `src/shared/manager-contracts.ts` | 只在 `ManagerEventType` 里加 `task_blocked` |
| `src/utility/db/manager-events.ts` | 入队白名单加 `task_blocked` |
| `src/utility/bot/manager-events.ts`、`src/utility/bot/manager-runtime.ts` | 唤醒简报与「事件决策指引」各加一句 |
| `src/renderer/src/lib/manager-settings-helpers.ts` | 事件类型标签加一项 |
| 用例 | `bot-runtime.test.ts`「cancels branches whose dependency was cancelled」（第 753 行）、`core-01-gates.test.ts`「blocks review, missing and cancelled upstreams…」的已取消那一段（第 393 行附近）、`v15-05d-d5-a07-dependency-gate.test.ts` 里对 `skipCancelledBranches` 的 3 处调用（第 121、149、186 行）与第 155 行的 `cancel_task` 旧链用例、`r4-m5-workorder-coverage.test.ts` 的三条级联用例；新增 `v1.5-swarm-cancel-semantics.test.ts`（A 组） |

## 5. 包 B：有界并发

### 5.1 滑动窗口

把「挑一个、等一个」换成：

```
在跑 = 映射（任务 id → 执行结果承诺，保持启动顺序）
本轮已试过 = 集合（抛错收场、任务仍是待办的任务，本轮不再挑）
本轮停止派发 = 空 | 原因
循环：
  取消请求？（项目暂停）→ 等在跑的全部结束，返回
  ……工作流启动这一步照旧……
  ……待验收指引：卡额度内才发卡，发了才记为已指引……
  本轮停止派发为空时：只要 在跑数 < 并发上限，挑下一个就绪任务
      （排除在跑的、本轮已试过的、与在跑任务同互斥键的），没有就停；
      挑到了就启动，记入在跑，通知宿主「开始」
  在跑为空 → 没有「额度内还能指引的待验收」就结束，否则继续
  等在跑里最先结束的一个；从在跑里移除，通知宿主「结束」
  按 5.2 的分类处理这一个结果
循环之后：没有执行能力的门卡、发布审批、等待清单、执行报告照旧
```

- 每个任务的结果处理与今天相同，只是发生在这个任务自己结束的时候。
- 循环任何一次返回之前，在跑的任务都已结束。这样 `isCancelled` 的检查点与今天等价。
- 执行承诺永不以异常结束：启动时就把 `runTask` 包成「成功 / 抛错」两种结果，等待与处理都只认结果。

### 5.2 结果分类与停止派发

| 结果 | 级别 | 处理 |
|---|---|---|
| 完成（`done`） | 成功 | 进度消息；连续失败计数清零 |
| 待验收（`review`） | 任务级 | 下一次迭代发指引卡（额度内） |
| 待人工 / 失败（`needs_you` / `failed`） | 任务级 | `task_failed` 事件 + 卡（额度内）；连续失败计数 +1 |
| 单个运行被取消（项目没有暂停） | 任务级 | 通知结束，继续；不计数 |
| 执行异常，一般 | 任务级 | 事件 + 卡（额度内）；本轮不再挑它；连续失败计数 +1 |
| 执行异常，引擎不可用或缺少登录授权（原因以 `RUNTIME_UNAVAILABLE` 开头） | **项目级** | 停止派发；事件 + 卡（额度内） |
| 费用闸的预算类拦截（5.6） | **项目级** | 停止派发；事件 + 卡（额度内） |
| 连续 3 个不同的任务失败、期间没有任务成功 | **项目级（熔断）** | 停止派发 |
| 项目暂停（取消请求） | 项目级 | 等在跑的结束再返回 |

- 阈值常量 `MAX_CONSECUTIVE_FAILED_TASKS = 3`；旧的 `MAX_CONSECUTIVE_FAILURES` 及「同一任务连续失败」的判断随之删除。
- **停止派发**只是不再填窗口：在跑的任务跑完，完成消息与卡照发，结果照常处理。
- **卡额度**（`MAX_NEEDS_HUMAN_PER_RUN = 3`）只是不再发卡：事件照记、派发照常。今天额度用完会停整轮，改掉。
- `waitingOnHuman`：本轮发过卡，或有任务停在 `needs_you` / `failed` / `review`，或因项目级原因停止派发时为真。
- 执行报告：因项目级原因停止时写「提前停止：…」并写明原因（引擎不可用 / 预算 / 连续失败）。

### 5.3 并发上限设置

项目级管家策略（`ManagerPolicy`）加一个可选字段 `maxConcurrentTaskRuns?: number`，与 `autoConfirmPlan` 同样的兼容做法：旧记录缺这个键读产品默认。

- **存放与读取**都在 `src/utility/db/manager-policy.ts`（键 `manager_settings:<项目 id>`，手写的 `parseSettings`，没有 schema 库）：
  - 产品默认 `defaultManagerPolicy()` 里是 **2**。
  - 最小权限基底 `DEFAULT_MANAGER_POLICY`（`src/shared/manager-contracts.ts`）里是 **1**——项目归属无效、记录损坏时回到今天的行为。
  - 读取时取整；不是有限数按默认；超出 1–8 夹到边界（0 与 10 变成 1 与 8）。
- **循环每轮开始时读一次**设置，跑的中途改了设置下一轮才生效。
- **界面**：`ManagerSettingsSection.tsx` 里 `maxRecoveryAttempts` / `maxAdditionalTasks` 两个数字输入项旁边加第三个（1–8），文案写明「同时执行的正式任务数；1 表示逐个执行」。
- **钉着策略形状的用例**要跟着补字段：`v1.5-manager-defaults.test.ts` 第 448–459 行对 `DEFAULT_MANAGER_POLICY` 的 `toEqual`、`manager-settings.test.ts`、渲染层 `manager-defaults-ui.test.ts`。

### 5.4 在跑任务的集合

- `WorkflowLoopContext.onTaskStarted(taskId | null)` 改成两个回调：`onTaskStarted(taskId)`、`onTaskFinished(taskId)`。
- `runtime.ts` 的 `ProjectWorkflowState.activeTaskId` 改成集合 `activeTaskIds: Set<string>`（保持插入顺序）。
- 暂停项目：对集合里每一个任务找正在跑的 Run（`store.listAgentRuns(taskId)` 里状态为 `running` 的那个）并取消。
- `BotStatus`（`src/shared/contracts.ts:1701–1707`）保留 `activeTaskId`，取集合里最早开始的那个；另加 `activeTaskIds: string[]`。渲染层现在只读单个字段（`ChatStream.tsx:108`），不用改；钉着状态形状的渲染层用例（`bot-sync.test.ts`、`bot-send-reconcile.test.ts`、`bot-input-queue.test.ts`、`live-turn-hide.test.ts`、`MentionPicker.test.tsx`）补上新字段。
- 管家 `cancel_task`、`reassign_task` 与界面取消本来就是按任务找 Run（`activeRunOfTask`），不变：只停那一个，别的不受影响。

### 5.5 互斥键

- **账号**：循环挑任务时，排除「互斥键与某个在跑任务相同」的任务。互斥键是 `account:<accountTrackId>`；没有账号轨道的任务没有键。这比执行器的账号租约略宽（不看是否挂工单）：同账号的任务一律不同时跑，租约就不会在循环里撞上。
- **会话与工作区**：每个运行各有自己的运行目录、交付文件与会话记录，会话服务本身拒绝两个未结束的运行共用一条会话（§1.5）。调度器不加会话锁；用例钉住「两个并发任务的运行目录不同」。
- **同一成员**：不加互斥（CEO 决策：暂不做按引擎、按成员的并发上限）。

### 5.6 预算与原子性核对

- 领取与预占的原子性是既有事实（§1.5）。本包的窗口不依赖「先查后领」：两个任务可以同时启动，重复执行由领取围栏兜底。
- **回归用例**钉住两条（已有用例覆盖的在证据里引用，不重复写）：两个运行同时认领同一个任务，只成功一次、只建一个运行；两笔合计超限的并发预占只成功一笔。
- **预算类拦截判为项目级**：任务因费用闸转待人工或失败时，循环读这个任务最新一条 `guardrail_check` 审计（费用闸每次检查都写，`guardrail-engine.ts:529–562`，`decision` 为 `blocked` / `needs_you`，metadata 带 `approvalKind`）。是拒绝、且属于预算类（`approvalKind = budget_override`，或原因以预算类文案开头）→ 按 5.2 停止派发。预算类文案的判定写成费用闸里导出的一个纯函数，文案只在费用闸里定义一次。
- 普通任务车道今天触发不到预算类拦截（§1.5）；这条判定对走其它执行器的任务有效。

### 5.7 认领与重入

- `runTask` 自己认领任务（待办 → 运行中），窗口内不会重复挑同一个任务（排除在跑的与本轮已试过的）。
- 循环的重入仍由 `wf.running` 挡住，不变。

### 5.8 改动清单

| 文件 | 改动 |
|---|---|
| `src/utility/bot/workflow.ts` | 调度段：滑动窗口、结果分类、卡额度语义；`WorkflowLoopContext` 的两个回调 |
| `src/utility/bot/dispatch-stop.ts`（新，名字可调） | 项目级停止的判定：引擎不可用、预算类拦截、熔断计数 |
| `src/utility/bot/runtime.ts` | `activeTaskIds` 集合；暂停时全部取消；`resolveWorkflowState` 给单个与集合 |
| `src/shared/contracts.ts` | `BotStatus.activeTaskIds` |
| `src/shared/manager-contracts.ts`、`src/utility/db/manager-policy.ts` | `maxConcurrentTaskRuns` 字段、默认值、读取夹取 |
| `src/renderer/src/components/settings/ManagerSettingsSection.tsx` | 第三个数字输入项 |
| `src/utility/guardrails/guardrail-engine.ts` | 导出「预算类拒绝」判定；预算类文案只定义一次 |
| `src/utility/executor/task-executor.ts` | 「引擎不可用」原因的前缀改用一个导出的常量（只动这一处） |
| 用例 | 新增 `v1.5-swarm-concurrency.test.ts`（B 组）；改写 `bot-runtime.test.ts` 第 847、1079 行两条；钉策略形状与状态形状的既有用例补字段 |

### 5.9 对既有用例的口径

- 既有用例能不改就不改。直接跑 `runWorkflowLoop` 的 8 个用例文件里，多数只有一个就绪任务、或假的 `runTask` 立即返回，并发上限 2 下成功路径的调用顺序与消息顺序不变，应当原样通过。
- 断言「失败后整轮停止」的用例随本规格改写（已知两条：`bot-runtime.test.ts:847`、`:1079`；若还有别的，逐条列进证据）。
- 某条断言确实只在「逐个执行」下成立时，允许那条用例把项目的并发上限显式设成 1 来保留断言；每一处都要在证据文档里列出改了哪条、为什么。
- 不许把断言放宽成「至少调用一次」「顺序不限」这类弱断言。
- `bot-runtime.test.ts`「runs ready tasks one at a time and posts progress + final report」（第 773 行）钉着两个有依赖关系的任务的调用顺序与进度消息顺序：它在新行为下应当原样通过；通不过就说明窗口实现改变了依赖顺序，要修实现，不改用例。

## 6. 两包的边界与合并顺序

| 文件 | 包 A | 包 B |
|---|---|---|
| `src/utility/bot/workflow.ts` | 只动开头（删自动取消、加一行信号扫描）与 import | 调度段（挑任务、等结果、处理结果）与上下文类型 |
| `src/utility/bot/task-selection.ts`、`dependency-gate.ts`、`actions.ts` | 删自动取消、文案统一、卡上取消不连带 | 不动 |
| `src/utility/work-order-coverage.ts` 及其契约与用例 | 去级联 | 不动 |
| `src/shared/manager-contracts.ts` | 只在事件类型里加 `task_blocked` | 只在 `ManagerPolicy` 里加并发上限字段（两处之间隔着未改动的行） |
| `src/utility/bot/runtime.ts` | 只在 `processManagerEvents` 末尾加一次复核调用 | 在跑集合、暂停、状态（不碰 `processManagerEvents`） |
| `src/utility/db/manager-policy.ts`、设置界面、`src/shared/contracts.ts`、费用闸、`task-executor.ts` | 不动 | 并发上限、状态字段、预算类判定、原因前缀常量 |

两包可以并行开发，集成时先合 A、再合 B。两包都改 `workflow.ts` 与 `runtime.ts`，但各改一段、不相邻；集成时有冲突由集成方解决。

## 7. 用例（必交）

全部用内存库与假的 `runTask`，不调真实引擎。

**A 组（取消语义）**

- A1 单上游已取消：跑一轮循环，下游仍是待办，没有被改成已取消；`audit` 里没有「跳过该任务」的记录。
- A2 递归链 A → B → C，A 取消后跑一轮：B、C 都还是待办。
- A3 依赖闸：单上游已取消 → 不满足，短理由「上游已取消」，详细说明含「不会自动取消」；多上游里有一个已取消 → 同一句；上游只是运行中 → 仍是「等待上游任务完成」。
- A4 信号：
  - A4a 管家开启：跑一轮 → 下游仍是待办；记一条 `task_blocked` 事件（类型、ref、payload、事件 id）；不发卡；再跑一轮不重复记。
  - A4b 管家关闭：不记事件；发一张卡（文案、按钮、标记）；再跑一轮不重复发。
  - A4c 兜底升级：事件处理完之后复核——下游仍被同一个已取消的上游挡着 → 发卡；管家已经把依赖改掉或取消了下游 → 不发；任务上已有未处理的同类卡 → 不发；管家已经升级（任务转 needs_you）→ 不发。
  - A4d 事件还在排队（未处理）时不发卡。
- A5 工单补丁：取消一个任务不再产生 `cascaded_cancelled`，`cascadedTaskIds` 为空；`applyWorkOrderPatch` 之后后代仍是待办；唯一覆盖被取消时缺口照报、补丁照拒。
- A6 改依赖后恢复：把 B 的依赖换成已完成的 D，下一轮循环 B 被执行。
- A7 明确取消仍可用：管家 `cancel_task` B → B 已取消，别的任务不动。
- A8 不误伤：上游只是失败（不是取消）时行为与今天相同（失败任务的下游被依赖闸挡住，不发「上游已取消」的卡、不记 `task_blocked` 事件）。
- A9 CEO 卡上的「取消任务」：取消 A 后，单依赖链上的 B、C 仍是待办（不再被连带取消），多上游与无关任务也不动。

**B 组（有界并发）**

- B1 并发上限 1 的逐字基线：成功路径下 `runTask` 的调用序列、产生的消息与改动前相同。
- B2 并发上限 2：两个无依赖任务，第一个还没结束时第二个已经启动（用可控的延迟承诺证明）；第三个要等空位。
- B3 设置：默认 2；夹取范围（0 → 1、10 → 8、非有限数 → 默认）；项目各自读取；最小权限基底为 1。
- B4 失败只阻断下游：任务 A 失败后，无关的 C 照常派发并完成；依赖 A 的 B 不启动；当时在跑的另一个任务完成后进度消息照发；`waitingOnHuman` 为真。
- B5 暂停：两个在跑时暂停，两个 Run 都被取消；循环在它们结束后返回。
- B6 取消单个任务：只停那一个，另一个继续到结束，循环继续派发。
- B7 项目级停止·引擎不可用：第一个任务以 `RUNTIME_UNAVAILABLE` 抛错后不再起新任务；在跑的跑完；报告写明原因。
- B8 状态：状态查询反映全部在跑任务（`activeTaskIds`），`activeTaskId` 是最早开始的那个；任务结束后从集合里移除。
- B9 不重复挑：同一轮、下一轮都不会挑到在跑的任务；抛错收场、仍是待办的任务本轮不再挑；两个运行同时认领同一个任务只成功一次。
- B10 工作流启动照旧：后台工作流与并发的普通任务并存，互不阻塞。
- B11 互斥键：同账号轨道的两个任务不同时跑，一个结束后另一个才启动；没有账号轨道的任务不受影响。
- B12 熔断：三个不同的任务连续失败 → 停止派发；中间有一个成功 → 计数清零、继续派发；同一个任务只计一次。
- B13 卡额度：三项之后不再发卡，事件照记，派发照常；报告不再写「暂停自动推进」；待验收指引卡额度用完时留到下一轮，循环不空转。
- B14 预算类拦截 → 项目级停止（走真实的费用闸产生一条预算类拒绝的审计）。
- B15 并发隔离：两个并发任务的运行目录不同；会话记录每运行一条若已有用例覆盖，在证据里引用。

## 8. 变异

| 编号 | 变异 | 抓到它的用例 |
|---|---|---|
| MA1 | 循环开头恢复自动取消 | A1、A2 |
| MA2 | 依赖闸对已取消的上游仍写「等待上游任务完成」 | A3 |
| MA3 | 补丁预览仍级联 | A5 |
| MA4 | 不记管家事件 | A4a |
| MA5 | 事件 id 不带上游的 `updatedAt`（每轮重新生成） | A4a |
| MA6 | CEO 卡上的取消仍沿单依赖链取消后代 | A9 |
| MA7 | 管家关闭时不发卡 | A4b |
| MA8 | 事件没处理就发卡（或处理完不复核） | A4c、A4d |
| MA9 | 卡去重失效（每次都发） | A4b、A4c |
| MB1 | 并发上限恒为 1 | B2 |
| MB2 | 不设上限 | B2 |
| MB3 | 判为项目级后仍起新任务 | B7、B12、B14 |
| MB4 | 普通失败被当成项目级 | B4 |
| MB5 | 暂停只取消第一个 | B5 |
| MB6 | 默认值写错（基底也写成 2） | B3 |
| MB7 | 结束回调不报 | B5、B8 |
| MB8 | 读取时不夹取范围 | B3 |
| MB9 | 不排除同互斥键的任务 | B11 |
| MB10 | 卡额度用完就停止派发 | B13 |

## 9. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm run build
git diff --check
```

- 包 A 定向：`pnpm test v1.5-swarm-cancel-semantics bot-runtime core-01-gates v15-05d-d5-a07 dependency r4-m5-workorder-coverage r4-m5-recheck-wiring work-order bot-manager-events manager-events manager-event-recovery v1.5-work-brief-read manager-reply-quote`
- 包 B 定向：`pnpm test v1.5-swarm-concurrency bot-runtime v15-05d-d2-workflow-start v15-05d-d5-a06-claim-race v15-05d-d5-a07 v15-05d-plan-entry-points v1.5-plan-auto-confirm v1.5-host-policy-defaults bot-manager-events manager-events core-03-generic-executor core-01-gates v1.5-manager-defaults manager-settings manager-defaults-ui bot-sync bot-send-reconcile bot-input-queue live-turn-hide MentionPicker guardrail cost-reservation`

另加一次全量，由集成方在定稿的集成头上跑；跑之前先冻结工作树并检查磁盘余量。

## 10. 真机验收

在真机上用真实引擎做，记录实际操作与可见结果：

1. 一个项目里放三个互不依赖的文本任务，并发上限 2：看板上同时有两个任务在跑，第三个等其中一个结束后才启动。同时核对两个在跑的任务各自用的是不同的会话记录与运行目录。
2. 跑的过程中暂停项目：两个任务都停下。
3. 取消上游 A：下游 B 留在待办，看板卡片显示「上游已取消」；管家事件回合后改依赖、补任务或取消，B 有去向。另做一次让管家解决不了的（比如管家关闭），核对兜底卡出现。
4. 让一个任务失败：无关任务继续跑并完成；失败任务的下游在看板上显示阻塞。
5. 对照并发上限 1：同样的三个任务逐个执行。

## 11. 未验证范围

- 真实引擎在并发下的表现（限流、会话数上限、速度）没有测过；默认值 2 是保守起点，实测后再调。
- 两个任务并发时的会话隔离只有读代码的结论与既有用例，没有在真实引擎上看过；真机验收第 1 步要专门看。
- `cli-runner.ts` 的 `realRunRecords` 缓存在并发读写下会互相覆盖，只影响「最近一次实测」徽标的显示，未验证。
- 工单补丁的预览与应用没有生产调用方；去掉级联后它们的行为只在用例里成立。
- 并发下成员归属、产物命名的交叉影响只核对了「每运行一份」的隔离，没有逐条评估。
- 多个项目的循环同时派发时的全局负载没有限制（非目标）。
- 管家收到 `task_blocked` 事件后实际会不会给出合适的补丁，取决于模型，没有在真实引擎上看过。
- 看板上「上游已取消」的显示是读代码得出的，真机验收核对。
- 跨进程写竞争：事务是 SAVEPOINT、没有设 `busy_timeout`；本规格的安全结论都以「单进程、单连接」为前提。

## 12. 解读与待确认

**已按 CEO 决策落地的（2026-12-26）**

1. 默认并发 2，可配置 1–8，先验证真机表现。
2. 不做按引擎、按成员的并发上限；会话与工作区独占资源互斥，领取与预算预占原子（§1.5、§5.5、§5.6）。
3. 普通任务失败只阻断依赖它的任务，无关分支继续执行和派发；只有预算耗尽、全局权限问题、CEO 暂停等项目级事件才停止新派工（§5.2）。
4. 上游取消后，下游保留待办并标记依赖阻塞，由 Manager 自动寻找替代方案；看板显示阻塞，只有超出授权、预算或无法自行恢复时才主动通知 CEO（§4.4）。
5. 实施顺序：先消除隐式级联取消（包括预览），再实现有界并发。
6. CEO 卡上的「取消任务」只取消点的那一个（决策 4 的直接推论）。

**仍请确认的做法（先按建议值实现）**

1. **熔断阈值 3**：连续 3 个不同的任务失败、期间没有任务成功才停止派发。设为 2 会把两个无关任务各自的失败误判成全局故障；设为 3 在引擎挂掉时最多多赔一个任务。
2. **引擎不可用或缺少登录授权直接判项目级**，不等熔断：它从来不是单个任务的问题。
3. **卡额度用完不再停整轮**：只是不再发卡，事件照记、派发照常。
4. **兜底卡的判定**：管家事件处理完之后下游仍被同一个已取消的上游挡着才发；管家主动升级过的（任务已转 needs_you）不重复发。
5. **同账号轨道的任务不同时跑**：比执行器既有的账号租约略宽（不看任务是否挂工单）。
6. 以下沿用 V0.1：`cascadedTaskIds` 保留但恒为空，用来读旧审计记录；短理由改成「上游已取消」；状态查询保留单个 `activeTaskId`（最早开始的）并另给完整集合；超范围的并发数夹到边界（0 与 10 变成 1 与 8），不是回默认值。

**需要你定方向的发现**

7. **成员级 runtime 在预检与执行两端不同源**（§1.6）。建议单独立包统一，方向二选一：
   - 统一到执行端的解析（契约钉的引擎 → 成员偏好 → 角色绑定），两端调用同一个解析函数。代价：改了项目绑定之后，契约钉着旧引擎的任务会继续按旧引擎跑（旧引擎可用时）——这与 2026-12-26 真机上认可的「改绑定后重试旧任务被拒、管家换新任务」不一样。
   - 统一到预检端的严格口径（契约钉的引擎必须等于当前角色绑定），执行端也按这个拒绝。代价：成员偏好在契约没钉引擎时也得先过预检的能力检查（现在预检查的是角色绑定，不是偏好）。
8. **普通任务车道不做预算预占**：这条车道的费用闸只做预测、估价按 0 算，并发下几个任务同时花钱不受日/月上限约束，串行时也一样。要不要给它加估价与预占，另立包决定。
