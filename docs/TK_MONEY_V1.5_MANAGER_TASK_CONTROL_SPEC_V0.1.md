# 管家任务级运行控制：改派与取消 规格 V0.1

状态：已开发并复核（证据文档 `docs/TK_MONEY_V1.5_MANAGER_TASK_CONTROL_EVIDENCE.md`）。开发基线：计划自动确认包（`docs/TK_MONEY_V1.5_PLAN_AUTO_CONFIRM_SPEC_V0.1.md`）落地后的分支头。本文行号以 dev `d732fc4` 为参照；组队包、默认值包、费用授权包与计划自动确认包会让 manager-* 文件的行号偏移。复核时更正了两处规格笔误（§3 的 E2、E5 与 §2.4 的判定一句），以更正后的文字为准。

## 0. 一页看懂

**问题**：管家今天管不了进行中的任务（以下都是读代码得出的）。

- **派发只认待办**。`dispatch_task`、`assign_member_work`、`assertDispatchableTask`、`pickReadyTask` 都要求任务是 `todo`。`pause_member_work` 停掉运行后任务仍是 `running`，所以「先暂停再指派给别人」走不通。
- **取消进行中的任务没有途径**。`cancel_pending_task` 走的计划补丁要求任务是从未启动的 `todo`（`plan-patch.ts` 的 `assertPendingPlanTask` 对每个变更调用），到不了运行中的任务；而且这类补丁恒为「需确认」，回执也不生成审批卡。
- **改派只换归属**。`assignTeamMemberTask` 是唯一现成的换归属函数，不停运行、不改任务状态、不收口旧回合。

**执行器停止运行后的收尾**（`task-executor.ts:1625-1669`、`:1579-1611`）：停止已确认 → 运行置 `cancelled`、任务退回 `todo`；停止未确认 → 运行 `failed`、任务进 `needs_you`、租约保持、等 CEO 对账。本包不另造这套语义，只等它的结果。

**本包三件事**：

1. 两个新动作：`reassign_task`（改派）、`cancel_task`（取消）。
2. 两个策略开关：`autoReassignTasks`、`autoCancelTasks`，默认开（用户 2026-12-25 的方向：测试阶段用能力解锁版本，先充分论证 Agent 协作的能力，再按具体情况做限制）。
3. 一个共享的「停单个任务并等收尾」件 `stopTaskWorkAndWait`，两个动作共用，后续修「成员停用交接」时复用。

**两条与直觉相反的设计决定**：

- **改派是先登记、后停旧运行**，不是「先停、确认后再改归属」。理由见 §2.2。
- **取消是先停、确认后再取消**。停止未确认就不取消，任务留在「需要你处理」等对账。

## 1. 目标与非目标

目标：

- 管家能把任务改派给另一个成员：待办任务直接换归属；进行中的任务先登记改派、停掉旧运行，确认停止后由新成员接手。
- 管家能取消任务：待办任务直接取消；进行中的任务先停运行，确认停止后再取消。
- 停止未确认时，回执如实说明，任务进入既有的「需要你处理 + 对账」流程。
- 两个动作各受一个策略开关约束，默认开；CEO 可以在设置里逐项关闭，关着时管家只能提请求。
- 提示词登记这两个动作，并写明「停止未确认时不得宣称新成员已接手或任务已取消」。

非目标：

- 不做审批卡。`approval_required` 回执沿用现状：管家转述原因，CEO 在界面上手动操作。
- 不覆盖工作流执行的任务（`declaresWorkflowExecution` 为真）。这类任务的改派与取消在任务卡上手动处理。
- 不释放、不结算任何费用预占。
- 不修「成员停用交接后进行中任务无人执行」的既有缺陷。它是独立的后续包，复用本包的停止件。
- 不给经典对话路径增加工具；不把「宣称核对」扩展到改派 / 取消。
- 不升 `SCHEMA_VERSION`（策略键存在设置 JSON 里）。

## 2. 设计

