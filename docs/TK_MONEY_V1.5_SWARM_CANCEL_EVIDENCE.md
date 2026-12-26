# 蜂群调度 包 A：取消语义 证据文档

## 1. 基线与提交

- 基线：`a0b9072`（`origin/dev` `25666e8` + 规格 `docs/TK_MONEY_V1.5_SWARM_SCHEDULING_SPEC_V0.1.md` V0.2）。
- 分支：`feat/v1.5-swarm-cancel-semantics`。
- 提交：
  - `a26c07f` feat(v1.5): stop auto-cancelling downstream tasks and hand cancelled upstreams to the manager
  - `8a34802` feat(v1.5): work-order coverage patch cancels only the named task
  - 证据文档提交见本文件所在提交。
- 说明：本包原定由并行工人完成；工人开工后撞上运行时周限额，只留下未提交的开头（依赖闸、任务选择的改动与新用例前四条）。剩余实现、用例、验证与变异由集成方按同一任务书完成。

## 2. 改动文件

| 文件 | 改动 |
|---|---|
| `src/utility/bot/task-selection.ts` | 删 `skipCancelledBranches` |
| `src/utility/bot/dependency-gate.ts` | `evaluateUpstream` 对已取消上游单独一支：短理由 `上游已取消`，详细说明 `上游任务「{标题}」已取消；本任务不会自动取消，请修改计划补充或替换该依赖`；其余非 `done` 状态照旧；去掉 `multiUpstream` 参数 |
| `src/utility/bot/actions.ts` | `cancelTaskBranch` 改成 `cancelTaskOnly`：只取消点名的任务，不再沿单依赖链取消后代 |
| `src/utility/bot/upstream-cancelled.ts`（新） | 信号扫描 `scanUpstreamCancelledSignals`、事件 id、卡文案与去重、事件后复核 `reviewUpstreamCancelledAfterEvents`；卡标记 `UPSTREAM_CANCELLED_CARD_MARK = '上游已取消'` |
| `src/utility/bot/workflow.ts` | 删 `skipCancelledBranches` 的 import 与第 154 行调用，换成一行 `scanUpstreamCancelledSignals` 调用（其余一行未动，留给包 B） |
| `src/utility/bot/runtime.ts` | 只在 `processManagerEvents` 末尾加 `reviewUpstreamCancelledAfterEvents` 复核（`drain` 返回 `processed` 时，对 `eventIds` 里的 `task_blocked` 事件） |
| `src/shared/manager-contracts.ts` | `ManagerEventType` 加 `task_blocked` |
| `src/utility/db/manager-events.ts` | 入队白名单 `MANAGER_EVENT_TYPES` 加 `task_blocked` |
| `src/utility/bot/manager-events.ts` | 唤醒简报按事件类型加指引：`task_blocked` 那一段 |
| `src/utility/bot/manager-runtime.ts` | 管家提示词「事件决策指引」加 `task_blocked` 一句 |
| `src/renderer/src/lib/manager-settings-helpers.ts` | `MANAGER_EVENT_TYPE_LABEL` 加 `task_blocked: '上游取消待处理'` |
| `src/utility/work-order-coverage.ts` | `cancelTree` 改名 `cancelOne` 并去掉级联；替换任务的后代校验文案随新语义改写（条件与错误码不变）；`cascadedTaskIds` 恒为空 |
| `src/shared/work-order-coverage-contracts.ts` | `cascaded_cancelled` 与 `cascadedTaskIds` 的注释写明 V0.2 起不再产生、保留以读旧记录 |
| `src/utility/__tests__/v1.5-swarm-cancel-semantics.test.ts`（新） | A1–A9（17 条） |
| `src/utility/__tests__/bot-runtime.test.ts` | 改写 2 条既有用例（见 §5） |
| `src/utility/__tests__/core-01-gates.test.ts` | 改写 1 条既有用例的已取消上游段 |
| `src/utility/__tests__/v15-05d-d5-a07-dependency-gate.test.ts` | 删 3 处 `skipCancelledBranches` 断言，改写 2 条既有用例 |
| `src/utility/__tests__/r4-m5-workorder-coverage.test.ts` | 改写 3 条级联用例 |

## 3. 规格 §4 各条的落点

