# TK-Money V1.5 D5 动态任务图实施证据

> 依据：`docs/TK_MONEY_V1.5_D5_DYNAMIC_TASK_GRAPH_SPEC_V1.0.md`
> 分支：`feature/v1.5-d5-a1`（A1）、`feature/v1.5-d5-a2`（A2）、`feature/v1.5-d5-b`（B）、`feature/v1.5-d5-c`（C）
> A1/A2/B 与 R4/R5 已通过 fast-forward 合并并推送到 `dev`（`536870d`）；C 在同一基线上分批实施，尚未推送或合并。

## A1 · 多依赖任务图

状态：已完成离线实现与修复复审，已推送到 `feature/v1.5-d5-a1`（`fb852bb`）。

| 项目 | 证据 |
|---|---|
| 持久化 | `SCHEMA_VERSION=43`，`task_dependencies_v43`，多前置旧父投影与异常链保留 |
| 动态改边 | `applyPlanPatch` 支持 `update_dependencies`、最终图校验、计划版本与任务快照 CAS |
| 原子领取 | `task-claim.ts` 以任务内容摘要、`updatedAt`、依赖摘要做条件领取 |
| 正确性修复 | `fb852bb` 补齐直接完成/人工验收/发布审批依赖门禁、Manager 最终写入事务内实时授权复核、真实合规执行器绑定内容包 |
| 专项测试 | `v15-05d-d5-a01`～`a07`、`a1-manager-patch-authorization`、`n1-manager-patch-race`、`raw-status`、`a1-review-fixes` |
| 复测 | 定向 22 文件 264 项通过；类型检查与生产构建通过；全量回归仅两项已知 macOS/时钟基线失败 |

## A2 · 多输入交接与最终集成

状态：离线专项测试通过，已随 D5-B 基线合并到 `dev`（`536870d`）。

| 项目 | 证据 |
|---|---|
| 计划协议 | `PlanPreviewItem.artifactBindings` 与 `execution.artifactBindings`；普通任务端口绑定，Workflow 使用 `workflow.bindings`；Manager/Coordinator/PlanPatch schema 同步 |
| 计划校验 | 端口名、来源 taskKey、outputKey、输出类型兼容、执行器多输入能力、artifactBindings 与 inputArtifactIds 互斥、Workflow 卡禁止双写；`validateArtifactTaskBindings` |
| 持久化 | `SCHEMA_VERSION=44`，`artifact_input_snapshots_v44`；快照表含 owner、执行修订、依赖摘要、基线、有序输入清单与摘要，unique(owner_kind, owner_id) |
| 端口解析 | `resolveTaskArtifactBindings` 按端口声明顺序解析已签收上游输出；项目/工单/基线/WorkerScope 共享授权检查；多解、缺文件、不可用、无版本均阻塞 |
| 领取事务 | `claimTaskRun` 在领取事务内冻结有序输入快照；失败整体回滚，不创建 Run、不改任务状态 |
| 运行隔离 | 运行使用冻结快照读取精确资产版本；上游换版时运行中旧快照保留但禁止作为新组合签收 |
| 换版时间点 | 计划/补丁确认时记录已可见 upstream approved 快照；上游签收时冻结未启动下游批准；领取前/握手/启动后/已签收分别验证 |
| 集成产物 | 下游仍走原有 `generic_agent`/`video_assembly` 输出与人工验收；发布链继续要求签收后的确切版本 |
| 灵活性边界 | Task Graph 只约束显式依赖/交接；普通任务可不声明 `artifactBindings`/Workflow 独立执行；`inputRefs` 保留参考语义，不形成等待依赖；不限制 Worker 内部规划或 Subagent；Manager 追加任务只从真实 active 授权记录推导已授权能力（声明不算授权），并按账本已结算/预占与待办预估判断预算范围 |
| 正式交接 | `artifactBindings` 要求同工单同基线与有效 WorkerScope 共享；复用现有 `WorkerArtifactShare` 有效性判据；输入快照记录本次使用的 `shareId`，撤销后重新授权的新运行使用新授权、旧运行不能继承新授权；已撤销共享不会被补建流程自动恢复 |
| 动态追加消费任务 | 工单关联（`linkTask`）与 WorkerScope 建立后自动补建符合条件的共享，多次触发幂等且不恢复已撤销授权 |
| 快照验收 | 有正式绑定的任务验收必须绑定当前候选运行（agent_run 或 workflow_start）的输入快照；缺失、错配或与当前版本不一致均阻止签收 |
| 端口更新 | 普通任务与 Workflow 统一为增量 update_bindings：默认只改显式端口，未改端口保留绑定、依赖与 approved 快照；删除端口需显式 `removePorts` |
| 专项测试 | `v15-05d-d5-a08-a10-artifact-handoff.test.ts`（29 项，含 A2-R01～R19）、`db-migration-v44.test.ts`（2 项）、Manager 授权专项 14 项 |

### A2 验收用例对照

| ID | 覆盖 |
|---|---|
| A08 | 三来源六种完成顺序：缺一不选择/零模型调用，齐备一次运行，快照端口顺序等于声明顺序；计划校验拒绝非法绑定；`update_bindings` 拒绝已有 `inputArtifactIds` 的任务；无绑定普通任务与 `inputRefs` 灵活性回归 |
| A09 | 同一上游双端口按声明顺序读取两份输出；缺文件/输出不可用/占位镜头阻止派发且不撤销上游签收；单上游多端口只一条等待边；raw `updateTaskStatus` 完成也会冻结下游批准 |
| A10 | 初始计划上游先签收后换版、领取前换版重新确认、握手中换版领取失败零调用、启动后运行期间换版保留旧快照但禁止新组合签收、已签收后保留历史并可创建新修订；Workflow from=task 换版后可通过 `update_bindings` 重新确认 |

### 验证命令与结果

