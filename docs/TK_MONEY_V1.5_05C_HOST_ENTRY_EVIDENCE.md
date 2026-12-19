# V1.5-05C 宿主入口 · 交付证据（协调器登记处、管家工具、AT38、AT09）

分支 `feat/v1.5-05c-host-entry`（基于 `feat/v1.5-05-ade-execution` 的 `1c70285`）。
本文件只记录实际运行过的命令与真实得到的结果；没验证的范围在末尾单列。

> 阅读提示：§1–§11 是工人的交付报告原文。主控逐条复审后的修正、被取代的决定和补充的用例见 §12；两处不一致时以 §12 为准。

## 1. 改动清单

| 文件 | 内容 |
|---|---|
| `src/utility/executor/workflow-host.ts`（新建） | C1：按（store 实例，projectId）记忆化的协调器登记处，依赖全注入 |
| `src/utility/mcp/bot-tools.ts` | C2：四个 Workflow 管家工具的定义、参数 schema、校验、结果口径与分派 |
| `src/utility/bot/tool-handlers.ts` | C2：四个工具的宿主执行器（作用域、如实输出、审计、错误透传） |
| `src/utility/db/task-lifecycle.ts` | C3/AT38：两条签收入口的 Workflow 批次状态门禁（最小改动） |
| `src/utility/__tests__/v15-05c-*.test.ts`（新建 4 个文件） | C1/C2/C3/C4 回归，共 28 条测试 |
| `docs/TK_MONEY_V1.5_05C_HOST_ENTRY_EVIDENCE.md` | 本文件 |

没有新增数据库迁移；没有改 `src/utility/workflow/`、`workflow-agent-delegation.ts`、`agent-session/`、
`schema.ts`、`guardrails/`、`bot/workflow.ts`、`bot/runtime.ts` 的派工逻辑。
变异检查期间对冻结文件做过**临时**改动，全部用 `git checkout -- <file>` 还原，
提交前 `git status` 确认工作区只剩未跟踪的 `node_modules`（软链）。

提交：

1. `1e384cf` feat(workflow): add per-project workflow host registry (V1.5-05C C1)
2. `eb876d0` feat(bot): add four workflow butler tools over the host registry (V1.5-05C C2)
3. `bfc61b0` feat(acceptance): gate whole-batch acceptance on workflow batch state (V1.5-05C AT38)
4. `e9cc41d` test(workflow): cover AT09 cancel timing on the real delegation port (V1.5-05C C4)
5. 本证据文件（最后一次提交）

## 2. 实际运行的命令与结果

每条命令前都带任务书指定的
`export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"`。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 0 错误（node + web 两个 tsconfig 都通过；最终确认于全部变异还原之后） |
| `pnpm vitest run src/utility/__tests__/v15-03-*.test.ts`（4 个文件）+ `v15-04-*.test.ts`（9 个）+ `v15-05a-*.test.ts`（2 个）+ `v15-05b-run-records.test.ts` + `v15-05c-*.test.ts`（4 个） | 20 个文件、187 条测试全过 |
| `pnpm vitest run bot-tools.test.ts bot-conversation.test.ts bot-turn.test.ts bot-action-mode.test.ts ade-tool-labels.test.ts` | 5 个文件、95 条测试全过 |
| `pnpm vitest run db-migration-v23…v40.test.ts`（14 个文件） | 14 个文件、27 条测试全过 |
| `pnpm vitest run board-and-lifecycle hc-04-delivery-contract v15-02-delivery-check rel-10-stop-task-gates core-04-content-packages r4-m5-workorder-acceptance generic-agent-delivery-parity`（签收与交付相关，按 brief 要求自己 grep 全） | 7 个文件、54 条测试全过 |
| `pnpm vitest run v15-05c-*（4 个）+ bot-tools + bot-action-mode + ade-tool-labels`（变异还原后的最终确认） | 7 个文件、64 条测试全过 |

按 brief 要求没有跑全量 `pnpm test`。已知本机既有失败（`r4-aa08-executor-wiring.test.ts:243`、
`rel-05-native-resources.test.ts:444`）不在以上清单里，未触碰。

## 3. C1 · 协调器登记处（`v15-05c-host-registry.test.ts`，5 条）

契约与验证：

- 同一（store，projectId）两次 `getProjectWorkflowHost` 取到同一个宿主对象（`toBe`），协调器、
  回执账本、端口都是同一实例；授权清单确实来自注入的 `authorityFor`（记录调用 + 清单内放行 /
  清单外 `NOT_GRANTED`）。
- 同一（store，项目）换第二份依赖对象 → 抛「另一份依赖」，不静默沿用。
- 不同项目互不影响：宿主、协调器、回执账本各一份，授权清单各自挂各自的项目。
- 不存在的项目不给建宿主；`disposeProjectWorkflowHost(store, projectId?)` 之后取到的是新协调器。
- store 关闭后再取 → 抛「宿主数据库已关闭」，指向已关闭库的记忆化条目被丢弃（`assertStoreUsable`
  用 `SELECT 1` 探测）。

