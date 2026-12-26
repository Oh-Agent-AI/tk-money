# 蜂群调度：普通任务并发与取消语义 规格 V0.1

状态：立包中。基线 `origin/dev` `25666e8`（2026-12-26），`SCHEMA_VERSION` 60，本规格**不升 schema、不写迁移**。分两个包：包 A「取消语义」、包 B「并发调度」。§12 里标「请确认」的做法先按本文的建议值实现，并写进各包证据文档的「解读与待确认」。

修订记录：

| 版本 | 日期 | 变化 |
|---|---|---|
| V0.1 | 2026-12-26 | 首版：循环不再自动取消下游；普通任务按上限并发执行 |

## 0. 一页看懂

Manager 自动推进正式任务的 Project Loop 有两个问题：

1. **串行**。循环每轮只挑一个就绪任务，等它跑完才挑下一个。没有依赖关系的任务也是一个接一个。
2. **替管家做了业务决定**。上游被取消时，只有一个上游的下游任务会被自动取消；有多个上游的却只是等着。两套规则并存，而且前者的本意（跳过废分支）在今天会逼管家重新规划——比如真人素材拿不到、想换 AI 素材，下游已经被取消掉了。同一个策略有三处：循环开头、CEO 卡上的「取消任务」、工单补丁的预览与应用。

做法：

- **包 A（先做）**：三处自动取消一并去掉。上游取消后，下游一律等待；宿主发一张卡、记一个管家事件，由管家改依赖、补任务，或由人明确取消。
- **包 B（后做）**：循环改成有上限的滑动窗口，有空位就开下一个就绪任务。并发数是项目级设置（默认 2）。任一任务出事后本轮不再起新任务，在跑的跑完再收尾。

## 1. 现状（读代码得出，行号对应 `25666e8`）

### 1.1 串行

- `src/utility/bot/workflow.ts` 的 `runWorkflowLoop`：第 252 行 `pickReadyTask` 每轮挑一个就绪任务，第 271 行 `await ctx.runTask(...)` 等它返回才进下一轮。
- 每个项目同一时刻只有一个循环在跑（`src/utility/bot/runtime.ts` 的 `startWorkflow`，`wf.running` 为真时直接返回）。
- 在跑的任务只有一个槽位 `wf.activeTaskId`：循环开始跑一个任务时写入（`runtime.ts:436`），暂停项目时读它去找正在跑的 Run 去取消（`runtime.ts:651`），状态查询里原样给出（`runtime.ts:1571`）。
- 仓库里没有任何并发数的概念。执行器一侧的既有保护只有「一个任务同一时刻只有一个运行」（`task-executor.ts:779–784` 与认领事务 `task-claim.ts:153–190`）；每个运行有自己的工作目录（`dataDir/runs/<runId>`），活动运行的注册表按运行 id 记（`runtime/run-controller.ts`）。费用闸 `GuardrailEngine.check` 在每个任务执行前照常过，**在途预占已经计入**日/月与账号上限（`guardrail-engine.ts:328–412`，超出即硬拦）。

### 1.2 自动取消的两套规则

- `src/utility/bot/task-selection.ts` 第 28–55 行 `skipCancelledBranches`：待办任务**只有一个**上游、且上游已取消，就把下游改成已取消（执行者 `bot`，理由「上游任务「X」已取消，跳过该任务」），循环到不再有变化，所以是递归级联。`runWorkflowLoop` 在每轮开头调用它一次（`workflow.ts:154`）。
- `src/utility/bot/dependency-gate.ts` 第 84–90 行：上游不是 `done` 就挡住。多上游任务遇到已取消的上游时，说明里明写「多前置任务缺少必需上游，请修改计划补充或替换该依赖；不会自动取消本任务或无关分支」。**单上游任务没有这句**——它等不到这一步，已经被上一条取消掉了。
- 看板视图对已取消的上游已经是「上游「X」已取消，请修改计划补充或替换依赖」（`src/utility/db/task-board-views.ts:88`），与依赖闸的多上游规则同一个方向。
- 依赖闸对已取消的上游写的短理由是「等待上游任务完成」——对一个已经取消的任务说「等它完成」是误导。

### 1.3 另外两处同一个策略