新增一个管家动作要同时落七处，缺一处就不完整：`shared/manager-contracts.ts`（`ManagerAction` 联合与 `MANAGER_ACTION_TIER`）、`bot/manager-actions.ts`（zod `.strict()` 判别联合）、`bot/manager-executor.ts`（`MANAGER_ACTION_KINDS`；`createActionHost` 的 target 与 version 两个 switch；perform 分发）、`bot/manager-policy.ts`（`preAuthorizedDenial`）、`bot/manager-runtime.ts`（kind 清单与 `ACTION_PAYLOAD_GUIDE`）、`bot/manager-reply-quote.ts` 的任务级动作 kind 列表（先读它的用途再决定是否加入）。组队包的同源用例会强制提示词清单与 `MANAGER_ACTION_KINDS` 完全相等。

### 2.1 共享停止件 `stopTaskWorkAndWait`

新模块 `src/utility/db/task-stop-control.ts`，与 `member-execution-control.ts` 并列；停止函数的导入与调用照它第 253–259 行的写法。

```ts
export type TaskStopSettlement = 'no_active_run' | 'stopped' | 'unconfirmed' | 'timeout' | 'task_changed'
export async function stopTaskWorkAndWait(
  store: AdeStore,
  taskId: string,
  ports: { agentSessions?: …; stopTimeoutMs?: number }
): Promise<{ settlement: TaskStopSettlement; runId: string | null }>
```

规则：

1. 任务当前没有 `queued` / `running` 的 agent run → 返回 `no_active_run`，不调用任何停止函数。
2. 有 → `stopTaskRun(store, run.id, { agentSessions, timeoutMs })`；没有 `agentSessions` 时用 `cancelTaskRun`。写前阻断由它完成，本模块不自己写 `stop_blocked_reason`。
3. 等收尾：每 40ms 读一次任务与运行，最长 `ports.stopTimeoutMs ?? 8_000`。
   - 任务变成 `todo` 且运行是 `cancelled` → `stopped`
   - 任务变成 `needs_you` → `unconfirmed`
   - 任务变成其它状态（被别人取消、完成……）→ `task_changed`
   - 到超时仍是 `running` → `timeout`
4. 本模块只等结果，不改任务状态、不改运行状态、不碰租约与预占。收尾是执行器做的。
5. `stopTaskRun` 自己抛错时不吞，照常向上，由框架记成失败回执。

### 2.2 `reassign_task`（改派）

payload：`{ taskId, toMemberId, reason, handoffNote? }`。tier `pre_authorized`。预检口径同 `dispatch_task` / `review_delivery`（targetRef 用 taskId，expectedVersion 用 `managerTaskStateVersion(task)`）；写之前读 `createActionHost` 里这两个动作的分支。

**预检（事务内；任何一条不满足即拒绝，且零变更）**

- 任务属于本项目，状态是 `todo` 或 `running`。其它状态拒绝，并说明该怎么办（待验收先验收或退回、失败先处理阻断……）。
- 目标成员是本项目 `active` 的 Agent 成员，且不是当前 `assigneeMemberId`。
- 任务没有未核实的停止阻断（`getTaskUnresolvedStopBlockReason`）。有则拒绝「先对账」。
- 任务没有未结束的 Manager 暂停。有则拒绝「先继续或由 CEO 处理」，不得绕过既有暂停语义。
- 任务不是工作流执行的任务。是则拒绝并引导手动处理。
- 策略开关 `autoReassignTasks` 关着 → `approval_required`，零变更。

**执行（事务外等待型分支，仿 `pause_member_work` / `start` / `continue`）**，顺序固定：

1. **事务一，登记改派**：
   1. `recordTaskHandoff(store, { projectId, taskId, eventId: 'manager-reassign:<actionId>' })`。先于归属变更，快照才是「交接时点」的事实。
   2. `assignTeamMemberTask(store, { projectId, taskId, memberId: toMemberId, actor: 'manager' })`。
   3. 把该任务上旧的未结束成员回合（`listOpenMemberWorkTurnsForTask`）逐个 `finishMemberWorkTurn`，`status: 'cancelled'`，`resultSummary` 写「任务已改派给 <新成员>：<reason>」。不收口的话，新成员的提示词会被拼上旧回合的指令（`assignedTaskPromptSuffix` 取第一条未结束回合）。

   > 注（V1.5 工作简报）：原文说的「`handoffNote` 只进动作与审计」缺口已由 `TK_MONEY_V1.5_WORK_BRIEF_SPEC_V0.1.md` 补上——改派收口旧回合时 `handoffNote` 原文落进旧回合简报的 `managerNote`，随简报卡展示并传给接手成员。本节原句保持不变。

   审计 `manager.task_reassigned`（actor `manager`，decision `allowed`，metadata：fromMemberId、toMemberId、登记时的任务状态）。
