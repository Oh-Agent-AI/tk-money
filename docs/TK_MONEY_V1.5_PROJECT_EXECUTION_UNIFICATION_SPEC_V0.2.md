# TK-Money V1.5 项目执行统一（PEU）技术规格书 V0.2

> **状态**：定稿草案（待分阶段实施；阶段 1 只读投影与双向跳转随本分支先行落地）。
> **代码基线**：TK-Money `dev` / `origin/dev`（`29edbed`，已合入 `origin/feat/engine-interaction-v0.2-phase2` / `d27ff81`，锁定 AIE `v0.7.6`）；`SCHEMA_VERSION = 62`。
> **修订说明（V0.1 → V0.2）**：吸纳全部 4 项 P0/P1 评审修订、补齐 `manager_request_obligations` 唯一约束重建坑点、锁定 4 项拍板默认值，并调整为 5 阶段推进顺序。
> **核心目标**：打通群聊委派与项目管理闭环——让 CEO 离开聊天窗口后，仅通过项目看板即可看清自己提出了哪些需求、谁在执行、在哪里受阻、交付了什么、经历了哪些换人/返工尝试，以及是否通过验收与达成经营目标。

---

## 1. 背景、现状根因与架构边界

### 1.1 S9 真实证据揭示的缺口

S9 隔离测试项目中，CEO 在群聊提出「`@文案写手 请给我个文案`」，真实库记录显示：

| 数据对象 | 实际数量 / 状态 |
|---|---|
| `manager_request_obligations` | 1 条，状态 `satisfied` |
| `manager_obligation_links` | `delegation_message` 2 条、`member_turn` 2 条、无 `task` 关联 |
| `member_work_turns` | 2 条均为 `kind='inquiry'`、`task_id=NULL`（原写手 `failed`，替补 `succeeded`） |
| `team_messages` | 含 1 条 131 字符的 `member_reply` |
| `work_orders` / `work_order_task_links` / `tasks` / `assets` / `work_order_evidence` / `work_order_acceptances` | **全部为 0** |

S9 证明了自主替补和群聊回复闭环，**尚未证明完整的项目管理与交付验收闭环**。

### 1.2 代码根因核对（`dev@29edbed`）