依赖注入：执行器注册表、会话服务（`DelegationAgentSessions`）、dataDir、按项目授权清单来源全部
来自 `WorkflowHostDeps`；模块本身不 import 任何生产单例。状态词汇（`RunStatus`、`ItemRunState`、
`WorkflowBatchStatus` 等）从协调器侧原样 re-export，宿主侧没有另造一套。

## 4. C2 · 四个 Workflow 管家工具（`v15-05c-bot-workflow-tools.test.ts`，12 条）

工具：`ade_workflow_status`（runId / requestId 二选一）、`ade_workflow_cancel`（runId）、
`ade_workflow_decision`（runId + itemId + action + digest + note 五参必填）、`ade_workflow_retry`
（runId + itemId）。全部经 C1 登记处操作本项目唯一的协调器；测试用 05A 的端到端装配
（真实端口 + 真实 `AgentSessionService` + 假驱动）。

### 4.1 作用域与越权用例（每个工具都有）

| 用例 | 断言 |
|---|---|
| 主项目内按 runId / requestId 查状态 | 找到同一运行（`runId` 一致），实时状态 `source: 'memory'` |
| 隔壁项目绑定下按 runId 调四个工具 | 全部 `{ status: 'error' }`，reason 逐字为「运行 `<runId>` 不存在于当前项目，不能查看/取消/转达决定/重试」，且不含任何批次状态、条目状态或费用词（`succeeded/completed/running/cancelled/批次/条目状态` 都不出现） |
| 隔壁项目内查不到的 requestId | 拒绝且 reason 不含主项目的 runId（查无与越权同一句话，不泄露存在性） |
| 越权取消 | 不写审计（`workflow_cancel` 审计为 0 条），主项目的运行 `cancelled` 仍为 false |

requestId 的查询走 `getWorkflowRunByRequest(boundProjectId, requestId)`，天然只在本项目内查。

### 4.2 如实输出用例

- `source: 'stored'`（别的实例登记推进的运行）：条目的 `unresolvedCalls` 与 `drives` 保持 `null`
  原样透出，summary 写「这是库里的投影……未决调用与推进次数未知（未知不是没有）」，
  断言输出中不出现「没有未决调用」。
- `cancelling`：summary 为「取消中：取消意图已登记，还有在途调用，尚未停止……」，不以「已取消」开头；
  在途返回后状态才是 `cancelled`。
- `paused`：`waitingOn` 列出条目 id、待审步骤（`stepId`）、候选摘要（`candidateDigest`）与可选动作。
  库里投影的 `paused`（别的实例停在审批）因投影里没有待审内容，只如实给条目状态 `waiting_review`
  与批次状态，不虚构候选摘要。
- 重试的 summary 与工具描述都写明会重新派发付费调用；取消描述写明不需要人工审批；
  决定描述写明只转达、不代替人做决定。

### 4.3 决定 / 重试 / 审计 / 错误透传用例

- 决定：过期候选 → `rejected/stale_candidate` 原样返回且不派工；正确候选 → `accepted`，第二步开始派工；
  重复提交 → `duplicate`，summary 含「已经应用过」；无待审停靠点 → `rejected/no_pending_review`；
  已取消运行 → `rejected/run_cancelled`。三次提交都写审计（1 条 `blocked`、2 条 `allowed`），
  决定人说明（note）落在审计 reason 里。
- 取消：调用进行时取消 → 批次如实带回 `cancelling`，审计 `workflow_cancel` 落库（`metadataJson`
  含 runId）；在途返回后状态变 `cancelled`。
- 重试：授权恢复后重试失败条目 → `retry_started`（条目回 `running`），真的重新派发（驱动会话数 +1），
  审计 `workflow_retry` 落库；非失败条目 → 协调器拒绝原样透出（「只有失败条目可以重试」）；
  已取消的运行 → 原样透出（「已取消，不会重派」）。
- 别的实例推进的运行：状态可读（`stored` 投影，`waiting_review` 可见）；决定与重试的
  「已登记在库，但不在本实例内存里」错误原样映射成 `{ status: 'error' }`，不吞掉。
- 未装配 `workflowHostDeps` 时四个工具如实返回「宿主还没有装配 Workflow 执行依赖」错误；
  `callAdeBotWorkflowTool` 分派与 handlers 同一口径。

## 5. C3 / AT38 · 签收对照（`v15-05c-at38-acceptance.test.ts`，8 条）

先读清的两条入口现状：直接完成 = `transitionTask({ toStatus: 'done' })`（content/research 还要求
先过 review，且走 `assertDeliveryAcceptable`）；人工验收 = `reviewTask({ decision: 'approve' })`
（候选绑定、检查失败、`assertDeliveryAcceptable` 等既有门禁保留，未动）。