- §4.1 三处自动取消一并去掉：`task-selection.ts` 删 `skipCancelledBranches`；`workflow.ts` 开头只留信号扫描；`actions.ts` 的 `cancelTaskOnly` 只取消点名的任务；`work-order-coverage.ts` 的 `cancelOne` 不再级联。下游留在待办，由 `pickReadyTask` → `dependencySatisfied` 挡住。
- §4.2 依赖闸文案统一：`dependency-gate.ts` 的 `evaluateUpstream` 对 `parent.status === 'cancelled'` 单独一支，单上游与多上游同一句（A3）。
- §4.3 工单补丁：`cancelOne` 只改点名任务；`applyWorkOrderPatch` 按模拟结果落实（A5；r4-m5 三条改写用例）。覆盖缺口检查未动：唯一覆盖被取消照报 `COVERAGE_GAP`、补丁照拒。
- §4.4 信号：
  - 看板不用改：`task-board-views.ts` 读取时现算的 `upstream_failed`（label「上游已取消」）在任务留在待办后自然显示（读代码，未真机核对）。
  - 管家事件：`scanUpstreamCancelledSignals` 对每个（下游，已取消上游）对调 `enqueueManagerEvent`，`type: 'task_blocked'`、`ref` 是下游 id、payload `{ upstreamTaskId, upstreamTitle, reason: 'upstream_cancelled' }`、事件 id `task_blocked:{下游 id}:{上游 id}:{上游的 updatedAt}`；管家关闭时不记。
  - 类型落点：`ManagerEventType`、`MANAGER_EVENT_TYPES`、`MANAGER_EVENT_TYPE_LABEL`（`Record<ManagerEventType, string>` 穷举，不加编译不过）。
  - 指引两处：`bot/manager-events.ts` 的 `renderManagerEventBatch` 加 `task_blocked` 一段；`manager-runtime.ts` 的「事件决策指引」加一句（工具名与 `manager-contracts.ts` 的动作类型一致）。
  - 管家关闭：扫描直接发卡（`【上游已取消】任务「{下游}」在等：上游「{上游}」已取消，本任务不会自动取消。请修改计划补充或替换依赖，或明确取消它。`），按钮 `open_task`、`cancel_task`，不占循环的卡额度；同一任务没有未处理且带标记的卡才发。
  - 兜底升级：`processManagerEvents` 的 `drain` 返回 `status === 'processed'` 时，对 `eventIds` 里的事件逐个复核 `task_blocked`——下游仍是 `todo`、依赖里仍有 payload 指的那个已取消上游、且没有未处理的同类卡才发卡，文案在「已取消」后多「管家处理后仍未解决，」。管家改依赖、补任务（下游不再被该上游挡）、取消下游（任务非待办）、升级（任务转 `needs_you`）、已有未处理同类卡，都不发。
  - 只记事件的那一轮 `waitingOnHuman` 不因此为真；发卡（或有未处理同类卡）的那一轮为真。
- §4.5 不改的：项目暂停/关 Sprint 整体取消、管家 `cancel_task`、计划补丁与计划预览、Workflow 内部取消、`hasActiveDependents` / `pickWorkflowStartTask` / `bindUpstreamArtifact` 均未动。

## 4. §7 A1–A9 用例对照（`src/utility/__tests__/v1.5-swarm-cancel-semantics.test.ts`，17 条）

