# TK-Money V1.5 · 清理与孤岛代码审计

版本：V1.0  
日期：2026-12-23  
审计分支：`feature/v1.5-runtime-cli-lifecycle`  
审计提交：`c426c8c`  
适用范围：合并到 `dev` / `main` 前的 V1.5 D5-D、D5-E、聊天/成员统一重构、Runtime CLI 生命周期重构及其历史实现

> 本文是审计与清理方案，审计期间没有删除或修改生产源码。清理必须另开独立提交，不能与功能修复混合。

## 0. 结论

当前代码中没有大规模的“完全未使用生产文件”，主要问题分为三类：

1. **已经被新实现替代的旧代码**：可以删除，包括旧待办面板、旧经理设置页、旧聊天消息包装文件、旧实时回放工具，以及新 Runtime Setup 出现后遗留的旧 `RUNTIMES_TEST` 链路。
2. **活动文件里的机械死代码**：源码仍参与类型检查和维护，但存在大量未使用的导入、常量、变量和辅助函数；适合单独提交清理。
3. **仍然有用但已成为孤岛的实现**：逻辑和测试完整，却没有生产入口、IPC 或 UI 消费方；这些不应直接当死代码删除，需要逐项决定“接线、保留为规格能力、或连同契约/测试一起退役”。

推荐处理原则：

- **合并前立即清理**：已被替代的旧文件、活动文件死符号、旧 Runtime 测试入口。
- **清理时不删除**：数据库迁移、历史数据兼容、旧聊天入口、规格明确且仍计划保留的休眠能力。
- **产品决定后再处理**：生命周期 Hooks、工单关键路径、工单用量聚合、Story Graph、安全消息预览、评论重新公开 UI、投递管理 UI。

## 1. 审计基线与方法

### 1.1 基线

| 项目 | 结果 |
|---|---|
| 当前分支 | `feature/v1.5-runtime-cli-lifecycle` |
| 当前提交 | `c426c8c` |
| 相对 `main` | 617 个文件变化 |
| 生产 TS/TSX 文件 | 484 |
| 主进程 / preload / utility / renderer 可达 | 474 |
| 未被四类入口引用 | 12 |
| Node/Web 类型错误 | 0 |
| 生产 `noUnusedLocals/noUnusedParameters` 诊断 | 82 行，去重约 78 条 |

审计使用以下静态方法：

- 以 `src/main/index.ts`、`src/utility/index.ts`、`src/preload/index.ts`、`src/renderer/src/main.tsx` 为入口，解析相对路径、`@shared/`、`@renderer/`、`.js` 映射和动态 `import()`，得到生产依赖图。
- 对不在入口图中的文件，再反向搜索 `src`、`scripts` 与全部测试文件。
- 运行：

```bash
pnpm exec tsc --noEmit -p tsconfig.node.json --noUnusedLocals --noUnusedParameters
pnpm exec tsc --noEmit -p tsconfig.web.json --noUnusedLocals --noUnusedParameters
```

过滤 `__tests__` 和 `*.test.ts[x]` 后得到生产诊断。

### 1.2 测试基线说明

当前提交 `c426c8c` 已修正之前 4 条 D5-E 旧文案断言。本次审计针对性重跑：

```bash
pnpm test \
  src/utility/__tests__/bot-runtime.test.ts \
  src/utility/__tests__/bot-remember.test.ts \
  src/utility/__tests__/v15-05d-d5-e01-project-team.test.ts
```

结果：3 个文件、70 条测试通过。审计期间未重跑完整全量套件；每一批清理完成后仍必须跑全量回归、类型检查和构建。

### 1.3 工作树状态

审计时工作树不是完全干净：

```text
 M docs/TK_MONEY_V1.5_D5E_EVIDENCE.md
?? node_modules
?? resources
```

- `TK_MONEY_V1.5_D5E_EVIDENCE.md` 有未提交修改，合并前要明确提交或恢复。
- `node_modules`、`resources` 是测试软链接，不应进入提交。

## 2. 分类标准

本文使用五类标签：