环境：macOS，Node `v24.22.3`，工作树本地 `node_modules` 二进制；`/tmp/tk-review-bin` 提供 ffmpeg/ffprobe。

| 命令 | 结果 |
|---|---|
| `tsc --noEmit -p tsconfig.node.json` | 通过 |
| `tsc --noEmit -p tsconfig.web.json` | 通过 |
| `electron-vite build` | 通过 |
| `vitest run v15-05d-d5-a08-a10-artifact-handoff.test.ts` | 29/29 通过（含 A2-R01～R19 复审回归） |
| `vitest run db-migration-v44.test.ts` | 2/2 通过 |
| D5 + Manager + 工单定向回归（6 文件） | 81/81 通过 |
| 全量 `vitest run` | 2458 通过 / 4 跳过 / 2 失败（2 项均为已知基线失败） |

### 已知基线失败（与 A2 无关）

- `src/utility/__tests__/r4-aa08-executor-wiring.test.ts`：macOS `/var` → `/private/var` 词法路径断言
- `src/utility/__tests__/rel-05-native-resources.test.ts`：固定 `t0` 时钟租约续期断言

### 未完成 / 边界

- A2 未接入桌面端端口差异展示与 R4/R5 分支整合联合回归。
- 真实双 Runtime、付费生产、外部发布均未在本批运行。
- 未执行真实桌面业务 E2E（E1–E5、MW19）。

## B · 持续规划与唤醒

状态：离线专项测试通过，已合并并推送到 `dev`（`536870d`）。

| 项目 | 证据 |
|---|---|
| 事件契约 | `ManagerEventType` 新增 `task_accepted`、`project_idle`；`db/manager-events.ts` 白名单与 renderer 事件标签同步 |
| 签收事件 | `db/manager-event-emit.ts`：Manager 启用时按项目/任务/签收版本（目标产物 ID + 版本号；无产物用完成时间）去重投递 `task_accepted`；Manager 关闭或投递失败不影响已提交签收 |
| 签收唤醒 | 人工验收（`applyReviewDecision` approve）在事务提交后调用 `requestWorkflowScheduling`，被暂停/取消门禁拒绝时写审计但不回滚签收；Manager `review_delivery` 同意返回 `wakeWorkflow`；`transitionTask` / `updateTaskStatus` 直达 done 与 `PUBLISH_REGISTER` 经 IPC 触发 Project Loop 调度 |
| 唤醒可靠性 | `runtime.ts` 增加 `rescanRequested`：循环运行中收到调度请求只记录一次待重扫，退出释放锁后合并消费一次；暂停/取消期间拒绝并抑制重扫；Manager 动作改走带暂停/取消/重扫语义的 `scheduleFromManagerAction` |
| 退回语义 | 沿用 R4/R5 `requestWorkflowScheduling` 回执：暂停/取消返回拒绝原因，调度后复读运行记录，已登记新 Workflow Run 报 `started + workflowRunId`，未登记才报 `queued`，启动被拒报 `start_failed` |
| 遗漏评估 | `bot/project-idle.ts`：Manager 启用、项目未暂停且未归档、存在未由 KR 证据证明达成的 active objective、无运行/待验收/等待人工/失败任务、无未核实停止阻断、无未结束 Workflow/Agent 运行、无未对账生产费用或活动预占、无依赖已满足的待办任务时，按稳定状态摘要生成 `project_idle`；相同状态最多一次有效事件 |
| 周期与重启 | `processManagerEventsForAllProjects` 在定时检查与启动检查中从持久状态重新评估 `project_idle`；稳定状态 eventId 相同，重复定时检查与重启不重复调用模型；KR 证据或任务/计划/阻塞摘要变化后产生新事件 |
| Manager 指引 | `manager-runtime.ts` 增加事件决策指引：核对目标/版本/已签收交付/待办/阻塞；先读回执再宣称生效；异步回合不阻塞普通 Project Loop；`project_idle` 不得虚报目标完成 |
| 专项测试 | `v15-05d-d5-b01-b05-manager-loop.test.ts`（10 项）：B01 人工/Manager/Workflow 最终签收/真实 IPC 直接完成与退回不释放下游、`task_accepted` 去重；B02 连发合并重扫、暂停/取消零派工与恢复；B03 Manager 关闭/重排关闭/额度耗尽/旧版本确认零提交与普通流程继续；B04 定时检查与重启去重、状态变化再评估；B05 遗漏卡、KR 证据达成、等待人工/付费未知/后台运行/暂停/依赖缺口 |

### B 验证命令与结果

| 命令 | 结果 |
|---|---|
| `tsc --noEmit -p tsconfig.node.json` / `tsconfig.web.json` | 通过 |
| `electron-vite build` | 通过 |
| `vitest run v15-05d-d5-b01-b05-manager-loop.test.ts` | 10/10 通过 |
| D5 + Manager + Workflow + Review 定向回归（14 文件） | 272/272 通过 |
| 全量 `vitest run` | 2475 通过 / 4 跳过 / 2 失败（2 项均为既有基线失败） |

### B 未完成 / 边界

- 真实双 Runtime、付费生产、外部发布与桌面业务 E2E 未在本批运行。
- `project_idle` / `task_accepted` 的桌面展示与人工验收联调未单独截图验收。

### B 联合复审修复（D5-B-01 / 02 / 03）