| 编号 | 用例 | 要点 |
|---|---|---|
| A1 | A1 单上游已取消：跑一轮循环下游仍是待办，没有「跳过该任务」的记录 | 下游 `todo`；审计里没有「跳过该任务」；管家关闭时发一张 `【上游已取消】` 卡 |
| A2 | A2 递归链 A→B→C：A 取消后跑一轮，B、C 都还是待办 | 链上无人被取消 |
| A3 | A3 单上游已取消与多上游含已取消都是「上游已取消」，运行中上游仍是「等待上游任务完成」 | 单/多上游 `blockedReason === '上游已取消'`、detail 含「不会自动取消」；运行中上游仍「等待上游任务完成」 |
| A4a | A4a 管家开启：记一条 task_blocked 事件（类型、ref、payload、事件 id），不发卡；再跑一轮不重复记 | 事件 id 带 `updatedAt`；payload 三项；pending；不发卡；唤醒简报渲染含事件、上游 id 与指引 |
| A4a | A4a 下游有两个已取消的上游：每个（下游，上游）对记一条事件，各自的事件 id 不同 | 2 条事件，id 不同 |
| A4b | A4b 管家关闭：不记事件，直接发一张带标记的卡（文案、按钮、标记），再跑一轮不重复发 | 精确文案、`actions = [open_task, cancel_task]`、`actedAt === null`、`waitingOnHuman` 真；第二轮仍 1 张 |
| A4c | A4c 兜底升级：事件处理完，下游仍被同一个已取消的上游挡着 → 发卡（文案标明管家处理后仍未解决） | 走真实 `createBotRuntime` + `processManagerEvents`（假 CLI 返回正常回复）；`drained.status === 'processed'`；精确文案；再处理一轮不重复发 |
| A4c | A4c 兜底升级：管家把依赖改掉了 → 不发卡 | 依赖换成已完成 D 后处理事件，零卡 |
| A4c | A4c 兜底升级：管家取消了下游 → 不发卡 | 下游 `cancelled` 后处理事件，零卡 |
| A4c | A4c 兜底升级：任务上已有未处理的同类卡 → 不重复发 | 先由管家关闭的扫描发卡，再开管家处理事件，仍 1 张且是原卡 |
| A4c | A4c 兜底升级：管家已经升级（任务转 needs_you）→ 不发卡 | 零卡 |
| A4d | A4d 事件还在排队（未处理）时不发卡 | 事件 pending、零卡 |
| A5 | A5 取消一个任务不再产生 cascaded_cancelled，cascadedTaskIds 为空；apply 之后后代仍是待办；唯一覆盖照报缺口照拒 | 模拟无 `cascaded_cancelled`、`cascadedTaskIds`/`impact.cascadedTaskIds` 空、`taskChanges` 只 [a]；`apply` 抛 `COVERAGE_GAP`、库不变；同批 `link_task` 后应用成功、b/c 仍 `todo` |
| A6 | A6 改依赖后恢复：把 B 的依赖换成已完成的 D，下一轮循环 B 被执行 | 循环真的派了 B 并完成 |
| A7 | A7 管家 cancel_task 仍可用：只取消 B，别的不动 | `createManagerActionTool` 真实执行，回执 `applied`，A、C 不动 |
| A8 | A8 不误伤：上游只是失败（不是取消）时行为与今天相同，不发「上游已取消」的卡、不记 task_blocked 事件 | 依赖闸仍「等待上游任务完成」；管家开/关都不发卡、不记事件 |

## 5. 改动的既有用例逐条清单