- **CEO 卡上的「取消任务」**（`src/utility/bot/actions.ts:60–96` 的 `cancelTaskBranch`）：点一个任务的取消，会沿「只有一个上游」的依赖链把后代一起取消（执行者 `bot`）。管家的 `cancel_task` 不这样，只取消登记的那一个任务。
- **工单补丁的预览与应用**（`src/utility/work-order-coverage.ts:812–890` 的 `simulateWorkOrderPatch`，其中 `cancelTree` 第 868–892 行）：把单上游的待开始后代标成 `cascaded_cancelled`（「上游任务已取消，隐式取消待开始后代」）；`applyWorkOrderPatch`（`src/utility/db/work-order-coverage.ts:127–138`）按模拟结果落实，所以应用时后代真的会被取消。这一对函数在仓库里没有找到生产调用方（只有用例在调），是否已接到界面或管家动作上未验证。

### 1.4 并行的地方（不在本规格范围）

群聊里的成员会话各自执行（成员工作回合），Workflow Kit 的运行在后台推进、不占调度。本规格只改 Project Loop 派发普通正式任务这一条路径。

## 2. 目标与非目标

目标：

- 没有硬依赖的正式任务可以同时执行；并发数与预算由宿主限制。
- 上游取消后，下游一律等待，由管家（或人）决定改依赖、补任务或明确取消。宿主不再按树形传播替管家做这个决定。
- 并发上限设为 1 时，行为与今天逐字相同，逐字基线可以对。

非目标：

- 不改成员工作回合与 Workflow Kit 的并发。
- 不做按引擎、按成员的并发上限（真机实测并发表现后再立包）。
- 不做跨项目的全局并发。
- 不改发布、扣费、改预算、改目标四类受保护操作的授权规则。
- 不改项目暂停与关闭 Sprint 时的整体取消。

## 3. 原则

- **宿主管并发数与预算，业务决定归管家。** 要不要取消一个下游任务，是经营上的决定；宿主只负责把「上游没了、下游在等」如实告诉管家，并执行管家或人明确提交的动作。
- **出事不起新的。** 任一任务执行异常、失败或进入待人工之后，本轮不再派新任务；在跑的跑完，照常收尾。
- **并发数为 1 是基线。** 所有现有用例在并发数为 1 下的断言不变。
- **结果不明的外部动作先对账**等既有规矩不变。

## 4. 包 A：取消语义

### 4.1 三处自动取消一并去掉

- **循环**：`runWorkflowLoop` 删除开头的 `skipCancelledBranches(store, projectId)`；`skipCancelledBranches` 没有别的调用方，整个函数删除。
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
- 契约里的 `cascaded_cancelled` 与 `cascadedTaskIds` 保留，目的是读旧的审计记录（`work_order.coverage_patch_applied` 的 metadata 里存过它）；新产生的模拟结果里 `cascadedTaskIds` 恒为空数组。注释里写明「V0.1 起不再产生」。
- 覆盖缺口检查不变：被取消的任务如果是一个工单的唯一覆盖，照旧报缺口、补丁被拒；后代还在待办，不会被算成缺口。
- 钉着旧行为的三条用例都在 `r4-m5-workorder-coverage.test.ts`：「取消唯一覆盖任务：隐式取消后代、报缺口并拒绝；无关任务仍 ready；同批 link_task 补救后成功」（第 297 行）、「skip_task 与 cancel_task 共用同一级联模拟与缺口门槛」（第 381 行）、「非关键分支失败：另一分支仍 covered…清理失败分支不产生新缺口」（第 405 行）。改写成「后代不被隐式取消；缺口照报；同批补救后照旧成功」，断言的其余部分保留。

### 4.4 信号：卡与管家事件

循环在 `syncWorkflow` 之后扫一遍：待办、且依赖里有已取消上游的任务。对每一个：

- **卡**：还没有未处理的同类卡时，发一张「需要你处理」卡，标记字符串 `上游已取消`（靠它去重），受 `MAX_NEEDS_HUMAN_PER_RUN` 额度约束。文案：
  `任务「{下游}」在等：上游「{上游}」已取消，本任务不会自动取消。请修改计划补充或替换依赖，或明确取消它。`
  按钮：打开任务、取消任务。