| 编号 | 修复 | 证据 |
|---|---|---|
| D5-B-01 | `wakeWorkflow` 改为统一走 `requestWorkflowScheduling`；`startWorkflow` 最终入口复核持久化暂停位；`startWorkflowOnHost` 暂停期间拒绝新 Workflow | 暂停后后台 Workflow 成功/失败停靠只回写状态，不启动第二个任务（B-R01 / B-R02） |
| D5-B-02 | `ProjectWorkflowState` 增加 `resumeRequested`；暂停/恢复动作、`resumeProject` 与 IPC/按钮 `resume` 共用 `resumeWorkflowAfterPause`；停止中恢复保留意图，再次暂停撤销，循环退出并确认无未核实停止阻断后只重新调度一次；恢复调度前复核项目级任务/Run/租约停止阻断 | 停止中立即恢复、暂停-恢复-再暂停、停止结果未核实与人工对账后恢复（B-R03 / B-R04 / B-R05） |
| D5-B-03 | `project-idle.ts` 增加持久化人工等待检查：pending approvals（预算/首付费/发布/工作流裁决等）、待确认计划令牌与有效 pending 计划预览；等待期间不触发 `project_idle` | 待预算审批不触发、审批完成后目标未达成可再评估；待确认计划在应用启动/重启检查时不重复规划（B-R06 / B-R07 / B-R08） |
| 专项测试 | `v15-05d-d5-b-review-fixes.test.ts`（7 项，覆盖 B-R01～B-R08 八个场景） | 通过 |
| 定向回归 | D5 / Manager / Workflow / Review / REL-10 / Scheduler 16 文件 | 323/323 通过 |
| 构建 | `tsc --noEmit`（node/web）与 `electron-vite build` | 通过 |
| 全量回归 | `vitest run` | 2482 通过 / 4 跳过 / 2 失败（2 项均为既有基线失败） |

### B 第三轮复审修复（D5-B-04 / 05 / 06）

| 编号 | 修复 | 证据 |
|---|---|---|
| D5-B-04 | 暂停传递到 Workflow 内部：`WorkflowAgentDelegationPort` 在入口与派发前复核持久化暂停位，拒绝新的 Agent/付费步骤；Coordinator 在 agent/工具/审批步骤边界检查暂停，暂停条目保留在步骤边界（不记业务失败）；项目恢复时 `resumePausedRuns` 从检查点继续未完成步骤，不重放已成功步骤，并重新挂上运行停靠观察 | B-R09 步骤中暂停不再发第二次 Agent 请求；B-R10 付费步骤暂停零新增预占/委派；B-R11 恢复多步骤 Workflow 成功步骤只执行一次 |
| D5-B-05 | 停止结果未核实的恢复阻断以持久化事实为准：`requestWorkflowScheduling` 在重建 Runtime 后同样先检查项目级任务/Run/租约停止阻断，对账解除前拒绝调度；人工对账后允许恢复且只派工一次 | B-R12 重建 Runtime 不绕过阻断；B-R13 对账后恢复只派工一次 |
| D5-B-06 | `project-idle.ts` 抽出纯评估 `evaluateProjectIdle`，事件生成与消费前复核共用；`admitManagerEventForDispatch` 接入 `project_idle`，消费前复核空闲状态、人工审批、就绪任务、运行任务、KR 达成、计划与阻塞状态摘要；失效事件丢弃（不永久占用 eventId），审批解除或状态再次成立时可重新评估 | B-R14 入队后新增预算审批零 Manager 调用；B-R15 入队后就绪任务/目标达成旧事件失效；B-R16 审批解除后重新评估且只调用一次 |
| 专项测试 | `v15-05d-d5-b-review-fixes.test.ts`（14 项，覆盖 B-R01～B-R16） | 通过 |
| 定向回归 | D5 / Manager / Workflow / Delegation / REL-10 / Scheduler 18 文件 | 379/379 通过 |
| 构建 | `tsc --noEmit`（node/web）与 `electron-vite build` | 通过 |
| 全量回归 | `vitest run` | 2489 通过 / 4 跳过 / 2 失败（2 项均为既有基线失败） |

### B 第四轮复审修复（D5-B-07 / 08）

| 编号 | 修复 | 证据 |
|---|---|---|
| D5-B-07 | `applyCancelIntent` 把步骤边界暂停条目与 `waiting_review` 一起收口：`item.paused` 清除并转 `cancelled`，保留检查点与费用记录；恢复逻辑继续跳过已取消运行，取消后不重派 | B-R17 暂停后取消正常 cancelled；B-R18 恢复后不重新派工；B-R19 多条目暂停项直接结束、在途项停止后进入 cancelled |
| D5-B-08 | `dispatchStopBlockReason` 统一暂停与未核实停止阻断判定：`startWorkflowOnHost` 手动 Workflow 启动、`startWorkflow` 最终启动入口与自动调度一致，均拒绝零运行/零 Agent 调用；对账解除后允许执行一次 | B-R20 手动启动拒绝且零调用；B-R21 IPC 手动启动拒绝且不建运行；B-R22 对账后手动启动执行一次 |
| 专项测试 | `v15-05d-d5-b-review-fixes.test.ts`（19 项，覆盖 B-R01～B-R22） | 通过 |
| 定向回归 | D5 / Manager / Workflow / Delegation / Cancel / REL-10 / Scheduler 19 文件 | 397/397 通过 |
| 构建 | `tsc --noEmit`（node/web）与 `electron-vite build` | 通过 |
| 全量回归 | `vitest run` | 2494 通过 / 4 跳过 / 2 失败（2 项均为既有基线失败） |


## C · 普通 Task 独立质检

状态：C1 / C2 / C3 已完成离线实现与定向验证，功能分支 `feature/v1.5-d5-c` 尚未推送或合并。

