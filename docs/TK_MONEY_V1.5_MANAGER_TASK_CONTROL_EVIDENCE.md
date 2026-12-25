# 管家任务级运行控制（改派与取消）证据文档

规格：`docs/TK_MONEY_V1.5_MANAGER_TASK_CONTROL_SPEC_V0.1.md`（未修改）。
基线：`35aa6a2`（计划自动确认包复核后的头 `f808494` + 本包两个规格提交）。
分支：`feat/v1.5-manager-task-control`。

## 改动文件

代码（8 个）：

- `src/shared/manager-contracts.ts` — `ManagerAction` 联合加 `reassign_task` / `cancel_task`；`ReassignTaskPayload` / `CancelTaskPayload`；`MANAGER_ACTION_TIER` 两个动作均为 `pre_authorized`；`ManagerPolicy` 加可选键 `autoReassignTasks` / `autoCancelTasks`。
- `src/utility/bot/manager-actions.ts` — 两个动作的 zod `.strict()` schema。
- `src/utility/bot/manager-executor.ts` — `MANAGER_ACTION_KINDS`；`actionTaskId`；`createActionHost` 的 target 与 version 两个 switch 各加两 case（口径同 `dispatch_task`）；`performManagerAction` 加安全网抛错（事务外等待分支处理）；事务外等待型分支 + `performTaskReassign` / `performTaskCancel`。
- `src/utility/bot/manager-policy.ts` — `mergePolicy` 补两个键；`preAuthorizedDenial` 加两个 case（返回结构补 `outcome`，开关关闭时 `approval_required`；既有 case 行为逐字不变）。
- `src/utility/bot/manager-runtime.ts` — `OUTPUT_CONTRACT` kind 清单加两个动作；`ACTION_PAYLOAD_GUIDE` 加两行说明与硬规则（§2.5 原文）。
- `src/utility/bot/manager-reply-quote.ts` — 任务级动作 kind 清单加 `reassign_task` / `cancel_task`（该清单用途：按 manager_action_ledger 把任务级动作追溯到 CEO 源消息做回复引用；改派与取消同为任务级动作，加入后管家汇报能引用到原请求）。
- `src/utility/db/manager-policy.ts` — `defaultManagerPolicy()` 两个键默认 true；`minimalPermissionSettings()` 加两个 false；`parseSettings()` 旧记录缺键读 true；`updateManagerSettings()` 写整行含两个键。
- `src/utility/db/task-stop-control.ts`（新）— 共享停止件 `stopTaskWorkAndWait` 与 `activeRunOfTask`。
- `src/utility/bot/manager-settings-service.ts` — IPC 策略补丁 schema 加两个 `booleanPatch` 键（`.strict()` 不变）。
- `src/renderer/src/lib/manager-settings-helpers.ts` — `AUTO_POLICY_KEYS` 加两个键；`MANAGER_POLICY_META` 加两条 label/impact（§2.4 原文）；`MANAGER_ENABLE_META.impact` 的自动动作清单末尾追加「改派任务、取消任务」；`managerDraftFromSettings` 草稿补两个键（缺省按 false 兜底）。

用例（7 个新文件）：

- `src/utility/__tests__/v1.5-task-control-stop.test.ts`（B1–B4）
- `src/utility/__tests__/v1.5-task-control-contract.test.ts`（A1–A4）
- `src/utility/__tests__/v1.5-task-control-reassign.test.ts`（C1–C13）
- `src/utility/__tests__/v1.5-task-control-cancel.test.ts`（D1–D10 + D5b 真实链路）
- `src/utility/__tests__/v1.5-task-control-policy-switch.test.ts`（E1–E3）
- `src/utility/__tests__/v1.5-task-control-turn.test.ts`（F1–F2）
- `src/renderer/src/components/settings/v1.5-task-control-manager-settings-ui.test.ts`（E4 + E5）

改动的既有用例（3 个，均为「策略新增两个键」带来的夹具/期望更新，未放宽任何断言）：