- **管家事件**：每一个这样的任务记一条事件，让管家在事件回合里处理。管家关闭时不记（与既有事件一致）。
  - 类型：`ManagerEventType` 新增 `task_blocked`；`ref` 是下游任务 id；payload 写 `{ upstreamTaskId, upstreamTitle, reason: 'upstream_cancelled' }`。
  - 事件 id 用 `task_blocked:{下游 id}:{上游 id}:{上游的 updatedAt}`：同一个上游同一次取消只记一条，再跑一轮循环不会重复记。
  - 入队的类型白名单 `MANAGER_EVENT_TYPES`（`src/utility/db/manager-events.ts:141–152`，对不上会抛错）同步加这一项。
  - 事件回合有 10 分钟频控与同项目串行闸门，这类事件可能排到下一次 drain 才被处理，与既有事件一致。
  - 唤醒简报（`src/utility/bot/manager-events.ts` 里按事件类型加指引的那一段）加一句：「有任务因为上游被取消而在等待，宿主不会自动取消它。请决定：用 update_dependencies 改依赖、用 add_task 补一个替代任务，或用 cancel_pending_task 明确取消；不需要处理就说明理由。」
- 发过信号的那一轮 `waitingOnHuman` 为真。

卡额度用完时：不再发卡，事件照记，循环照常推进别的任务。

### 4.5 不改的

- 项目暂停、关闭 Sprint 时的整体取消。
- 管家 `cancel_task`（本来就只取消登记的那一个）与界面上对单个任务的取消。
- 管家提交的计划补丁（`applyPlanPatch`，只取消显式列出的任务）。
- Workflow 运行内部的取消与停靠。
- `hasActiveDependents`、`pickWorkflowStartTask`、`bindUpstreamArtifact`。

### 4.6 改动清单

| 文件 | 改动 |
|---|---|
| `src/utility/bot/task-selection.ts` | 删 `skipCancelledBranches` |
| `src/utility/bot/actions.ts` | `cancelTaskBranch` 改成只取消点的那一个任务 |
| `src/utility/bot/dependency-gate.ts` | 已取消的上游单独一支，文案统一 |
| `src/utility/bot/workflow.ts` | 删开头的自动取消调用；`syncWorkflow` 之后加一遍信号扫描 |
| `src/utility/work-order-coverage.ts` | `cancelTree` 不再级联，`cascadedTaskIds` 恒为空 |
| `src/shared/work-order-coverage-contracts.ts` | 注释写明「V0.1 起不再产生 `cascaded_cancelled`，字段保留以读旧记录」 |
| `src/shared/manager-contracts.ts`、`src/utility/db/manager-events.ts` | `ManagerEventType` 与入队白名单加 `task_blocked` |
| `src/utility/bot/manager-events.ts` | 唤醒简报加 `task_blocked` 的指引 |
| 用例 | `bot-runtime.test.ts`「cancels branches whose dependency was cancelled」（第 753 行）、`core-01-gates.test.ts`「blocks review, missing and cancelled upstreams…」的已取消那一段（第 393 行附近）、`v15-05d-d5-a07-dependency-gate.test.ts` 里对 `skipCancelledBranches` 的 5 处调用与第 155 行的 `cancel_task` 旧链用例、`r4-m5-workorder-coverage.test.ts` 的三条级联用例；新增 `v1.5-swarm-cancel-semantics.test.ts`（A 组） |

管家提交的计划补丁（`applyPlanPatch`）本来就只取消显式列出的任务，不用改。

## 5. 包 B：并发调度

### 5.1 滑动窗口

把「挑一个、等一个」换成：

```
在跑 = 空映射（任务 id → 执行承诺）
本轮停止派发 = 假
循环：
  取消请求？（项目暂停）→ 等在跑的全部结束再返回
  ……工作流启动、待验收指引这两步照旧……
  本轮停止派发 → 跳过下面两步
  只要 在跑数 < 并发上限：挑下一个就绪任务（排除在跑的），没有就停；
      挑到了就启动，记入在跑，通知宿主「开始」
  在跑为空 → 照旧：没有待指引的待验收就结束，否则继续
  等在跑里最先结束的一个；它出结果后从在跑里移除，通知宿主「结束」
  按今天的方式处理这一个结果（取消 → 返回；完成 → 进度消息；待验收；失败 → 卡……）
  今天会在这里 break 的情形 → 本轮停止派发 = 真（不 break：继续等在跑的结束并处理）
```

- 每个任务的结果处理与今天逐字相同，只是发生在这个任务自己结束的时候。
- 「今天会 break」的情形：执行异常、连续失败、进入待人工等。改成停止派发后，本轮还会把在跑的任务等完；它们的完成消息、卡照发。
- 循环任何一次返回之前，在跑的任务都已结束。这样 `isCancelled` 的检查点与今天等价。