2. 登记时任务是 `running` → `stopTaskWorkAndWait`。否则跳过。
3. **等待之后重新读取**任务与归属，再写回执。等待期间世界可能变了，回执只能说重新读到的事实。

**为什么先登记、后停**：执行器在停止确认后把任务退回 `todo`（`task-executor.ts:1638-1644`）。如果先停、确认后再改归属，从「退回待办」到「改派落库」之间，执行循环可能已经按旧归属重新派发。先登记就没有这个窗口：旧运行终止前任务仍是 `running`，不会被重新派发（单任务单运行）；终止后的第一次派发就是新成员——执行者每次派发都按 `assigneeMemberId` 现场解析（`task-executor.ts:786-843`）。

**回执**（`data` 带 `kind: 'task_reassign'`，字段：taskId、fromMemberId、toMemberId、stop、taskStatus）

| 收尾 | status | 回执要点 |
|---|---|---|
| `no_active_run`（原为待办） | applied | 已改派给 X；任务在待办，需要立即开始时调用 dispatch_task |
| `stopped` | applied | 已改派给 X；原执行已停止，任务回到待办，将由新成员执行 |
| `unconfirmed` | applied，带告警 | 归属已改为 X；但原执行停止未确认，任务进入「需要你处理」，请 CEO 对账后再继续 |
| `timeout` | applied，带告警 | 归属已改为 X；原执行的停止请求已发出，结果尚未确认 |
| `task_changed` | 按重读的事实 | 归属已改为 X；等待期间任务变为 <状态>，未做其它处理 |

`unconfirmed` 与 `timeout` 各记一条 blocked 审计 `manager.reassign_stop_unconfirmed`，写法仿 `manager.member_pause_unconfirmed`。

### 2.3 `cancel_task`（取消）

payload：`{ taskId, reason }`。tier `pre_authorized`。预检口径同 §2.2。

**预检**

- 任务属于本项目，状态是 `todo` / `running` / `failed` / `needs_you`。`review` 拒绝「待验收任务请先验收或退回」；`done` / `cancelled` 拒绝。
- **必需质检与发布类任务也可以取消**（用户 2026-12-25 的方向：测试阶段用能力解锁版本）。回执与审计明确标出移除的是哪类门禁（`removedGate: 'required_review' | 'publish' | null`），管家转述时 CEO 看得见。计划补丁那条旧路径（`cancel_pending_task`）的既有规则本包不碰；对外发布本身仍需 CEO 批准。
- 未核实的停止阻断 → 拒绝「先对账」。
- 未结束的 Manager 暂停 → 拒绝（同 §2.2）。
- 工作流执行的任务 → 拒绝。
- 策略开关 `autoCancelTasks` 关着 → `approval_required`，零变更。

**执行**

1. 登记时任务是 `running`（或有进行中运行）→ `stopTaskWorkAndWait`。
   - `stopped` → 进第 2 步。
   - `unconfirmed` / `timeout` → **不取消**。回执 `rejected`（「停止未确认，未取消；任务待对账」），记 blocked 审计 `manager.cancel_stop_unconfirmed`。
   - `task_changed` → 按重读的事实回执，不做任何变更。
2. 事务：重新读取任务，仍是可取消的状态才 `transitionTask({ taskId, toStatus: 'cancelled', actor: 'manager', reason })`。取消的收口全部由它完成（工作流状态 teardown、发布审批失效、工单复查、成员回合收口），本包不另写。审计 `manager.task_cancelled`。

**回执**（`data` 带 `kind: 'task_cancel'`：taskId、stop、removedGate、dependentTaskIds、reservedReservationCount）

- applied：「任务已取消」。取消的是必需质检或发布类任务时加「该任务是必需质检 / 发布类任务，取消后对应门禁不再存在」。有下游依赖时加「依赖它的 N 个任务（…）不会自动执行，需要时请重新规划」。有未结清预占时加「该任务有 N 笔费用预占待对账，取消不会释放它们」。

