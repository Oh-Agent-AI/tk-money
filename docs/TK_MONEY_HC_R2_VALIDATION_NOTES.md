# TK-Money HC-R2 验证结论：HC-09 / HC-11 / HC-12 / HC-15

- 范围：仅覆盖《TK_MONEY_V1.3_HARDCODE_AUDIT_R2》中标记为“P0 验证 / 保留门槛”的这四项；不涉及其他 HC。
- 工作树与分支：`.worktrees/hc-r2-longrun`，分支 `hc-r2-longrun`，基线 `5c833a9`。
- 证据性质：源码静态核对 + 本工作树新增的确定性自动化测试；全部使用内存数据库、注入的模型桩和宿主真实代码路径。**没有执行真实模型调用、真实 CLI/运行时隔离实验、双模型 AA-01/AA-03 对照或网络/外部平台请求，因此不给出任何能力损失或费用百分比。**
- 本包没有修改生产代码、默认额度或 shared 契约，只新增测试与本文档。

## 结论摘要

| HC | 当前结论 | 处置 |
|---|---|---|
| HC-09 DSH 工作区隔离 | `cli_dsh` 的 `workspaceRuntimeCapability` 为 `supportsWorkspace:false, nativeToolIsolation:'unverified'`，执行入口和 `hostToolsOnly` 入口均 fail-closed；新增测试锁定该门槛。实际 DSH 目录/凭据/网络/取消/残留进程隔离未验证。 | **保留隔离门槛，继续拒绝 DSH 工作区**；真实隔离实验通过前不开放。 |
| HC-11 原生工具能力缺口 | 受控工作区只执行宿主白名单工具（输入分块读取、草稿读写、授权浏览器只读工具、视频取帧），没有 shell/脚本解释器，也没有工作簿（xlsx）出口；文本结构化数据只能由宿主导出 CSV。 | **这是待实验裁决的能力缺口假设，不是已证实的质量损失**；本包不开放 shell。需 AA-01/AA-03 实验。 |
| HC-12 Manager 默认回合额度 | 默认 4 次模型调用 / 6 个工具动作 / 120 秒 / `maxCostUsd:0`。预算停止保留回合内回复、回执、只读结果与继续建议；未完成事件会重试且已应用动作幂等回放。**没有持久检查点**：自动重试是新回合、`budgetState` 清零，但项目费用凭证持续累计。 | **保留默认值**；未发现可通过调整默认值修复的确定性缺陷。“默认值偏紧”尚无实验证明；持久检查点是 AA-05 的未实现验收缺口。 |
| HC-15 Worker 执行额度 | 默认 8 轮 / 每轮 8 动作 / 每运行默认 64 动作；显式上限为 32 轮、每轮 32 动作、总动作 1024。契约校验与运行时循环均执行这些限制；请求超时、轮数耗尽、动作数耗尽在错误消息上可区分。 | 保留默认值；边界测试已补齐。默认是否合适、调额和续跑收益需真实多源调研实验。 |

## HC-09　DSH 工作区隔离缺少验证 · 保留门槛

### 当前事实与代码定位

- `workspaceRuntimeCapability()`（`src/shared/execution.ts:188–196`）只对 `cli_codex` 返回 `{ supportsWorkspace: true, nativeToolIsolation: 'allowlist' }`；`cli_dsh` 落入默认分支，返回 `{ supportsWorkspace: false, nativeToolIsolation: 'unverified' }`。`local_builtin`、`cli_mmx` 返回 `none`。
- `workspaceRuntimeGapReason()`（`src/shared/execution.ts:198–205`）对 `unverified`、非 `allowlist` 或不支持工作区的 Runtime 一律返回拒绝说明；`executionRuntimeGapReason()`（`src/shared/execution.ts:685–702`）在 `runtimeMode === 'workspace'` 时调用它。
- 运行前门槛：`src/utility/executor/task-executor.ts:589–599` 发现 Runtime gap 后把任务转为 `needs_you` 并抛错，尚未创建 AgentRun 或调用模型；`src/utility/executor/workspace-agent.ts:233–234` 还会再次检查。
- 工具门槛：`resolveWorkspaceTools()`（`src/utility/executor/workspace-tools.ts:576–597`）再次要求 `supportsWorkspace && nativeToolIsolation === 'allowlist'`，对 `cli_dsh` 返回空数组。
- 运行时入口门槛：`src/utility/runtime/cli-runner.ts:1132–1135` 对 `hostToolsOnly` 直接拒绝任何非 `cli_codex` 的 Runtime（在解析命令/启动进程前）；`cli_codex` 另有启动前的原生工具探测与阻断（同文件 `1146–1162`）。因此 DSH 没有工作区路径，而不是“未检查但放行”。
- 原测试缺口：修改前没有测试直接断言 `workspaceRuntimeCapability` / `workspaceRuntimeGapReason` 对 `cli_dsh` 的结果；`src/utility/__tests__/core-03-generic-executor.test.ts:296–300` 只检查了 `cli_claude` 的运行时拒绝。新增测试已覆盖 `cli_dsh` 的声明、空工具集、执行前拒绝、`hostToolsOnly` 拒绝，以及其他未验证/不支持的 Runtime。