| 项目 | 证据 |
|---|---|
| C1 质检关系 | `PlanPreviewItem.reviewTarget` 与 `Task.reviewTarget`；Manager 两套真实工具 Schema 和提示词同步；`validatePlanGraph` 拒绝直接或间接等待目标 done 的隐藏环、质检自审及必需质检递归 |
| 候选实例 | `SCHEMA_VERSION=45`，`task_quality_reviews_v45`；任务定义与候选实例分离，保存目标 Run、修订、候选版本、完整产物集合及摘要、attempt、reviewer Run/Session、报告与 verdict |
| 候选绑定 | `bindTaskReviewCandidates` 只在目标 review（或已签收后的建议性抽检）绑定候选；重复事件幂等，换版保留 superseded 历史；普通下游仍等待目标正式签收；Workflow 从 `workflow_item_outputs` 还原 Run、revision 与完整批次资产 |
| 动态追加 | Plan Patch 对已有候选要求宿主 `candidateRef`，写锁内复核目标状态；先加必需 Q 则 D 验收被阻止，先签收则追加返回 `REVIEW_TARGET_ALREADY_ACCEPTED`；Manager 不得取消已确认必需 Q |
| 独立执行 | 领取事务绑定 reviewer Run；原生会话发送前复核生产/质检 Session；同一 Runtime 的不同独立 Run 可用，复用生产 Run/Session 拒绝；候选只读权限限定当前实例的精确资产，换版、越界与撤权拒绝读取；首版要求普通 Agent Run，Workflow Kit/人工执行契约在计划阶段明确拒绝 |
| 报告 | 普通 Artifact 使用 `review-report/v1`；校验当前实例和 Run、完整检查项、证据归属与可读性、verdict 一致性；`changes_required` 允许 Q 正常交付但不满足 D 签收；迟到、缺项、矛盾及伪造证据不通过 |
| 自动登记 | Q 进入 review / done 或人工验收时，从当前 Run 的交付中发现并登记报告；无效报告写 `task.quality_report_rejected` 审计，不阻止 Q 交付，也不放行 D |
| 签收联动 | `validateReviewBeforeCommit` 与 `transitionTask(done)` 共用 `taskQualityAcceptanceBlockers`；必需 Q 未执行、报告待签收、未通过、取消或身份不独立均阻止 D；合法退回不被锁死，原人工与发布门禁保留 |
| 返工与费用 | Q 复用普通 Task 的执行、预算、暂停、取消、停止阻断与费用授权；含必需 Q 的目标达到 `maxRecoveryAttempts` 后，Manager 转 `needs_you`，不再自动退回循环；追加任务仍受 `maxAdditionalTasks` 限制 |
| 看板与详情 | 复用候选摘要 IPC 返回质量检查进度、结论、报告 ID 和阻塞原因；目标仍在待验收列并显示“必需检查 x/y”；Q 显示等待候选/检查中；详情可跳转质检任务查看报告；旧候选摘要不用于新版；批量摘要按项目复用任务列表，避免逐卡全表扫描 |

### C 验收用例对照

| ID | 覆盖 |
|---|---|
| C01 / C10 | 真实计划预览与确认预排 Q；候选可检查、普通下游不可提前读；重复绑定不重复建卡；真实 Plan Patch 动态追加；真实 Workflow 输出表验证 Run、revision 与完整批次资产绑定 |
| C02 | 直接和间接 `D.done → Q` 隐藏环拒绝，合法独立 Q 可执行 |
| C03 | 两种提交顺序均只允许一种结果，目标不会处于已签收且挂未决必需 Q 的状态 |
| C04 / C11 | 报告缺项、伪造证据、`changes_required` 与取消 Q 均不放行 D；Q 可完成，D 可合法退回；同候选重试新建 attempt，进行中 Run 防重，历史 pass 不择优继承 |
| C05 | 目标换版创建新实例，旧报告迟到拒绝，完整产物集合摘要变化使旧引用失效 |
| C06 | 同生产 Session 拒绝；候选外读取和撤权后读取拒绝；独立 Run/Session 可用 |
| C07 | 直接 done、人工 `reviewTask`、Manager 验收共用必需检查判据；原人工/发布门禁保留 |
| C08 | 真实 SQLite 关闭重开后关系与实例保留，重复绑定无重复记录 |
| C09 / C13 / C15 | 无质检旧任务保持原行为；Manager 关闭不删除持久化必需检查；V44 旧库升级保留数据，普通任务 `reviewTarget=NULL` |
| C12 | 达到项目返工上限后 Manager 转人工，不自动退回产生下一版 |
| C14 | 候选就绪的 Q 暂停期间零派工，恢复后一次执行，重复调度不重复执行 |

### C 验证命令与结果

环境：macOS，Node `v24.22.3`，工作树本地 `node_modules` 二进制；`/tmp/tk-review-bin` 提供 ffmpeg/ffprobe。

| 命令 | 结果 |
|---|---|
| `tsc --noEmit -p tsconfig.node.json` / `tsconfig.web.json` | 通过 |
| `electron-vite build` | 通过 |
| `vitest run v15-05d-d5-c01-candidate-binding.test.ts v15-05d-d5-c02-independent-report.test.ts v15-05d-d5-c03-acceptance-recovery.test.ts` | 15/15 通过 |
| `vitest run db-migration-v45.test.ts` | 1/1 通过 |
| `vitest run board-stages-fix.test.ts`（含其他既有用例） | 14/14 通过，其中 D5-C 看板专项 2 项 |
| D5 + V42/V44/V45 定向回归（19 文件） | 165/165 通过；追加 C12/C14、Workflow 完整批次与同候选重试后 D5 合计 169 项 |
| 全量 `vitest run` | 2512 通过 / 4 跳过 / 2 失败，509.09 秒；2 项均为上述既有基线失败（macOS `/var` 路径断言、固定时钟租约断言） |

### C 未完成 / 边界

- 尚未执行真实双 Runtime、付费生产、外部发布、桌面 E1–E5 或 MW19；本批没有调用真实 Agent 或产生费用。
- 跨连接两种提交顺序已由真实事务入口验证；进程级高并发压力测试、100 条视频的真实性能基准未执行。
- 质检重试/返工额度沿用项目 Manager Policy；连续相同缺陷的语义聚类未新增，避免在执行引擎中另造一套质量策略。


### C 第一轮独立复审修复（C-01～C-05）