### 2.4 策略开关

`ManagerPolicy` 加两个可选键 `autoReassignTasks`、`autoCancelTasks`，默认 true（与默认值包的方向一致：Manager 的自动动作默认解锁）。接通三处，做法与组队包的 `autoTeamMemberLifecycle` 相同：持久化读写（`db/manager-policy.ts`）、IPC `.strict()` schema（`bot/manager-settings-service.ts`）、界面 `AUTO_POLICY_KEYS` 与 `MANAGER_POLICY_META`（`renderer/src/lib/manager-settings-helpers.ts`）。

读取规则与默认值包、计划自动确认包的 `autoConfirmPlan` 一致：没有设置记录取默认；合法记录按存值，旧记录缺这两个键读作 `true`；记录损坏按最小权限，即 `false`。

- label：`允许 Manager 改派任务`、`允许 Manager 取消任务`
- impact：
  - 改派：`默认开启。Manager 可以把任务改派给其他成员：待办任务直接换归属；进行中的任务会先登记改派、再停止原执行，停止确认后由新成员接手。停止未确认时任务进入「需要你处理」。关闭时由你在任务卡上手动指派。`
  - 取消：`默认开启。Manager 可以取消任务：进行中的任务先停止原执行，停止确认后才取消。取消必需质检或发布类任务时会在回复里标出。关闭时由你手动取消。`
- 判定：`preAuthorizedDenial` 加两个 case，开关关着时的结果是 `approval_required`（与 §2.2、§2.3 的预检表一致；管家只能提请求，由 CEO 在任务卡上手动决定）。宿主对这个结果不生成审批卡，只把它写进回执，管家如实转述并说明手动入口。既有各 case 仍返回 `denied`，行为不变。

默认值包会把 `MANAGER_ENABLE_META.impact` 写成「自动动作（派发、重排、复审、恢复、组队）默认可用，可在下方逐项关闭」。本包把改派、取消加进这个清单（计划自动确认包会把「计划自动确认」也加进去，接在它后面）。

计划自动确认包落地后，管家提交的纯任务计划会立即创建任务并进入调度；改派与取消对这类任务同样适用，不需要特殊处理。

### 2.5 提示词（`manager-runtime.ts`）

- `OUTPUT_CONTRACT` 的「kind 只能是」清单加两个动作。
- `ACTION_PAYLOAD_GUIDE` 加两行：
  - `reassign_task: { taskId, toMemberId, reason, handoffNote? } 把任务改派给另一个 active 的 Agent 成员。待办任务直接换归属；进行中的任务宿主会先登记改派、再停止原执行并等停止结果。targetRef 用 taskId，expectedVersion 用该任务 stateVersion。`
  - `cancel_task: { taskId, reason } 取消任务。进行中的任务宿主先停止原执行，停止确认后才取消；停止未确认时任务会进入「需要你处理」。取消必需质检或发布类任务时回执会标出，转述时原样告诉 CEO。targetRef 用 taskId，expectedVersion 用该任务 stateVersion。`
- 硬规则：「改派与取消进行中的任务都要先停止原执行。回执里的停止结果是 unconfirmed 或 timeout、或任务处于需要你处理时，不得宣称新成员已接手或任务已取消；如实转述原因并引导 CEO 对账。」

### 2.6 不变量

1. 停止运行只经 `stopTaskRun` / `cancelTaskRun`（写前阻断），不直接改运行状态。
2. 任务状态只经 `transitionTask`；归属只经 `assignTeamMemberTask`。
3. 停止未确认时不取消任务，不改 `stop_blocked_reason`，不释放租约与预占。
4. 两个开关默认开；关着时两个动作零变更。
5. 取消必需质检或发布类任务时，回执与审计必须标出移除的门禁；对外发布本身仍需 CEO 批准。
6. 任何 `await` 之后先重新读取状态，再落副作用或写回执。
7. 同一 actionId 重放返回原回执，不重复停止、不重复改派（沿用框架既有机制，用例要证）。

## 3. 用例（必交）

新测试文件前缀 `v1.5-task-control-`，放 `src/utility/__tests__/`；界面用例放 `src/renderer/src` 对应位置。全部断言实际副作用。真实执行器的用例照 `native-session-executor.test.ts` 第 379 行与第 490 行两个用例的夹具写（假驱动 + 真执行器）。

