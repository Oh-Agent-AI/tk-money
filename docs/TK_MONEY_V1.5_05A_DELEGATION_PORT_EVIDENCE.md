# V1.5-05A · 真实委派端口 · 交付证据

任务书：`.zcode/briefs/v1.5-05a-delegation-port.md`（唯一依据）。工作分支 `feat/v1.5-05a-delegation-port`（基于 `caffccb`），全部改动只在该 worktree 内。

## 1. 交付物

| 文件 | 内容 |
|---|---|
| `src/utility/workflow/ade-execution-port.ts` | A1：接口扩展（向后兼容）。请求新增可选 `signal`、`operationKey`；结果新增可选 `usage`（未知保持未知，`costUsd` 为 null）；新增 `AgentDelegationStopReport`（带 REL-10 四类处置）、`AgentDelegationInspection`、`DelegationRefusedError`（`dispatched=false` + 稳定 `code`，消息带 `[CODE]` 前缀）、`cancelAgent?` / `inspectAgent?` 可选生命周期方法。04 的模拟端口无需改动（现有用例全部继续通过）。 |
| `src/utility/executor/workflow-agent-delegation.ts` | A2：真实端口 `WorkflowAgentDelegationPort`。按「归属 Task 准入 → Runtime 选择（验证记录 + 费用授权）→ 费用闸门与预占 → 建 agent_runs 子运行 → openForRun/send → 输出校验 → 结账/终态」执行；`cancelAgent` 走 `stopRun` + `classifyAgentRunStop`，`unconfirmed`/`in_flight` 落 `setAgentRunStopBlock` 且不报告已停止。不创建任何 Task，不修改 run.ts / receipts.ts / schema.ts / guardrail-engine.ts / task-executor.ts / generic-agent.ts / agent-session/service.ts。 |
| `src/utility/__tests__/v15-05a-delegation-port.test.ts` | 端口层回归 18 条（AT16 / AT34 / AT36 端口部分、三种 Runtime 选择、费用闸门、budget、输出校验、usage、归属 Task 准入、生命周期归属）。 |
| `src/utility/__tests__/v15-05a-coordinator-integration.test.ts` | 端到端 2 条：真实端口注入 `WorkflowRunCoordinator` 跑通一个 agent 节点（产物 + 回执执行引用可追溯）；拒绝场景确认协调器留下 `intent_only`（已知集成缺口，观察并登记）。 |
| `docs/TK_MONEY_V1.5_05A_DELEGATION_PORT_EVIDENCE.md` | 本文件。 |

## 2. 实际运行的命令与结果

环境前缀（每条命令都带）：
`export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"`

### 2.1 类型检查

```
pnpm run typecheck
```
结果：`typecheck:node` 与 `typecheck:web` 均通过（无输出即无错误），退出码 0。

### 2.2 模拟执行（假驱动 + 真实 AgentSessionService）

```
pnpm vitest run src/utility/__tests__/v15-05a-delegation-port.test.ts
→ Test Files 1 passed, Tests 18 passed

pnpm vitest run src/utility/__tests__/v15-05a-coordinator-integration.test.ts
→ Test Files 1 passed, Tests 2 passed

pnpm vitest run src/utility/__tests__/v15-05a-delegation-port.test.ts src/utility/__tests__/v15-05a-coordinator-integration.test.ts
→ Test Files 2 passed, Tests 20 passed
```

未跳过任何用例（无 it.skip / 无平台分支 / 未放宽断言）。

周边回归（接口扩展是加法，核对旧消费者不受影响；未跑全量 `pnpm test`）：

```
pnpm vitest run v15-04-run v15-04-cancel v15-04-receipts v15-04-compile v15-04-approval
                  v15-04-authority v15-04-threads v15-04-request-boundaries
                  rel-07-usage-budget native-session-executor   （各自完整路径）
→ Test Files 10 passed, Tests 70 passed
```

### 2.3 变异检查（去掉行为后哪些用例失败）

对 `workflow-agent-delegation.ts` 逐项临时移除行为再跑两个 05A 测试文件，每次跑完恢复原件（备份/恢复用 /tmp 拷贝，未用 git stash / reset）：