| 分类 | 含义 | 默认处理 |
|---|---|---|
| **A. 被替代的旧实现** | 功能已有新组件/新服务完整替代 | 清理阶段删除源码及孤儿测试 |
| **B. 活动文件死符号** | 文件仍在用，但局部导入/常量/函数已无引用 | 独立提交机械清理 |
| **C. 旧 IPC/旧状态入口** | 新链路已替代，旧路由和 store 状态无调用 | 删除旧入口，保留下层复用函数 |
| **D. 有效功能孤岛** | 功能有实现、有测试、可能仍有业务价值，但无生产入口 | 产品决定接线/保留/退役，不机械删除 |
| **E. 必须保留的兼容层** | 承担数据库迁移、旧任务/旧数据读取或明确旧入口承诺 | 不清理 |

## 3. A 类：明确可删除的被替代实现

### 3.1 文件级死代码

依赖图中没有生产调用方，也没有动态加载路径。

| 文件 | 行数 | 现状与替代 | 结论 |
|---|---:|---|---|
| `src/renderer/src/components/NeedsYouPanel.tsx` | 344 | 旧右栏待办面板；当前唯一入口是 `NeedsYouDrawer`，`App.tsx` 只挂载 Drawer | 删除 |
| `src/renderer/src/lib/useNeedsYouItems.ts` | 50 | 仅被旧 `NeedsYouPanel` 引用；Drawer 使用新的 `buildNeedsYouItems` 数据流 | 随旧 Panel 删除 |
| `src/renderer/src/components/board/ProjectManagerSettings.tsx` | 203 | 旧 Manager/费用授权大页面；现由 `ProjectSettingsPanel` + `ManagerSettingsSection` 承担 | 删除 |
| `src/renderer/src/components/chat/ChatMessage.tsx` | 1 | 只剩 `export { BotTextBody }`；实际消息渲染由 `Transcript`、`MessageRow`、`MessageBlockRenderer` 完成 | 删除导出壳文件 |
| `src/renderer/src/components/agent-session/replay.ts` | 63 | 只被 `replay.test.ts` 引用；当前增量合并由 `live-stream-state.ts` 实现 | 删除源码 |
| `src/renderer/src/components/agent-session/replay.test.ts` | 86 | 仅为旧 `replay.ts` 测试，无生产对应实现 | 随源码删除 |

以上为 5 个明确源码文件和 1 个孤儿测试文件，共 **661 行源码 + 86 行测试**。

另外：

- `ChatMessageParts.tsx` 中 `BotAvatar` 全仓库零调用，可删除该函数及未使用图标导入。
- 之前的 `BotExecutorsSection.tsx`、`BotProfileSection.tsx`、`AgentProfileFields.tsx` 已在现有分支提交中删除，不需重复处理。

### 3.2 需要单独判断的 `shared/chat/preview.ts`

`src/shared/chat/preview.ts`（92 行）实现 `messagePreviewText`，包含：

- 跳过 `thought` 不进入预览
- 使用关联原卡正文
- 未授权引用输出固定占位
- 长度截断

当前只有 `src/shared/__tests__/chat-presentation-grouping.test.ts` 引用，生产会话列表没有调用。它测试的是一条真实安全规则，但这条规则目前没有上线到用户界面。

处理选项：

- 如果近期要接通会话/群列表摘要预览：保留，并把 `messagePreviewText` 接到实际列表；
- 如果近期不接：删除文件及对应 3 条测试，避免误以为界面已有该保护。

## 4. B 类：活动文件内的机械死代码

`noUnusedLocals/noUnusedParameters` 发现 **82 行生产诊断（约 78 条去重）**，分为以下类别。

### 4.1 Runtime/设置页残留，优先级最高

`src/renderer/src/components/AuditDrawerModal.tsx` 删除旧 Runtime CLI 卡片后遗留 12 条：

- 未使用导入：`AlertCircle`、`CheckCircle2`、`Play`、`Terminal`
- 整组未使用导入：`runtimeRealRunBadge`、`runtimeSourceBadge`
- 未使用常量：`RUNTIME_CATEGORY_LABEL`、`AUTH_STATUS_BADGE`
- 未使用解构：`testingRuntimeId`、`runtimeTestResults`、`testRuntime`
- 未使用变量/函数：`availableExternalCliCount`、`handleRedetectRuntimes`