### 可验证边界

- 以上是**策略声明与宿主 fail-closed 门槛**的确定性证据；不能证明 DSH 适配器本身的文件、工具、进程、凭据或网络隔离能力，也没有运行真实 DSH 。
- 在 `nativeToolIsolation` 仍为 `unverified` 时，工作区继续被拒绝；本包未改这一判定。

### 已执行证据

- 新增 `src/utility/__tests__/hc-r2-longrun.test.ts` 的 HC-09 用例：
  - `cli_dsh` 返回 `unverified` / `supportsWorkspace:false`，`resolveWorkspaceTools` 返回 `[]`；
  - 绑定 `cli_dsh` 的受控工作区任务在执行前抛拒，模型桩调用次数为 0，任务进入 `needs_you`；
  - `runStructuredCli(..., hostToolsOnly:true)` 对 `cli_dsh` 在启动前抛“不支持宿主工具专用模式”。

### 安全开放前仍需真实运行时实验

1. **目录边界**：在独立测试项目中验证只可读取声明输入，输出只能落入独立临时区/输出区；拒绝父目录穿越、绝对路径、符号链接/联接点、短路径与大小写变体逃逸；不得访问用户主目录或项目外目录。
2. **凭据边界**：验证 DSH 进程默认不继承账号 Cookie、API Key、CLI 配置、keychain、浏览器配置和环境变量；日志、截图、临时文件按项目隔离并脱敏。
3. **网络边界**：验证默认拒绝或明确允许清单下的受限出网；阻断访问回环、链路本地/云元数据地址和未授权域名；将实际出站记录与拒绝回执入库。
4. **取消/超时**：在读取、脚本、写入、提交各阶段触发取消与超时，确认进程树被终止、后续不再写入、迟到回执不推进状态、授权/租约被撤销。
5. **残留进程与文件**：正常退出、异常退出、被杀后检查残留子进程、守护进程、端口占用、锁文件、临时目录和未登记文件；宿主核验文件哈希/清单，并对未对账费用保留预占。
6. 记录实际 Runtime 版本、适配器配置摘要、操作系统和探测结果；升级或配置变化后重新核验。

**结论：保留门槛。未完成上述真实隔离实验前，不开放 DSH 受控工作区。**

## HC-11　原生工具在受控工作区中不可用 · P0 验证（能力缺口假设）

### 当前事实与代码定位

