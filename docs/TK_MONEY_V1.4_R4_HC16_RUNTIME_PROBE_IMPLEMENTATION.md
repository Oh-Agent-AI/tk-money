# TK-Money V1.4 R4 · HC-16 后续：Runtime 适配器真实探测与宿主观测落库

**基线** `b896a00`　｜　**工作分支** `r4/m3-runtime-probe`　｜　**工作包** HC-16 后续
**迁移** 无新增迁移：复用 v30 的 `runtime_adapter_observations`，`SCHEMA_VERSION` 仍为 31（v31 为 AA-05）
**依据** [R4 主规格](TK_MONEY_V1.4_R4_AGENT_OPERATIONS_SPEC.md) §13、[MAIN_REVIEW](TK_MONEY_V1.4_R4_MAIN_REVIEW.md) HC-09/HC-16、[上一轮 HC-16 实现](TK_MONEY_V1.4_R4_HC16_RUNTIME_FINGERPRINT_IMPLEMENTATION.md)。

## 结论

上一轮 HC-16 把 `hostObservations` 接入了规划/执行判定并 fail-closed，但没有生产代码写入观测；空库会以
`observation_missing` 永久关闭 workspace。本轮补上了**宿主侧、可证明的观测产生路径**：

- 新增 `src/utility/runtime/codex-workspace-adapter-probe.ts`。`verifyAndRecordCodexWorkspaceAdapter(store, options?)`
  在真实 prompt-input 工具白名单探测通过后，把 `runtime/cli_codex` 的 `RuntimeAdapterObservation` 以
  `result=verified` 写入 v30 表；探测失败、暴露未授权工具、探测异常或宿主事实不完整时写入
  `failed`/`unverified` + `reason`，判定链保持关闭。
- 规划器现在**先探测并落库观测，再做 `validatePlanItem`**（上一轮是校验在探测之前，空库会先被
  `observation_missing` 拦下，探测永远跑不到），失败仍走原有的一次修复（可改成 inference）。
- 观测指纹由宿主事实推导：`adapterVersion` 取宿主适配器契约常量，`os` 取 `process.platform`，
  `configDigest` 是实际隔离 argv 的 sha256。**不把 Codex CLI 的 `--version` 当作 adapterVersion**；
  CLI 版本/路径只作为宿主观测的审计证据。
- 新增 10 个确定性用例（注入 probe；一个用假 CLI 脚本驱动真实探测入口），不依赖真实外部 Codex。

本轮仍**没有**执行真实 Codex 隔离实验，也没有真实升级/改配置实测；边界见文末。

## 已有 prompt-input 探测能给什么 host 事实

现有 `probeCodexWorkspaceToolIsolation`（`src/utility/runtime/cli-runner.ts`）用空 `CODEX_HOME`、真实
`debug prompt-input` 和 `CODEX_HOST_TOOL_PROBE_ARGS` 让解析到的 Codex 打印**模型可见工具清单**；
`checkCodexWorkspaceIsolation` 再把非空工具视为失败。它能提供且只提供下列事实：

| 事实 | 来源 | 是否进入指纹 | 说明 |
|---|---|---|---|
| CLI 已解析、可启动且 `debug prompt-input` 退出 0；清单可解析 | `probeCodexWorkspaceToolIsolation` | 探测通过的必要条件 | 未通过 → `failed` + 原因 |
| 模型可见工具为空（`tools.length === 0`） | 同上 | 探测通过的必要条件 | 非空 → `failed`，原因带工具名 |
| 解析到的可执行文件/`resolvedPath` | `ResolvedCommand` | 否（审计证据 `cliPath`） | 由 `resolveCliCommand` + `toSpawnableCommand` 得出 |
| CLI `--version` 第一行（或 package.json 回退） | 新增 `probeCliVersion`（`cli-detector.ts`） | 否（审计证据 `cliVersion`） | **不是 adapterVersion** |
| Runtime id / 宿主适配器契约版本 | `CODEX_WORKSPACE_ADAPTER_RUNTIME` / `CODEX_WORKSPACE_ADAPTER_VERSION` 共享常量 | `runtime` / `adapterVersion` | 与 `VERIFIED_CODEX_WORKSPACE_ADAPTER` 同一常量，不使用 CLI semver |
| 宿主操作系统 | `process.platform`；`os.release()` 仅审计 | `os` | 静态度量记录只验证了 `win32`；其他平台会得到 `os_mismatch` 并保持关闭 |
| 实际隔离配置内容 | `CODEX_HOST_TOOLS_DISABLED_FEATURES`、`CODEX_HOST_TOOL_CONFIG_ARGS`、`CODEX_HOST_TOOL_PROBE_ARGS`、`CODEX_HOST_TOOL_EXEC_ARGS` | `configDigest` | 规范化内容做 sha256；见下 |

