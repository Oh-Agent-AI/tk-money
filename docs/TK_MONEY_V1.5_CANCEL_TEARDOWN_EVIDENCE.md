# 05D 复审修正 · 取消收口统一与验收退回审计（`fix/v1.5-cancel-teardown`）

日期：2026-12-25 · 基线：本地 dev `d665868`（含 chat-queue-dsh 合并）· 分支 `fix/v1.5-cancel-teardown`

## 1. 背景

E2E 准备核查（2026-12-24/25）确认的三处已知缺陷，加上复查中发现的同源第四处：

| 编号 | 问题 | 修复前行为（实测） |
|---|---|---|
| E2E-23 | 周期结算按「取消」处置 | 任务被置 cancelled，但它停在审批的工作流确认卡仍 pending；人事后批准会被接受并应用，批次变 failed |
| E2E-24 | 原始状态写入（`updateTaskStatus` → cancelled） | 同上 |
| E2E-26 | 验收退回在事务内撞上状态变化 | 决定被拒（安全），但不写任何 `task.review_blocked` 审计；批准分支撞车会写，两条路径不对称 |
| （顺带） | 质检换版重开（`bindTaskReviewCandidates` → `reopenReviewerForCandidate`，D5-C） | 原始写入把质检员改回可派工的 todo，不经 REL-10 停止门禁 |

可达性（读代码，2026-12-25）：`SPRINTS_CLOSE` 与 `TASKS_UPDATE_STATUS` 都已暴露到 preload，但渲染层当前没有调用方（界面改状态只走 `transitionTask`）；bot / 协调层无间接调用方。属于「IPC 面已暴露、谁先接 UI 谁踩坑」的潜伏缺陷。修复依据与 D1-01 同一条先例：原始状态写入必须与状态流转共用同一套工作流门禁——取消侧此前缺的正是这套收口。

## 2. 修法

1. **共享收口**：`task-lifecycle.ts` 新增 `teardownWorkflowStateOnTaskCancel(store, { projectId, taskId, reason, now })`——作废本任务名下待裁决的工作流确认卡（`invalidateMatchingWorkflowDecisionApprovals`，审计 actor 与既有口径一致为 `system`），再对声明工作流执行的任务落取消意图（`cancelWorkflowRunsOfTask`）并通知本进程协调器停止（`notifyWorkflowRunsCancelled`）；历史终态不动。`transitionTask` 的取消分支改为调用它（行为逐字不变，原注释语义并入函数文档）。
2. **closeSprint（E2E-23）**：cancel 处置分支在既有 `publish_confirm` 作废之后调用共享收口，理由 `任务随周期结算取消，工作流审批自动失效`；与结算同事务。
3. **updateTaskStatus（E2E-24）**：`status === 'cancelled' && existing.status !== 'cancelled'` 时在写入事务内调用共享收口（重复写同一状态不触发）。
4. **退回审计（E2E-26）**：`reviewTask` 的退回分支套上与批准分支相同的 try/catch——事务内复核拒绝时写 `task.review_blocked`（reason 为拒绝原因）再抛出。
5. **质检换版门禁（顺带）**：门禁放在 `bindTaskReviewCandidates` 的换版分支开头而不是 `reopenReviewerForCandidate` 内部——否则会先作废旧实例、插入新实例、重开却被拒，留下「实例已换绑、质检员仍 done/review」的半截状态。被拦时整个换版绑定不做（旧实例保持原状），留 `task.quality_review_rebind_blocked` 审计，等停止阻断解除后随下一次绑定重开。只拦「重开会真的改状态」的质检员（done/review）；进行中的质检员沿用原行为（C05 的既有场景不受影响）。

## 3. 复现与回归（全部实测）

新增 4 条用例，**修复前的代码上各自失败**（git stash 源文件到 `d665868` 复跑确认，失败信息逐一对应）：

| 用例 | 文件 | 修复前失败点 |
|---|---|---|
| 周期结算按「取消」处置同样作废工作流审批并取消运行（E2E-23） | `v15-05d-d4-manager-controls.test.ts` | 卡仍 pending：`expected {…} to match object { status: 'invalidated', … }` |
| 原始状态写入取消同样作废工作流审批并取消运行（E2E-24） | 同上 | 同上 |
| 退回撞上事务内状态变化同样留审计（E2E-26） | `v15-review-reject-and-receipt.test.ts` | 无 blocked 审计：`expected false to be true` |
| 停止未核实的质检员不被候选换版重开 | `v15-05d-d5-c01-candidate-binding.test.ts` | 换版照样发生：`expected [] to have a length of +0 but got 1` |

修复后：三个文件 43 条全过；受影响面定向 66 文件 807 条全过；渲染层 71 文件 637 条全过。既有对照用例（`transitionTask` 取消作废卡）不改一行继续通过，证明共享收口的接线与原行为等价。

## 4. 变异检查（全部实测：改坏 → 对应用例失败 → 按字节还原）

| 编号 | 变异 | 结果 |
|---|---|---|
| M1 | 共享收口不作废确认卡 | KILLED |
| M2 | 共享收口不取消运行 | KILLED |
| M3 | updateTaskStatus 取消不收口 | KILLED |
| M4 | closeSprint 取消不收口 | KILLED |
| M5 | 退回撞车还原为直返（不写审计） | KILLED |
| M6 | 换版绑定不查停止门禁 | KILLED |
| M7 | transitionTask 的共享收口调用整体失效（接线检查） | KILLED |

## 5. 验证

- `pnpm run typecheck`：Node + Web 0 错误。
- `pnpm test`（冻结后全量，树指纹前后一致）：**352 文件 / 3239 条：0 失败 / 3231 通过 / 8 跳过**，991 秒——比 dev 基线（3235 条）正好 +4（本修复的 4 条新用例），无用例删除。

过程记录（如实）：第一次全量在本机磁盘 100% 满（仅剩 1.7Gi）时进行，37 条失败全部是 `ENOSPC: no space left on device` 的环境假失败（`v15-05d-d2-workflow-start` 整文件建临时目录失败等；同批受影响面定向与渲染层定向当时全绿）。按项目负责人选择清掉 8 个已合并旧工作树的 node_modules（约 7.3G）并清理陈旧临时目录后单独重跑，即上面的通过结果；两次运行的树指纹逐字节一致。

## 6. 边界与没做

- 真机桌面点验未做：三处都是库层语义，真机确认归入 05D-E2E（E2E-23/24/26 对应用例随本修复转正）。
- `closeSprint` 的「已取消任务」不进处置循环（快照里记 `completed_or_closed`），不会二次收口；重复取消任务（`updateTaskStatus` 同状态重写）也不触发收口。
- 渲染层仍没有周期结算 UI 与原始状态写入入口；本修复不新增入口，只保证这些入口一旦被使用不会绕过收口。
- 真实 Agent 调用 0 次，真实付费/发布 0 次。
