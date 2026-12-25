# TK-Money V1.4 R4｜AA-05 长程执行检查点、续跑与跨回合额度实施记录

**实施基线：** `4b080d8`（分支 `r4/m4-longrun`）　｜　**范围：** R4 §9 M4、§13 长程执行、§16 AT-27、§17 AT-51、§18；MAIN_REVIEW 的 HC-11/12/15 行　｜　**日期：** 2026-12-17

本记录只声明本轮确定性实现与本地自动化验证；真实供应商扣费回执、真实 Runtime 中断注入和 72 小时演练都没有执行，不能据此签收 AT-27、AT-51 或 §18 的发布条件。

## 01　持久化模型与迁移

- 新增迁移 **v31**（`long_run_checkpoints_v31`，`SCHEMA_VERSION` 30 → 31），只新增 `run_checkpoints` 表与三个索引，不改旧表。分支原用 v30，lead 集成 HC-16 后统一重编号为 v31（HC-16 保留 v30）。
- `openDatabase` 为 v31 登记升级前备份 `*.before-run-checkpoints-v31.sqlite`（与 v27–v30 同一模式）。
- 新表字段（`src/utility/db/run-checkpoints.ts`）：
  - 关联：`project_id` / `task_id`（单任务事件且 ref 是该项目的任务时）/ `run_id`（Manager 事件没有 agent_run 行，当前为 NULL）/ `scope`+`scope_key`（同一条续跑逻辑线）/ `attempt_key`（幂等键）/ `seq`（同一逻辑线每次尝试递增，保留旧行）。
  - 版本：`input_version`、`baseline_version`、`policy_fingerprint`、`config_fingerprint`。
  - 成果与状态：`accepted_outputs_json`、`progress_json`、`pending_actions_json`、`next_action`、`reason`、`status`（`active/waiting/completed/cancelled/superseded`）。
  - 额度：`usage_json`（modelCalls、toolActions、turnsUsed、toolCallsUsed、**costUsd: number|null**、reservedCostUsd、wallClockMs）、`budget_json`（原授权总额度）。
  - 外部请求：`external_requests_json`（requestId、provider、status、reservedUsd、amountUsd、receiptRef）。
  - 租约：`lease_owner`、`lease_version`、`lease_expires_at`；`lease_version` 是围栏，过期租约可被接管，旧版本回写被条件更新拒绝。
  - 约束：`UNIQUE(scope, scope_key, attempt_key)` 保证同一 attempt 重放只更新同一行（不新增 seq、不重复累计）；`UNIQUE(scope, scope_key, seq)` 保留每次尝试的历史行。
- 追加迁移测试 `db-migration-v31.test.ts`：v29 升级（在 HC-16 v30 之后）、备份、字段/索引/外键/CHECK、重跑幂等与失败回滚。

## 02　续跑闸门（唯一判定入口）

`evaluateRunCheckpointResume(checkpoint, context)` 按固定顺序校验，任一项失败返回 `{ allowed:false, code, reason }`，调用方必须停在 waiting：

1. 状态（`NOT_RESUMABLE`）、未过期租约（`LEASE_HELD`）。
2. 输入版本（`INPUT_VERSION_CHANGED`）、基线版本（`BASELINE_VERSION_CHANGED`）、权限/策略指纹（`POLICY_CHANGED`）、配置指纹（`CONFIG_CHANGED`）。
3. 外部请求回执：`EXTERNAL_RECEIPT_MISSING`、`EXTERNAL_RESULT_UNKNOWN`、`EXTERNAL_RECEIPT_MISMATCH`。settled 回执确认金额并释放原预占；released/not_charged 释放原预占。
4. 费用未知（`COST_UNKNOWN`）：`costUsd === null` 时拒绝续跑，**不按 0**；只有供应商/人工回执给出 `reconciledCostUsd` 才可替换。
5. 原授权剩余额度（`QUOTA_EXHAUSTED`）：模型调用、工具动作、总时长、费用（已知 + 预占）任一为 0 即拒绝。
6. 新增进展（`NO_NEW_PROGRESS`）：检查点内的上回合成功回执/已应用动作，或调用方提供的新凭证（`newProgress`）至少一条；没有就不续跑。