**A. 契约与登记**

- A1 zod：两个动作的合法 payload 被解析；缺必填、多未知字段整条拒绝。
- A2 提示词：kind 清单含两个动作（组队包同源用例已钉），有两行 payload 说明与硬规则。
- A3 `MANAGER_ACTION_TIER` 里两个动作都是 `pre_authorized`；`MANAGER_ACTION_KINDS` 含两者。
- A4 预检口径：targetRef / expectedVersion 与 `dispatch_task` 一致（错的项目 → 拒绝；错的版本 → conflict）。

**B. 共享停止件**

- B1 没有进行中运行 → `no_active_run`，停止函数未被调用。
- B2 真实执行器 + 假驱动响应 abort → `stopped`：运行 `cancelled`、任务 `todo`。
- B3 假驱动不响应 → `unconfirmed`：运行 `failed`、任务 `needs_you`、审计 `agent_run.stop_unconfirmed`。
- B4 停止请求发出后、确认之前，运行的 `stop_blocked_reason` 已写入（写前阻断）。

**C. 改派**

- C1 待办任务：applied；assignee 与 assigneeMemberId 换成新成员；该任务的 grants 只剩新成员；交接记录一条；审计 actor 为 manager；停止函数未被调用；任务仍是 `todo`。
- C2 进行中任务（真实执行器 + 假驱动）：**登记先于停止**——在停止函数被调用的那一刻，库里的归属已经是新成员（用替身在调用瞬间读库断言）。最终：运行 `cancelled`、任务 `todo`、归属是新成员、旧回合 `cancelled`、交接记录一条、回执 `stop === 'stopped'`。
- C3 接手的是新成员：C2 之后触发一次派发，断言新运行的提示词里是新成员的身份指令，不是旧成员的。
- C4 停止未确认：回执 `stop === 'unconfirmed'` 且含「需要你处理」；归属已改；任务 `needs_you`；审计 `manager.reassign_stop_unconfirmed` 一条。
- C5 超时：替身让任务一直是 `running` 直到超时 → `stop === 'timeout'`；归属已改；审计一条。
- C6 等待期间世界变了：停止等待中把任务改成 `done` → 回执按重读的事实；之后没有任何变更。
- C7 拒绝（各一条，均零变更）：目标成员不是 active / 不是 Agent / 是同一人 / 属于别的项目；任务状态是 `review` / `done` / `cancelled` / `failed` / `needs_you`；任务不属于本项目。
- C8 未核实的停止阻断 → 拒绝。
- C9 未结束的 Manager 暂停 → 拒绝。
- C10 工作流执行的任务 → 拒绝。
- C11 开关关着 → `approval_required`。
- C12 版本冲突 → `conflict`。
- C13 幂等：同一 actionId 重放返回同一回执，停止函数只被调用一次。

**D. 取消**

- D1 待办任务：applied；状态 `cancelled`；审计 `manager.task_cancelled`。
- D2 进行中任务（真实执行器 + 假驱动响应）：**先停后取消**——任务流转到 `cancelled` 的那一刻，运行已经是 `cancelled`。最终任务 `cancelled`、成员回合 `cancelled`；回执 `stop === 'stopped'`。
- D3 停止未确认：未取消；任务 `needs_you`；回执 `rejected`；审计 `manager.cancel_stop_unconfirmed`。
- D4 超时：未取消。
- D5 必需质检任务、发布类任务：默认可取消；回执的 `removedGate` 与审计如实标出；经 `createManagerTurnRunner` 落库的消息里能看到取消的是哪类任务。同时断言对外发布本身仍需 CEO 批准（既有行为不变）。
- D6 下游依赖：回执列出 dependentTaskIds；这些下游任务的状态没有被本动作改动。
- D7 费用预占：有 `reserved` 预占的任务被取消后，预占的行数与状态不变。
- D8 等待期间任务被别人取消 → 回执如实说明已是已取消，不重复流转。
- D9 开关关着、版本冲突、状态不允许（`review`、`done`）。
- D10 幂等。

**E. 开关**