- `src/utility/__tests__/v1.5-manager-defaults.test.ts` — `minimalPolicy()` 期望的最小权限形状补 `autoReassignTasks: false, autoCancelTasks: false`（损坏记录回落的最小权限集合新增两键，规格 §2.4）。
- `src/renderer/src/lib/__tests__/manager-defaults-ui.test.ts` — `defaultSnapshot()` / `explicitOffSnapshot()` 夹具镜像 `defaultSettings()` 的新读出形状（两键 true / false）；E1 用例名「五个开关」改「各开关」（循环断言遍历 `AUTO_POLICY_KEYS` 不变）。
- `src/renderer/src/store/useManagerSettingsStore.test.ts` — 「撤销授权」patch 期望补两个键 false（`revokeManagerAuthorizations` 遍历 `AUTO_POLICY_KEYS` 生成 patch）。

## 规格 §2 落点（新增动作的七处，逐处）

1. `shared/manager-contracts.ts`：`ManagerAction` 联合 + `MANAGER_ACTION_TIER`（两个动作 `pre_authorized`）。
2. `bot/manager-actions.ts`：`ManagerActionSchema` 判别联合加两个 `.strict()` 成员；`payload.reason` 必填、`handoffNote` 可选。
3. `bot/manager-executor.ts` `MANAGER_ACTION_KINDS`：末尾追加两个 kind（组队包同源用例 A2 钉死提示词清单与本清单相等）。
4. `bot/manager-executor.ts` `createActionHost.resolveTargetProjectId`：`reassign_task` / `cancel_task` 与 `dispatch_task` 同款——`targetRef !== payload.taskId` 拒绝、按任务归属解析项目。
5. `bot/manager-executor.ts` `createActionHost.resolveCurrentVersion`：同 `dispatch_task`——`managerTaskStateVersion(task)`。
6. `bot/manager-executor.ts` perform 分发：`performManagerAction` 的 switch 里两 case 抛错（与 `pause_member_work` 同款安全网），真实执行在 `execute()` 的事务外等待型分支（仿 pause/start/continue：`authorizeForWrite` 事务内复检 → 读最新版本比对 → await → applied 回执与审计同事务记账）。
7. `bot/manager-policy.ts` `preAuthorizedDenial`：两个 case，开关关着返回 `{ reason, outcome: 'approval_required' }`（既有各 case 的返回包成 `{ reason, outcome: 'denied' }`，行为不变；函数是模块私有）。

外加（§2 开头同段列出的其余两处）：

8. `bot/manager-runtime.ts`：`OUTPUT_CONTRACT` kind 清单、`ACTION_PAYLOAD_GUIDE` 两行说明与硬规则（§2.5）。
9. `bot/manager-reply-quote.ts`：任务级 kind 清单加两个动作（用途见上文）。

## §2.1 共享停止件

`src/utility/db/task-stop-control.ts`：

- 无 queued/running 运行 → `no_active_run`，不调用任何停止函数（B1）。
- 有 → 有 `agentSessions` 走 `stopTaskRun`，否则 `cancelTaskRun`；写前阻断由它们完成，本模块不写 `stop_blocked_reason`。
- 每 40ms 读任务与运行，最长 `stopTimeoutMs ?? 8_000`：`todo`+运行 `cancelled` → `stopped`；`needs_you` → `unconfirmed`；其它状态 → `task_changed`；超时仍 running → `timeout`。
- 只等结果，不改任务/运行状态，不碰租约与预占；`stopTaskRun` 抛错不吞。
- 停止函数导入与调用照 `member-execution-control.ts`（有 `ports.agentSessions` 走 `stopTaskRun`，否则 `cancelTaskRun`）。

## §2.2 / §2.3 动作执行顺序

- 改派：预检（事务内，零变更拒绝）→ 事务一登记（`recordTaskHandoff`（eventId `manager-reassign:<actionId>`）→ `assignTeamMemberTask` → `listOpenMemberWorkTurnsForTask` 逐个 `finishMemberWorkTurn('cancelled', '任务已改派给 <新成员>：<reason>')` → 审计 `manager.task_reassigned`）→ 登记时 running 则 `stopTaskWorkAndWait` → 重新读取后写回执（data `kind: 'task_reassign'`，字段 taskId/fromMemberId/toMemberId/stop/taskStatus）。`unconfirmed` / `timeout` 各记一条 blocked 审计 `manager.reassign_stop_unconfirmed`。
- 取消：预检 → 登记时 running（或有进行中运行）先 `stopTaskWorkAndWait`；`unconfirmed` / `timeout` 不取消（回执 rejected + blocked 审计 `manager.cancel_stop_unconfirmed`）；`task_changed` 按重读事实回执、零变更；确认后事务内重新读取、仍是可取消状态才 `transitionTask('cancelled', actor 'manager')`（收口全部由它完成）+ 审计 `manager.task_cancelled`（metadata 含 removedGate / dependentTaskIds / reservedReservationCount）。回执 data `kind: 'task_cancel'`（taskId/stop/removedGate/dependentTaskIds/reservedReservationCount）。
- `removedGate`：`taskType === 'publish'` → `'publish'`；`reviewTarget.required === true` → `'required_review'`；否则 null。回执 reason 相应加「该任务是必需质检 / 发布类任务，取消后对应门禁不再存在」。
- 下游依赖：未到终态（非 done/cancelled）且显式/父任务依赖指向该任务的任务，回执列出并提示「不会自动执行，需要时请重新规划」。
- 费用预占：`listProductionReservations({ taskId, status: 'reserved' })` 计数，回执与审计标出「取消不会释放它们」。

