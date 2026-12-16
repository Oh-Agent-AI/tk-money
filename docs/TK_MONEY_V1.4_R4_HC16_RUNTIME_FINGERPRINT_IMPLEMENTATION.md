# TK-Money V1.4 R4 · HC-16 Runtime 适配器版本与配置指纹接线

**基线** `4b080d8`　｜　**工作分支** `r4/m3-runtime-capability`　｜　**工作包** HC-16
**迁移** v30 `runtime_adapter_observations_v30`（多个 worktree 可能复用同一编号，合并时由 lead 重编号）
**依据** [R4 主规格](TK_MONEY_V1.4_R4_AGENT_OPERATIONS_SPEC.md) §13、[R4 MAIN_REVIEW](TK_MONEY_V1.4_R4_MAIN_REVIEW.md) HC-09/HC-16 行、[HC_R2 执行报告](TK_MONEY_HC_R2_EXECUTION_REPORT.md) HC-16。

## 结论

本轮在既有结构化 Runtime 能力记录（`RuntimeAdapterCapabilityRecord` / `resolveRuntimeAdapterCapability`）之上，新增了
**宿主侧 Runtime 适配器观测指纹**并把它接入了真实的规划校验与执行前能力判定。只有在宿主观测记录唯一、结果为
`verified`，且 runtime / adapterVersion / os / configDigest 与已验证能力记录**精确匹配**时，受控工作区才放行；
版本升级、OS 不同、配置摘要变化、冲突、失败、未验证或缺少观测时一律回退到关闭状态并给出原因。

**没有**新增真实 Runtime 探测与真实 Runtime 实验：宿主记录 API 已就绪且决策链已读它，但观测只能由宿主代码写入；
空库（没有观测）会被 `observation_missing` 拒绝，这是本轮的 fail-closed 缺口。

## 宿主观测记录与可信边界

`src/shared/runtime-adapter-capability.ts` 新增：

- `RuntimeAdapterObservation`：`runtime`、`adapterVersion`、`os`、`configDigest`、`verifiedAt`、`result`
  （`verified`/`failed`/`unverified`）、`reason?`、`source`（另带 `id?` / `recordedAt?` 存储元数据）。
- `RuntimeAdapterObservationInput`：宿主写入时的输入（`id`/`recordedAt` 由存储生成）。
- `RuntimeAdapterCapabilityOptions.hostObservations?: readonly RuntimeAdapterObservation[]`。
- 新状态 `observation_missing`；`isHostRuntimeObservationSource` 校验 `source` 必须是 `host:...` 形式。

`src/utility/db/runtime-adapter-observations.ts`（仅主进程宿主可调用的 API，不是工具、未注册任何 IPC/tool schema，
也不读取模型输出、网页、任务契约或用户输入）：

- `recordRuntimeAdapterObservation(store, input)`：追加一条观测并返回读回记录。写入时校验非空字段、ISO 时间、
  `result` 枚举、`source` 的 `host:` 前缀，以及 failed/unverified 必填 `reason`。
- `replaceRuntimeAdapterObservations(store, runtime, inputs)`：宿主重新核验升级后的适配器时，在一个事务内退休该
  Runtime 的旧观测并安装新指纹。
- `listRuntimeAdapterObservations(store, runtime?)` / `hostRuntimeAdapterCapabilityOptions(store, runtimeId)`：
  供决策链读取（空数组也会显式传给严格判定，而不是省略选项）。

持久化使用迁移 v30 新增的纯增量表 `runtime_adapter_observations`
（`id`, `runtime`, `adapter_version`, `os`, `config_digest`, `verified_at`, `result` CHECK, `reason`, `source`, `recorded_at`）
及索引 `idx_runtime_adapter_observations_runtime`；`SCHEMA_VERSION` 升到 30，并在 `openDatabase` 的升级前备份清单
登记了 `.before-runtime-adapter-observations-v30.sqlite`。未修改任何既有表。

## 判定规则（`hostObservations` 被显式传入时）

1. 该 Runtime 没有观测 → `observation_missing`，`supportsWorkspace=false`、`nativeToolIsolation='unverified'`。
2. 观测记录字段无效（例如 `source` 不是 `host:`）→ 按 `unverified` 拒绝。
3. 同 Runtime 多条观测的指纹（adapterVersion/os/configDigest）不同，或同一指纹出现 verified 与 failed/unverified →
   `conflict` 拒绝。完全相同的重复 verified 观测不算冲突。
4. 唯一观测为 `failed`/`unverified` → 对应状态拒绝，并带失败原因。
5. 唯一 verified 观测再交给既有已验证能力记录做精确匹配：adapterVersion 不同 → `version_mismatch`；OS 不同 →
   `os_mismatch`；configDigest 不同 → `config_mismatch`；匹配后才回到 `verified`（并保留 `nativeToolIsolation`
   必须为 `allowlist` 的既有门）。
6. 同时传了调用方的 `observed` 且与宿主观测不一致 → `conflict`。
7. **不传** `hostObservations` 的旧调用（既有单参数 API / 既有单元测试）保持原有行为不变；无观测旧调用不会被扩权，
   也不会因本轮接线而改变。已接线的生产调用点全部显式传入宿主观测，因此缺观测即拒绝。

## 已接线（实际决策链）