新增门禁：`workflowAcceptanceRejectionReason(store, task)`——按 `workflow_runs.task_id` 取该 Task
名下的运行（范围），逐个核对批次状态与覆盖（版本 = 修订号进拒绝理由；必需产物 = 投影里全部
completed 且覆盖对得上），在两条入口的最前面调用；普通任务无关联运行直接返回 null。

用例矩阵（AT38）：

|  | 直接完成（transitionTask→done） | 人工验收（reviewTask approve） |
|---|---|---|
| **普通任务**（无运行） | ✅ 直接完成成功（既有行为不变，另加 `workflowAcceptanceRejectionReason` 返回 null 的显式对照） | ✅ approve 成功；reject 退回 todo 也照旧 |
| **Workflow 任务 succeeded** | ✅ 放行完成 | ✅ 放行签收 |
| **Workflow 任务 partial（专项）** | ❌ 拒绝，理由含 runId、修订 r1、「批次状态是 partial（部分成功……）」 | ❌ 拒绝（「重新明确范围和余项」），记 `task.review_blocked` 审计 |
| **running / paused / cancelling / cancelled / needs_review / failed** | ❌ 逐状态拒绝，每个状态有具体理由（推进中 / 停在审批等待决定 / 取消已请求但还有在途调用 / 运行已取消 / 缺必需产物 / 全部失败），都带 runId 与修订号 | paused / cancelled / partial 三个状态核对拒绝 + 审计 |
| **批次覆盖对不上**（冻结清单 2 条、落库 1 条） | ❌ 拒绝：「批次覆盖对不上：冻结清单 2 条，落库 1 条，已完成 1 条」 | 同一函数，同一句话 |

「普通任务无回归」对照：上表第一行两条用例 + 既有的
`board-and-lifecycle / hc-04-delivery-contract / v15-02-delivery-check / rel-10-stop-task-gates /
core-04-content-packages / r4-m5-workorder-acceptance / generic-agent-delivery-parity`
（7 个文件 54 条）全过。

真实运行集成格：协调器（夹具）真实推进 research Kit 到 `succeeded`，投影写穿宿主库后
general Task 直接完成放行；同一 Task 再挂一个停在审批的运行后再签收被拒。
用 general 任务是因为 content/research 的既有交付检查要求 task 关联 asset 文件，
而 Workflow 运行的必需输出这一轮登记在 `ProjectArtifactStore`，不落宿主 assets（见 §9 缺口）。

## 6. C4 / AT09 · 暂停、取消与迟到回执（`v15-05c-at09-cancel-timing.test.ts`，3 条）

装配沿用 `v15-05a-coordinator-integration.test.ts`：真实 `WorkflowAgentDelegationPort` +
真实 `AgentSessionService`（假驱动）+ 宿主库 + 免费（`free`）计费授权 + cli_codex 验证记录。
「调用进行时」用受闸的假驱动构造：提示词已发出、结果由测试放行。

### 6.1 调用进行时取消（两步 Kit：first → second，second 依赖 first 的产物）

1. 启动 → 第一个委派在途（驱动提示词 1 次）。
2. `cancelRun`：取消意图先落库、取消信号到端口 → agent run 落停止阻断，批次 `cancelling`。
3. 放行在途调用：条目落 `cancelled`、批次 `cancelled`。
4. **不再派工**：Kit 有两个先后步骤，全程只有 1 个驱动会话、1 次提示词——后续步骤与新的委派
   都没有发生。
5. **迟到证据可对账**：这笔调用只有意图没有回执（`intent_only`，账本 `listIntents` 可查）；
   agent run 的停止阻断保留、状态不是 succeeded；免费计费也在 `cost_entries` 留了一笔 0 元凭证，
   `evidenceRef` 就是那笔 operationKey；对账之前 `deriveRun` 被拒
   （「只有意图没有回执……先对账再派生修订」）。

### 6.2 暂停（停在审批）

三步 Kit（agent → review → agent，第三步显式依赖审批决定）。第一步完成后批次 `paused`，
驱动会话只有 1 个；提交过期候选 → `stale_candidate` 拒绝，仍只有 1 个会话（不派工）；
提交正确候选 → `accepted`，第二步开始委派并完成到 `succeeded`。

### 6.3 迟到回执不覆盖新状态（旧的迟到、新的在跑）

1. 旧修订（r1）调用进行时取消 → 停止阻断落在 agent run 上，意图 `intent_only`。
2. 宿主对账：`resolveIntent` 把结论落回账本（`not_executed`）。
3. 挂在**同一承载 Task** 上的新修订：被真实端口以 `[STOP_BLOCK_UNRESOLVED]` 拒绝派工
   （REL-10：停止结果未核实，阻断同一 Task 的新委派——AT34 的同一条规则），条目失败、零会话。
4. 新修订挂在另一个已验证承载 Task 上，`startRun` 带 `parent: { runId, revision: 1 }` 派生
   （revision 2、parentRunId = 旧运行），第二个委派在途——「新的在跑」。