| 编号 | 修复 | 实测证据 |
|---|---|---|
| C-01 | `updateTaskStatus(done)` 在同一事务内复用必需质检判据；质检 Q 的原始完成请求进入正式 `reviewTask` | 有候选/无候选两种绕过均拒绝，任务状态不变，产物共享、下游冻结与 `task_accepted` 事件均无新增 |
| C-02 | 独立性统一核验生产/质检 Run 归属及隔离证据：双方独立原生 Session，或不同 `workerId` + 工作区且 active/completed 的 WorkerScope；Session 允许领取后建立，但发送前必须核验 | 同 Runtime 不同 Run、无隔离证据拒绝；两个独立 Codex 原生 Session 通过；最终签收再次复核身份 |
| C-03 | 报告登记和最终目标签收复用 `fileSha256Sync` 分块计算真实文件摘要；核对完整候选、报告、证据、成功 Run、当前检查定义与绑定；看板摘要不做文件哈希 | 删除证据、替换报告、修改候选三种情况均拒绝；未篡改基线仍可签收 |
| C-04 | 报告发现扫描当前 Run 全部交付；`review_report` 使用专用协议，不套用普通表格交付校验；缺失/损坏/证据无效在 Q 的正式签收事务中拒绝 | 普通文本报告不能经人工或原始入口完成 Q；合法 pass / changes_required / inconclusive 仍按各自语义交付 |
| C-05 | 宿主为 Q 补齐 `review_evidence` 和 `review_report` 必需输出；真实 Prompt 注入检查定义、候选引用和报告协议；证据先引用交付键，登记后解析为真实 Artifact | 两个原生 Session 经真实 `runTaskExecutor` 生成候选、证据和报告，再依次完成 Q、D 验收；未手工构造最终报告 Artifact |

| 命令 | 结果 |
|---|---|
| `tsc --noEmit -p tsconfig.node.json` / `tsconfig.web.json` | 通过 |
| `electron-vite build` | 通过 |
| D5 + 原生执行器 + 普通通用执行器/契约定向回归（23 文件） | 269/269 通过 |
| 第一轮复审专项 `v15-05d-d5-c-review-fixes.test.ts` | 9/9 通过，含 C-05 真实执行器集成链路 |
| 全量 `vitest run` | 2521 通过 / 4 跳过 / 2 失败，501.21 秒；2 项均为既有 macOS 路径与固定时钟基线失败 |


### C 第二轮独立复审修复（C-06～C-09 / DOC-01）

分支：`fix/v1.5-d5-c-review-r2`，基于已合并的 `dev` `87d6451`。

| 编号 | 修复 | 实测证据 |
|---|---|---|
| C-06 | 原生 Session 身份改用 `runtimeId + nativeSessionId`；无原生 ID 的 ADE Session 不能证明独立；WorkerScope 路径保留 | 不同 ADE 记录但相同原生线程拒绝；不同原生 ID 通过；双方原生 ID 为空拒绝 |
| C-07 | 正式报告发现只接受当前质检 Run 中 `outputKey=review_report` 的交付，要求必需结构化输出契约；文件 JSON 为权威并与元数据规范化比对；重复报告拒绝 | `delivery` 中合法 pass JSON 不再被采用；正式 `changes_required` 被登记并阻止 D；两份正式报告拒绝 |
| C-08 | 报告禁止引用自身或另一报告；首版证据仅接受 `review_evidence` 或明确声明证据输出；V46 冻存 `report_sha256` 与每项证据的 reference/Artifact/versionNo/sha256，最终签收按冻结值复核 | 自引报告拒绝；删除原证据后新增同输出键文件不能替代；最终报告文件/证据/候选篡改继续拒绝 |
| C-09 | `reviewCandidateBlockReason`、`taskQualityAcceptanceBlockers`、`taskQualitySummary` 只读现有实例；实例创建仅保留在候选形成、合法换版/原始 review 写入、显式恢复/重试入口 | 换版后查询批量摘要与 `evaluateDependency`，实例数、Q 状态和审计计数全部不变；摘要显示等待重新绑定 |
| DOC-01 | D5-D 补回 BD29–BD33 / HD6，并映射到 D5-E T37–T44、H6–H9 和 H8/H9 同一证据记录；两份规格基线更新至 dev `87d6451` | 不复制测试实现，不重复计数；E 未部署时映射项保持未测 |

| 命令 | 结果 |
|---|---|
| `tsc --noEmit -p tsconfig.node.json` / `tsconfig.web.json` | 通过 |
| `electron-vite build` | 通过 |
| D5-C + V40–V46 迁移 + 原生执行器 + 契约/交付定向回归（13 文件） | 53/53 通过 |
| 第二轮专项 `v15-05d-d5-c-review-r2.test.ts` | 7/7 通过 |
| 全量 `vitest run` | 2529 通过 / 4 跳过 / 2 失败，522.09 秒；2 项均为既有 macOS 路径与固定时钟基线失败 |

未执行：真实外部 Agent、真实双 Runtime、付费生产、外部发布与桌面业务 E2E。V46 只增加默认值列，旧实例无冻结摘要时在最终签收显示必须重新登记，不自动采信旧报告。


### C 第二轮复审批次补充（C-10 / C-11）

| 编号 | 修复 | 证据 |
|---|---|---|
| C-10 | 证据输出收紧为唯一 `review_evidence`；拒绝报告按原样或换格式复制、拒绝任何解析为 `review-report/v1` 的证据文件；登记和最终签收共用同一判据 | 报告原样复制、格式化副本、已声明普通 `notes` 输出三种情况均拒绝；合法独立证据正常登记并签收 |
| C-11 | 看板阻塞与最终签收共同检查冻结摘要及证据清单存在；历史实例缺失时显示 `REVIEW_TARGET_STALE` 并保持 `requiredPassed=0`，查询仍不写库；重新登记后恢复 | V45 模拟实例摘要显示阻塞，查询前后实例/审计/状态不变；最终签收拒绝；重新登记有效证据后可签收 |