- 协议声明只执行宿主工具（`src/utility/executor/workspace-agent.ts:366–370`），每轮调用都传 `hostToolsOnly: true`（同文件 `423–431`）。
- 实际可解析工具只有 `WORKSPACE_TOOLS`（`src/utility/executor/workspace-tools.ts:560–565`）：`agent_read_input`、`agent_write_delivery`、`agent_read_delivery`，以及仅对 `research` 且宿主签发浏览器 Grant 时开放的只读浏览器工具；已声明视频素材且产物为图片时还会动态加入宿主取帧 `agent_capture_frame`（`workspace-agent.ts:246–252, 371–376`）。
- **没有** shell、Python/Node 执行器、任意命令工具或 xlsx/workbook 生成器：未注册工具会抛 `WORKSPACE_TOOL_NOT_REGISTERED`，未授权工具抛 `WORKSPACE_TOOL_NOT_AUTHORIZED`（`workspace-agent.ts:588–600`）。
- 输入只能由 `agent_read_input` 按字节分块读取（`workspace-tools.ts:391–437`）；默认块 16 KiB、单块上限 32 KiB（`src/utility/executor/artifact-input.ts:18–19`），每 Run 输入读取总预算 1 MiB（`workspace-agent.ts:268–273`）。草稿最大 1 MiB（`workspace-tools.ts:39, 464–470`）。
- 输出格式只有 `document`、`text`、`image`、`structured_data`（JSON 或 `format:'csv'`）等受契约枚举限制的文本/媒体；`OUTPUT_FORMATS` 只有 `csv`（`src/shared/execution-contract.ts:30–42`）。宿主把结构化 JSON 转成 CSV/JSON、Markdown、Txt（`src/utility/executor/generic-agent.ts:427–450`），**不支持 xlsx、公式或图表工作簿**。
- 对“一万行脱敏订单”的直接影响只是代码可推导的能力边界：模型不能执行计算代码，只能在上下文/分块读取预算内推理并写出文本或结构化 JSON，计数、勾稽、重复行和退款汇总的准确率及成本尚未测量。

### 可验证边界

- 确定性代码事实是“当前没有脚本执行/工作簿出口”；**不能据此断言现有路径已经失败，也不能断言缺少脚本就是实际失败的首要原因**。这仍是待 AA-01/AA-03 裁决的假设。
- 本包未开放 shell，也未新增任何原生执行能力。

### 已执行证据

- 新增 `src/utility/__tests__/hc-r2-longrun.test.ts` 的 HC-11 用例：断言受控工作区协调者工具集合恰为三个宿主读写工具，带浏览器 Grant 的研究角色额外只有五个只读浏览器工具；`OUTPUT_FORMATS` 只有 `csv`；模型请求带 `hostToolsOnly:true` 且提示写明“任何原生 CLI 工具都未授权”；模型提交 `run_shell` 时运行失败并报 `WORKSPACE_TOOL_NOT_REGISTERED`，不登记任何产物。
- 既有测试 `src/utility/__tests__/execution-contract.test.ts:307–319` 验证 `format:'xlsx'` 被契约拒绝；`core-03-generic-executor.test.ts:274–293` 验证未注册工具与路径逃逸被拒。

### 仍需真实模型/运行时实验

1. **AA-01 配对能力评测**：同一模型、冻结的脱敏订单（例如一万行）与验收规范，比较当前宿主工具工作区和隔离脚本环境；核对总额、退款、重复行、工作簿可打开性、公式与图表；记录实际模型版本、工具差异、失败首个差异、耗时与费用。若当前路径已达标，保留当前路径；若失败集中在缺少计算工具，再设计范围明确的计算能力。
2. **AA-03 隔离执行适配器试点**（若决定增加脚本）：验证独立临时目录、资源限制、按需且受限的网络、明确凭据范围、可取消进程树、宿主回收并核验文件清单；拒绝越界读写和凭据读取；异常退出后仍能核算费用、没有残留进程。原生工具不得自动继承账号、发布或付费权限。
3. 对应 AT-23（一侧缺工具必须报告不可比）与 AT-25（隔离脚本生成工作簿并取消，无残留）。

## HC-12　Manager 默认回合额度可能偏紧 · P0 验证

### 当前事实与代码定位