5. **这时**旧修订的迟到回执到达：端口按「停止结果未核实」处置，不作为成功登记
   （agent run 不是 succeeded、停止阻断保留、对账结论 `not_executed` 未被改写、无产物登记）；
   新修订此刻批次仍 `running`、条目仍 `running`，什么都没被改写。
6. 新修订自己的委派完成：批次 `succeeded`、产物登记 1 条、operationKey 与旧修订不同键，
   新的 agent run 无停止阻断、`succeeded`。
   隔离机制就是 operationKey（含 runId / itemId / stepId / 请求摘要含修订号）与运行行的分run归属。

## 7. 变异检查（去掉行为后哪些测试失败）

每次变异：改一处 → 只跑对应测试文件 → `git checkout -- <file>` 还原 → 确认工作区干净。
错误断言全部用消息/字段严格断言，没有 `toThrow(类)`。

| 编号 | 去掉的行为（文件） | 结果（失败用例） |
|---|---|---|
| M1 | 记忆化命中整段（`workflow-host.ts`） | `同一（store，projectId）两次取到同一个协调器实例…` 失败 |
| M1b | 仅禁用命中分支（同一文件） | `不同项目互不影响…` 失败（M1 与 M1b 是同一种变异的两种改法，各抓到一条） |
| M2 | `assertStoreUsable` 探测（`workflow-host.ts`） | `store 关闭后不能取用…` 失败 |
| M11 | 依赖不一致的抛错改 `if (false)`（`workflow-host.ts`） | `同一（store，projectId）换一份依赖对象是装配错误…` 失败 |
| M3 | 投影里 null 的 `unresolvedCalls/drives` 渲染成空数组/0（`tool-handlers.ts`） | `库里的投影如实说「未知」…` 失败 |
| M4 | cancelling 摘要改成谎称「已取消：运行已经停止」 | `调用进行时取消：批次如实带回 cancelling…` 失败 |
| M5 | `scopedRunOf` 不再核对 `row.projectId === projectId` | `越权一律拒绝且不泄露状态…` 失败 |
| M6a | 取消的审计写入改 `if (false)` | `调用进行时取消…`（审计 waitFor 超时）失败 |
| M6b | 决定的审计写入改 `if (false)` | `过期候选拒绝、正确候选接受…全程写审计` 失败 |
| M12 | 重试吞掉协调器拒绝（catch 空处理，照报 retry_started） | `失败条目重试…非失败条目与已取消的运行原样拒绝`、`别的实例推进的运行…原样映射成失败输出` 两条失败 |
| M7 | `workflowAcceptanceRejectionReason` 开头直接 `return null`（`task-lifecycle.ts`） | AT38 文件 8 条中 5 条失败：partial 专项、逐状态拒绝（直接完成入口）、人工验收逐状态、覆盖对不上、真实运行二次签收被拒 |
| M8b | 协调器取消后在途条目不再落 `cancelled`（临时改 `workflow/run.ts`，已还原） | AT09 文件 3 条中 2 条失败：不再派工/迟到证据、迟到回执不覆盖新修订（`expected 'failed' to be 'cancelled'`） |
| M9 | 端口迟到回执的停止阻断守卫改 `if (false)`（临时改 `workflow-agent-delegation.ts`，已还原） | AT09 同上两条失败 |
| M10 | 决定的候选摘要绑定改 `if (false)`（临时改 `workflow/run.ts`，已还原） | AT09 `暂停（停在审批）不派工…` 与 C2 决定工具用例两条失败 |

说明：C4 的被测行为大部分住在本轮冻结的 `src/utility/workflow/` 与端口实现里，M8b/M9/M10 是
临时改动冻结文件做的变异，跑完立即 `git checkout --` 还原，提交历史里没有这些改动。
「不再派工」的强制机制（派工前读取消意图 + 信号到端口）没有单列变异：它由 M8b / M9 的流程改道
间接覆盖，且 05A 既有用例（`v15-05a-coordinator-integration` 的取消用例）已在守护同一行为。

## 8. 我自己做的、任务书没写明的决定（逐条附理由）

1. **四个工具不登记进 `ADE_BOT_TOOL_DEFINITIONS` / `ADE_BOT_TOOL_NAMES`，不改
   `shared/execution-authorization.ts` 的动作表与授权规则，不改 `shared/ade-tool-labels.ts`。**
   理由：把新工具加进管家对话的工具面会（a）改动 `sessionAdapterConfigDigest`，
   所有已验证会话按新指纹全部失效、需要重新握手（生产行为变化，任务书没有要求）；
   (b) `bot-tools.test.ts` 的「五个工具定义齐全」「清单八个」与 `ade-tool-labels.test.ts`
   的「正好十一个」是闭清单断言，而这两个既有测试文件不在任务书允许修改的清单里；
   (c) 生产里协调器还没有任何调用方（Kit 来源待用户决定），此刻管家对话暴露四个永远查不到
   运行的工具没有价值。所以四个工具按同样式完整落地（定义、schema、校验、分派、执行器、
   审计），动作 id 前缀 `mcp.ade.bot.workflow.*` 已随定义导出，MCP 面的登记留作接缝（§10）。
   `isAdeBotToolName` 与 `ADE_BOT_TOOL_NAMES` 完全未动，`bot-tools.test.ts` 与
   `ade-tool-labels.test.ts` 原样全过。