| 命令 | 结果 |
|---|---|
| `tsc --noEmit`（node/web）与 `electron-vite build` | 通过 |
| D5-C + V46 迁移 + 执行器/交付定向回归 | 48/48 通过 |
| 第二轮专项（含 C-10/C-11） | 12/12 通过 |
| 全量 `vitest run` | 2534 通过 / 4 跳过 / 2 失败，553.02 秒；2 项均为既有 macOS 路径与固定时钟基线失败 |


### C 第三轮复审边界修复（C-12）

| 编号 | 修复 | 证据 |
|---|---|---|
| C-12 | 文本类检查证据统一设置 1 MiB 验证上限；超限拒绝 `REVIEW_REPORT_EVIDENCE_TOO_LARGE`；文件缺失/不可读明确拒绝，不再把读取异常当作“非报告副本”；普通非 JSON 文本与报告副本通过解析结果区分 | 恰好 1 MiB 普通文本通过；超限格式化报告副本拒绝；超限普通文本提示大小限制；删除证据拒绝；合法短证据继续通过 |

| 命令 | 结果 |
|---|---|
| `tsc --noEmit`（node/web）与 `electron-vite build` | 通过 |
| R2 专项（含 C-10/C-11/C-12） | 15/15 通过 |
| D5-C、V46 迁移、执行器与交付定向回归 | 通过 |
| 全量 `vitest run` | 2537 通过 / 4 跳过 / 2 失败，570.13 秒；2 项均为既有 macOS 路径与固定时钟基线失败 |

本轮未扩大 D5-C 架构范围。C-11 的桌面恢复入口仍列为后续 E2E 验收事项。

## D5-D · 动态任务看板、任务评论与工作交接

状态：离线实现 D-A 只读看板、D-B 质检/计划差异、DE-Base 共享消息基础、D-C 任务评论与 D-D 工作交接；D-E 联合验收、真实投递与跨 Agent 接力仍待 D5-E（E2/E4/E7）落地。

基线：`dev` `b18d4a9`（含 D5-C 至 C-12），`SCHEMA_VERSION=47`；v47 `team_discussion_and_handoff_v47` 新增共享成员/消息/变更序列/项目同步设置与交接快照表。

| 项目 | 证据 |
|---|---|
| 纯读拆分 | `reviewCandidateBlockReason` 增加只读模式，缺实例返回「等待绑定」；`taskQualityAcceptanceBlockers` 增加 `bind:false`；`taskQualitySummary` 的质检链路不再创建实例、重开 Q 或写审计；写入口仍由状态流转、Plan Patch 与 Workflow 同步按原事务绑定 |
| 看板摘要 | `getTasksBoardSummaries` 按项目批量投影依赖 x/y（唯一上游计数）、主要理由与优先级、输入端口版本（计划/实际快照/上游当前）、质检计数、讨论与交接占位；`TASKS_BOARD_SUMMARIES` 每批 100 张，渲染层按 taskId 防乱序覆盖 |
| 工作上下文 | `getTaskWorkContext` 返回上下游、输入端口、质检检查（必需性/候选版本/attempt/报告是否登记）、可用动作与交接占位；`TASKS_WORK_CONTEXT` |
| 看板卡片与详情 | 项目看板与全局看板新增「就绪与版本」开关，共用 `useTaskBoardSummaries` 与卡片关键原因/计数字段；任务详情新增工作上下文与计划变更历史区域 |
| 计划变更历史 | `applyPlanPatch` 成功审计补充最小前后任务快照与 patch 原因；`getPlanPatchHistory` 仅从 `manager.plan_patch_applied` 成功回执投影，旧记录无结构化差异时标记「历史未记录」；`TASKS_PLAN_CHANGE_HISTORY` |

### D5-D 验收用例对照（本批）

| ID | 覆盖 |
|---|---|
| BD01 | 三个上游按签收顺序投影 0/3、1/3、2/3、3/3，与 `evaluateDependency` 资格一致 |
| BD02 | 同上游双端口只计一次上游、端口分列；旧 `parentTaskId` 单父仍可见 |
| BD03 | 普通等待不算故障，上游失败/取消与无权输入给出原因和恢复入口，停止未核实优先 |
| BD04 | 看板摘要、工作上下文与候选摘要判据一致；连续查询业务表计数零变化 |
| BD05 | 计划 v2 / 实际快照 v2 / 上游当前 v3 显示换版；无快照显示未知，不用当前版本补写 |
| BD06 | 250 张卡按 100/100/50 分批请求；旧请求迟到不覆盖同一任务新结果，仍写入其他任务 |
| BD07 | Q done + changes_required 不放行；建议性检查不进入必需分母；质检视图显示必需性、候选版本与报告登记 |
| BD08 | 目标换版后旧实例 pass 不显示为当前通过，给出 `REVIEW_TARGET_STALE` 与重新绑定原因 |
| BD09 | 缺实例与旧实例连续查询三处视图：实例、任务、审计、运行、费用零变化 |
| BD10 | 成功改图生成结构化前后差异；旧版本迟到补丁被拒且不写历史；旧记录标「历史未记录」 |

### D5-D 本批验证命令与结果

环境：macOS，Node `v24.22.3`。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过 |
| `pnpm run build` | 通过 |
| `pnpm test v15-05d-d5-d-board-views d5d-board-store` | 2 文件 11/11 通过 |
| `pnpm test v15-05d-d5 v15-02-collaboration-card board-stages board-collaboration` | 22 文件 218/218 通过 |
| 全量 `pnpm test` | 2497 通过 / 32 跳过 / 9 失败（520.53 秒）：7 项为 PATH 未包含 `/tmp/tk-review-bin/ffmpeg`；补齐 PATH 后相关 9 个文件 117/117 通过（1 跳过）。余下 2 项为既有基线失败：macOS `/var` 路径断言（`r4-aa08-executor-wiring`）与固定时钟租约断言（`rel-05-native-resources`） |