1. **委派类型仅由 `taskId` 决定**
   - [manager-executor.ts](file:///Users/em/project/tk-money/src/utility/bot/manager-executor.ts#L1432)：`kind: taskId ? 'task' : 'inquiry'`。
   - [dispatch_task](file:///Users/em/project/tk-money/src/utility/bot/manager-executor.ts#L2099) 强依赖 `findConfirmedPlanForTask`；但 [pickReadyTask](file:///Users/em/project/tk-money/src/utility/bot/task-selection.ts#L39) 只检查 `status === 'todo'`、`automaticRunAllowed` 与 `!isTaskExecutionPaused`，不核验执行授权。
2. **问询提示词禁止工具与落盘**
   - [member-work-turns.ts](file:///Users/em/project/tk-money/src/utility/db/member-work-turns.ts#L134)：`buildMemberWorkPrompt` 在 `kind === 'inquiry'` 时明确禁止调用 shell/写文件/其他工具。
3. **终态义务跳过重新同步，且表级唯一约束限制同源后续义务**
   - [manager-obligations.ts](file:///Users/em/project/tk-money/src/utility/db/manager-obligations.ts#L48)：`TERMINAL_STATES` 含 `satisfied` / `closed`；`syncObligationsForTask` 直接跳过终态义务。
   - [schema.ts](file:///Users/em/project/tk-money/src/utility/db/schema.ts#L3368)：`manager_request_obligations` 定义了表级 `UNIQUE (project_id, source_message_id)`，同消息新建后续交付义务必须放宽该约束。
4. **资产版本分配无 DB 唯一兜底**
   - [assets.ts](file:///Users/em/project/tk-money/src/utility/db/assets.ts#L109)：`getNextAssetVersion` 仅查询 `MAX(version_no) + 1`，缺少并发唯一索引保护。
5. **看板与工单页未投影群聊委派**
   - [BoardView.tsx](file:///Users/em/project/tk-money/src/renderer/src/components/board/BoardView.tsx#L30) 只读 `tasks`；[WorkOrdersPanel.tsx](file:///Users/em/project/tk-money/src/renderer/src/components/work-orders/WorkOrdersPanel.tsx#L193) 只读 `workOrders.list`。

### 1.3 架构边界与不变量

- **AIE `v0.7.6` 保持稳定**：本轮所有改动均在 TK-Money 内部完成，无需推进 AIE `v0.7.7`。
- **不重造轮子**：复用既有 `tasks`、`member_work_turns`、`manager_request_obligations`、`manager_obligation_links`、`assets`、`work_orders`、`task-lifecycle.ts` 与调度器。
- **无宿主关键词分类规则**：L0/L1/L2 分类由 Manager 模型结合上下文与预期成果判定；宿主只做确定性契约、授权、能力、预算、受众与版本校验。
- **三类证据严格分离**：任务完成（`tasks.status = 'done'`） ≠ 产物签收（可读文件 + 哈希 + 绑定当前候选版本的 `reviewTask` / `work_order_acceptances`） ≠ 经营目标达成（真实 `metric_snapshots` / KR 评估；缺失保持 `pending_verification`）。

---

## 2. 四项已拍板决策与统一需求三级路由

### 2.1 四项拍板默认值（V0.2 锁定）

| 决策项 | V0.2 锁定口径 |
|---|---|
| `autoCreateLightweightTasks` 默认值 | **首轮对现有项目和新项目一律默认 `false`**，仅在试点项目显式开启。先跑通确认卡闭环，低风险自动建单在阶段 5 基于同一套持久化授权契约放开。 |
| 群聊委派看板入口 | 采用独立页签「**任务看板 / 群聊委派**」（`ProjectBoardTab = 'delegations'`），并在主看板空态提供直达按钮；**无实际委派的纯问答只留在聊天**。 |
| 草稿保存目录与命名 | 默认使用**应用管理的项目隔离目录** `<dataDir>/projects/<projectId>/drafts/<assetId>.<md|txt>`；项目已配置 `asset_root_dir` 时经宿主路径核验后写入 `<asset_root_dir>/drafts/<assetId>.<md|txt>`。**标题只用于展示，不可碰撞的 `assetId` 用于存储**。 |
| L1 建单动作形态 | 采用 **方案 A**：在 `delegate_member_work` 中新增可选 `taskDraft`，单事务完成建单、绑定成员、记录委派与关联来源；事务提交后唤醒调度器，重启可恢复尚未派发的工作。 |

### 2.2 三级路由模型

| 层级 | 需求特征 | 创建对象 | 确认门槛 | 看板呈现 |
|---|---|---|---|---|
| **L0 纯问答 / 轻问询** (`inquiry`) | 只读查询、概念解释、现状确认，无落盘交付 | 若无成员委派：仅留在聊天；若有成员委派：`manager_request_obligations` + `member_work_turns(kind='inquiry')` | 无需确认 | 「**群聊委派**」独立页签，**不计入任务完成数** |
| **L1 单交付物正式工作**（首期聚焦 `.md` / `.txt`） | 明确产出单份文档/文案/文本成果，无需多阶段拆解 | `tasks` + `task_execution_authorizations` + `member_work_turns(kind='task')` + `manager_obligation_links` | 首轮默认先出确认卡（待确认提案**不进入可执行 `todo`**）；仅当试点开启 `autoCreateLightweightTasks` 且无受保护操作/未超上限时直接授予执行授权 | 进入「**任务看板**」主列 |
| **L2 复杂项目需求与经营目标** | 多成员/多阶段协作、含 OKR/KR 或预算/发布目标 | `work_orders` + `plan_previews` / `plan_confirmations` + 多条 `tasks`（及可选 `Objective`/`KR`） | 沿用现有工单提案与计划确认 | 工单页 + 任务看板 |

---

## 3. 四项 P0/P1 修订的核心契约

### 3.1 P0-1：统一持久化任务执行授权（严禁用 `originKind` 判权限）

`tasks.origin_kind` **仅记录来源**（`'plan' | 'lightweight_delegation' | 'manual' | 'chat_promotion'`），**不参与任何执行放行判定**。

v63 新增持久化授权表 `task_execution_authorizations`：

```sql
CREATE TABLE IF NOT EXISTS task_execution_authorizations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('pending_confirmation', 'authorized', 'revoked', 'superseded')),
  proposal_hash TEXT NOT NULL,
  expected_version INTEGER NOT NULL,
  granted_by TEXT CHECK (granted_by IN ('ceo', 'manager_policy', 'plan_confirmation')),
  request_id TEXT,
  reason TEXT,
  granted_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_exec_auth_task_status
  ON task_execution_authorizations(task_id, status, updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_exec_auth_request
  ON task_execution_authorizations(project_id, request_id)
  WHERE request_id IS NOT NULL;
```

**单一判据 `isTaskExecutionAuthorized(store, task)`**：
- 存在 `status = 'authorized'` 且 `project_id` 匹配的授权记录；或兼容既有已确认计划中的历史任务（`findConfirmedPlanForTask` 命中）。
- **必须统一接入 4 个入口**：
  1. `pickReadyTask`（[task-selection.ts](file:///Users/em/project/tk-money/src/utility/bot/task-selection.ts#L39)）
  2. `dispatch_task`（[manager-executor.ts](file:///Users/em/project/tk-money/src/utility/bot/manager-executor.ts#L2099)）
  3. `delegate_member_work`（[manager-executor.ts](file:///Users/em/project/tk-money/src/utility/bot/manager-executor.ts#L1308) `assertDispatchableTask`）
  4. 重启恢复与后台调度唤醒入口
- **确认卡绑定具体提案与版本**：待确认任务不得进入可执行 `todo` 调度；CEO 点击确认时在提交事务内**复验** `proposal_hash`、`expected_version`、预算、成员可用性、引擎交付实测、能力护照与最新项目策略，通过后才写入 `status = 'authorized'` 并唤醒调度器。

### 3.2 P0-2：已 `satisfied` 问询升级为正式任务时的后续义务（含 SQLite 唯一约束重建）

- **绝不改写原问询义务终态**：S9 等历史 `satisfied` / `closed` 的问询记录保持原状。
- **v63 必须重建 `manager_request_obligations`**：移除 [schema.ts](file:///Users/em/project/tk-money/src/utility/db/schema.ts#L3368) 表级 `UNIQUE (project_id, source_message_id)`，新增：
  - `obligation_kind TEXT NOT NULL DEFAULT 'request' CHECK (obligation_kind IN ('request', 'delivery_followup'))`
  - `parent_obligation_id TEXT REFERENCES manager_request_obligations(id) ON DELETE SET NULL`
  - 将唯一约束改为部分唯一索引：
    ```sql
    CREATE UNIQUE INDEX IF NOT EXISTS idx_manager_obligations_unique_request
      ON manager_request_obligations(project_id, source_message_id)
      WHERE obligation_kind = 'request';
    ```
  - 迁移须设置 `disableForeignKeys: true` 并在提交前通过 `PRAGMA foreign_key_check`。
- 升级为正式任务时，新建 `obligation_kind = 'delivery_followup'`、`parent_obligation_id = 原义务.id`、`state = 'in_progress'` 的后续义务并挂接 `task`；`syncObligationsForTask` 仅推进该后续义务。
- 看板按 `source_message_id` 归组展示「**已回复 → 正式任务待交付**」。

### 3.3 P0-3：解耦「保存草稿」与「提交验收 / 建单」

- **`assets.saveMessageDraft` 职责严格收敛**：
  - 只校验原消息受众与可读性（首期严格禁止将 `private` / `control` 受限消息复制到更宽受众）、写入隔离文件、登记 `assets` 与溯源 `metadata_json`。
  - **不修改 `tasks.status`、不修改 `tasks.target_artifact_id`、不隐式新建 `Task`**。
- **唯一建单/升级服务**：统一走 `promoteDelegationToTask`；「提交验收」统一复用既有候选绑定与 `transitionTask(..., 'review')`（[task-lifecycle.ts](file:///Users/em/project/tk-money/src/utility/db/task-lifecycle.ts#L890)），完整保留可读性、候选检查与停止阻断门禁。
- **原子落盘与回滚恢复**：
  1. 先计算 UTF-8 `sha256` 并做重复点击幂等查询（同 `project_id` + `source_message_id` + `task_id` + `sha256` 直接返回已有 `asset`）；
  2. 写入临时文件 `<target>.<uuid>.tmp` 并原子 `rename` 到 `<assetId>.<md|txt>`；
  3. 执行 DB 事务插入 `assets`；
  4. **若 DB 事务失败**：立即删除目标文件（失败则记孤儿文件清理审计日志，确保启动时或运维可回收），绝不留下悬空状态。
- **并发版本唯一保护**：为避免破坏 HC-04 / CORE-03 多伴生产物（如 `generated_video` + `jianying_draft` 或文案 + PNG + CSV 同一次运行共享 `version_no`），v63 对草稿资产新增部分唯一索引（配合重复点击去重索引）：
  ```sql
  CREATE UNIQUE INDEX IF NOT EXISTS idx_assets_unique_task_draft_version
    ON assets(task_id, version_no)
    WHERE task_id IS NOT NULL
      AND json_extract(metadata_json, '$.source') = 'team_message_draft';

  CREATE UNIQUE INDEX IF NOT EXISTS idx_assets_unique_message_draft_dedup
    ON assets(
      project_id,
      json_extract(metadata_json, '$.sourceMessageId'),
      COALESCE(task_id, ''),
      kind,
      sha256
    )
    WHERE json_extract(metadata_json, '$.source') = 'team_message_draft';
  ```
  遇到唯一键冲突时在事务内有限次重试计算 `MAX(version_no) + 1`。

### 3.4 P1-4：活跃任务防重索引与拆分 S10 验收

- **防重唯一部分索引**（v63，同时覆盖自动建单与人工升级，且允许取消后新建）：
  ```sql
  CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_unique_active_lightweight_source
    ON tasks(project_id, source_message_id)
    WHERE source_message_id IS NOT NULL
      AND origin_kind IN ('lightweight_delegation', 'chat_promotion')
      AND status <> 'cancelled';
  ```
  - 取消后语义：可按既有规则显式重开（`cancelled → todo`）或为同一 `source_message_id` 新建一条活跃轻量任务，但任一时刻**最多只有 1 条未取消的轻量/升级任务**。
  - 同一需求若需拆成多条任务，必须升级走 L2 `propose_plan`（`origin_kind = 'plan'`）。
- **S10 验收拆径**：
  - **S10-A（派工前预检拦截）**：成员模型不可用/未过交付实测 → 委派前被宿主门禁明确拒绝，不生成幽灵运行，给出修复建议。
  - **S10-B（运行时失败 → 替补接手同一 Task → 返工 V2 → CEO 签收）**：通过预检后在真实执行中失败 → 停止确认 → 管家邀替补并在同一 `task_id` 下改派接手 → 产出 `V1`（`.md` / `.txt`）→ 退回返工产出 `V2`（确认 `V1` 验收请求被 `REVIEW_CANDIDATE_CHANGED_PREFIX` 拒绝）→ CEO 签收 `V2`。
  - **S10-C（复杂需求工单闭环）**：多阶段/经营目标需求 → `work_orders` + `work_order_task_links` + `work_order_evidence` + 验收快照，补足仅有轻量 Task 的 S10-B。
  - **S9 历史升级回归**：直接拿 S9 已有 `satisfied` 问询记录执行「转为正式任务」，验证原问询保留 `satisfied`、新 `delivery_followup` 义务进入 `in_progress`、看板显示「已回复 → 正式任务待交付」。

---

## 4. 五阶段实施顺序

| 阶段 | 包含包 | 主要内容 | 本阶段 Schema |
|---|---|---|---|
| **阶段 1（当前）** | **PEU-01 + PEU-06** | 只读「群聊委派」独立页签（`team.delegationOverview` IPC + `BoardView` 空态入口）、纯问答过滤、受众隔离、聊天 ↔ 看板 ↔ 资产库双向跳转 | **不变（保持 v62）** |
| **阶段 2** | **PEU-04 + PEU-03（确认路径）** | v63 迁移（`task_execution_authorizations`、重建 `manager_request_obligations`、防重索引、`assets` 版本唯一索引）、解耦 `saveMessageDraft`、统一 `promoteDelegationToTask`、确认卡闭环（默认关闭自动建单） | v63 |
| **阶段 3** | **PEU-05 + PEU-07** | 同一 `task_id` 故障替补接手、任务工作记录时间线、复核/退回/返工/签收群聊宿主动态、V1→V2 候选失效 | 沿用 v63 |
| **阶段 4** | **PEU-08** | Electron 真实引擎（Codex / DSH）纵向验收：`S10-A`、`S10-B`、`S10-C`、`S9 历史升级` 及负例（纯问答不建单、并行工作不误合并） | 沿用 v63 |
| **阶段 5** | **PEU-02 + PEU-03（自动建单）+ PEU-09** | 试点开启低风险 `autoCreateLightweightTasks`（复用同一授权契约）、跨尝试成本/耗时聚合（未知费用保持未知）、OKR/工单可选关联 | 按需 |

---

## 5. 阶段 1（PEU-01 + PEU-06）详细契约

### 5.1 IPC：`TEAM_DELEGATION_OVERVIEW`

- 频道：`ade:team:delegationOverview`
- 入参：`BoardDelegationOverviewInput { projectId, includeClosed?, limit?, maxAudience? }`
- 返回：`BoardDelegationOverviewResult { projectId, groups, totalGroups, unlinkedInquiryGroups }`
- 纯只读、按 `project_id` 严格隔离、按 `audienceReadableInTurn` 过滤来源与回复可见性；同时无 `member_work_turns` 和无 `task` 的纯问答义务被过滤，不出现在看板。
- 重试链口径与 [request-progress.ts](file:///Users/em/project/tk-money/src/shared/chat/request-progress.ts#L1) 保持一致：仅当 `retryOfTurnId` 指向同义务下失败问询链尾部且非 `independentInquiry` 时串联；并行与独立问询各自成链；任务回合按 `taskId` 归组。

### 5.2 双向跳转（`useUiShellStore`）

- 新增页签：`ProjectBoardTab` 增加 `'delegations'`（标签「群聊委派」），位于「任务看板」之后。
- 新增导航目标：
  - `openChatMessage(projectId, messageId)`：切至 `project-team` 并高亮滚动至目标消息（自动重置筛选为 `all` 防止被筛选隐藏）。
  - `openAssetInLibrary(projectId, assetId)`：切至 `asset-library` 并筛选项目、滚动高亮目标资产。
- 已有跳转复用：
  - `openProjectBoard('board')` + `useAdeStore.getState().selectTask(taskId)`
  - `openMemberChat({ ...member, workTurnId })`