只有全部通过才返回合并后的累计用量、剩余额度、对账后的外部请求列表与进展凭证。

## 03　接入范围（真实可测试路径）

本轮把持久检查点接在 **Manager 事件回合**——现有事件收件箱（租约、有限重试、幂等动作账本）的跨回合路径：

| 文件 | 改动 |
|---|---|
| `src/utility/bot/manager-turn.ts` | 新增可选 `onCheckpoint` 步骤级快照（每步之后回调：预算状态、外部请求、未决动作、进展凭证）；`ManagerModelCallResult.externalRequest` 累计到 `ManagerTurnResult.externalRequests`。不改默认额度与既有停止语义。 |
| `src/utility/bot/manager-runtime.ts` | runner.run 支持 `budgetOverride` / `onCheckpoint` / 注入 `now`；费用门禁放行的每次模型调用记录稳定外部请求 ID（`manager_model_call:<turnId>:<iteration>`）及预占/未知状态。 |
| `src/utility/bot/manager-longrun.ts`（新） | 事件批次逻辑线键、输入/基线版本哈希、策略/配置指纹、原授权/单回合额度换算、跨回合用量相加、进展/未决动作/已验收输出提取、默认本地回执查询。 |
| `src/utility/bot/manager-events.ts` | dispatcher 新增可选 `longRun` 配置。领取事件后加载该逻辑线最新检查点 → 闸门 → 原子领取租约（`expectedLeaseVersion`）→ 用「单回合上限与原授权剩余取小」的预算执行回合 → 每步 upsert 检查点 → 预算耗尽/失败时在 `commitFailedManagerTurn` **之前**写最终检查点并让旧检查点 `superseded`。成功则 `completed`；闸门拒绝则 `waiting` + 事件转人工（不再调用模型）。`longRun.lookupExternalReceipt` / `reconciledCostUsd` / `newProgress` 都是可注入接口。 |
| `src/utility/bot/runtime.ts` | BotRuntime 的事件分发器启用 `longRun`：`totalBudget = DEFAULT_MANAGER_LONG_RUN_TOTAL_BUDGET`（3 × 默认单回合额度；AA-05 落地时为 12 次模型调用 / 18 个工具动作 / 360 秒 / 费用不限制；V1.5 宿主策略默认解锁把默认单回合额度调大到 8 / 12 / 240 秒后，随之变为 24 / 36 / 720 秒），`attemptBudget = DEFAULT_MANAGER_TURN_BUDGET`（AA-05 落地时每回合 4 / 6 / 120 秒；现为 8 / 12 / 240 秒）。 |

**跨回合额度语义**：`budget` 是原授权总额，`usage` 跨回合累积。每次尝试的可用额度 = `min(单回合额度, 原授权剩余)`；`addManagerAttemptUsage` 把本次尝试的 `ManagerBudgetState` 加在上次检查点累计上。任一侧 `costUsd === null` 时累计保持 `null`，绝不当作 0。重试、换 turnId / 新回合都不重置累计；`attemptKey` 重放不会重复累计。

**何时落检查点**：仅当本回合是预算耗尽（`stopReason` 非空）或本回合已有新增进展（`progressEvidence` 非空）的失败尝试，才在失败提交前写检查点（步骤级快照也同样只在回合进行中写）。没有任何进展的一次性普通失败（例如瞬时 CLI 错误后模型调用失败）继续走既有事件重试上限与“重试按新策略重新核验”的语义，不提前转人工。撤权后的重试仍会被正常执行并按新策略拒绝动作（`manager-settings.test.ts` 回归）。