| 变异 | 失败的用例 |
|---|---|
| M1 去掉归属 Task 的状态与停止阻断准入（只留存在检查） | 「占位符、其他项目、已取消与已完结的归属 Task…」「AT34：取消在途委派…」（共 2 条） |
| M2 只去掉停止阻断准入 | AT34（1 条） |
| M3 去掉会话适配器验证新鲜度闸门（视为永远已验证） | 「AT16：验证记录过期或指纹变化」「只给 requires 而没有任何已验证候选」「preferred 被拒才用 fallback…」（3 条） |
| M4 去掉能力映射拒绝（任何 requires 都放行） | 「requires 里出现没有任何验证记录能支撑的能力名…」（1 条） |
| M5 整体绕过费用闸门（恒放行 free） | AT16 撤权 2 条、费用闸门 1 条、budget 1 条、按量付费 2 条（共 6 条） |
| M6 去掉「停止阻断下迟到的回合结果不作为成功登记」 | AT34（1 条） |
| M7 `cancelAgent` 分类后不落停止阻断 | AT34（1 条） |
| M8 未知费用记 0（costUsd=0） | 「指定单个 Runtime…」「按量付费：…完成后按会话用量结算或保持待对账」（2 条） |
| M9 去掉输出校验（恒通过） | 「返回值不符合节点声明…」（1 条） |
| M10 调用发出前失败不释放预占 | 「按量付费：调用发出之前失败释放预占…」（1 条） |
| M11 跳过 `reserveProduction` | 按量付费 2 条 |
| M12 `cancelAgent` 虚报已确认停止（不经 stopRun） | AT34（1 条） |
| M13 `cancelAgent`/`inspectAgent` 不核对 `triggeredBy` | 生命周期入口用例（1 条；首轮该用例只用不存在的引用测不出，已补强为「别的入口创建的真实运行」后重测） |

### 2.4 真实执行（与模拟分列）

本机唯一真实可用 Runtime：Codex（`/usr/local/bin/codex`，codex-cli 0.178.0，ChatGPT 登录，darwin 24.6.0）。执行器是一条未提交的一次性证据脚本（`src/utility/__tests__/v15-05a-real-codex.evidence.test.ts`，跑完已删除，避免进入全量回归）：

```
pnpm vitest run src/utility/__tests__/v15-05a-real-codex.evidence.test.ts
→ Test Files 1 passed, Tests 1 passed（16.0s）
```

真实链路（全部走真实组件，未放宽任何检查）：

1. **真实会话适配器握手探测**（`ensureSessionAdapterVerified(force)`，不发 prompt、不调用模型、无费用）：`status=verified`，四步全过（passport / start / close / process_exit），`adapterVersion=codex-app-server-session/v2`，`mcpAttached=true`，`hostMcpStatus=ready`，耗时 5.1s。验证记录经宿主 API 落库，指纹与端口准入使用的 `freshSessionAdapterVerification` 一致。
2. **经真实端口执行一个只读节点**：goal = 读取临时夹具文件并按输出声明返回 JSON（夹具含三行要点，仅存在于文件中，提示词里只有路径）。归属 Task 为真实 `createTask` 产生的 research 任务，费用授权为订阅口径（`cli_codex`）。
   - `executionRef = run_f518bea3a7d3`，`runStatus=succeeded`，`runtimeId=cli_codex`，`triggeredBy=workflow_delegation`
   - 会话：`purpose=task_run`，`runtimeId=cli_codex`，原生会话 id `01a28e2a-91c3-73c0-bc6e-743dae6a4ab0`
   - 模型：`gpt-6.1-terra`；耗时 10.7s（回合 7.4s）
   - 输出：`{"report":"夹具文件的三行要点：真实端口、只读沙箱、输出 JSON。"}`，通过 `{report: string}` 声明校验
   - 用量：`costStatus=unknown`，`costUsd=null`（未知保持未知），`model=gpt-6.1-terra`；session.log 里真实 tokenUsage：本回合 15,284 tokens（其中缓存读 15,088），总累计 30,470
   - 账本：1 条 `costSource=subscription`、`amountUsd=null` 的自动化凭证（「订阅额度内的委派调用，费用无法分摊，保持未知」）；无按量预占（订阅口径不预占）
   - 费用结论：无美元扣费发生；消耗的是 ChatGPT（plus）订阅额度，宿主账本按未知如实登记，未记 0