### 5.2 并发上限设置

项目级管家策略（`ManagerPolicy`）加一个可选字段 `maxConcurrentTaskRuns?: number`，与 `autoConfirmPlan` 同样的兼容做法：旧记录缺这个键读产品默认。

- **存放与读取**都在 `src/utility/db/manager-policy.ts`（键 `manager_settings:<项目 id>`，手写的 `parseSettings`，没有 schema 库）：
  - 产品默认 `defaultManagerPolicy()` 里是 **2**。
  - 最小权限基底 `DEFAULT_MANAGER_POLICY`（`src/shared/manager-contracts.ts`）里是 **1**——项目归属无效、记录损坏时回到今天的行为。
  - 读取时取整；不是有限数按默认；超出 1–8 夹到边界。
- **循环每轮开始时读一次**设置，跑的中途改了设置下一轮才生效。
- **界面**：`ManagerSettingsSection.tsx` 里 `maxRecoveryAttempts` / `maxAdditionalTasks` 两个数字输入项旁边加第三个（1–8），文案写明「同时执行的正式任务数；1 表示逐个执行」。
- **钉着策略形状的用例**要跟着补字段：`v1.5-manager-defaults.test.ts` 第 448–459 行对 `DEFAULT_MANAGER_POLICY` 的 `toEqual`、`manager-settings.test.ts`、渲染层 `manager-defaults-ui.test.ts`。

### 5.3 在跑任务的集合

- `WorkflowLoopContext.onTaskStarted(taskId | null)` 改成两个回调：`onTaskStarted(taskId)`、`onTaskFinished(taskId)`。
- `runtime.ts` 的 `ProjectWorkflowState.activeTaskId` 改成集合 `activeTaskIds: Set<string>`（保持插入顺序）。
- 暂停项目：对集合里每一个任务找正在跑的 Run（`store.listAgentRuns(taskId)` 里状态为 `running` 的那个）并取消。
- `BotStatus`（`src/shared/contracts.ts:1701–1707`）保留 `activeTaskId`，取集合里最早开始的那个；另加 `activeTaskIds: string[]`。渲染层现在只读单个字段（`ChatStream.tsx:108`），不用改；钉着状态形状的渲染层用例（`bot-sync.test.ts`、`bot-send-reconcile.test.ts`、`bot-input-queue.test.ts`、`live-turn-hide.test.ts`、`MentionPicker.test.tsx`）补上新字段。
- 管家 `cancel_task`、`reassign_task` 与界面取消本来就是按任务找 Run（`activeRunOfTask`），不变：只停那一个，别的不受影响。

### 5.4 预算与费用闸

每个任务派出前照旧过费用闸（`GuardrailEngine.check`），并发时每一笔在途预占都计入日/月与账号上限（既有行为）。费用闸把某个任务挡下时，它按今天的失败路径收尾（卡、停止派发）。

### 5.5 认领与重入

- `runTask` 自己认领任务（待办 → 运行中），窗口内不会重复挑同一个任务（排除在跑的）。
- 循环的重入仍由 `wf.running` 挡住，不变。

### 5.6 改动清单

| 文件 | 改动 |
|---|---|
| `src/utility/bot/workflow.ts` | 调度段：滑动窗口；`WorkflowLoopContext` 的两个回调 |
| `src/utility/bot/runtime.ts` | `activeTaskIds` 集合；暂停时全部取消；`resolveWorkflowState` 给单个与集合 |
| `src/shared/contracts.ts` | `BotStatus.activeTaskIds` |
| `src/shared/manager-contracts.ts`、`src/utility/db/manager-policy.ts` | `maxConcurrentTaskRuns` 字段、默认值、读取夹取 |
| `src/renderer/src/components/settings/ManagerSettingsSection.tsx` | 第三个数字输入项 |
| 用例 | 新增 `v1.5-swarm-concurrency.test.ts`（B 组）；钉策略形状与状态形状的既有用例补字段 |

### 5.7 对既有用例的口径

- 既有用例能不改就不改。直接跑 `runWorkflowLoop` 的 8 个用例文件里，多数只有一个就绪任务、或假的 `runTask` 立即返回，并发上限 2 下调用顺序与消息顺序不变，应当原样通过。
- 某条断言确实只在「逐个执行」下成立时，允许那条用例把项目的并发上限显式设成 1 来保留断言；每一处都要在证据文档里列出改了哪条、为什么。
- 不许把断言放宽成「至少调用一次」「顺序不限」这类弱断言。
- `bot-runtime.test.ts`「runs ready tasks one at a time and posts progress + final report」（第 773 行）钉着两个任务的调用顺序与进度消息顺序：它在新行为下应当原样通过；通不过就说明窗口实现改变了同批任务的完成顺序，要修实现，不改用例。