**幂等与围栏**：同一 `(scope, scope_key, attempt_key)` 的两次保存只更新同一行；租约领取使 `lease_version` 原子 +1；旧 leaseVersion 的 `finishRunCheckpoint` / `releaseRunCheckpointLease` 返回失败（迟到回写不生效）；闸门拒绝后事件是 `needs_manual`，再次 drain 得到 `empty`，不会重复调用模型或新增费用凭证。

**回执边界**：未传 `lookupExternalReceipt` 时只读本地 `cost_entries` / `production_cost_reservations`（缺行 → missing；provider 不同 → mismatch；`amount_usd` 为 NULL → unknown 仍阻塞）。它只能证明本地记账/预占状态，**不是供应商回执**。真实扣费核对需要注入真实的供应商查询接口，未验证。

**本轮没有接入**：Worker 执行路径（`workspace-agent.ts` / `generic-agent.ts` / `task-executor.ts`）、`run-controller.ts` 的取消/中断检查点、`manager-executor.ts`（沿用既有管理动作幂等账本，未改）。`longRun` 不传时保持旧的逐回合行为与全部旧测试。

## 04　自动化证据（对应任务要求覆盖）

新增 `src/utility/__tests__/r4-aa05-longrun-checkpoint.test.ts`（11 项）与 `db-migration-v31.test.ts`（2 项）。覆盖：

| 要求 | 证据 |
|---|---|
| 失败前保存 | 首轮预算耗尽 drain 返回 `failed/retryable` 后即可读到 seq 1 检查点（modelCalls 4、toolActions 4、costUsd 0、4 条外部请求、4 条进展、指纹/版本/下一动作；每步也有检查点） |
| 重新加载 store 后恢复 | 关闭 store 后用同一 SQLite 文件重新 `new AdeStore(path)`，重建 runner/dispatcher，下一轮从 seq 1 续跑到 seq 2 |
| 连续两次预算耗尽累计 | 第 1 次 modelCalls=4 → 第 2 次 modelCalls=8（累计，非重置）→ 原授权 8 用尽后 `QUOTA_EXHAUSTED` → `waiting`/`needs_manual`，模型调用总数停在 8 |
| 版本已变拒绝旧 checkpoint | 单元覆盖 input/baseline/policy/config 四类；集成把事件 `state_version` +1 后旧检查点被 `INPUT_VERSION_CHANGED` 拒绝、转人工且不再调用模型 |
| 无新增进展不续跑 | `progressEvidence: []` → `NO_NEW_PROGRESS`；补新凭证后 allowed |
| 未知费用 / 外部请求未决 blocking | costUsd=null → `COST_UNKNOWN`；无回执/missing/unknown/mismatch 全部拒绝；付费场景（pay_as_you_go）检查点 costUsd 保持 null、预占 4、4 条外部请求 unknown，下一轮被 `EXTERNAL_RESULT_UNKNOWN` 挡住且不新增模型调用/费用凭证 |
| 幂等重放不重复 | 同 attemptKey 重放同 id/同 seq/不累加；租约版本围栏（旧回写返回 null/false，过期后新版本可接管）；转人工后再次 drain 为 `empty` |
| 未决动作 / 下一动作 | 回合中预算挡下第二次只读查询时 `pendingActions = [{id:'q-1-2',kind:'read'}]`、`nextAction` 提到未决动作；下一回合累计为 modelCalls 2 / toolActions 2 |
| 注入回执 | 注入 `lookupExternalReceipt` mismatch → `EXTERNAL_RECEIPT_MISMATCH`；改为 settled 金额但未知费用仍在 → `COST_UNKNOWN`；再注入 `reconciledCostUsd:1` 才续跑（seq 2，modelCalls 8） |
| 成功收口 | 续跑成功后本回合步骤检查点与旧租约检查点都标为 `completed`，`evaluate` 返回 `NOT_RESUMABLE`，再次 drain 为 `empty`，不新增模型调用 |
| 迁移 | v31 备份/结构/约束/幂等/失败回滚 |