3. **只读保障（查清的事实）**：Codex 驱动固定 `approvalPolicy: 'never'` + `sandbox: 'read-only'`（codex-app-server-session.ts），审批请求一律拒绝；宿主 MCP 工具的授权由 `buildSessionExecutionAuthorization` 按归属 Task 的执行契约决定——workflow Task 没有 generic_agent 工作区契约时不产生任何 file.write/workspace 写规则，未知名单动作 needs_approval。端口本身不挂任何额外工具，管家五工具作用域未动。

AT36 的「两个真实 Runtime 交接」本轮验不了：本机没有第二个真实 Runtime（zcode headless 缺默认模型、DSH 缺密钥、claude/gemini/agy/mcode 未安装）。第二个 Runtime 在端口层与端到端均用假驱动模拟（真实 `AgentSessionService` + 注入驱动），两个 Runtime 各自使用独立验证记录与独立会话，越权读取用例（跨项目归属 Task）已覆盖。

## 3. 自己做的、规格没写明的决定（逐条附理由）

1. **归属 Task 状态口径 = `todo` / `running`**（其余 `needs_you`/`review`/`failed`/`done`/`cancelled` 一律拒绝）。理由：`todo` 是计划确认后等待派发的已审批状态，`running` 是已被 Project Loop 认领；`needs_you`/`review`/`failed` 在等人工处理，`done` 已签收完结，继续委派要么绕过人工门禁要么在已了结的承诺上追加执行。恢复执行先走 `transitionTask` 回 `todo`。口径写在常量注释里。
2. **能力映射**：现有验证记录（REL-06 会话适配器验证）唯一真实含义是「该适配器被验证过能建立并可靠结束一次原生会话」，因此它只支撑一个能力名 `agent_session_execution`；`requires` 里出现任何其他能力名（如结构化生成）一律 `CAPABILITY_UNSUPPORTED` 拒绝并点名缺口；`requires` 为空也允许（只需验证记录 + 费用授权）。理由：不虚构「验证记录能支撑业务能力」。
3. **Runtime 选择顺序**：显式单个 → 只有一个候选；`{ preferred, fallback }` 按数组顺序 preferred 在前 fallback 在后（`KitAgentRuntime` 的 preferred/fallback 是数组，见 §5 事实修正）；省略 runtime → 按 `AGENT_SESSION_RUNTIMES` 登记顺序遍历常驻会话驱动，确定性取第一个合格者。理由：登记表顺序稳定、可复现，不引入随机或「最空闲」这类无依据策略。
4. **fallback 触发边界**：候选级拒绝（验证缺失/指纹变化、能力不支撑、运行时不在授权名单）才尝试下一候选；项目级拒绝（计费未确认、授权撤销、上限用尽、待对账、预算不可保证）直接终止整笔委派，不试 fallback。理由：项目级结论对每个候选相同，逐个重试只会产生噪音；同时满足 AT16「不退回别的 Runtime」——授权撤销时即使声明了 fallback 也不退回（有专项用例钉住）。
5. **resumable CLI（cli_zcode）不认**：它没有会话适配器验证机制（`sessionAdapterFingerprint` 为 null），端口直接拒绝。理由：只认已验证的，不得凭 Runtime 名字默认放行。
6. **budget 规则**：`budget` 读作这一笔委派的美元上限。按量付费：授权的单次可信上限（=预占额）必须 ≤ budget，否则 `BUDGET_NOT_GUARANTEED` 拒绝，预占金额不缩水（不按 min 预占）；订阅计费的单次费用没有美元上界，声明了 budget 就拒绝；免费计费费用恒为 0，任何正数上限都满足。理由：无法保证的上限必须拒绝（任务书示例两条都指向按量付费）；订阅的拒绝是保守且可回退的（去掉节点 budget 或换授权口径即可），宁缺毋滥。
7. **预占时序**：先建 `running` 的 agent_run，再 `reserveProduction`（带 runId——护栏要求预占的 run 处于 running 且 task/run 一致）；预占失败 → 运行落 `failed` + `DelegationRefusedError`（保留失败运行行作为拒绝证据，不留 running）。理由：runId 维度让预占与子运行可互查；失败的运行行是「尝试过且被拒」的账面证据，与 AT16「没有留下 running 的 run」一致。
8. **三结局的账务口径**：回合 `end_turn` → 记账（免费=已知 0；订阅=未知；按量=费用已知则按实际结算，未知则绑定未知金额凭证、预占保持待对账）；`timeout`/`unknown`/驱动失败/被取消 → 不记账，按量预占原样保留待对账；明确未发出（会话打开失败、发出前取消）→ 释放预占（账本规则：只释未绑定凭证的预占，过期预占需 confirmNotCharged，沿用 caffccb 修好的规则不放宽）。记账一律发生在运行行落终态之后（`recordActualCost` 拒绝 running/queued 的 run）。理由：与 05 之前刚修好的预占/凭证规则和 manager 调用同口径，「成功→结算」在费用已知时成立；费用未知时按 REL-07 不记 0、保持待对账。
9. **operationKey**：`request.operationKey` 优先；未提供（当前 run.ts 就不传）时按协调器同一规则推导（`delegate:<nodeId>` + `<runId>/<itemId>/<nodeId>` + 与 invokeAgent 相同字段的请求摘要），保证重试幂等与未来主控传键后的一致。理由：预占幂等键必须跨重试稳定；推导规则与 run.ts 逐字段对齐，主控显式传键后可删掉推导分支。
10. **委派与图运行的关联承载（本轮无迁移）**：用现有列承载——`agent_runs.task_id`（归属 Task）、`triggered_by='workflow_delegation'`（来源值）、`input_version`（goal/inputs/acceptance/revision 摘要）、`agent_session_run_links.workDir=<dataDir>/runs/<runId>`、按量预占的 `operation_key`（内嵌 `delegate:<nodeId>` 与 `<workflowRunId>/<itemId>/<nodeId>`）及凭证 `evidence_ref=operationKey`。`workflowRunId/itemId/nodeId` 没有一等列，要一等查询需主控加迁移（见 §6）。
11. **停止阻断下迟到的结果不作为成功登记**：`cancelAgent` 判为 `unconfirmed`/`in_flight` 落阻断后，若在途回合随后带着正常结果回来，端口不把它登记成成功——运行落 `failed`、结果不登记、费用照实记账（供应商确实完成了调用）、抛普通错误交对账。理由：REL-10「未确认期间不得虚报完成」；AT34 有专项断言（该行为由测试反向发现并钉住）。
12. **输出校验口径**：复用 `isScalarSchema`；非标量 SchemaRef → 整个返回值即端口值（须已定义且非 null）；标量（string/number/boolean/integer/positiveInteger）→ 从返回对象同名字段取值并做类型检查（positiveInteger 要求正整数）；`outputs` 为空 → 不校验。产物不在端口层落 host 资产（`artifacts` 省略），图层登记仍由协调器的 `ProjectArtifactStore` 负责。理由：与图内 `extractStepOutputs` 的端口组织语义一致，端口只做「符合声明」的门禁。
13. **生命周期归属**：`cancelAgent`/`inspectAgent` 只处理 `triggeredBy='workflow_delegation'` 的运行，其余返回 null。理由：executionRef 是端口自己的引用语义，不冒充能停别的入口创建的运行（有用例钉住）。
14. **`DelegationRefusedError` 消息带 `[CODE]` 前缀**：与 `manager-cost-gate` 的拒绝消息同口径，宿主与对账可以直接从错误文本检索稳定拒绝码。
15. **端到端测试的归属 Task 装配**：run.ts 现在硬编码 `taskId = <项目>:task:<requestId>` 且 `StartRunOptions` 不可注入真实 Task；端到端用例把真实 `createTask` 产生的 Task 行 id 原地改成该占位值（临时关闭连接级外键检查，仅夹具装配），端口收到的就是协调器原样传来的 taskId。理由：不改 run.ts 的前提下让端口收到「协调器真实会传的值」；主控把 run.ts 接上真实 Task 后，此装配可整体删除。