- E1 持久化往返（经 IPC）：打开 → true、revision +1、审计 actor 为 ceo；关闭 → false。
- E2 读取规则：新项目（没有设置记录）默认 `true`；旧记录缺这两个键读作 `true`；记录损坏读作 `false`（最小权限）。
- E3 `.strict()` 没被放宽。
- E4 界面：两个开关随 `AUTO_POLICY_KEYS` 出现；保存的 patch 只含改动的键；「撤销授权」把它们一并关掉。
- E5 `MANAGER_ENABLE_META.impact` 的自动动作清单里有改派和取消，原有的项都还在（清单按已有项累加，不写死数量）。

**F. 真实链路**

- F1 经 `createManagerTurnRunner` 加注入的 CLI 序列：管家提交 `reassign_task`（待办任务，开关打开）→ 回执 applied → 落库的消息如实转述。
- F2 同上提交 `cancel_task`（开关关着）→ `approval_required` → 落库的消息是引导，不是「已取消」。

**变异检查必做**。脚本每次从备份拷回并比对 md5，备份只在最后退出时清理；开变异前先确认未变异的树全绿。

| 编号 | 变异 | 应失败 |
|---|---|---|
| M1 | 提示词清单去掉两个动作 | A2 |
| M2 | 改派判定不看开关 | C11 |
| M3 | 取消判定不看开关 | D9 |
| M4 | 进行中任务改派时不调用停止件 | C2、C4 |
| M5 | 改派改成「先停后登记」 | C2 |
| M6 | 停止件把 `unconfirmed` 当成 `stopped` | B3、C4、D3 |
| M7 | 不收口旧回合 | C2、C3 |
| M8 | 去掉回执里的门禁标记 | D5 |
| M9 | 停止未确认时照样取消 | D3、D4 |
| M10 | 写回时丢掉两个键 | E1 |
| M11 | await 之后不重读，用等待前的快照写回执 | C6、D8 |

## 4. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm test v1.5-task-control v1.5-team-lifecycle bot-manager native-session-executor quote-reply-manager-control
pnpm test v15-05d-d5-e03 rel-10-stop manager-settings manager-policy
pnpm test src/renderer/src
pnpm run build
git diff --check
```

允许跑一次全量 `pnpm test`（冻结工作树后；磁盘可用低于 3Gi 先停下；ENOSPC 判为环境问题）。真实停止行为（真实 CLI 进程被 abort 后是否按时收尾）留真机验收。

## 5. 解读与待确认

1. **两个开关默认开，必需质检与发布类任务也可以取消**，依据是用户 2026-12-25 的方向：测试阶段用能力解锁版本，先充分论证 Agent 协作的能力，再根据具体情况做限制。我没动的是 AGENTS.md 写死的受保护操作（发布 / 扣费 / 改预算 / 改目标）。
2. **改派先登记后停**（§2.2）。代价是停止未确认时归属已经换了；好处是没有重新派发的竞争窗口，且对账后自然由新成员接手。
3. **停止未确认或超时时，改派的回执仍是 applied 加告警**，因为归属确实改了。提示词的硬规则负责让管家不把它说成「新成员已接手」。
4. **仍然存在的两处技术性限制**（不是权限限制，是还没做，后续放开）：工作流执行的任务不能由管家改派或取消；处于 Manager 暂停中的任务要先继续再操作。
5. **工作流执行的任务不在范围内**。
6. **既有缺陷留后续包**：成员停用的 handoff 策略把运行记录直接改成已取消（不真正停止进程、不写停止阻断），旧回合不收口，任务仍是 `running`，而所有派发入口只认待办。这是读代码得出的推断，未实测；后续包先写用例钉实再修，修复复用 `stopTaskWorkAndWait`。
7. **未验证范围**：真实模型是否会正确使用这两个动作、是否如实转述停止结果，只能真机看。
8. **真机验收**（打包后）：
   1. 开启两个开关，让管家把一个待办任务改派给另一成员 → 归属变了、任务卡指派更新。
   2. 让一个任务跑起来，再让管家改派 → 原运行停止、任务回到待办、下一次执行以新成员身份进行。
   3. 让管家取消一个进行中的任务 → 停止确认后任务变成已取消。
   4. 对必需质检任务让管家取消 → 得到的是引导，任务没变。

   截图与记录放 `artifacts/`，不入库。