`RUNTIME_FALLBACK_LABEL` 仍用于角色绑定选择，不能删除。

### 4.2 UI/活动组件残留

| 文件 | 可清理内容 |
|---|---|
| `src/renderer/src/components/chat/ChatStream.tsx` | `MANAGER_MODE_DETAIL`、`MANAGER_MODE_LABEL`、`selectedProjectName` |
| `src/renderer/src/components/chat/MessageRow.tsx` | `hasUserBubble` 及仅为它引入的 `getBlockPresentation` |
| `src/renderer/src/components/shell/WorkspaceTopBar.tsx` | `INSPECTOR_QUICK_TABS`、`handleInspectorTabClick` 及关联旧右侧快捷页签代码 |
| `src/renderer/src/components/task-card/TaskDiscussionPanel.tsx` | 未使用的 `ConversationErrorBoundary` 导入 |
| `src/renderer/src/components/task-card/PublishPanel.tsx` | `ASSIGNEE_PRESETS`；未使用的 `onFeedback` 参数需连同调用方一起判断 |
| `src/renderer/src/components/member/MemberWorkSection.tsx` | 未使用的 `projectId` 参数 |
| `src/renderer/src/components/member/member-profile-helpers.ts` | `MEMBER_PROFILE_LIMITS` |
| `src/renderer/src/components/right-panel/RightPanel.tsx` | 未使用的 `Bot` 图标 |
| `src/renderer/src/components/SettingsModal.tsx` | 未使用的 `ShieldCheck` |
| `src/renderer/src/components/work-orders/WorkOrderActionsPanel.tsx` | 两个未使用类型导入 |
| `src/renderer/src/store/useAdeStore.ts` | 未使用的 `s` 回调参数 |
| `src/renderer/src/components/board/useCollaborationSummaries.ts` | 未使用的回调参数 `summary`，可改名 `_summary` 或移除 |

### 4.3 Utility/Shared 残留

| 文件 | 可清理内容 |
|---|---|
| `src/utility/runtime/cli-detector.ts` | `candidatePathsFor` 无任何调用 |
| `src/utility/db/team-member-lifecycle.ts` | 未使用的 `RuntimeProviderId`、`readMemberLifecycleRow`、`readMemberProfileTableRow` 导入 |
| `src/utility/db/team-work-context.ts` | 未使用的 `isRestrictedTask`、`latestRunIdForTask` |
| `src/utility/db/team-deliveries.ts` | 未使用的 `currentMaxChangeSeq` |
| `src/utility/executor/task-executor.ts` | 未使用的 `hasPriorProgress` |
| `src/utility/chat/conversation-message-reader.ts` | 未使用的 `getWorkOrderTaskLink` 导入 |
| `src/utility/chat/chat-message-projector.ts` | 未使用的 `context` 参数 |
| `src/utility/bot/tool-handlers.ts` | 4 个未使用的 Workflow Outcome 类型导入 |
| `src/utility/bot/management-context.ts` | 未使用的 `KeyResult`、`fmtNumber` |
| `src/utility/bot/actions.ts` | 未使用的 `action` 参数 |
| `src/utility/bot/runtime.ts` | 未使用的 `events` 参数 |
| `src/utility/coordinator/plan-validation.ts` | 未使用的 `AccountTrack` 类型导入 |
| `src/utility/coordinator/planner.ts` | 未使用的 `CHANNEL_ROLES` |
| `src/utility/db/analytics.ts` | 未使用的 `Approval`、`Task` 类型导入 |
| `src/utility/db/task-lifecycle.ts` | 未使用的 `isPathReadable` 导入 |
| `src/utility/db/task-quality.ts` | 未使用的 `projectTasks` |
| `src/utility/db/work-order-blockers.ts` | 未使用的 `BLOCKER_STATES` |
| `src/utility/db/work-order-coverage.ts` | 未使用的 `WorkOrderCoverageInput` 类型导入 |
| `src/utility/db/work-order-recheck.ts` | 未使用的 `getWorkOrderBlocker`、`newId` |
| `src/utility/members/member-profile-repository.ts` | 未使用的 `RuntimeProviderId`、`getMemberPromptIdentity` |
| `src/utility/okr/kr-templates.ts` | 未使用的 `KrMetricSpec` 类型导入 |
| `src/utility/okr/service.ts` | 未使用的 `AdeStore` 类型导入 |
| `src/utility/scheduler/gate.ts` | 未使用的 `nowMs` 参数 |
| `src/utility/workflow/run.ts` | 未使用的 `ExecutorCatalog`、`confirmPlan` |
| `src/shared/execution.ts` | 未使用的两个 Runtime Adapter 类型导入 |
| `src/shared/team-context-contracts.ts` | 未使用的 `TeamSourceRef` 导入 |
| `src/shared/workspace-task-authorization.ts` | 未使用的 `BROWSER_CAPABILITIES` 导入 |
| `src/preload/index.ts` | 4 个未使用契约类型导入 |
| `src/main/index.ts` | 未使用的 `parseAndValidateProxy` 导入 |
| `src/main/browser/browser-harness.ts` | 未使用的 `errorCode`、`errorDescription` 参数 |