### D5-D 未完成 / 边界

- 计划改图预览差异尚未提供独立预览入口，当前仅从成功回执投影前后差异与历史；被拒/过期提议不进入历史。
- 桌面实际操作（HD1–HD5）与真实 Runtime 接力尚未执行；本批未产生真实调用费用。


## D5-D 后续批次（DE-Base / D-C / D-D）

分支：`feature/v1.5-d5-d`，基线 `b18d4a9`；迁移 `SCHEMA_VERSION=47`（`team_discussion_and_handoff_v47`）。

| 项目 | 证据 |
|---|---|
| DE-Base 共享基础 | `team_members`（每项目唯一 user/manager）、`team_messages`（唯一正文、`seq` 唯一约束）、`team_changes`（`changeSeq` 变更序列）、`team_project_settings`（新项目默认同步，老项目默认任务内且启用后不追溯）；`team_messages` 幂等键含 `operationKind + principalId + clientRequestId`，同请求同内容返回原回执、异内容 `REQUEST_CONFLICT` |
| D-C 评论与时间线 | `sendTeamMessage` 严格拒绝额外字段（作者、角色、系统署名、审批结果等）与跨项目任务/运行/成员/产物；评论/回复/引用统一落 `team_messages`，回复继承父消息与任务交集可见性；受限工单强制留原受众，显式公开返回 `PUBLISH_RESTRICTED_CONTENT` 且不落第二份；`listTaskMessages` / `listProjectMessages` 分页游标稳定；`TASKS_TIMELINE` 合并消息与审计系统事件，系统事件不计讨论数 |
| D-D 交接 | `buildTaskHandoff` 从 Task/Run/Checkpoint/资产/质检/预占/租约/评论事实只读重建，不调用模型；`recordTaskHandoff` 以 `taskId + runId + assignmentVersion + eventId` 去重并保留旧交接为历史；`TASKS_HANDOFF` 返回当前与历史；验收退回事务内生成交接 |
| 看板与界面 | 看板摘要读取真实讨论数与交接标志；任务详情新增「讨论与动态」「交接与证据」面板，评论失败保留草稿与同一请求 ID，无 E4 不提供请求 Agent 回复 |
| IPC/宿主 | 新增 `TEAM_MEMBERS`、`TEAM_LIST`、`TEAM_SEND`、`TEAM_CHANGES`、`TEAM_PUBLISH_REFERENCE`、`TASKS_TIMELINE`、`TASKS_HANDOFF`，贯穿 shared/preload/main/utility；作者与身份由宿主派生 |

### 后续批次验收用例对照

| ID | 覆盖 |
|---|---|
| BD11 | 新旧项目默认成员/消息/变更实体唯一；重复初始化无重复成员、消息或投递；索引齐全 |
| BD12 | 受限工单评论不公开、显式公开被拒；老项目默认任务内，启用同步不追溯旧评论 |
| BD13 | 双击/重试同回执；同请求 ID 改正文 `REQUEST_CONFLICT` |
| BD14 | @文本、代码块、审批 JSON 只增评论；任务状态、Bot 消息、审批、运行、审计、费用计数不变 |
| BD15 | 回复继承范围；分页不重不漏；同毫秒稳定；系统事件去重且不计讨论数 |
| BD16 | 伪造作者/额外字段、跨项目任务/运行/成员/产物被拒且零落库 |
| BD17 | 受限评论公开被拒且无重复副本；任务视图仍见原消息 |
| BD18 | 重启后按 `afterChangeSeq` 补拉，无重复正文/推理/运行 |
| BD19 | 同卡多 Run 消息不重复；时间线与看板讨论数只计一次，来源 key 可追 |
| BD20 | 中断/未知外部请求/预占/停止阻断进入交接，只读打开零新增业务记录，正式下一步优先停止对账 |
| BD21 | 换版/新分派后旧交接标历史并给失效原因，当前交接使用最新版本 |
| BD22 | 重启后从存量事实重建交接，未知不编造，零 LLM、零新增运行/交接/Bot 消息 |
| BD23 | 同来源重放不重复交接；退回新反馈不被旧交接覆盖，旧交接保留为历史 |

### 后续批次验证命令与结果

环境：macOS，Node `v24.22.3`，PATH 含 `/tmp/tk-review-bin`。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过 |
| `pnpm run build` | 通过 |
| `pnpm test v15-05d-d5-d-team-handoff` | 13/13 通过 |
| `pnpm test v15-05d-d5` | 20 文件 212/212 通过 |
| `pnpm test db-migration src/renderer/src` | 58 文件 421/421 通过 |
| 全量 `pnpm test` | 258 文件通过 / 2 跳过 / 3 失败，2564 通过 / 4 跳过 / 2 失败；2 项为既有基线失败（`r4-aa08-executor-wiring` macOS `/var` 路径断言、`rel-05-native-resources` 固定时钟租约断言）；1 个文件因临时盘满 `ENOSPC`，清理后单跑 `cost-reservation-rpc` 2/2 通过；修正测试迁移号后单跑 `runtime-executor-integration` 6/6 通过 |

### 后续批次未完成 / E 依赖

- BD24–28、HD3–HD5 与 BD29–33 需要 D5-E E2/E4/E7（投递、原生会话续接、团队记忆/简报）才能验收；本批只完成本地共享消息、任务/项目投影与交接，不宣称 Agent 已收到/已读、群内投递或跨 Agent 原生续接。
- 请求 Agent 回复在没有 E4 时返回 `E4_NOT_AVAILABLE` 并在界面隐藏；未实现 `team_deliveries` 投递执行器与消费游标。
- 计划改图预览差异仍仅有成功回执历史；桌面 HD1–HD6 与真实 Runtime 接力未执行。