## 4. 与任务书事实的出入（以代码为准）

- 任务书 A2 把 `{ preferred, fallback }` 写成标量偏好；实际 `KitAgentRuntime = string | { preferred: readonly string[]; fallback?: readonly string[] }`（数组）。按数组语义实现（preferred 逐个尝试、全被调用前拒绝才用 fallback）。
- 其余「已查明的事实」（端口 52 行、invokeAgent 约 804–847、占位 taskId 357 行、`AGENT_SESSION_RUNTIMES`、stop-result 各函数、`reserveProduction` 幂等规则、`freshSessionAdapterVerification` TTL 24h 等）逐条核对与代码一致。
- 实测补充：本机 Codex 驱动护照的适配器版本是 `codex-app-server-session/v2`（比文档示例的 v1 新），真实探测按宿主登记的同名常量核对一致后才落 verified。

## 5. 未验证的范围

- **AT36 的两个真实 Runtime 交接**：本机只有一个真实 Runtime（Codex），第二个用假驱动模拟；真实第二 Runtime（DSH/MCode/AGY/zcode/claude/gemini）的会话行为未验证。
- **桌面端（Electron UI）**未做任何手工操作；本轮全部是 utility 层命令行验证。
- **按量付费的真实扣费**：预占/结算/释放只在假驱动 + 真实账本下验证，未发生真实美元扣费（真实 Codex 只跑只读对话，订阅口径，费用未知保持未知）。
- **ACP 会话的宿主工具授权**在真实 ACP Runtime 上未验证（无安装）；其规则（无工作区契约 → 无写规则、未知动作 needs_approval）是代码事实，不是实测。
- **长图恢复/取消信号从协调器传入**：`request.signal` / `request.operationKey` 的真实来源要等主控改 run.ts；端口的信号处理只在端口层验证（cancelAgent 路径 + 信号触发 stopRun 的实现存在，但端到端信号注入未验）。
- **证据脚本已删除**：真实 Codex 那一次的完整控制台输出记录在 §2.4，脚本本体未随仓库提交（避免进入全量回归）。