2. **处理函数直接加在 `AdeBotToolHandlers` 接口上**（新增 `workflowStatus/Cancel/Decision/Retry`
   四个方法），而不是另立一个接口。理由：`createBotToolHandlers` 是唯一的实现方，登记处
   （C1）按（store，项目）给协调器，工具与五个既有管家工具共享同一个执行器对象，
   未来 MCP 分派只需要在 `callAdeBotTool` 旁并列一个 `callAdeBotWorkflowTool`。
3. **决定工具不接受 payload 参数**，只收 action / digest / note，payload 由协调器的缺省
   `{ action }` 承担。理由：任务书要求「入参必须带动作、候选摘要与决定人说明」，没提结构化
   payload；最保守、最容易回退的做法是少收一个字段。
4. **取消 / 决定 / 重试都写审计**（`recordActivity`，eventType `workflow_cancel` /
   `workflow_decision` / `workflow_retry`，actor 'bot'，决定人说明与拒绝原因进 reason 与
   metadata）。任务书只点名取消与决定要写审计；重试会重新产生付费调用，留痕的收益明显，
   所以一并写。状态是只读，不写审计。
5. **越权与查无是同一句话**（「运行 X 不存在于当前项目，不能…」），并在用例里断言拒绝理由
   不含任何状态词。理由：「不泄露状态」最直接的实现就是不区分「属于别的项目」与「不存在」。
6. **AT38 门禁作用于 Task 名下全部直接关联的运行，任何一个非 succeeded 都整批拒绝。**
   理由：派生修订（`deriveRun`）不传 taskId，落库的 `task_id` 是 null，新修订不会自动挂回
   原 Task——所以「同一 Task 多个运行」只可能是多次独立启动；保守做法是全部可签收才放行。
   若产品上希望「按最新修订放行」，需要 Loop 启动入口把派生修订挂回 Task（接缝，见 §10）。
7. **AT38 的「必需产物对得上」用库里的投影核对**（全部条目 completed + 覆盖三数一致），
   不去对 `ProjectArtifactStore`。理由：条目缺必需产物会停在 `needs_review` 而不是 `completed`，
   投影里全 completed 就是「必需产物在停靠结算时都齐了」的库内证据；产物内容比对属于
   候选交付生成（Loop 入口那一轮）。
8. **workflow-host 的依赖对象做身份核对**（同一（store，项目）传不同 deps 抛错）。
   理由：静默沿用第一份会掩盖装配错误（比如两个注册表让「同一个协调器」名不副实）；
   抛错是最容易诊断的失败方式，回退也简单。
9. **dispose 不关会话**：`disposeProjectWorkflowHost` 只移除记忆化条目；会话服务归装配点所有，
   宿主不替它 `closeAll()`。理由：会话服务是注入进来的共享依赖，替调用方关掉会扩大副作用面。
10. **C4 的「派生新修订」用 `startRun` 带 `parent` + 显式 taskId，而不是 `deriveRun`。**
    理由见 §9 缺口 1：`deriveRun` 不带归属 Task，真实端口对占位 Task 以 `TASK_NOT_FOUND` 拒绝；
    `startRun` 带 parent 是同一语义（revision +1、parentRunId 指回旧运行），也是将来 Loop
    启动入口必然要走的形式。测试里同时断言了 REL-10 的同 Task 拒绝（新修订先挂在原 Task 上
    被拒，换已验证的干净承载 Task 才派工），这条是端口真实行为，测试把它如实写进时序。
11. **AT09 的「宿主对账」用 `receiptStore.resolveIntent` 直接落结论**（与
    `v15-04-cancel.test.ts` 已有的直接落账写法一致）。理由：协调器的 Reconciler 钩子只在
    重试派工时被触发，已取消的运行不会重派；账本归宿主持有，进程外的对账结论落账本来
    就是宿主的动作，测试用它构造「对账完成 → 可以派生」的前置状态。
12. **`batchStatusText` 把每个批次状态翻成一句中文**放在 tool-handlers 里（宿主侧展示文案），
    状态词汇本身不另造。理由：brief 要求「不得把 null 渲染成没有」「cancelling 不得写成已取消」，
    落点就是这份展示文案；词汇表（状态枚举）仍然只有协调器那一份。

## 9. 与代码核对后发现的缺口（任务书事实 vs 代码，以代码为准）