说明：部分参数属于回调接口的固定签名，不应删除接口参数；可以改成 `_` 前缀，或只删除真正无用的导入/局部声明。清理标准是**行为不变、类型不变、IPC 契约不变**。

## 5. C 类：旧 Runtime 实测入口已被新 Setup 链路替代

当前新链路：

```text
RuntimeSetupPanel
→ window.ade.runtimes.runRealProbe
→ RUNTIMES_SETUP_REAL_PROBE
→ RuntimeSetupService.runRealProbe
→ testRuntimeConnectivity
```

旧链路仍然存在：

| 旧入口 | 位置 |
|---|---|
| `useAdeStore.testingRuntimeId` | `src/renderer/src/store/useAdeStore.ts` |
| `useAdeStore.runtimeTestResults` | 同上 |
| `useAdeStore.testRuntime` | 同上 |
| `RUNTIMES_TEST` | `src/shared/ipc.ts` |
| preload `runtimes.test` | `src/preload/index.ts` |
| main 白名单处理 | `src/main/index.ts` |
| utility switch case | `src/utility/index.ts` |
| 旧通道集成断言 | `src/utility/__tests__/runtime-executor-integration.test.ts` |

Renderer 中唯一还出现 `testRuntime` 的地方是 `AuditDrawerModal` 的未使用解构；实际界面已经切换为新的 Setup 面板。

清理方式：

- 删除 `RUNTIMES_TEST` 路由、preload 方法、main 白名单、utility case。
- 删除 `useAdeStore.testRuntime`、`testingRuntimeId`、`runtimeTestResults`。
- 保留 `testRuntimeConnectivity` 与 `RuntimeTestResult`，因为新的 `RuntimeSetupService.runRealProbe` 仍调用它们。
- 更新旧测试，改用 `RUNTIMES_SETUP_REAL_PROBE`，或直接测试底层函数。

这是当前最明确的一条“旧实现已经完全被新实现替代”的功能链路。

## 6. D 类：仍有价值但成为孤岛的功能

以下不是“旧 UI 残留”，而是功能实现和测试存在、却没有生产入口或 UI 消费方的代码。

### 6.1 ADE-14 生命周期 Hooks

| 项目 | 内容 |
|---|---|
| 源码 | `src/utility/scheduler/lifecycle-hooks.ts`、`src/utility/db/lifecycle-hooks.ts` |
| 已实现 | 来源校验、HMAC 签名、canonical JSON、一次性 replay 账本、结构校验、写入 `scheduler_checks` 候选 |
| 当前消费者 | 仅 `r4-m4-scheduler-hooks.test.ts`、`db-migration-v36.test.ts` |
| 生产入口 | 无 IPC、无 UI、无外部 Webhook、无真实连接器 |
| 规格现状 | `docs/TK_MONEY_V1.4_R4_M4_SCHEDULER_HOOKS_IMPLEMENTATION.md` 明确声明“未接 UI / IPC”“未接真实外部连接器” |

判断：这是一个完整的后端纵向切片，因为缺少入站连接层而成为孤岛。不能把它当作无意义死代码直接删除，因为对应 R4 规格与 v36 数据表已经存在。

建议：