| 文件 | 用例 | 原来断言什么 | 现在断言什么 | 为什么必须改 |
|---|---|---|---|---|
| `bot-runtime.test.ts` | 「cancels branches whose dependency was cancelled」→「leaves branches in todo when their dependency was cancelled (no auto-cancel)」 | 直接调 `skipCancelledBranches` 断言 B、C 都被改成 `cancelled` | 跑一轮循环：`runTask` 零调用、B/C 仍 `todo`、`waitingOnHuman` 真、管家关闭时给 B 发一张 `上游已取消` 卡 | 被钉的函数已删，行为已按 V0.2 反转（A1/A2 接住） |
| `bot-runtime.test.ts` | 「cancel_task cancels the branch and the tasks depending on it」→「cancel_task cancels only the named task and leaves the tasks depending on it in todo」 | CEO 卡上取消 A 后 B、C 也变 `cancelled`，审计 3 条，报告含「3 项已取消」 | 取消 A 后 B、C 仍 `todo`，审计 1 条；等循环收尾后状态为 `waiting`；有 `上游已取消` 卡；报告含「等待前置条件」、不含「全部完成」 | §4.1 CEO 卡上的取消只取消点名的任务；旧断言（连带取消）已作废 |
| `core-01-gates.test.ts` | 「blocks review, missing and cancelled upstreams, then runs the child once after acceptance」的已取消上游段 | 调 `skipCancelledBranches` 断言 child 被取消 | 用 `runTaskExecutor` 试跑 child：`needs_you`、`blockedReason === '上游已取消'` 且不是「等待上游任务完成」 | 被钉的函数已删；改为钉新的依赖闸文案与拦截路径 |
| `v15-05d-d5-a07-dependency-gate.test.ts` | 「一个上游失败时只阻塞汇合卡，平行普通卡可运行；重试会重查全部上游输入」 | 其中一行 `expect(skipCancelledBranches(...)).toEqual([])` | 删掉该断言（下游保留 `todo` 的断言原样保留） | 函数已删 |
| `v15-05d-d5-a07-dependency-gate.test.ts` | 「一个上游取消、另一个完成时提示改计划，不把缺一项变成整卡或无关分支取消」→「…不自动取消下游或无关分支」 | detail 含「修改计划」「不会自动取消」；`skipCancelledBranches` 为空 | 同一句 detail 照旧，另加 `blockedReason === '上游已取消'`；删 `skipCancelledBranches` 断言 | 函数已删；新文案的短理由要钉住 |
| `v15-05d-d5-a07-dependency-gate.test.ts` | 「cancel_task 与递归跳过分清单关系旧链和多前置汇合，且不取消无关分支」→「CEO 卡上的取消只取消点名的根任务：单前置旧链与多前置汇合都留在待办，无关分支不动」 | CEO 卡取消 root 后 `legacySingle` 也被取消；`skipCancelledBranches` 为空 | `legacySingle`、`multi`、`unrelated` 都仍 `todo`；`legacySingle` 的依赖闸短理由是「上游已取消」；`starts` 照旧 | §4.1；A9 接住 |
| `r4-m5-workorder-coverage.test.ts` | 「取消唯一覆盖任务：隐式取消后代、报缺口并拒绝；无关任务仍 ready；同批 link_task 补救后成功」→「…不级联取消后代…」 | `cascadedTaskIds` 含 b、c；`taskChanges` 含三者；`err.details.cascadedTaskIds` 含 b、c；应用补救后 b、c 被取消 | `cascadedTaskIds`、`impact.cascadedTaskIds`、`err.details.cascadedTaskIds` 都空；`taskChanges` 只 [a]；b、c 出现在 `after.blockedTaskIds`、不在 `readyTaskIds`；`affectedTaskIds` 仍含三者（可用性从 ready 变 blocked）；应用补救后 b、c 仍 `todo` | §4.3 补丁不再级联 |
| `r4-m5-workorder-coverage.test.ts` | 「skip_task 与 cancel_task 共用同一级联模拟与缺口门槛」→「…只跳过点名的任务，不级联取消后代」 | `cascadedTaskIds === [b]` | `cascadedTaskIds === []`、`taskChanges` 只 [a]、b 仍 `todo` | 同上 |
| `r4-m5-workorder-coverage.test.ts` | 「非关键分支失败：另一分支仍 covered，无关 todo 任务仍 ready；清理失败分支不产生新缺口」 | `cascadedTaskIds === [t1c]` | `cascadedTaskIds === []`、`taskChanges` 只 [t1]、`after.blockedTaskIds` 含 t1c | 同上 |

## 6. 退役用例表

| 用例 / 断言 | 原来钉的是什么 | 哪条新用例接住了仍然成立的部分 |
|---|---|---|
| `bot-runtime.test.ts` 原「cancels branches whose dependency was cancelled」（函数级） | `skipCancelledBranches` 的递归级联 | 无（行为反转）；新的循环级行为由 A1、A2 接住 |
| `v15-05d-d5-a07-dependency-gate.test.ts` 第 121、149、186 行三处 `skipCancelledBranches(...).toEqual([])` | 「这些任务不会被跳过」 | 函数已删，断言无对象；同用例里下游保留 `todo` 的断言保留，A1 接住「不自动取消」 |
| `r4-m5-workorder-coverage.test.ts` 三处 `cascadedTaskIds` 级联断言 | 工单补丁级联取消后代 | 无（行为反转）；A5 与改写后的同三条用例接住「后代不被取消 + 缺口照报」 |
| `actions.ts` 旧 `cancelTaskBranch` 的连带取消行为（由 `bot-runtime.test.ts` 的取消用例钉住） | CEO 卡取消沿单依赖链连带 | A9 接住「只取消点名的任务」 |