1. **`deriveRun` 不携带归属 Task**：它调 `startRun` 时不传 `taskId`，落库 `task_id` 为 null、
   内存里用占位标识；经真实端口时按 `TASK_NOT_FOUND` 拒绝派工。因此「取消后派生新修订」在
   真实端口下必须由宿主以 `startRun({ parent, taskId })` 的形式发起（C4 测试即如此）。
   缺口在 `src/utility/workflow/run.ts` 的 `deriveRun` 签名（本轮冻结，未改）；Loop 启动入口
   接入时需要决定派生入口怎么拿 Task。
2. **派生修订不回写 `workflow_runs.task_id`**：与 1 同根。AT38 门禁因此只能核对直接关联的
   运行；「旧修订取消、新修订挂回原 Task 后签收」这条链路现在建不起来。
3. **签收需要而拿不到的信息**：Workflow 运行的必需输出登记在内存的 `ProjectArtifactStore`
   （`artifactRefs` 只在 `source: 'memory'` 可见），不落宿主 assets；content/research Task 的
   既有交付检查要求关联 asset 文件。所以「Workflow 批次成功 → 生成候选交付资产」这一步还不存在，
   AT38 的 Workflow 格用 general Task 验证门禁本身。候选交付的生成属 Loop 启动入口那一轮。
4. **投影里的 `paused` 给不出「等谁决定」**：库投影没有 pendingReview（内存才有），stored 状态
   只能如实给条目状态 `waiting_review`。这不是缺陷（投影就是读不到），但管家在跨实例场景
   拿不到候选摘要——决定必须由能推进该运行的实例侧发起。

## 10. 需要主控做的接缝

1. **MCP 工具面登记**（待用户决定后一行开关式接入）：把四个名字加进 `ADE_BOT_TOOL_NAMES` 与
   `ADE_BOT_TOOL_DEFINITIONS`、动作 id 加进 `shared/execution-authorization.ts` 的
   `ADE_MCP_ACTIONS` 与交互式授权规则、`shared/ade-tool-labels.ts` 补标签、并更新
   `bot-tools.test.ts` / `ade-tool-labels.test.ts` 的闭清单断言。宿主侧（校验、分派、执行器）
   已就绪，`executeBotTool` 会自动接住。
2. **生产装配**：`createUtilityRuntime` 里已有 `agentSessions`、`dataDir`；需要一份生产用的
   执行器注册表与按项目授权清单来源，组装成 `WorkflowHostDeps` 传给 `createBotToolHandlers`
   （现签名已支持可选 `workflowHostDeps`）与未来的 Project Loop。
3. **Kit 来源与 Loop 启动入口**：按任务书明确不做。Loop 调 `getProjectWorkflowHost(...,
   deps).coordinator.startRun(...)` 即与工具找到同一实例。
4. **deriveRun / 派生修订的 Task 归属**（§9.1/9.2）：需要 workflow 层在派生入口接受 taskId，
   或宿主约定派生一律走 `startRun({ parent, taskId })`。
5. **候选交付生成**（§9.3）：批次 succeeded 后把运行产物落成宿主 assets 并绑定 Task，
   AT38 门禁之外的既有交付检查才能真正跑在 Workflow 任务上。

## 11. 没验证的范围

- 真实 CLI / 真实费用：全部测试用假驱动与 `free` 计费授权，没有产生任何真实费用，
  没有调用真实 Agent（任务书纪律）。
- 按量付费（pay_as_you_go）路径下的费用预占去向：AT09 的「费用预占」格用的是免费计费的
  0 元凭证 + 回执意图；按量预占（`production_cost_reservations`）的取消去向由
  `v15-05a-delegation-port.test.ts` 既有用例守护，本轮未重复构造。
- 多进程并发（两个真实进程竞争）：05B 的 `db-migration` / `v15-05b-run-records` 已覆盖，
  本轮未重复。
- 管家对话端到端（模型真的调用这四个工具）：工具面未登记（决定 1），MCP 层不可达，
  端到端要等登记后才能测。
- Windows / 非 macOS 环境。

## 12. 主控复审修正（2026-12-19，集成分支）

工人的 5 笔提交经 `edaf14f` 合并进 `feat/v1.5-05-ade-execution`。我逐条对照代码复审了登记处、四个工具、AT38 门禁与 AT09 的时序：装配与测试扎实，下面 4 处修正、2 条补充用例、几条决定的核对结论。

### 12.1 修正