- 保留为已实现待接线的 R4 能力，并在路线图中明确状态；
- 如果确认 V1.5 不开放 Hook 接入，再单独评审是否删除业务文件和测试；
- 无论如何保留 v36 迁移和已有表结构，不执行破坏性 DROP。

### 6.2 工单关键路径

| 项目 | 内容 |
|---|---|
| 源码 | `src/utility/work-order-critical-path.ts` |
| 已实现 | 每个条件的最长贡献链、共享上游任务、多可行上游条件、成本完整性标记 |
| 当前消费者 | 仅 `r4-m5-workorder-blockers.test.ts` |
| 规格现状 | R4 M5 实施记录明确写明“未接入任何调度 / 优先级计算，只提供纯函数与测试” |

判断：`analyzeWorkOrderCriticalPath` 结果没有进入工单详情、Manager 调度或优先级计算，属于明确的“有效但未接线”功能。

建议：接入工单详情/调度入口后再作为产品能力对外描述；若确认不再使用，可连带删除共享契约和测试，但不得删除数据库迁移。

### 6.3 工单级用量与费用聚合

| 项目 | 内容 |
|---|---|
| 源码 | `src/utility/db/work-order-usage.ts` |
| 已实现 | 按工单任务汇总 WorkerScope 调用量、工具量、壁钟、预占、实际成本、未知费用覆盖率 |
| 当前消费者 | 仅 `rel-07-usage-budget.test.ts` |
| 生产入口 | 无 Store 方法、无 IPC、无 UI 字段 |

判断：聚合模型有价值且保留了“未知不按零”的账务口径，但当前用户无法从工单详情看到这份聚合，也没有调度/预算逻辑消费它。它是费用透明度方面的孤岛。

建议：优先考虑接入工单详情或费用面板；如果产品决定不做，再删除聚合模块及专门测试。

### 6.4 Story Graph 校验器

| 项目 | 内容 |
|---|---|
| 源码 | `src/utility/acceptance/story-graph.ts` |
| 已实现 | `story.graph.v1` schema、入口/分支/结局/未声明变量校验、终止路径检查 |
| 当前消费者 | `v15-03-story-graph.test.ts`、`v15-03-workflow-kit-fixtures.test.ts`、测试 fixture |
| 生产现状 | `src/utility/kits` 目前只有 `research-report.json`；Workflow Kit 目录中没有 story Kit，也没有 `story.validate` 工具入口 |

判断：这是 Workflow Kit V0.1 规划中的专用校验器，但生产 Kit 与工具注册未消费它。

建议：若 Workflow Kit 互动叙事类型继续保留则接入 Kit/工具；若产品取消该类型，则删除校验器及两处测试依赖。

### 6.5 安全消息预览

| 项目 | 内容 |
|---|---|
| 源码 | `src/shared/chat/preview.ts` |
| 已实现 | 跳过 thought、原卡正文替换、未授权引用固定占位、最大长度截断 |
| 当前消费者 | 仅 `chat-presentation-grouping.test.ts` |
| 生产现状 | 会话列表、群列表、任务列表都没有调用 `messagePreviewText` |

判断：安全摘要规则已被实现和测试，但实际界面没有消费它。若产品认为列表预览需要这些保护，应接入真实列表；否则它是测试支撑的孤岛，不等于现有 UI 已有保护。

### 6.6 评论重新公开为项目群消息

| 项目 | 内容 |
|---|---|
| 后端 | `publishTeamMessageReference` / `unpublishTeamMessageReference` |
| IPC | `TEAM_PUBLISH_REFERENCE` 在 `shared/ipc.ts`、`preload/index.ts`、`main/index.ts`、`utility/index.ts` 全链路存在 |
| 测试 | `v15-05d-d5-d-team-handoff.test.ts`、`v15-05d-d5-e04-deliveries.test.ts` 等 |
| Renderer 调用 | 无 |

判断：D5-D 的“受限范围内的已有评论重新公开”功能已经做到服务端和 IPC 层，但界面没有“公开到项目群”操作入口，用户无法触发。

建议：补任务评论操作入口，而不是删除后端；如果 V1.5 不开放公开操作，需要明确在规格/UI 中标注暂不可用。

### 6.7 管家待处理消息