- `DEFAULT_MANAGER_TURN_BUDGET`（`src/shared/manager-contracts.ts:342–347`）：`maxModelCalls: 4`、`maxToolActions: 6`、`maxWallClockMs: 120_000`、`maxCostUsd: 0`（0 表示不按费用限额）。`budgetStopReason()`（同文件 `362–376`）依次检查模型调用次数、工具动作次数、墙钟时间、已知费用+预占费用。
- `runManagerTurn()`（`src/utility/bot/manager-turn.ts:236–251`）每次调用都以 `modelCalls:0, toolActions:0, costUsd:0, reservedCostUsd:0, startedAtMs:clock()` 新建回合状态；不传 budget 时取默认值（`237`）。循环顶部在 `333–334` 检查预算；模型调用后产生的动作/只读查询若因预算未执行，会返回带 `BUDGET_EXHAUSTED` 的拒绝回执并加入待续列表（`409–427, 469–495`）。
- **预算停止不丢弃回合内进展**：结果保留 `reply`、`receipts`、`readReceipts`、`questions`、`claims`、`steps`，并在 `596–629` 构造 `continuation`（`conclusions`、`openQuestions`、`nextSteps`），最终结果在 `631–647` 返回。`managerTurnOutcome()`（`src/utility/bot/manager-events.ts:95–117`）把未完成或仍有预算拒绝的回合判为 `retryable`，不会标为已完成。
- **跨回合恢复不是持久检查点**：在 `src` 中检索 `checkpoint|Checkpoint|检查点` 无命中。`manager-action-ledger` 只记录已应用动作（`src/utility/db/manager-state.ts:129–159`），事件重试时按此前回合取回并回喂 `priorActions`（`manager-events.ts:330–338, 139–176`），已应用 actionId 不重复执行且不占工具动作预算（`manager-turn.ts:473–479`；`manager-runtime.ts:413`）。但只读查询结果、历史步骤、待续问题/动作、已用/预占额度和下一步没有形成可恢复的持久检查点。
- **自动重试额度**：事件失败按退避重排，默认最多自动处理 3 次（`src/utility/db/manager-events.ts:460–506`，`DEFAULT_MANAGER_EVENT_MAX_ATTEMPTS=3`），耗尽后转 `needs_manual`；人工恢复 `retryManagerEvent` 才把自动尝试次数清零（同文件 `579–604`）。每次领取运行的都是新的 `runManagerTurn`，因此 **每个新回合的 `budgetState` 重新从零计数**；这不是“带着剩余额度续跑”。
- **费用没有丢**：每次模型调用前经 `authorizeManagerModelCall` 持久记账（`src/utility/bot/manager-cost-gate.ts:130–271`），操作键含 `turnId` 和 `iteration`（`144`），同一操作键重放不重复占用（`160–182`）；项目级费用汇总读取持久凭证和预占（`63–93`），并按项目费用授权/额外支出上限判断（`145–155`）。`manager-runtime.ts:355–364` 只把**本回合**剩余费用传给调用门禁。所以项目费用凭证跨回合累计，但回合费用额度/模型调用次数在每个新回合重新计算。

### 可验证边界与判断

- 未发现“达到回合额度就丢失已得进展”的确定性缺陷：回合结果、拒绝回执和继续建议都存在，已应用动作在事件重试时按 actionId 幂等回放。也未发现项目级费用凭证被清零（新增测试验证 4→8→12 条不同凭证）。
- 明确缺口是 **AA-05 的持久检查点和跨回合总额度关联尚未实现**：没有保存基线/输入版本/已验收输出/已用与预占额度/外部请求 ID/未决动作/下一步的结构化 checkpoint；自动重试只回放已应用动作，不恢复只读证据，且重新获得整个回合预算。该缺口不能靠调高 4/6 默认值修复，需要单独设计并做真实长任务验证。
- **“默认值偏紧”尚未被实验证明。** 本包保留 `DEFAULT_MANAGER_TURN_BUDGET` 的 4/6，不据此改配置。

### 已执行证据

- 新增 `hc-r2-longrun.test.ts` 的 HC-12 用例：
  - 锁定默认常量 4 次模型调用 / 6 个工具动作 / 120 秒 / `maxCostUsd:0`。
  - 默认只读场景第 4 次模型调用后停因 `model_calls`，保留最后回复、4 条只读回执、问题与 `continuation`；`managerTurnOutcome` 返回 `retryable`。
  - 每回合最多 2 次只读查询时，3 次模型调用后用满 6 个工具动作，停因 `tool_actions` 而非 `model_calls`，保留 6 条只读回执与继续建议。
  - 事件自动重试集成：两次自动重试各获得新的 4 次模型调用额度（三回合共 12 次模型调用），模型调用费用凭证为 4→8→12 条且 evidenceRef 各不相同；第 3 次自动尝试后事件转 `needs_manual`（`attemptCount:3`）。