## §3 用例（全部断言实际副作用）

- A1 zod 解析与拒绝；A2 提示词登记（kind 清单、两行 payload 说明、硬规则）；A3 tier/kinds；A4 targetRef/expectedVersion 口径与 `dispatch_task` 一致（错项目 rejected、错版本 conflict、targetRef 与 taskId 不一致 rejected）。
- B1 无运行 → `no_active_run` 且 stopRun 未被调用；B2 真实执行器 + 假驱动响应 abort → `stopped`（运行 cancelled、任务 todo）；B3 closeSession 超时 → `unconfirmed`（运行 failed、任务 needs_you、审计 `agent_run.stop_unconfirmed`）；B4 写前阻断（确认前 `stop_blocked_reason` 已持久化）。
- C1 待办改派（归属/grants/交接/审计/零停止）；C2 进行中改派（替身在 `stopRun` 调用瞬间读库，断言归属已是新成员；最终运行 cancelled、任务 todo、旧回合 cancelled、交接一条）；C3 改派后再派发，新运行提示词是新成员身份且不含旧成员身份与旧回合指令；C4 停止未确认（applied 带告警、归属已改、needs_you、`manager.reassign_stop_unconfirmed` 一条）；C5 超时（替身运行一直 running 到超时；归属已改；审计一条）；C6 等待期间任务被改成 done（回执按重读事实、动作零额外变更）；C7 成员与状态两类拒绝各零变更；C8 未核实停止阻断拒绝；C9 Manager 暂停中拒绝；C10 工作流任务拒绝；C11 开关关着 approval_required；C12 版本冲突 conflict；C13 同 actionId 重放同回执、停止只调一次。
- D1 待办取消；D2 进行中取消（Proxy 截停 `transitionTask`，断言流转 cancelled 那一刻运行已是 cancelled；成员回合由既有收口关闭）；D3 停止未确认不取消；D4 超时不取消；D5 必需质检与发布类任务可取消且 removedGate 如实标出（发布验收仍被既有门禁拒绝、无发布记录）+ D5b 经 `createManagerTurnRunner` 的落库消息提到「必需质检」「门禁不再存在」；D6 下游依赖列出且状态不动；D7 预占行数与状态不变；D8 等待期间被别人取消时如实回执、不重复流转；D9 开关关着/版本冲突/review/done 拒绝；D10 幂等。
- E1 IPC 往返（打开 true、revision +1、审计 actor ceo、关闭 false）；E2 默认值（新项目 true、旧记录缺键 true、显式关闭按存值、损坏记录 false）；E3 `.strict()` 未放宽（未知键拒绝且不写入、旧版本 RevisionConflict）；E4 界面两开关随 `AUTO_POLICY_KEYS` 出现、patch 只含改动键、「撤销授权」一并关掉；E5 `MANAGER_ENABLE_META.impact` 列出改派与取消且不删已有五项。
- F1 runner 提交 reassign_task（开关默认开）→ applied、归属落库、消息如实转述；F2 runner 提交 cancel_task（开关关着）→ approval_required、零变更、消息是引导不是「已取消」。

## 验证命令与结果

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck                     # 通过（node + web 均 0 error）
pnpm test v1.5-task-control v1.5-team-lifecycle bot-manager native-session-executor quote-reply-manager-control
                                       # 20 文件 152 用例全过
pnpm test v15-05d-d5-e03 rel-10-stop manager-settings manager-policy
                                       # 11 文件 90 用例全过