| 项目 | 内容 |
|---|---|
| 后端 | `listTeamManagerPendingMessages`、`manager_pending_reason` |
| IPC | `TEAM_MEMBER_PENDING` / preload `team.managerPending` |
| 现状 | Renderer 无调用；该函数只被投递单测引用 |

成员自动往返达到上限后会标记为管家待处理，但 UI 没有查看/处理这个队列的入口。该状态和接口有价值，建议接入项目群/看板待处理区，或保留为下一阶段明确未开放能力。

### 6.8 投递查看、恢复与人工对账接口

| IPC | 当前调用情况 |
|---|---|
| `TEAM_DELIVERIES` | preload 暴露，Renderer 无调用 |
| `TEAM_DELIVERIES_PUMP` | preload 暴露，Renderer 无调用 |
| `TEAM_DELIVERIES_RECOVER` | preload 暴露，Renderer 无调用 |
| `TEAM_DELIVERY_RECONCILE` | preload 暴露，Renderer 无调用 |

底层自动投递引擎可能已在 Utility 内运行，但异常、`uncertain`、人工对账没有 UI 入口。这是“底层已接、运营控制面未接”的半孤岛。D5-E 若继续开放 Agent 群聊，需要补齐对应管理界面，不能误判为纯死代码。

### 6.9 孤岛处理优先级

| 优先级 | 项目 | 建议 |
|---|---|---|
| 高 | `TEAM_PUBLISH_REFERENCE` | 功能完整但用户无法操作，优先补 UI |
| 高 | 工单用量聚合 | 高价值费用透明度能力，应接入详情 |
| 高 | `managerPending` | 异常消息处理链路需要界面 |
| 中 | 生命周期 Hooks | 先确认 R4 外部接入是否继续 |
| 中 | 关键路径 | 先确认是否进入排期/优先级 |
| 中 | Story Graph | 确认 Workflow Kit 是否保留互动叙事 |
| 中 | `messagePreviewText` | 确认列表预览是否使用该安全规则 |
| 中 | 投递管理 IPC | 随 D5-E Agent 群聊 UI 一起接入 |

## 7. E 类：必须保留的兼容与历史代码

以下内容看起来“旧”，但支撑旧数据库、旧任务或明确的产品兼容承诺，不能按死代码删除。

### 7.1 数据库迁移

- `src/utility/db/schema.ts` 的 v1～v53 迁移、备份、旧数据回填。
- 与 v36 生命周期 Hook、工单、团队消息、成员目录、引用相关的历史表。
- 回滚/升级测试及 schema 版本测试。

原则：**历史迁移不可改写；即使删除某个业务模块，也保留表与迁移，或按明确的数据保留策略走新迁移。**

### 7.2 历史数据读取兼容

- `legacyBusinessProfile()`、`readBusinessProfile` 的 `legacy: true` 分支。
- `legacy_unknown` 指标来源。
- 旧项目零预算迁移为“待确认计费方式”的逻辑。
- `dependsOnKey` 到 `dependsOnKeys` 的历史读兼容。
- `TaskExecution` 的 `legacy` / `legacy_unsupported` 历史执行分支。
- `execution-authorization` 的 `legacy_tool` 角色策略兼容分支。
- `runtime-adapter-capability` 的无观测指纹旧查询。
- 旧成本、预占、成员资料的升级兼容读取。

### 7.3 明确保留的旧产品入口

- 旧 `chat` 工作面、`ChatStream`、`BOT_SEND`。
- `TEAM_SEND` 非幂等入口及旧任务讨论调用。
- 当前项目群规格明确要求“旧入口可用”；在这些入口正式下线前不能因为“看起来旧”而删除。

### 7.4 其他不是死代码的文件

- `src/preload/index.d.ts`：`Window.ade` 全局声明，不参与运行时导入但必须保留。
- `ActivityHistory.tsx`：仍在任务详情“详情”折叠区渲染，和 D5-D 时间线作用不同，不能仅因名称相似删除。
- `shared/scheduler-contracts.ts` 和 `utility/scheduler/service.ts`：服务仍在生产使用，只有 lifecycle hook 子路径未接入口。

## 8. 清理实施计划

### Phase 0 · 固定基线

