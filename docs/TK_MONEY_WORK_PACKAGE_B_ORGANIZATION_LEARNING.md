# 工作包 B：组织学习（Organization Learning）最小完整纵向实现

本文档记录 `feat/organization-learning`（基于 `dev@33ed0a8`）对 TK-Money / Oh Agent Work 工作包 B 的纵向实现、复用边界、用户/Manager 入口、验证命令及当前未验证项。

## 1. 设计目标与复用原则

- **零新记忆/任务系统、零数据库迁移**：
  - 改进候选直接复用 `team_memory_digests` 表（`kind = 'memory_candidate'`，沿用既有状态 `proposed` / `current` / `stale` / `superseded` / `forgotten` 与 `saveTeamDigest` / `listMemoryIndex` / `getTeamDigest` / `transitionTeamDigestState` / `readTeamMemoryTombstones`）。
  - 组织学习治理元数据、项目学习政策版本与限流窗口保存在既有 `app_settings`（键前缀 `org_learning_meta:` / `org_learning_policy:` / `org_learning_rate:`），与 `team-memory-settings.ts`、`team-memory-jobs.ts` 保持同一模式。
  - `knowledge` 晋升复用 `retrospectives` + `project_memory`（`source = 'retro'`、`source_retrospective_id`、`approved_content_hash`）及 `isApprovedRetroMemory` / `plan-learning`（`confirmedLessons`、`validatePlanLearning`、`assertPlanLearningCurrent`）。
  - `skill_change` / `regression_check` 晋升复用既有 `tasks`（`taskType = 'compliance'` 治理任务）与 `assets`（`verificationStatus = 'pending_verification'` 候选提案文档），绝不自动修改权限、Skill 文件、测试或 Runtime。

## 2. 端到端闭环