1. **`deriveRun` 现在带父运行的归属 Task**（`src/utility/workflow/run.ts`，协调器层，工人不能改的冻结文件；缺口是我在 05B 集成时留下的）。`RunRecord` 新增 `owningTaskId`（启动时挂载的真实 Task，没有则 null），`deriveRun` 派生修订时沿用。之前派生的修订落库 `task_id` 为 null，经真实端口一律 `TASK_NOT_FOUND`——工人在 §9.1 如实报告了这个缺口，§6.3 的时序因此只能把新修订挂在另一个 Task 上。
2. **AT38 门禁改为「没有在途运行 + 最近的一次运行成功」**（`src/utility/db/task-lifecycle.ts`）。工人原来的规则是「Task 名下所有运行都必须 succeeded」（决定 6），理由是派生修订不挂回 Task；修正 1 之后这个前提不成立，而原规则会让一个曾经取消或失败过的 Task 永远不能签收——规格 §7.1 写的是「终态后重跑创建关联新运行」。现在：只要有运行处于 `running` / `paused` / `cancelling` 就不签收；否则看登记时间最近的一次运行，它必须 `succeeded` 且批次覆盖对得上；更早的运行（旧修订取消、失败，或被派生修订取代）不再单独拦。
3. **越权的写操作被拒后写审计**（`src/utility/bot/tool-handlers.ts`）。工人原来不写，并有用例钉住「0 条」。仓库里其它被拒的流转（`task.review_blocked`、`task.transition_blocked`）都留痕；管家拿着不属于本项目的运行标识来取消、转达决定、重试，是事后要能查到的事。审计记在调用方自己的项目下，只带调用方给出的运行标识，不带任何状态；只读的状态查询不记。顺带把三个写操作里的作用域核对挪进了 `try`（库已关闭时同样如实返回错误，不抛出未处理的异常）。
4. **重试工具不再有编造的缺省状态**。原实现 `item?.state ?? 'running'` 在查不到条目时会报一个并不存在的 `running`；实际走不到（协调器会先拒绝），但缺省值本身不诚实，改为重试被接受后如实取条目的状态。

### 12.2 补充的用例（工人没覆盖的）

- `deriveRun 派生的修订挂在父运行的 Task 下：运行行带 task_id，agent 节点在同一个 Task 名下建子运行`、`父运行没有挂载 Task 时，派生的修订同样没有归属 Task`
- `旧修订取消或失败、新修订成功：以最近的一次运行为准，两条入口都放行`、`更早的运行还没落定：即使之后登记过一次成功的运行，也先不签收`、`最近的一次运行失败：更早的运行成功过也不能签收`、`第一次成功、第二次执行中：不能拿第一次的结果提前签收（两条入口）`
- `旧修订取消、解除停止阻断后在同一个 Task 上派生新修订：旧修订的迟到回执不改写新修订，签收以新修订为准`（端到端：真实端口 + 假驱动。工人 §6.3 的时序因为停止阻断没解除，只能把新修订挂到另一个 Task 上；这条走的是修正 1 之后的同一条路。注意其中一个事实：迟到的回执到了、运行时也确认停手之后，那次委派在 ADE 的账上如实记为 `succeeded`——它确实跑完了；Workflow 层的旧修订仍是取消、不登记产物，结果没有被用上）
- 工人的 `迟到回执不覆盖新修订` 用例末尾补了签收层的断言：旧修订所在的 Task 不可签收，新修订所在的 Task 以新修订为准。
- **按量付费下调用进行时取消的费用预占去向**（工人在 §11 如实列为未验证）：预占在取消时不释放；迟到的回执到达后，端口记一张金额未知的凭证并绑到预占上，预占留在待对账，不能再按「未扣费」释放（与 WF-06 同一条规则）。这条用例我第一次写时漏设了项目的日 / 月预算，端口在调用发出之前就以 `COST_RESERVATION_FAILED` 拒绝——行为是对的，是用例装配错了。

复审方点名的五个 AT38 场景，对照如下：

| 场景 | 用例 | 结果 |
|---|---|---|
| 第一次成功，第二次失败 | `最近的一次运行失败：更早的运行成功过也不能签收` | 拒绝 |
| 第一次成功，第二次执行中 | `第一次成功、第二次执行中：不能拿第一次的结果提前签收` | 拒绝，两条入口都是；理由指向在途的那一次 |
| 第二次成功，第一次的迟到回执返回 | `同一个 Task 上的修订替换…`；工人的 `迟到回执不覆盖新修订` + 签收断言 | 新修订的条目状态、批次与产物不变；签收以新修订为准 |
| 最新运行成功，但必需产物缺失 | 门禁只看得到库里的投影：缺必需产物的条目停在 `needs_review`，批次不是 `succeeded`，拒绝（状态用例 `at38-needs-review`） | **只验证到投影这一层**。产物是否真的登记进宿主（现在是内存里的 `ProjectArtifactStore`）这一轮门禁看不到，要等候选交付生成 |
| 普通 Task 不受 Workflow 签收规则误伤 | `无回归` 两条 + 既有的签收与交付测试 7 个文件 54 条 | 通过 |

### 12.3 变异检查（针对上面的修正）