1. 处理未提交的 `docs/TK_MONEY_V1.5_D5E_EVIDENCE.md`。
2. 清理 `node_modules`、`resources` 测试软链接，避免误提交。
3. 记录基线：`pnpm run typecheck`、`pnpm test`、`pnpm run build`。
4. 如果做清理提交，从当前 feature 分支创建独立清理分支，或至少拆成独立 commit。

### Phase 1 · 删除明确被替代的文件

删除：

```text
src/renderer/src/components/NeedsYouPanel.tsx
src/renderer/src/lib/useNeedsYouItems.ts
src/renderer/src/components/board/ProjectManagerSettings.tsx
src/renderer/src/components/chat/ChatMessage.tsx
src/renderer/src/components/agent-session/replay.ts
src/renderer/src/components/agent-session/replay.test.ts
```

同时删除 `ChatMessageParts.tsx` 中未使用的 `BotAvatar`。

验证：

```bash
pnpm run typecheck
pnpm test src/renderer/src/components/chat/chat-components.test.ts
pnpm test src/renderer/src/components/board/ProjectTeamChatPanel.test.ts
pnpm test src/utility/__tests__/r4-aa08-collaboration.test.ts
pnpm run build
```

确认全仓库搜索不到被删文件的导入。

### Phase 2 · 清理活动文件死符号

按区域拆成小提交：

1. **Runtime 设置页清理**：`AuditDrawerModal.tsx`。
2. **Renderer 清理**：`ChatStream`、`MessageRow`、`WorkspaceTopBar`、`TaskDiscussionPanel`、`PublishPanel`、`MemberWorkSection`、`member-profile-helpers`、`RightPanel`、`SettingsModal`、`WorkOrderActionsPanel`、`useCollaborationSummaries`、`useAdeStore`。
3. **Utility/Shared 清理**：Runtime、Chat、Bot、DB、Scheduler、Workflow、Preload、Main 中未使用导入/辅助函数。

不要把旧测试中的未使用变量一起大规模修改；那些不影响生产维护，可以作为单独的测试卫生提交。

验证：

```bash
pnpm run typecheck
pnpm run build
pnpm test
```

用 `noUnusedLocals` 复查生产诊断数量，确认只保留确实属于接口签名的参数。

### Phase 3 · 退役旧 Runtime 测试 IPC

删除：

- `useAdeStore.testingRuntimeId`
- `useAdeStore.runtimeTestResults`
- `useAdeStore.testRuntime`
- `RUNTIMES_TEST`
- preload `runtimes.test`
- main 白名单中的 `RUNTIMES_TEST`
- utility 的 `RUNTIMES_TEST` case
- 旧 `runtime-executor-integration.test.ts` 对应通道断言

保留：

- `testRuntimeConnectivity`
- `RuntimeTestResult`
- 新 `RUNTIMES_SETUP_REAL_PROBE`

验证：

```bash
pnpm test src/utility/__tests__/runtime-executor-integration.test.ts
pnpm test src/utility/__tests__/runtime-cli-lifecycle.test.ts
pnpm run typecheck
pnpm run build
```

### Phase 4 · 产品决定后再处理孤岛

逐个给结论，不要一次性批量删除：

| 功能 | 选项 A：接线 | 选项 B：明确保留待后续 | 选项 C：退役 |
|---|---|---|---|
| 生命周期 Hooks | 加外部入站 API/连接器和监控 | 在路线图标待接 | 删业务代码和测试，保留 v36 迁移表 |
| 关键路径 | 接入工单详情/优先级 | 保持纯函数测试能力 | 删实现与共享类型 |
| 工单用量聚合 | 接入工单费用区/IPC | 保持领域聚合 | 删实现与测试 |
| Story Graph | 接入 Workflow Kit | 作为未来 Kit 能力保留 | 删校验器与测试 fixture 依赖 |
| 消息预览 | 接入会话/群列表 | 保留安全工具 | 删除及 3 条测试 |
| 评论重新公开 | 任务评论增加“公开到项目群” | API 保持但标记未开放 | 删除 IPC/后端公开操作（需确认 D5-D 验收） |
| 管家待处理 | 项目群/看板增加待处理入口 | 留到 D5-E 运营 UI | 删除查询 IPC 与状态展示设计 |
| 投递对账 | 增加投递状态/对账面板 | 留到 D5-E | 只保留自动内部投递，删除管理 IPC |