### 2.1 可信候选采集与防越权
- 核心引擎：[organization-learning.ts](file:///Users/em/tk-money-agy-b-20261230/src/utility/memory/organization-learning.ts)
- 触发接入：
  - 任务回合失败收口：[member-work-turns.ts](file:///Users/em/tk-money-agy-b-20261230/src/utility/db/member-work-turns.ts)（`finishMemberWorkTurn`）
  - D5 独立质检 `changes_required` 报告登记：[task-quality.ts](file:///Users/em/tk-money-agy-b-20261230/src/utility/db/task-quality.ts)（`registerTaskReviewReport`）
  - `team-memory-jobs` 同步触发与模型候选管道：[team-memory-jobs.ts](file:///Users/em/tk-money-agy-b-20261230/src/utility/db/team-memory-jobs.ts)（`syncTeamMemoryTrigger` 保持 `modelCalls = 0`，`commitModelResult` 为模型产出的 `memory_candidate` 补登治理元数据）
  - 人工手动扫描：IPC `ade:memory:learning:collect` / 设置页「扫描候选」按钮
- 安全与事实边界：
  - 严格区分 **宿主核实事实**（`hostFacts` -> `payload.facts`，带 `sourceRefs` 下标）与 **未核实自述/模型推断**（`modelInferences`，`verified: false`）。
  - D5 报告与证据必须逐一核对文件存在性与 `sha256`；篡改、缺失、无有效证据、跨项目、受限工单任务（`work_order_task_links`）、私聊/控制消息均拒绝或跳过。
  - 稳定去重（`logicalKey` + `inputHash`）、拒绝/撤回后写入遗忘墓碑阻止重放复活、时间窗口频次限流（记录 `learning.candidate_rate_limited` 审计）。
  - 新候选一律以 `state = 'proposed'` 落库，绝不未经批准直接 `current`。
  - 同类失败签名或同一质检 `checkId` 重复出现 ≥ 2 次时，自动生成可执行的 `skill_change` 或 `regression_check` 治理候选。

### 2.2 授权审批、晋升与撤回
- **审批权门禁**：仅同项目活跃的人类成员（`team_members.kind = 'user'` 且 `status = 'active'`）可执行批准、拒绝、撤回与政策版本更新；Worker、Manager、停用成员或跨项目成员尝试审批均被拒绝（`LEARNING_APPROVER_UNAUTHORIZED`）并写 `learning.approval_unauthorized` 审计。
- **版本与哈希绑定**：批准与拒绝强制核对 `expectedRevision` 与 `expectedInputHash`，并复核当前政策版本、计划版本以及全部 `sourceRefs` 的有效性与权限范围。
- **晋升路径**：
  - `knowledge`：在事务内挂接项目专属已关闭归档目标（`cycle_start/cycle_end = 1970-01-01`，不干扰活跃或历史 OKR 周期），写入已批准 `retrospectives` + `project_memory`（计算 `approvedContentHash` 并同步 `context_search`），将 `TeamDigest` 转为 `current`，同步导出 `MEMORY.md`，记录审计。
  - `skill_change` / `regression_check`：创建 `compliance` 治理任务并在项目 `artifacts/learning-proposals/` 下生成候选提案文档（`pending_verification`），不修改任何权限、Skill、测试或 Runtime，仍须人工与既有 D5 验收。
- **撤回与政策过期**：
  - `revokeLearningCandidate` 使治理复盘失效（`rejected`）、删除已晋升 `project_memory`（同步移除 `context_search` 与重导 `MEMORY.md`）、将 `TeamDigest` 置 `forgotten` 并写墓碑与清缓存、保留完整审计。
  - `setProjectLearningPolicyVersion` 更新政策版本时，旧政策下的待审阅与已批准候选自动失效（`stale`）并撤销旧政策晋升的记忆召回。

### 2.3 下一轮规划与 Manager 复用
- [plan-learning.ts](file:///Users/em/tk-money-agy-b-20261230/src/utility/coordinator/plan-learning.ts)：`confirmedLessons` 与 `assertPlanLearningCurrent` 在复用 `isApprovedRetroMemory` 的同时校验 `isLearningPromotionCurrent`；普通 OKR 复盘与 CEO/Manager 记忆不受影响。
- [management-context.ts](file:///Users/em/tk-money-agy-b-20261230/src/utility/bot/management-context.ts) 与 [team-work-context.ts](file:///Users/em/tk-money-agy-b-20261230/src/utility/db/team-work-context.ts)：同步校验学习晋升与 `memory_candidate` 当前性，过期/撤回/改写后立即停止召回。
- Manager 只读工具 `get_learning_candidates`：已在 [manager-contracts.ts](file:///Users/em/tk-money-agy-b-20261230/src/shared/manager-contracts.ts)、[management-tools.ts](file:///Users/em/tk-money-agy-b-20261230/src/utility/bot/management-tools.ts) 与 [manager-runtime.ts](file:///Users/em/tk-money-agy-b-20261230/src/utility/bot/manager-runtime.ts) 五处同源登记，只读查看候选详情，不能绕过人工审批。
- 用户界面与 IPC：
  - IPC 契约：[ipc.ts](file:///Users/em/tk-money-agy-b-20261230/src/shared/ipc.ts)、[main/index.ts](file:///Users/em/tk-money-agy-b-20261230/src/main/index.ts)、[preload/index.ts](file:///Users/em/tk-money-agy-b-20261230/src/preload/index.ts)、[utility/index.ts](file:///Users/em/tk-money-agy-b-20261230/src/utility/index.ts)
  - 设置页入口：复用「项目设置 -> 项目共享记忆」([ProjectMemorySettingsSection.tsx](file:///Users/em/tk-money-agy-b-20261230/src/renderer/src/components/settings/ProjectMemorySettingsSection.tsx))，内嵌 [OrganizationLearningCandidatesPanel.tsx](file:///Users/em/tk-money-agy-b-20261230/src/renderer/src/components/settings/OrganizationLearningCandidatesPanel.tsx) 与纯函数 [learning-candidate-helpers.ts](file:///Users/em/tk-money-agy-b-20261230/src/renderer/src/components/settings/learning-candidate-helpers.ts)。

## 3. 涉及文件清单

- 新增：
  - `src/shared/organization-learning-contracts.ts`
  - `src/utility/memory/organization-learning.ts`
  - `src/renderer/src/components/settings/learning-candidate-helpers.ts`
  - `src/renderer/src/components/settings/OrganizationLearningCandidatesPanel.tsx`
  - `src/utility/__tests__/organization-learning.test.ts`
  - `src/renderer/src/components/settings/learning-candidate-helpers.test.ts`
  - `docs/TK_MONEY_WORK_PACKAGE_B_ORGANIZATION_LEARNING.md`
- 修改：
  - `src/utility/coordinator/plan-learning.ts`
  - `src/utility/bot/management-context.ts`
  - `src/utility/db/team-work-context.ts`
  - `src/utility/db/team-memory-jobs.ts`
  - `src/utility/db/task-quality.ts`
  - `src/utility/db/member-work-turns.ts`
  - `src/shared/manager-contracts.ts`
  - `src/utility/bot/management-tools.ts`
  - `src/utility/bot/manager-runtime.ts`
  - `src/shared/ipc.ts`
  - `src/main/index.ts`
  - `src/preload/index.ts`
  - `src/utility/index.ts`
  - `src/renderer/src/components/settings/ProjectMemorySettingsSection.tsx`

## 4. 建议在 MiniPC 运行的验证命令

```bash
# 1. 类型检查（Node + Web）
pnpm run typecheck

# 2. 新增定向回归测试
pnpm test src/utility/__tests__/organization-learning.test.ts
pnpm test src/renderer/src/components/settings/learning-candidate-helpers.test.ts

# 3. 既有记忆/复盘/TeamDigest/Manager 只读工具/D5 质检回归测试
pnpm test src/utility/__tests__/memory-approval.test.ts
pnpm test src/utility/__tests__/v15-05d-d5-e07-memory-index.test.ts
pnpm test src/utility/__tests__/v15-05d-d5-e07-memory-jobs.test.ts
pnpm test src/utility/__tests__/v15-05d-d5-c02-independent-report.test.ts
pnpm test src/utility/__tests__/v1.5-work-brief-read.test.ts
pnpm test src/utility/__tests__/bot-manager-read-tools.test.ts
pnpm test src/utility/__tests__/v1.5-manager-memory-write.test.ts

# 4. 架构边界与构建检查
pnpm run check:legacy-boundary
pnpm run build
```

## 5. 当前环境未验证项

- 本次开发在未安装 `node_modules` 的 Mac 浅克隆环境执行（按要求不安装依赖），因此以下项目尚未在本机运行，待主 Agent 在 MiniPC 上执行验证：
  - `pnpm run typecheck`
  - `pnpm test`（含新增定向测试与既有回归套件）
  - `pnpm run check:legacy-boundary` 与 `pnpm run build`
  - Electron 桌面 UI 端到端手动点击验收（扫描候选 -> 查看宿主事实与模型推断区分 -> 批准/拒绝/撤回 -> 核对共享记忆列表刷新）