**不能从这次探测得到、因此没有被声称的**：实际 exec 时模型是否调用工具、`--sandbox read-only` 的
真实内核隔离效果、真实用户配置是否被忽略、模型/账号鉴权是否可用、Codex CLI 的版本兼容性、以及
`--ignore-user-config --ignore-rules --ephemeral` 在 exec 时的额外效果（这些不在 prompt-input 的
probe argv 里；执行前仍由既有的 per-run `probeCodexWorkspaceToolIsolation` 再探一次）。

### configDigest 改为实际配置内容哈希

上一轮的 `configDigest` 是描述串 `host-tools-only;…;native-features-disabled/v1`，不是从代码算出来的。
本轮 `computeCodexWorkspaceConfigDigest()` 对实际送给 Codex 的隔离参数（25 个禁用 feature、
`web_search/approval_policy/mcp_servers` 三个 config 参数、probe argv、exec argv、`CODEX_HOME` 为
fresh-empty-directory、`debug prompt-input` 模式）的规范化 JSON 做 sha256，得到：

`sha256:e032f3c485208fd10cbcccafed9540997717f36562603a3a1c8525e92b94da01`

`VERIFIED_CODEX_WORKSPACE_ADAPTER.configDigest` 同步改成该值（连同新共享常量），并有测试断言
“实际推导 == 已声明已验证记录”。因此任何端口参数、feature 列表或配置内容变化都会改变摘要 →
`config_mismatch` 关闭，直到宿主重新核验并更新能力记录。**本轮没有削弱或放宽任何匹配条件**。

### 指纹与 CLI 版本的对齐（诚实处理）

`adapterVersion` 是宿主适配器契约版本（`codex-host-tools-allowlist/v1`），**不是** `codex --version` 的
semver；静态已验证能力记录也是这个契约版本。若把 CLI semver 填进 `adapterVersion`，它永远无法与
已验证记录精确匹配（`version_mismatch`）。因此：

- `adapterVersion` 由宿主代码常量推导并与已验证记录同源对齐；不绕过匹配。
- CLI 版本/路径由宿主解析/探测得到，写入审计活动 `runtime.adapter_observation_recorded` 的
  `metadata`（`cliVersion`/`cliPath`/`osRelease`/`configDigest`/`probeTools`），只做审计证据，
  不参与匹配，也不改变指纹。
- 缺少 `adapterVersion`/`os`/`configDigest` 任一（宿主事实不完整）时不升级为 verified：
  写 `unverified` + 原因，受控工作区保持关闭。`cliVersion` 失败（null）不影响判定，因为 CLI 版本
  本来就不在已验证能力记录的四维指纹里。

## 宿主服务与写入来源边界

`src/utility/runtime/codex-workspace-adapter-probe.ts`（仅主进程宿主代码可 import，未注册 IPC/tool/渲染端 API）：

- `CODEX_WORKSPACE_ADAPTER_SOURCE = 'host:codex-workspace-adapter-probe'`：固定 host 来源标识，
  调用方不能传入/覆盖 source（测试里即使 probe 附带另一个 source 也会被忽略）。
- `probeCodexWorkspaceAdapter(options?)`：默认真实探测入口。调 `checkCodexWorkspaceIsolation`，通过后
  再解析 CLI 路径并用新导出的 `probeCliVersion(resolved)` 收集 `--version` 证据。