| 位置 | 接线 |
|---|---|
| `src/utility/coordinator/planner.ts` | 规划提示中当前 Runtime 的 `workspaceRuntimeCapability(...)` 使用宿主观测（`hostRuntimeAdapterCapabilityOptions`）；`runtimeConstraints` 文案要求宿主观测指纹。 |
| `src/utility/coordinator/plan-validation.ts` | `validatePlanItem` 的 `executionRuntimeGapReason(..., hostRuntimeAdapterCapabilityOptions(store, runtimeId))`（提案/预览/补丁/确认同源）； |
| `src/utility/executor/task-executor.ts` | 执行前实际门禁 `executionRuntimeGapReason(...)` 使用宿主观测；未通过进入 `needs_you`。 |
| `src/utility/executor/workspace-agent.ts` | `workspaceRuntimeGapReason(request.runtimeId, options)` 与 `resolveWorkspaceTools({... hostObservations})` 都传入宿主观测。 |
| `src/utility/executor/workspace-tools.ts` | `resolveWorkspaceTools` 新增 `hostObservations?`；显式传入（含空数组）时受观测约束，省略时保留旧调用兼容。 |
| `src/utility/review/apply-review.ts` | 验收退回后的自动重跑前复核使用宿主观测。 |
| `src/utility/bot/task-selection.ts` | `automaticRunAllowed`（`pickReadyTask` 的前提）通过宿主观测判定。 |
| `src/utility/bot/workflow.ts` | 无自动执行器时的 Runtime gap 说明/阻塞使用宿主观测。 |

`executionRuntimeGapReason` / `workspaceRuntimeGapReason` / `workspaceRuntimeCapability` 的既有签名与语义保持不变，
只是可传 `hostObservations` 选项。所有接线点都来自宿主 SQLite，不来自模型提案里的任何字段。

## 测试

- 新增 `src/utility/__tests__/hc16-runtime-observation-wiring.test.ts`（7 项）：宿主 API 写入→读回→verifiedAt 归一化→
  关闭重开仍可读；非法 source/字段/失败原因被宿主 API 拒绝；`replaceRuntimeAdapterObservations` 原子替换；
  `validatePlanItem`、`automaticRunAllowed` 在无观测/精确匹配/冲突/版本升级时的结果；`runTaskExecutor` 无观测被拦、
  匹配后真实走完工作区一轮并成功；`resolveWorkspaceTools` 的观测门；规划提示里的 `observation_missing`→`verified`。
- 新增 `src/utility/__tests__/db-migration-v30.test.ts`（2 项）：v29→v30 升级前备份、旧数据保留、新表列/索引/CHECK、
  幂等、写入后重开、删迁移记录重跑不丢观测；迁移失败回滚（表不残留、记录不写入、备份可打开、修复可继续）。
- `src/shared/__tests__/runtime-adapter-capability.test.ts` 新增 4 项纯函数用例（精确匹配、版本/OS/配置失配、
  冲突/failed/unverified/非宿主 source、旧无观测兼容）。
- 既有工作区测试（workspace-agent、hc-r2-longrun、hc-r2-task-authorization、core-03-generic-executor、browser-research、
  r4-skill-governance、hc-08-browser-source-authorization、execution-contract、planner-v02-fixes）通过宿主 API
  写入与已验证记录同指纹的测试夹具后再走原路径；6 处 `SCHEMA_VERSION` 断言与 4 处迁移名清单更新为 v30。

### 本轮验证命令

```powershell
$env:pnpm_config_verify_deps_before_run='false'   # worktree 的 node_modules 是主工作区 junction，pnpm 拒绝自己重装
pnpm run typecheck
node node_modules/vitest/vitest.mjs run <相关测试文件> --reporter=dot
node node_modules/vitest/vitest.mjs run --reporter=dot
```

**本轮结果**：`pnpm run typecheck` 通过；全量 **106 个测试文件、1038 项，1037 passed、1 skipped、0 failed**（跳过的 1 项为既有用例）。
新增 HC-16 用例 13 项（纯函数 4、宿主存储/接线 7、迁移 v30 2），另以上既有工作区测试同步通过。

## 未做真实 Runtime 实验（未验证）与风险

- **没有真实探测来源**：本轮未实现适配器版本/配置摘要的自动探测（`cli-detector` 的 CLI `--version` 不是适配器契约版本，
  不能当作 adapterVersion；也没有隔离验证 harness）：新建或现有数据库默认**没有观测记录**，接线后的规划校验/执行前
  门禁会以 `observation_missing` 拒绝所有 workspace 任务。这是有意的 fail-closed 缺口；必须先由宿主代码在真实核验后
  调用 `recordRuntimeAdapterObservation`（或 `replaceRuntimeAdapterObservations`）。
- 因此**未执行任何真实 Runtime 实验**：没有重新验证 Codex 的版本/OS/配置摘要，没有 DSH 隔离验证，也没有实测升级或
  改配置后的运行结果。默认 `VERIFIED_CODEX_WORKSPACE_ADAPTER` 仍是原静态已验证能力记录，本轮没有把它声称为新的实测。
- 观测是**时点记录**：`verifiedAt` 会保存并校验合法性，但本轮没有 TTL/到期重验，也没有后台探测在 CLI 升级时自动
  使旧观测失效；升级只能由宿主重新核验并 `replaceRuntimeAdapterObservations`（或先追加一条冲突观测使其关闭）。
  在补上真实探测前，宿主调用方必须负责记录的时效。
- `configDigest` 是宿主提供的不透明摘要，本轮没有实现从真实配置计算该摘要的代码；`source` 是受约束的 `host:` 标签，
  只能证明宿主 API 的入口边界，不能替代对宿主进程的信任。
- 真实隔离（Codex 原生工具白名单 / DSH 隔离）与 HC-09 门槛未变；`cli_dsh` 仍因没有已验证能力记录被拒绝。
- 迁移号 v30 可能与并行 worktree 冲突；合并时由 lead 重编号（表名、回归测试中的版本号/迁移名/备份后缀需一起改）。