**本轮验证命令与结果：**

- `pnpm run typecheck`：node 与 web 通过。
- `pnpm test -- --reporter=dot`：**106 个测试文件通过，1037 项通过，1 项跳过（共 1038），0 失败**（最终运行；并行 worktree 争用下耗时 403.55s）。
- 相关回归：`hc-r2-longrun.test.ts`、`manager-event-recovery.test.ts`、`bot-manager-events.test.ts`、`bot-manager-runtime.test.ts`、`manager-cost-gate.test.ts` 5 文件 57 项通过；`bot-runtime.test.ts`、`bot-manager-cost.test.ts`、`hardcode-r2-p0.test.ts`、`bot-manager-executor.test.ts`、`bot-management-turn.test.ts` 5 文件 77 项通过。
- lead 集成时把本分支的 v30 重编号为 v31，并同时把 SCHEMA_VERSION 断言更新到 31、更新迁移清单（30=HC-16 runtime 观测，31=长程检查点）；`db-migration-v29.test.ts` 的「模拟 v28 库」同时补删两个新表产物。

## 05　未验证、未做与风险

- **未做真实 72 小时演练**（AT-52/§18 的持续时长与经营试点取证）；也没有真实 Runtime 中断注入或真实经营闭环。不能用确定性测试替代。
- **没有真实供应商回执/扣费验证**。本地回执查询只读本地账本；注入接口只做了确定性替身。AT-27 的「供应商无重复调用」只有本地费用凭证/预占不新增的测试证据，没有供应商侧证据。
- **Worker 路径（workspace/generic/task-executor）没有检查点接入**。本轮只覆盖 Manager 事件回合。Worker 预算耗尽仍按原失败路径，不做跨运行续跑；AT-51 的「旧 Worker 回写失败」只覆盖了检查点租约层（Manager 事件路径），未覆盖 worker 运行租约。
- **「中断」覆盖有限**：每步之后会写步骤检查点（供进程硬中断后读取），但没有执行真实进程 kill 演练；模型调用授权/发出到该步检查点落盘之间的窗口没有 write-ahead 保护（该窗口内崩溃无法凭检查点发现已发外部请求）。抛出异常且没有 `ManagerTurnResult` 的尝试不增加 usage/wallclock，只保留旧检查点。
- 检查点租约不与事件租约联动续期（创建时用 dispatcher 的 `leaseMs`）；一次回合最长约「墙钟上限 + 单次调用超时」（AA-05 落地时约 120 + 60 = 180 秒，小于当时默认 5 分钟租约；V1.5 宿主策略默认解锁后约 240 + 60 = 300 秒，事件租约同步调到 10 分钟以保留余量），但长时间挂起时过期后可能被同项目新 drain 接管（同项目还有事件租约 + TurnGate 串行）。
- 默认总授权 `3 ×` 单回合额度是本次实现的暂定值，没有 UI/设置可调；是否合适需要产品确认。`longRun` 在 `bot/runtime.ts` 的事件分发器默认启用，但 CEO 直连对话的 Manager 回合未启用检查点。
- 本分支原用迁移编号 30；lead 集成时因 HC-16 已占用 v30，已重编号为 v31 并同步相关测试断言（见 git 集成提交）。
- 未改 UI、未改规范文档、未做桌面实机验证。

## 06　回退说明

回退本提交即可回到未引入长程检查点的逐回合预算行为（`longRun` 配置随之移除）；`run_checkpoints` 为 additive 新表，回退前已写入的检查点行保留可查，但旧代码不再读取。需要保留证据时不要 DROP 该表；迁移记录可随后续版本处理。关闭入口：从 `bot/runtime.ts` 的分发器参数移除 `longRun`，即恢复旧行为（旧测试的断言不变）。
