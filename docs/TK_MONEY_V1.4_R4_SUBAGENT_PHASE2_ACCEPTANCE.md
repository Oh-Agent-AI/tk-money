# TK-Money V1.4 R4｜M3/M4 子代理工作包与集成验收

**集成基线：** `4b080d8`（M2 SK-01–SK-04 已推送）　｜　**日期：** 2026-12-17
**范围：** SK-05、HC-16、HC-08、AA-05；不含整个 R4 的实机签收。

本轮由 lead 拆出四份互相隔离的 worktree 与子代理工作包；子代理只在各自分支提交，不 push。lead 做了差异审阅、冲突合并、迁移编号统一、全量集成测试和逐阶段 push。

## 01　工作包与提交

| 工作包 | 子代理 | 子代理分支（基线 `4b080d8`） | 子代理提交 | main 集成提交 |
|---|---|---|---|---|
| SK-05 Manager 技能失败隔离 | `sk05-manager-skills` | `r4/m3-skills` | `1f4399c` | `32a151b` |
| HC-16 实际适配器观测指纹接入 | `hc16-runtime-fingerprint` | `r4/m3-runtime-capability` | `0a34ac6` | `126bd0d` |
| HC-08 浏览器来源 CEO 审批 UI/IPC | `hc08-browser-approval` | `r4/m3-browser-approval` | `6c0c08a` | `3b5adde` |
| AA-05 持久化长程检查点 | `aa05-longrun-checkpoint` | `r4/m4-longrun` | `3a6c691` | `8a2c9ca`（lead 合并并重编号） |

推送顺序即上表 main 集成提交顺序，前一阶段的类型检查、相关测试、全量测试和构建通过后才推送下一阶段。

## 02　lead 共性契约与冲突集成

- **迁移冲突**：HC-16 与 AA-05 子分支都使用 `v30`。lead 保留 HC-16 的 `runtime_adapter_observations_v30` 为 v30，把 AA-05 重编号为 `long_run_checkpoints_v31`，`SCHEMA_VERSION` 提为 31；同步备份名 `before-run-checkpoints-v31.sqlite`、迁移清单数组（1..31）与 SCHEMA_VERSION 断言，并让 v29 模拟库同时清理 v30/v31 两张新表。
- **不改旧表**：两笔迁移均为 additive；v30 新增 runtime_adapter_observations，v31 新增 run_checkpoints 及索引。
- **HC-16 共享契约**：`RuntimeAdapterObservation`／`RuntimeAdapterObservationInput`、`hostObservations?`、状态 `observation_missing`、宿主只读 API + 写入 API。`hostObservations` 显式传入（含空列表）时要求唯一 verified 观测与已验证能力记录的 runtime/adapterVersion/os/configDigest 精确匹配；缺观测、失败、冲突、升级、摘要或 OS 变化均 fail-closed。旧的无 `hostObservations` 纯函数调用保持旧行为，生产调用点均显式传入。
- **HC-08 共享契约**：新增 `BrowserSourceCandidateInput` 等输入/结果类型、6 个 IPC 通道与 preload `browserSources` API；BrowserSourceAuthorization 加 revision/source/requestReason/revocationReason；`decidedBy: 'ceo'` 由宿主 handler 强制写入，pending 永不进入 authorized origins。lead 审阅后接受：自由文本 URL 自动授权的旧路径已移除，历史 `ceo_prompt` 记录仍可显示。
- **SK-05 契约**：`ManagementSkillBundle` 新增 diagnostics/unavailableIds，健康条目与 trace 仍可用；重复 id 全部隔离，不任选。未改 DB 或 Worker skill loader。
- **AA-05 契约**：新增 `run_checkpoints`、`evaluateRunCheckpointResume`、`saveRunCheckpoint`、租约版本围栏、跨回合用量合并；接在 Manager 事件回合的 longRun 分发路径。Worker 路径未接，真实 72 小时演练未做。

## 03　集成验收

- `pnpm run typecheck`：通过（node + web）。
- 合并全部四个工作包后的最终全量：**110 个测试文件通过，1066 项通过，1 项跳过，0 失败**（`pnpm test -- --reporter=dot`）。
- 各阶段相关用例：SK-05 23 项；HC-16 17 项；HC-08 6 文件 46 项；AA-05 与迁移回归 7 文件 29 项；其余重叠回归随每阶段全量覆盖。
- `pnpm run build`：主进程、preload、renderer 均通过（esbuild 清理仍使用工作区 TEMP；首次系统 TEMP 曾报 Access denied，重试成功后不再出现）。
- 新增确定性用例：SK-05、HC-16 wiring + v30 migration、HC-08 approval + renderer helper、AA-05 checkpoint + v31 migration 及子代理补充的迁移 tests。

## 04　未验证边界（不得标为通过）

- **HC-16**：没有实现真实 Runtime 自动探测，真实 Codex/DSH 隔离、升级和配置变化实验未执行；空库会以 `observation_missing` 关闭 workspace，必须先由宿主在真实核验后写入观测。`configDigest` 目前是宿主提供的摘要，不是代码自动计算；无 TTL 自动失效。
- **HC-08**：Electron 实机点击/截图未做；UI 只由纯 helper、typecheck 与构建覆盖。子代理另一轮全量曾因并发受限未完成，本轮 lead 重跑全量通过。
- **AA-05**：只接 Manager 事件回合，Worker 路径未接；未做真实 72 小时演练、真实供应商扣费回执或真实进程 kill 中断；默认总授权 3× 单回合是暂定值，无 UI 可调。
- **SK-05**：仅确定性测试，未做真实 Manager 模型 prompt 效果验证；SK-06 采纳证据未做。

## 05　回退

每个功能包都是独立 commit，可按阶段 revert；v31 与 v30 均为 additive。回退 AA-05 时不要 DROP 已写入的 run_checkpoints 否则会丢证据。回退 HC-16 会把 workspace 门禁退回到静态已验证记录行为；回退 HC-08 会重新允许旧原文 URL 授权路径，不应作为生产回退首选。