## 7. 验证命令与结果（实测）

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck        → 通过（node + web）
pnpm test v1.5-swarm-cancel-semantics bot-runtime core-01-gates v15-05d-d5-a07 dependency r4-m5-workorder-coverage r4-m5-recheck-wiring work-order bot-manager-events manager-events manager-event-recovery v1.5-work-brief-read manager-reply-quote
                          → Test Files 14 passed (14)，Tests 209 passed (209)，57.64s
pnpm run build            → 通过（rc=0）
git diff --check          → 干净
```

## 8. 变异检查（独立变异，MA1–MA9；均在提交后的树上做：备份 → 改 → 跑 → 拷回 → 比对 md5）

| 编号 | 变异 | 抓到它的用例 |
|---|---|---|
| MA1 | 循环开头的扫描函数里恢复自动取消（把单上游待办下游改成 `cancelled`） | A1 |
| MA2 | 依赖闸对已取消的上游仍写「等待上游任务完成」 | A3 |
| MA3 | 工单补丁 `cancelOne` 恢复级联（单上游待办后代标成 `cascaded_cancelled`） | A5 |
| MA4 | `emitUpstreamCancelledEvent` 不调 `enqueueManagerEvent` | A4a |
| MA5 | 事件 id 不带 `updatedAt` | A4a |
| MA6 | `cancelTaskOnly` 沿单上游依赖链级联取消后代 | A9 |
| MA7 | 管家关闭时不发扫描卡 | A4b |
| MA8 | `processManagerEvents` 处理完不复核（`status === 'processed'` 改成 `'failed'`） | A4c「事件处理完…→ 发卡」 |
| MA9 | 卡去重失效（`postUpstreamCancelledCard` 不查已有未处理卡） | A4b |

九条全部被抓到；每轮之后文件已从备份拷回并核对 md5 与原文件一致，工作树最终 `git status` 干净。

## 9. 未验证范围

- 真机上的看板显示（「上游已取消」在主理由与警告色位置）与 `task_blocked` 事件在真实引擎上的管家处理：读代码与内存库用例确认，真机验收见规格 §10 第 3 步。
- 唤醒简报新增一段在真实模型提示词里的效果；以及管家收到 `task_blocked` 后会不会给出合适的 `propose_plan_patch` / `add_task` / `cancel_pending_task`（取决于模型）。
- 工单补丁的预览与应用在生产代码里没有调用方（规格 §1.3），新行为只在用例里成立。
- 跨进程并发不涉及（本包只改读时判定与单条写）。

## 10. 解读与待确认

1. **卡片抬头带标记**：规格的标记字符串是 `上游已取消`，但规格给的卡文案里是 `上游「{上游}」已取消`（中间隔着任务标题），`text.includes('上游已取消')` 匹配不到，去重会失效。按仓库既有「工作流没有启动」那张卡的做法，把标记做成抬头 `【上游已取消】` 放在规格句子前面；句子本身逐字不变。A4b/A4c 用例按新文案精确断言。
2. **「发过卡的那一轮 `waitingOnHuman` 为真」的延伸**：管家关闭时，如果之前发过、还没处理的同类卡还在，后续轮次也把 `waitingOnHuman` 记为真（有任务仍在等 CEO 处理，状态保持 `waiting`）；只记了事件（管家开启）的轮次不因此为真。
3. **多个已取消上游**：每个（下游，上游）对记一条事件（事件 id 含上游 id 与 `updatedAt`）；卡按任务去重，只发一张，文案里把已取消上游的标题并列成 `上游「A」「B」已取消`。
4. **事件处理后的复核只看 `status === 'processed'`**：`failed`（含转 `needs_manual`）走既有的 `postManagerEventBlockedCard`，不发「管家处理后仍未解决」的卡（规格 §4.4）。
5. **`replace_task` 的后代校验**：原来是「替代任务是原任务的后代，会被级联取消」。级联去掉后该情形仍然不可用（替代任务会依赖已取消的原任务），保留拒绝与错误码 `PATCH_REPLACEMENT_INVALID`，说明文字改为「替代任务是原任务的后代，依赖已取消的原任务，无法执行」。
6. **顺带发现（未改）**：`src/utility/db/team-decisions.ts` 的 `ENQUEUEABLE_EVENT_TYPES`（`task_failed` / `task_review_ready` / `task_accepted`）没有加 `task_blocked`——那是业务事件跨面只决策一次的入口，本包没有把 `task_blocked` 接进去（规格未要求），如需要请确认。