- `verifyAndRecordCodexWorkspaceAdapter(store, options?)`：宿主验证+落库服务。
  - `probe?: () => Promise<CodexWorkspaceAdapterProbeOutcome>` 可注入 probe（确定性测试）；
    `probeOutcome?` 供 planner 复用已完成的探测结果；`hostFacts?`/`now` 是测试接缝。
  - 永远只写 `cli_codex` 与固定 source；输入只有这些宿主调用参数，没有 IPC/renderer/模型/网页/
    任务契约字段。
  - 通过 `replaceRuntimeAdapterObservations(store, 'cli_codex', [本次结果])` **原子替换**该 Runtime
    的旧观测：每次重探测得到一条最新结果；旧冲突行会被清理，失败结果替换成功结果后立即 block。
  - 结果规则：`outcome.ok !== true` → `failed`；`ok` 但 `tools` 非空 → `failed`；任一必需事实为空 →
    `unverified`；只有 `ok === true`、工具为空且四维事实齐全 → `verified`。`failed`/`unverified`
    必带 reason。
  - 返回值 `{ ok, result, observation, reason, hostFacts, probe }`；`ok` 只有 `verified` 时为 true。
- `deriveCodexWorkspaceAdapterHostFacts()` / `computeCodexWorkspaceConfigDigest()` /
  `codexWorkspaceAdapterConfigContent()`：host 事实与摘要推导的纯函数（摘要用 `node:crypto`）。