默认建议：

- **不要在本轮清理中删除仍被 R4/V1.5 规格要求的孤岛实现。**
- 先清理旧重复实现和机械死代码，让主线干净。
- 孤岛功能单独开产品决策任务，接线或退役都要形成提交和验收证据。

## 9. 合并门禁

清理完成并准备合并 `dev` / `main` 前，至少满足：

1. `git status` 干净；不包含测试软链接、临时日志、未说明的 evidence 修改。
2. `pnpm run typecheck` 通过。
3. `pnpm run build` 通过。
4. 全量 `pnpm test` 通过。
5. 旧 Runtime `RUNTIMES_TEST` 无任何引用，新的 Runtime Setup 测试通过。
6. 删除文件在 `src`、`scripts`、测试、文档当前实现说明中无悬空引用。
7. 数据库迁移测试全部通过，旧库升级路径未改变。
8. 旧 `chat` 入口、旧 `TEAM_SEND`/`BOT_SEND` 入口仍在且符合 D5-E 兼容要求。
9. 不要为了清理删除 `schema.ts` 中历史迁移或改写旧数据兼容分支。
10. 孤岛能力若要保留，在路线图或实现文档中明确标注“未接生产入口”，避免误认为用户可用。

## 10. 附录：完整 12 个入口不可达文件

| 文件 | 分类 | 建议 |
|---|---|---|
| `src/preload/index.d.ts` | 声明文件 | 保留 |
| `src/renderer/src/components/NeedsYouPanel.tsx` | 被 `NeedsYouDrawer` 替代 | 删除 |
| `src/renderer/src/lib/useNeedsYouItems.ts` | 只被旧 Panel 引用 | 删除 |
| `src/renderer/src/components/agent-session/replay.ts` | 被 `live-stream-state` 替代 | 删除 |
| `src/renderer/src/components/board/ProjectManagerSettings.tsx` | 被新设置面板替代 | 删除 |
| `src/renderer/src/components/chat/ChatMessage.tsx` | 仅为旧导出壳 | 删除 |
| `src/shared/chat/preview.ts` | 有效但无生产消费者 | 接线或删除，需确认 |
| `src/utility/acceptance/story-graph.ts` | Workflow Kit 休眠校验器 | 保留待决定或整体退役 |
| `src/utility/db/lifecycle-hooks.ts` | 生命周期 Hook 持久化孤岛 | 保留待决定 |
| `src/utility/scheduler/lifecycle-hooks.ts` | 生命周期 Hook 入站孤岛 | 保留待决定 |
| `src/utility/db/work-order-usage.ts` | 工单费用聚合孤岛 | 优先接线，否则退役 |
| `src/utility/work-order-critical-path.ts` | 关键路径纯函数孤岛 | 接线或退役 |

## 11. 最终建议

### 现在应该做

- 删除 5 个被替代的 UI/Helper 源码文件和 `replay.test.ts`。
- 删除 `AuditDrawerModal`、`WorkspaceTopBar` 等文件中的旧重构残留。
- 删除旧 `RUNTIMES_TEST` 路由与 `useAdeStore.testRuntime`。
- 保持数据库迁移和兼容读取不变。
- 把工作树中的 evidence 修改和测试软链接处理干净。

### 不要直接做

- 不要把生命周期 Hooks、关键路径、工单用量聚合、Story Graph 当作普通死代码删除；它们对应已实现的规格功能，只有产品明确退役后才删。
- 不要删除 `shared/chat/preview.ts` 后忘记同步 3 条安全预览测试。
- 不要删除 `TEAM_PUBLISH_REFERENCE` 或投递管理 IPC，除非确认 D5-D/D5-E 后续不提供对应 UI。
- 不要把旧 `chat`/`TEAM_SEND`/`BOT_SEND` 入口清理掉，当前 D5-E 规格仍承诺旧入口可用。

一句话总结：

> **先删除已被新实现替代且零生产引用的旧代码；把有效但未接线的能力保留并标注孤岛状态；把数据库迁移与历史兼容视为底线，不参与机械清理。**
