# TK-Money V1.5 D5 动态任务图实施证据

> 依据：`docs/TK_MONEY_V1.5_D5_DYNAMIC_TASK_GRAPH_SPEC_V1.0.md`
> 分支：`feature/v1.5-d5-a1`（A1）、`feature/v1.5-d5-a2`（A2）
> 当前 A2 为工作树实现，尚未提交/推送/合并 dev。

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

状态：已编码，离线专项测试通过，待独立复审与合并决策。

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