| 去掉的行为 | 失败的用例 |
|---|---|
| `deriveRun` 不带归属 Task | `deriveRun 派生的修订挂在父运行的 Task 下…` |
| 门禁不看在途运行 | `更早的运行还没落定…` |
| 门禁看最早的一次运行而不是最近的 | `旧修订取消或失败、新修订成功…`、`最近的一次运行失败…` |
| 越权写操作不记 blocked 审计 | `越权一律拒绝且不泄露状态…` |

### 12.4 工人的决定，核对后的结论

- **决定 1（四个工具不登记进管家工具面）：确认，何时接入留给你定。** 我核实了理由：会话适配器指纹 `sessionAdapterConfigDigest` 包含管家工具名清单，加四个名字会让已验证的会话记录全部失配、需要重新握手一次。接入时还有一条要一起定：`workflow.decision` 与 `workflow.retry` 应保持 `needs_approval`，只把 `workflow.status` 和 `workflow.cancel` 设为 `allow`——「工具只是转达、不代替人做决定」要靠宿主在调用时要求人确认来保证，不能只靠工具描述。授权规则表对未登记的动作默认就是 `needs_approval`；接入时要再核对 `decideExecutionAuthorization` 对它的处理（这一句是我对规则表的解读，没有实测）。
- **决定 6（所有运行都成功才放行）：已被修正 2 取代。**
- **决定 10（AT09 用 `startRun` 带 `parent` + 显式 taskId）：用例保留。** 它如实构造了「旧修订的迟到、新修订在跑」的时序，并顺带钉住了 REL-10 的同 Task 拒绝；修正 1 之后 `deriveRun` 也能走通同一条路，补了上面两条用例。
- **§9.3 的范围收窄要原样带给用户**：Workflow 运行的必需输出只进内存的 `ProjectArtifactStore`，不落宿主 assets，所以 AT38 的 Workflow 一格只能用 general 任务验证门禁本身。content / research 任务承载 Workflow 运行时，既有的交付检查会因为「没有关联产物」拒绝签收——「批次成功 → 生成候选交付」这一步还不存在，属于 Loop 启动入口那一轮。
- **登记处的授权清单只在创建时取一次**（`authorityFor(projectId)`），之后项目授权变了要 `dispose` 重建才生效。工人的报告没提；生产装配时要定谁负责重建。

### 12.5 复审后实际运行的命令

~~~sh
pnpm vitest run src/utility/__tests__/v15-05c-*.test.ts
# Test Files 4 passed (4); Tests 36 passed (36)     ← 工人 28 条 + 复审补充 8 条
pnpm vitest run src/utility/__tests__/v15-05c-*.test.ts src/utility/__tests__/bot-tools.test.ts src/utility/__tests__/board-and-lifecycle.test.ts src/utility/__tests__/rel-10-stop-task-gates.test.ts src/utility/__tests__/v15-02-delivery-check.test.ts src/utility/__tests__/hc-04-delivery-contract.test.ts
# Test Files 9 passed (9); Tests 79 passed (79)
pnpm vitest run src/utility/__tests__/v15-04-cancel.test.ts
# Tests 13 passed (13)     ← 含 WF-07 的 4 条；集成分支上 unresolvedCalls 可空，用例按可空读
pnpm run typecheck                                       # 0 错误
pnpm test                                                # 全量的结果记在集成分支的证据文档 §6
~~~

### 12.6 第五轮复审修正 WF-11：同一毫秒登记的运行按登记先后取最近的一次（主控，2026-12-19，`fix/v1.5-05-review-wf09-12`）

- **问题**：§12.2 的修正 2 让门禁取「最近的一次运行」，取法是 `listWorkflowRuns({ taskId })` 的最后一条。列表按 `created_at, id` 排；登记时间只精确到毫秒，运行标识由请求标识拼出来，字典序与登记顺序无关。同一毫秒里先登记的成功、后登记的失败，如果先登记的标识字典序更大，最后一条就是成功的那次——签收了旧的版本。
- **改成**：`listWorkflowRuns` 按 `created_at, rowid` 排（`src/utility/db/workflow-runs.ts`），与库里其它列表的写法一致。门禁代码没动。
- **用例**（`v15-05c-at38-acceptance.test.ts`，12 → 14 条）：夹具的 `registerRun` 增加 `createdAt`，把两次运行摆进同一毫秒；先登记的 requestId 以 `z` 开头、后登记的以 `a` 开头。直接完成：先成功后失败 → 拒绝，理由指向后登记的那次（r2，`failed`）；先失败后成功 → 放行；列表按登记先后返回。人工验收：先成功后部分成功 → 拒绝，Task 停在 `review`；没有父运行、修订号相同的独立重跑，先失败后成功 → 放行。变异（在 `f7cc30a` 上做）：排序退回 `created_at, id` → 两条都失败，后登记的那次失败或部分成功，Task 却被签收。
- **没有改的**：`agent-sessions.ts`、`work-order-acceptance.ts`、`work-orders.ts` 等处还有按 `id` 或者不带兜底排序的列表。它们不在签收链路上，要不要同样的兜底没有逐个评估。