pnpm test v1.5-plan-auto-confirm v1.5-cost-default v1.5-manager-defaults v1.5-team-lifecycle-claim-guard
                                       # 5 文件 91 用例全过
pnpm test src/renderer/src             # 665 用例全过
pnpm run build                         # 通过（main/preload/renderer 均产出）
git diff --check                       # 无输出
pnpm test                              # 全量一次：368 个测试文件，364 过 / 4 跳过；3394 用例过 / 8 跳过 / 0 失败
                                       # （启动前核对：磁盘可用 5.2Gi > 3Gi、1 分钟负载 5.27 < 12、pgrep 无 vitest；
                                       #  全程未改任何文件。4 个跳过的文件是既有真机门禁用例：
                                       # real-d5e-runtime-acceptance、real-machine-adapter-probe、
                                       # real-machine-dsh02-ade-mcp、real-manager-orchestrator-acceptance，
                                       # 共 8 个用例，均为需要真实 CLI / 真机的环境门禁，与本包无关）
```

## 变异表（备份 → 改 → 跑 → 从备份拷回 → 比对 md5；开变异前定向组全绿）

脚本在每次变异前核对目标文件 md5 等于 HEAD 版本，变异后从备份拷回并比对 md5，备份只在脚本退出时清理；12 次变异全部被测试杀死（vitest 非零退出），结束后目标文件 md5 全部还原为 HEAD 版本。M11 按两处落点拆成 M11a（改派回执用等待前快照）/ M11b（取消的 task_changed 分支不重读）分别执行。判定粒度：按变异对应的测试过滤器整组退出码判 KILLED，未逐条核对失败的是哪个用例名。

| 编号 | 变异 | 应失败（规格） | 实际（vitest 退出码） |
|---|---|---|---|
| M1 | 提示词清单去掉两个动作 | A2 | KILLED（v1.5-task-control-contract） |
| M2 | 改派判定不看开关 | C11 | KILLED（v1.5-task-control-reassign） |
| M3 | 取消判定不看开关 | D9 | KILLED（v1.5-task-control-cancel） |
| M4 | 进行中任务改派时不调用停止件 | C2、C4 | KILLED（v1.5-task-control-reassign） |
| M5 | 改派改成「先停后登记」 | C2 | KILLED（v1.5-task-control-reassign） |
| M6 | 停止件把 unconfirmed 当成 stopped | B3、C4、D3 | KILLED（stop + reassign + cancel 三个文件） |
| M7 | 不收口旧回合 | C2、C3 | KILLED（v1.5-task-control-reassign） |
| M8 | 去掉回执里的门禁标记 | D5 | KILLED（v1.5-task-control-cancel） |
| M9 | 停止未确认时照样取消 | D3、D4 | KILLED（v1.5-task-control-cancel） |
| M10 | 写回时丢掉两个键 | E1 | KILLED（v1.5-task-control-policy-switch） |
| M11 | await 之后不重读，用等待前的快照写回执 | C6、D8 | KILLED（M11a：reassign；M11b：cancel） |

## 未验证范围

- 真实 CLI 进程被 abort 后是否按时收尾（真机验收，规格 §4 留真机）。
- 真实模型是否会正确使用这两个动作、是否如实转述停止结果（真机看）。
- 打包桌面上任务卡指派 / 取消的可见结果（真机验收清单见规格 §5.8）。

## 解读与待确认

1. **E2「新项目默认 false」按 §2.4 实现为默认 true。** 规格 §3.E2 字面写「新项目默认 false」，与 §0「两个开关默认开」、§1 目标、§2.4（默认 true + impact 文案「默认开启」）矛盾；按 §2.4 实现，E2 用例钉「新项目 true、旧记录缺键 true、损坏记录 false（最小权限）」。
2. **E5「六类自动动作」的清单按任务书实现为七项。** 基线里 `MANAGER_ENABLE_META.impact` 列的是「派发、重排、复审、恢复、组队」五项，计划自动确认包实际未把「计划自动确认」加进这段文案；任务书要求本包把改派、取消加在清单末尾且不删已有项，因此最终清单为七项。E5 用例断言「含改派任务、取消任务，且原有五项仍在」，未断言字面数量。
3. **开关关闭的 `approval_required` 走授权层。** 规格 §2.4 要求「preAuthorizedDenial 加两个 case，开关关着时返回拒绝理由」，§2.2/§2.3 预检又要求「开关关着 → approval_required」。`preAuthorizedDenial` 原返回 `string | null`，一律映射 `denied`（回执 rejected）。本实现把该私有函数的返回补成 `{ reason, outcome }`：这两个动作开关关着时 `approval_required`（管家转述后由 CEO 决定，符合「关着时管家只能提请求」），既有各 case 全部保持 `denied`、行为逐字不变。事务内不再重复读开关（`authorizeForWrite` 会按 liveAuthorization 复检）。
4. **改派回执对 `unconfirmed` / `timeout` 是 applied 加告警**，归属确实改了；提示词硬规则负责让管家不把它说成「新成员已接手」（规格 §5.3）。
5. **取消的 `task_changed` 回执是 rejected**（本动作未做任何变更，ledger 也不记账）；改派的 `task_changed` 回执是 applied（登记已生效），两种都只报告重读事实。
6. **下游依赖清单只列未到终态的任务**（非 done/cancelled）：「不会自动执行」只对还会执行的任务成立（读代码得出的口径）。
7. **改派收口旧回合时 `resultSummary` 写「任务已改派给 <新成员显示名>：<reason>」**；`handoffNote` 目前只进动作 envelope 与审计（任务卡/交接正文没有专门字段可写），未在回执里单列——如需透出给新成员，需要后续在成员回合或交接快照里落字段（读代码得出的现状，留待确认）。
8. **reply-quote 的任务级 kind 清单加入了两个动作**（清单用途是把任务级动作追溯到 CEO 源消息）；这是规格 §2 开头「先读它的用途再决定」的决定，记录于此。
9. **C5 / D4（超时）用替身运行记录构造**：停止请求发出后没有任何收尾方，任务一直 running 直到超时。真实「进程在但不响应 abort」的场景只能真机看（见未验证范围）。

## 集成方复核（在 `aab2017` 上）

| 项 | 怎么做的 | 结果 |
|---|---|---|
| 提交面 | 读 `35aa6a2..17a6419` 的源码改动（共享停止件、改派与取消的执行函数、授权层的两个 case、开关三处接通）；对新增行扫描本机路径与真实项目 id | 与规格 §2 一致：停止只经 `stopTaskRun` / `cancelTaskRun`，共享停止件不改任务与运行状态、不碰租约与预占，`task-executor.ts` 没有改动；改派是「事务一登记 → 需要时停止 → 重新读取后写回执」，取消是「先停、确认后才流转、未确认不取消并记被阻断的审计」。扫描无命中 |
| 上面第 1–3 条解读 | 逐条核实 | ① E2 是规格笔误（与 §0、§2.4 矛盾），按 §2.4 实现是对的，规格已更正；② 影响说明的清单是累加的，计划自动确认包确实没有把自己加进去，本包补成七项是对的，规格 E5 已改成不写死数量；③ 开关关闭走 `approval_required`：读了回执与回合的消费者——宿主对这个结果不生成审批卡，只写进回执；对这两个动作而言 CEO 的手动入口本来就在任务卡上，口径成立，规格 §2.4 的判定一句已同步更正 |
| 上面第 7 条（`handoffNote` 没落到新成员能看到的地方） | 读代码确认 | 成立，是已知缺口，不是本包引入；管家给的交接备注目前只进动作与审计。留给后续包 |
| 定向自跑 | `pnpm test v1.5-task-control v1.5-team-lifecycle bot-manager native-session-executor quote-reply-manager-control v15-05d-d5-e03 rel-10-stop manager-settings manager-policy v1.5-plan-auto-confirm v1.5-cost-default v1.5-manager-defaults` | 31 个文件、300 条全部通过（实测） |
| 变异抽查 | 三处，脚本先核对目标文件与 HEAD 一致，改后跑 `v1.5-task-control`，`finally` 里从备份拷回并再次比对 HEAD | 见下表，三处都被对应用例抓到，跑完工作树干净（实测） |
| 全量回归 | 没有重跑 | 「全量回归」一节那次在冻结树上、0 失败；之后的提交只有文档 |

| 变异 | 抓到它的用例 |
|---|---|
| 停止未确认或超时时照样取消 | D3、D4 |
| 改派回执用等待前的快照（等待之后不重新读库） | C2、C6 |
| 取消不看开关 | D9、F2 |

没有产生修正提交；对规格只做了三处笔误的更正（§3 的 E2、E5 与 §2.4 的判定一句，提交 `f1ed94d`），不涉及代码与用例。