## D5-D 第二轮代码复审修复（D5D-06～D5D-09）

基线：`feature/v1.5-d5-d` 提交 `c7a4f3e`；修复在未提交工作区完成，未改 `SCHEMA_VERSION`（仍为 47）。

| 编号 | 根因与修复 | 回归证据 |
|---|---|---|
| D5D-06 | 原 `validateArtifactRefs` 只校验项目、版本和摘要，公开路径只看当前任务是否挂工单。现复用 `getWorkerArtifactShare` / `listWorkerArtifactShares` 与 WorkerScope 状态，核对来源任务、版本摘要、share 目标与 active 状态、引用任务及当前身份；受限来源或授权不明时显式公开整次返回 `PUBLISH_RESTRICTED_CONTENT`，任务内无权限引用不写入。项目群读取按当前来源与授权重新过滤，撤权后来源变化不会经缓存列表继续暴露；任务内列表、`getTeamMessageById` 与任务时间线剥离失效 `artifactRefs` 并保留合法正文 | 新增受限来源无 share、有效 share、错误目标任务、错误 Scope、撤权、分页游标、来源后转受限等回归；Electron 真实 `TEAM_SEND`/`TEAM_LIST` 验证群列表不含受限 ID、正文或摘要 |
| D5D-07 | 原发送与 `publishTeamMessageReference` 各自判断可见性，二次公开只看当前任务与同步开关。现统一由 `resolveEffectiveMessageVisibility` 计算任务、父消息链、产物/Share、同步设置和当前 actor；`send` 显式公开、二次公开与项目群读取共用。父任务内或父链受限时显式公开返回 `blocked` 且不写消息/变更；非显式回复仍继承父范围，父公开后同一回复可公开且保持同 `messageId` | `team-handoff` 24 项通过；Electron 验证父仅任务内时显式回复与二次公开均被拒，父公开后回复以原 ID 入群且群列表只有一条 |
| D5D-08 | 原二次公开未使用 `clientRequestId`。现以 `(projectId, 'publish', principalId, clientRequestId)` 为独立命名空间，在 `audit_logs` 保存确定性幂等回执账本，与原 `team_messages` 的 `message` 幂等键隔离。账本与原消息 revision、`team_changes` 更新在同一事务提交；同请求同内容返回原回执，异内容抛 `REQUEST_CONFLICT`，新请求重复公开不产生新 revision/变更，账本断线重启后保留 | 单测覆盖关闭并重开 SQLite 重放、原 TaskSend 重放不冲突、异正文冲突；Electron 应用关闭重启后原请求返回原回执且 `team_changes` 数不增 |
| D5D-09 | 原面板无任务 key、加载与分页直接写当前 state，旧请求与旧发送回执可覆盖新任务或清新草稿。现抽屉按 `projectId:task.id` 重挂载，并新增 `TaskDiscussionController`：`generation/refreshSeq/moreSeq/sendSeq` 与任务/筛选核对覆盖首次加载、筛选、属性刷新、发送后刷新、分页、错误和草稿继续输入；组件卸载才 `dispose()`，普通任务状态刷新不误取消发送 | 新增 15 个可控 Promise 乱序测试；Electron 主进程临时包装真实 `TASKS_TIMELINE`/`TASKS_HANDOFF` handler，捕获 A 两条响应并延迟，切换到 B 显示后再释放，B 的评论与返工交接保持正确 |

### 第二轮验证命令与结果

环境：macOS，Node `v24.22.3`，测试 PATH 含 `/tmp/tk-review-bin`。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | Node、Web 通过 |
| 定向合并测试（team-handoff、board-views、V47 迁移、review-reject、讨论控制器、讨论面板、抽屉、卡片文案、board store） | 9 文件 89/89 通过 |
| `pnpm test v15-05d-d5-d board-stages board-collaboration v15-02-collaboration-card r4-aa08-collaboration db-migration` | 27 文件 125/125 通过 |
| 全量 `pnpm test`（独立 TMPDIR，含 ffmpeg） | 267 文件中 262 通过、2 跳过、3 失败；测试 2604 通过 / 4 跳过 / 3 失败。2 项为既有基线失败（`r4-aa08-executor-wiring` macOS 路径断言、`rel-05-native-resources` 固定时钟租约断言）；第 3 项 `codex-app-server-session` 的 MCP ready 时序断言在随后三文件独立复跑时 18/18 通过，独立复跑全组仅剩上述 2 项基线失败 |
| `pnpm run build` 与 `pnpm run package:darwin` | 通过；生成 `dist/TK-Money-ADE-0.1.0-darwin-x64/TK-Money-ADE.app`（ad-hoc 签名） |
| 新包 Electron 二轮业务与竞态脚本 `/tmp/d5d-round2-e2e.mjs` | 11/11 检查通过，含真实 IPC、应用重启重放和主进程 IPC 延迟下的 A→B 切换；`pageErrors=[]`、`consoleErrors=[]`。报告 `/tmp/d5d-round2-e2e/report.json` |
| 新包原视觉脚本 `/tmp/d5d-visual-review.mjs` | 8/8 检查通过，`pageErrors=[]`、`consoleErrors=[]`，1080 宽度横向溢出 0；截图 `/tmp/d5d-visual-review/` |

### 第二轮后剩余边界

- D5D-05 的部分恢复/重新授权动作仍以定位既有入口为主；改图预览独立入口仍未实现（P2）。
- 未启动 D5-E：@Agent 投递、消费游标、原生 Session 续接、跨 Agent 记忆摘要与真实群聊接力仍未实现，无 E4 的 Agent 回复请求继续返回 `E4_NOT_AVAILABLE`。
- 本轮 Electron 验收未调用真实外部模型、未产生模型费用。