## 6. 两包的边界与合并顺序

| 文件 | 包 A | 包 B |
|---|---|---|
| `src/utility/bot/workflow.ts` | 只动开头（删自动取消、加信号扫描） | 调度段（挑任务、等结果、处理结果）与上下文类型 |
| `src/utility/bot/task-selection.ts`、`dependency-gate.ts`、`actions.ts` | 删自动取消、文案统一、卡上取消不连带 | 不动 |
| `src/utility/work-order-coverage.ts` 及其契约与用例 | 去级联 | 不动 |
| `src/shared/manager-contracts.ts` | 事件类型 | 并发上限字段（同一文件、不相邻） |
| `src/utility/bot/runtime.ts` | 不动 | 在跑集合、暂停、状态 |
| `src/utility/db/manager-policy.ts`、设置界面、`src/shared/contracts.ts` | 不动 | 并发上限、状态字段 |

两包可以并行开发，集成时先合 A、再合 B。`workflow.ts` 两包各改一段、不相邻，预期无冲突；`manager-contracts.ts` 两处不相邻。

## 7. 用例（必交）

全部用内存库与假的 `runTask`，不调真实引擎。

**A 组（取消语义）**

- A1 单上游已取消：跑一轮循环，下游仍是待办，没有被改成已取消；`audit` 里没有「跳过该任务」的记录。
- A2 递归链 A → B → C，A 取消后跑一轮：B、C 都还是待办。
- A3 依赖闸：单上游已取消 → 不满足，短理由「上游已取消」，详细说明含「不会自动取消」；多上游里有一个已取消 → 同一句；上游只是运行中 → 仍是「等待上游任务完成」。
- A4 信号：发一张卡（文案、按钮、标记）；再跑一轮不重复发；卡额度用完不发卡但事件照记；管家关闭时不记事件。
- A5 工单补丁：取消一个任务不再产生 `cascaded_cancelled`，`cascadedTaskIds` 为空；`applyWorkOrderPatch` 之后后代仍是待办；唯一覆盖被取消时缺口照报、补丁照拒。
- A6 改依赖后恢复：把 B 的依赖换成已完成的 D，下一轮循环 B 被执行。
- A7 明确取消仍可用：管家 `cancel_task` B → B 已取消，别的任务不动。
- A8 不误伤：上游只是失败（不是取消）时行为与今天相同（失败路径的卡与停止派发不变）。
- A9 CEO 卡上的「取消任务」：取消 A 后，单依赖链上的 B、C 仍是待办（不再被连带取消），多上游与无关任务也不动。

**B 组（并发调度）**

- B1 并发数为 1 的逐字基线：`runTask` 的调用序列、产生的消息与今天相同。
- B2 并发数为 2：两个无依赖任务，第一个还没结束时第二个已经启动（用可控的延迟承诺证明）；第三个要等空位。
- B3 设置：默认 2；范围校验；项目各自读取。
- B4 出事不起新的：一个任务失败后不再起新任务；在跑的另一个跑完后进度消息照发；本轮结果 `waitingOnHuman` 为真。
- B5 暂停：两个在跑时暂停，两个 Run 都被取消；循环在它们结束后返回。
- B6 取消单个任务：只停那一个，另一个继续到结束。
- B7 预算：并发派出的两个任务的预占都计入日上限；超限时第二个被费用闸挡下并走失败路径。
- B8 状态：状态查询反映全部在跑任务。
- B9 不重复挑：同一轮、下一轮都不会挑到在跑的任务。
- B10 工作流启动照旧：后台工作流与并发的普通任务并存，互不阻塞。

## 8. 变异