## 6. 需要主控做的接缝

以下都在主控有权修改的文件里，端口侧已就绪、无需再改端口：

1. **`run.ts` invokeAgent 传键与取消信号**：`runMetered` 生成的 operationKey（约 759 行）与运行取消信号没有传进 `AgentDelegationRequest`。端口已支持 `request.operationKey` / `request.signal`（signal 触发时端口走 stopRun + REL-10 处置）。主控组装 request 时补这两个字段即可删掉端口里的 operationKey 推导分支（推导规则在 `resolveOperationKey`，与 run.ts 逐字段一致）。
2. **拒绝后的账本处理**：端口调用前拒绝（`DelegationRefusedError`，`dispatched=false`）时，`runMetered` 已落的意图会留下 `intent_only`（端到端第二条用例已确认观察到：item failed、`unresolvedCalls` 非空、账本 lookup 为 intent_only）。主控在 run.ts 捕获该错误后应 `resolveIntent`（外部确认未执行）或按对账路径处理；调用发出后的失败（普通错误）保持 intent_only 等对账是正确行为。
3. **真实 Task 接入**：`run.ts` 357 行的占位 `taskId` 换成 Project Loop 的真实 Task（端口会校验项目归属、todo/running 状态、停止阻断）。端到端用例里的「改 Task id」装配随之删除。
4. **数据库（可选）**：如需对「委派 ↔ 图运行」做一等查询，建议在 `agent_runs` 增加 `workflow_run_id`、`workflow_item_id`、`workflow_node_id`、`operation_key` 列（本轮未加迁移，避免与并行作业线冲突）。现有可查询路径：`triggered_by='workflow_delegation'` + 预占/凭证的 `operation_key`。
5. **并行作业线提示**：本分支未触碰 `run.ts` / `receipts.ts` / `graph.ts` / `confirmation.ts` / `schema.ts` / `guardrail-engine.ts` / `actual-costs.ts` / `task-executor.ts` / `generic-agent.ts` / `agent-session/service.ts` / `bot/` / `mcp/` / `task-lifecycle.ts`，合并无交叠。