- 既有 `src/utility/__tests__/bot-management-turn.test.ts:228–397` 覆盖不同自定义额度的预算停止与部分进展；`manager-event-recovery.test.ts:724–807` 覆盖部分动作成功后重试只继续未完成部分、已应用动作不重复派工。

### 仍需真实模型/运行时实验

1. 重放同一项需要查询目标、交付、费用、指标的 Manager 任务，记录第 4 次模型调用或第 6 个工具动作后的停止原因、已读范围、尚缺资料、费用与时间；对比默认额度与更高额度，重复多次并记录实际模型版本。
2. 验证有新增进展时能否保存并使用检查点，在剩余额度内续跑且不重复外部动作；预算不足时明确展示尚缺内容；**跨回合累计总费用与时长**，不能靠重试或人工恢复重置；覆盖付费预占、未知费用、对账后结算。
3. 该验收对应 AA-05 与 AT-27（已有付费回执强制中断/恢复：检查点可读、余额连续、供应商无重复调用）。完成前不能宣称 HC-12 的长期续跑验收已通过。

## HC-15　Worker 工具轮次与动作额度 · P0 验证

### 当前事实与代码定位

- 常量在 `src/shared/execution-contract.ts:62–68`：
  - 默认 `maxToolTurns = 8`，最小 1、最大 32；
  - 默认 `maxActionsPerTurn = 8`，最大 32；
  - 默认 `maxActionsPerRun = 8 × 8 = 64`，总动作上限 `32 × 32 = 1024`。
- 生效值 `effectiveExecutionLimits()`（`src/shared/execution.ts:129–134`，由 `readExecutionLimits()` 转出）：未显式给出的 `maxActionsPerRun` 等于 **当次** `maxToolTurns × maxActionsPerTurn`（只调 `maxToolTurns:32` 且其余默认时为 256；`maxToolTurns:32` 且 `maxActionsPerTurn:32` 时为 1024）。
- 契约校验：`executionLimitContractError()`（`src/shared/execution.ts:102–123`）要求三者都是整数、`maxToolTurns` 在 1..32、`maxActionsPerTurn` 在 1..32、`maxActionsPerRun` 在 1..1024，并要求 `maxActionsPerRun ≤ maxToolTurns × maxActionsPerTurn`。模型输出形状的整数范围在 `src/shared/execution-contract.ts:173–177` 同源生成；历史行读取走 `parseTaskExecution()`（`execution.ts:417–427`），新提案走 `parseProposedExecution()`（`execution.ts:521–577`），两者都执行上述校验；`genericExecutionContractError()`（`execution.ts:141–173`）还拒绝必需产物数超过动作预算的契约。
- 运行时：`workspace-agent.ts:235` 读取生效额度；每轮提示和状态显示 `当前轮次 x/N` 与剩余动作（`389–399`）；逐轮协议 Schema 的 `maxItems` 与 Zod 校验都用 `maxActionsPerTurn`（`77–127, 417–431`）；循环以 `turn <= maxToolTurns` 为轮数边界（`389`）；每个工具动作执行前检查 `toolCallsUsed >= maxActionsPerRun`（`571–579`）；`finish` 不计入工具动作预算（`509–564` 在 `571` 之前）。
- 三类停因：
  - **动作数耗尽**：`WorkspaceBudgetExhaustedError` 消息为 `WORKSPACE_BUDGET_EXHAUSTED：达到 N 个工具动作预算，交付未完成`（`workspace-agent.ts:571–578`），附带已用动作数、草稿与缺失输出。
  - **轮数耗尽**：循环自然结束后为 `WORKSPACE_BUDGET_EXHAUSTED：受控工作区达到 N 轮上限，交付未完成`（`workspace-agent.ts:813–825`），保留暂存草稿（`813–838`）。
  - **单次请求超时**：`workspace-agent.ts:289, 391–392, 427` 把剩余 deadline 作为本次 CLI 请求的 `timeoutMs`；超时由 `cli-runner.ts:1385/1443` 抛出 `CLI runtime "..." timed out after ...ms`；`workspace-agent.ts:432–436` 对超时原样抛出，不记为工作区预算耗尽。
  - 注意：轮数耗尽与动作耗尽共用错误类/`code='WORKSPACE_BUDGET_EXHAUSTED'`，当前通过消息文本和 details 区分；请求超时是不同类型/消息。下游若需要稳定机器可判的子码，可由 AA-05/可观测性另行设计，本包未改错误契约。