- 审计：每次验证写一条 `store.recordActivity`（`actor: 'host'`，`action:
  `runtime.adapter_observation_recorded`，`eventType: 'runtime_adapter_observation'`，
  `decision: allowed/blocked`，metadata 如上）。**决策只读 `runtime_adapter_observations` 表**，
  审计记录不是判定输入。

未新增表/列/迁移；v30 的 `RuntimeAdapterObservation` 形状与 `hostObservations` 契约未变。

## 规划/执行接线与顺序修正

`src/utility/coordinator/planner.ts`：

1. 收到模型提案后，先找出 `execution.runtimeMode === 'workspace'` 且该任务角色当前绑定 Runtime 为
   `cli_codex` 的原始条目（**在 `validateProposal` 之前**）。
2. 若存在，就用既有 `workspaceIsolationProbe` 注入点或默认真实 `probeCodexWorkspaceAdapter` 做探测；
   把 `probeOutcome` 交给 `verifyAndRecordCodexWorkspaceAdapter` 落库（成功/失败都写），
   失败抛出原有的 `WORKSPACE_TOOL_ISOLATION_UNAVAILABLE`（可 retry、可改 inference 的一次修复）。
3. 随后 `validateProposal → validatePlanItem` 才读取 `hostRuntimeAdapterCapabilityOptions`：只有刚写入的
   verified 观测与已验证记录精确匹配时 workspace 草案才会通过。
4. `cliRunnerOverride` 存在时（既有测试接缝）仍不跑默认真实探测；此时必须有已存在的宿主观测，
   否则照样 `observation_missing` 拒绝。
5. 规划提示新增一句“Runtime 观测说明”：绑定 cli_codex 且 `workspace.status=observation_missing` 时仍可提交 workspace
   提案，宿主会先跑真实探测落库再判；避免模型因旧状态永远不提案。提示词不授予任何权限。

执行侧（上一轮已接线、本轮未改）：`task-executor`、`workspace-agent`、`workspace-tools`、`automaticRunAllowed`
等全部读同一张 `runtime_adapter_observations`。因此宿主探测写入 verified 后，规划与执行同时放行；
写入 failed/unverified 则两侧同时关闭。执行前 `cli-runner` 的 per-run prompt-input 探测仍在。

## 失败/升级/冲突时的行为

| 情形 | 写入 | 决策 |
|---|---|---|
| 探测成功、工具为空、事实齐全 | `verified`（四维与默认已验证记录一致） | `verified`，workspace 可规划/执行 |
| 探测返回 ok=false 或工具非空或抛错 | `failed` + reason | `failed`，关闭 |
| 必需 host 事实缺失 | `unverified` + reason | `unverified`，关闭 |
| 适配器契约版本变化后重探测 | 原子替换为新的 `verified`（新 adapterVersion） | `version_mismatch`，关闭 |
| 隔离配置变化后重探测 | 原子替换（新 configDigest） | `config_mismatch`，关闭 |
| 既有冲突行（宿主观测 API 追加了不同指纹）未重探测 | — | `conflict`，关闭（旧冲突 fail-closed） |
| 手动追加冲突后成功重探测 | 原子替换成唯一一行 | 回到 `verified` |
| 重开数据库 | 观测持久保留 | 仍 `verified`（已测） |

## 测试

新增 `src/utility/__tests__/hc16-runtime-adapter-probe.test.ts`（10 项，全部注入 probe / 假 CLI，
不依赖真实外部 Codex）：

- 事实推导与已验证记录对齐（adapterVersion 常量、configDigest sha256 等于声明值、os=`process.platform`、
  osRelease 非空）；假 CLI 脚本驱动 `probeCodexWorkspaceAdapter` 证明 `--version`/路径只作证据采集。
- 成功探测 → 观测落库（四维匹配默认已验证记录，verifiedAt/来源/source）→ `validatePlanItem` 通过、
  `automaticRunAllowed` 放行、`runTaskExecutor` 真实走完一轮并 review；审计 metadata 可查。
- 失败（probe 失败/带工具/抛错）与未验证（host 事实缺失）→ 对应 result/reason 落库，能力判定与
  规划校验仍拒绝。
- adapterVersion 变化 → 替换旧行并 `version_mismatch`；configDigest 变化 → `config_mismatch`；
  手动追加旧冲突 → `conflict` 拒绝，重探测替换后恢复 `verified`。
- 关闭重开 SQLite（文件库）后观测仍在、仍可 `validatePlanItem` 通过。
- planner 注入 probe 成功：**校验前**落库并接受 workspace 提案；第二次规划提示里的 workspace 状态已是
  `verified`。注入 probe 失败：落库 failed、按既有 `WORKSPACE_TOOL_ISOLATION_UNAVAILABLE` 进一次修复并改
  inference。
- 仅模型输出（不注入 probe）的 workspace 提案：仍 `observation_missing`，观测表保持为空；
  probe 载荷试图伪造 source/adapterVersion 也不会进入观测。

### 本轮验证命令（worktree 根目录，node_modules 为主工作区 junction）

```powershell
$env:pnpm_config_verify_deps_before_run='false'
pnpm run typecheck
node node_modules/vitest/vitest.mjs run src/utility/__tests__/hc16-runtime-adapter-probe.test.ts src/utility/__tests__/hc16-runtime-observation-wiring.test.ts src/utility/__tests__/planner-v02-fixes.test.ts src/utility/__tests__/cli-runtime.test.ts src/shared/__tests__/runtime-adapter-capability.test.ts --reporter=dot
node node_modules/vitest/vitest.mjs run --reporter=dot
```

**结果**：`pnpm run typecheck`（node + web）通过；上述 5 个相关测试文件 76 项全部通过（其中新文件 10
项）；全量 **111 个测试文件、1076 passed / 1 skipped / 0 failed**（1 项为既有跳过）。

## 未验证边界（不得标为通过）

- **没有做真实 Codex 隔离实验**：没有用真机 Codex CLI 跑本轮探测/落库，也没有实测真实升级、改配置、
  Windows 重启后的真实运行；所有新增用例都注入 probe（一个用 node 假 CLI 脚本走真实探测入口）。
- prompt-input 探测不覆盖 `--sandbox read-only` 的真实隔离效果、exec 专属 flag 的实际效果、真实模型
  是否调用工具或鉴权可用性；这些仍是上一轮记录的未验证边界（执行时的 per-run 探测保留）。
- CLI 版本/路径只进审计，不在四维匹配里；**CLI 二进制升级不会改变 `adapterVersion`/`configDigest`**，
  也不会自动使旧观测失效；只有宿主重新探测（planner 下一次 workspace 提案或直接调用服务）才替换。
  没有 TTL/后台探测，也没有 UI 手动“立即核验”入口；`os.release()` 只审计，非 win32 未实测。
- `hostFacts`/`probeOutcome`/`now` 是宿主/测试接缝，不得接 IPC/renderer/模型输入；本轮没有新增 IPC 或
  tool schema。未修改任何规范文档，未动 v30 表结构（无新迁移号）。
- 观测 `verified` 只代表宿主这次 prompt-input 探测通过且四维事实与静态已验证能力记录匹配，不代表新
  的真实 Runtime 能力实验已通过。