| 编号 | 变异 | 抓到它的用例 |
|---|---|---|
| MA1 | 循环开头恢复自动取消 | A1、A2 |
| MA2 | 依赖闸对已取消的上游仍写「等待上游任务完成」 | A3 |
| MA3 | 补丁预览仍级联 | A5 |
| MA4 | 不发卡 | A4 |
| MA5 | 不记管家事件 | A4 |
| MA6 | 卡去重失效（每轮都发） | A4 |
| MA7 | CEO 卡上的取消仍沿单依赖链取消后代 | A9 |
| MA8 | 事件 id 不带上游的 `updatedAt`（或每轮重新生成） | A4 |
| MB1 | 并发上限恒为 1 | B2 |
| MB2 | 不设上限 | B2 |
| MB3 | 失败后仍起新任务 | B4 |
| MB4 | 暂停只取消第一个 | B5 |
| MB5 | 默认值写错 | B3 |
| MB6 | 结束回调不报 | B5、B9 |
| MB7 | 读取时不夹取范围 | B3 |

## 9. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm run build
git diff --check
```

- 包 A 定向：`pnpm test v1.5-swarm-cancel-semantics bot-runtime core-01-gates v15-05d-d5-a07 dependency r4-m5-workorder-coverage work-order bot-manager-events manager-events`
- 包 B 定向：`pnpm test v1.5-swarm-concurrency bot-runtime v15-05d-d2-workflow-start v15-05d-d5-a06-claim-race v15-05d-plan-entry-points v1.5-plan-auto-confirm v1.5-host-policy-defaults bot-manager-events core-03-generic-executor v1.5-manager-defaults manager-settings manager-defaults-ui bot-sync bot-send-reconcile bot-input-queue live-turn-hide MentionPicker`

另加一次全量，由集成方在定稿的集成头上跑；跑之前先冻结工作树并检查磁盘余量。

## 10. 真机验收

在真机上用真实引擎做，记录实际操作与可见结果：

1. 一个项目里放三个互不依赖的文本任务，并发上限 2：看板上同时有两个任务在跑，第三个等其中一个结束后才启动。同时核对两个在跑的任务各自用的是不同的会话记录与运行目录（§11 第二条）。
2. 跑的过程中暂停项目：两个任务都停下。
3. 取消 A（上游），下游 B 保持在待办、出现「上游已取消」的卡；管家事件回合后改依赖或取消，B 有去向。
4. 对照并发上限 1：同样的三个任务逐个执行。

## 11. 未验证范围

- 真实引擎在并发下的表现（限流、会话数上限、速度）没有测过；默认值 2 是保守起点，实测后再调。
- **两个任务并发时会不会落到同一条会话记录上**没有查清：常驻会话按会话记录 id 缓存（`DshSessionManager`），走原生会话车道的任务各自解析会话；探查没有追到底「不同任务一定拿到不同会话记录」。真机验收第 1 步要专门看这一点。
- `cli-runner.ts` 的 `realRunRecords` 缓存在并发读写下是否安全没有验证。
- 工单补丁的预览与应用（`previewWorkOrderPatch` / `applyWorkOrderPatch`）没有找到生产调用方；去掉级联后它们的行为只在用例里成立。
- 并发下成员归属、产物命名的交叉影响没有逐条评估。
- 多个项目的循环同时派发时的全局负载没有限制（非目标）。
- 管家收到 `task_blocked` 事件后实际会不会给出合适的补丁，取决于模型，没有在真实引擎上看过。

## 12. 解读与待确认

下面是立包时替 CEO 定的做法，都请确认：

1. **默认并发数 2、范围 1–8。** 取 2 是因为真机还没验过并发下引擎的表现；设为 1 就是今天的行为。最小权限基底（项目归属无效、记录损坏时）取 1。
2. **只做项目级一个旋钮**，按引擎、按成员的上限留到实测之后。
3. **出事不起新的**：一个任务失败后，在跑的跑完，不再起新任务（另一种选择是全部停掉）。
4. **信号两个都发**：卡给 CEO，事件给管家。
5. **卡额度用完时事件照记。**
6. **`cascadedTaskIds` 保留但恒为空**，用来读旧审计记录；也可以连字段一起删掉，那样要处理旧记录的读取。
7. **短理由改成「上游已取消」**：看板与管家经营上下文里都会看到，原来写的是「等待上游任务完成」。
8. **状态查询里的 `activeTaskId`**：保留单个字段取集合里最早开始的那个，另给完整集合，兼容现有界面。
9. **CEO 卡上的「取消任务」只取消点的那一个**，不再连带取消单依赖链上的后代。这一条是探查时才发现的第三处级联；连带取消在 CEO 眼里可能一直是「取消一个分支」的预期，要不要保留请定。
10. **超范围的处理是夹到边界**（0 与 10 都变成 1 与 8），不是回默认值。