### 可验证边界

- 已证明契约、提示、Schema 与循环分别执行默认/显式轮数、每轮动作数、每运行动作数和超时边界；这些上限是安全上限，不是经过效果实验的最优默认值。
- 没有执行真实多源调研，也没有测量调额或检查点续跑的收益/费用。

### 已执行证据

- 新增 `hc-r2-longrun.test.ts` 的 HC-15 用例：
  - 常量与 `readExecutionLimits` 默认值 8/8/64、`maxToolTurns:32` 时 32/8/256、全上限 32/32/1024、显式 3/2/5 生效；
  - 非法矩阵（0、超上限 33/1025、小数、`maxActionsPerRun` 超过 `turns × perTurn`）被 `executionLimitContractError`、`parseTaskExecution`、`parseProposedExecution` 拒绝，合法调额通过；
  - 真实运行时提示包含 `当前轮次：1/8`、剩余 `64/64`、`本轮 1..8 个动作`；逐轮 Zod 拒绝 9 个动作并接受 8 个动作；`finish` 不占动作预算且任务成功登记产物；
  - 显式 3 轮 / 每轮 1 动作 / 每运行 2 动作时三轮提示分别显示 2/2、1/2、0/2，第三轮 `finish` 仍可完成；
  - 运行时分别触发动作耗尽（“达到 2 个工具动作预算”）、轮数耗尽（“受控工作区达到 2 轮上限”）和请求超时（“timed out after 5ms”），断言三者被区分，超时不被标为 `WORKSPACE_BUDGET_EXHAUSTED`。
- 既有 `workspace-agent.test.ts:55–106`（8 个必需产物在 2 轮内完成且 `finish` 不占预算）、`391–431`（轮数耗尽保留草稿）、`434–495`（非法上限与预算前校验）、`execution-contract.test.ts:180–208, 307–319`（同源 Schema/提示与越界字段路径）继续通过。

### 仍需真实模型/运行时实验

1. 用多源调研任务记录实际读取范围、轮次、动作数、费用与停因，比较默认 8/8/64 与调整额度/检查点续跑的收益；不要用单元测试通过推断默认值是否偏紧。
2. 验证取消后停止、复用已验收输入、续跑不重复执行已有外部回执的动作，并分别统计“单次请求超时”“运行轮数用尽”“工具动作数用尽”的发生率与影响。

## 本包执行记录

- `pnpm exec vitest run src/utility/__tests__/hc-r2-longrun.test.ts src/utility/__tests__/manager-event-recovery.test.ts src/utility/__tests__/workspace-agent.test.ts src/utility/__tests__/execution-contract.test.ts src/utility/__tests__/bot-management-turn.test.ts`
  - 结果：**5 个测试文件、64 个测试全部通过**；其中新增 `hc-r2-longrun.test.ts` 12 个，`manager-event-recovery.test.ts` 18 个，`workspace-agent.test.ts` 9 个，`execution-contract.test.ts` 9 个，`bot-management-turn.test.ts` 16 个。
- `pnpm run typecheck`（`typecheck:node` + `typecheck:web`）：**通过**。
- 补充运行 `core-03-generic-executor.test.ts`（本包未修改该文件）：一次运行中 FFmpeg 取帧用例 `accepts copy, a captured PNG and safe CSV together...` 在默认 5 秒超时；单独重跑该用例通过（约 1.5 秒）。该文件其余 15 项在该次运行通过；此为环境时序性超时，未计入上述 64 项相关测试结果。
- 未执行真实模型/CLI 调用、AA-01/AA-03 双模型对照、真实网络或桌面隔离实验。
- 本包变更仅新增 `src/utility/__tests__/hc-r2-longrun.test.ts` 与本文档；未修改 shared 契约、生产代码或默认额度。
