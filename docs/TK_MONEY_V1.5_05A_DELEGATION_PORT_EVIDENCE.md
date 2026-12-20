# V1.5-05A · 真实委派端口 · 交付证据

任务书：`.zcode/briefs/v1.5-05a-delegation-port.md`（唯一依据）。工作分支 `feat/v1.5-05a-delegation-port`（基于 `caffccb`），全部改动只在该 worktree 内。

**阅读提示**：§1–§6 是工人交付时的原始报告。主控复审发现交付里有一个费用控制漏洞和几处缺口，已修正；**以 §7「复审修正」为准**，被更正的条目见 §7.9。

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
## 7. 复审修正（主控，2026-12-19）

逐条验收交付后，在 `feat/v1.5-05a-delegation-port` 上追加一笔修正提交。§1–§6 是工人交付时的原始报告；下面每条都是交付里实际存在的问题，修正以本节为准。其中 §7.1 是费用控制漏洞，优先级最高。

### 7.1 按量付费的预占对费用闸门不可见（费用控制漏洞）

- **问题**：端口经 `GuardrailEngine.reserveProduction` 做预占，这个接口没有传授权 ID 的入口；而费用闸门统计已占用金额（`automationSpendSummary`）只算 `authorization_id IS NOT NULL` 的预占。于是端口的每一笔按量付费预占在闸门眼里都不存在：上限 5 美元、单笔 1 美元，连续十笔费用未知的委派全部放行。管家路径不受影响——它是直接插预占行并带上授权 ID 的。交付里的按量付费用例只测了一笔，所以没暴露。
- **怎么发现的**：我给「派发前第二次核对」加了「扣掉自己的预占」，做变异检查时去掉它用例照样通过——说明这笔预占根本没被计入。顺着查到了这里。
- **改成**：`reserveProduction` 的 `charge` 增加可选的 `authorizationId`，落到 `production_cost_reservations.authorization_id`，审计元数据一并带上；端口传入 `decision.authorizationId`。护栏的裁决规则（同一业务键幂等、过期未对账拒绝、预占冲突）一行没动。这是加法，生产代码里另一个调用方（复制桥）不传，行为不变。
- **用例**：端口层——上限只够一笔时第二笔在打开会话之前被 `COST_CAP_EXCEEDED` 拒绝，没有第二个会话、没有第二行运行；护栏层（`core-06-actual-costs.test.ts`）——带授权 ID 的预占计入已占用金额。
- **变异**：端口不传授权 ID → 1 条失败；护栏不落这一列 → 2 条失败。

### 7.2 订阅调用在途时不计数（更正决定 8）

- **问题**：决定 8 写「与 manager 调用同口径」，但在记账时点上不同口径：管家是**调用前**先记一笔未知金额的凭证，端口是**完成后**才记。订阅计费按「今日调用次数」限额，于是并行的那几笔互相看不见，能越过每日上限（超出的量等于并发数减一）。
- **改成**：订阅计费的委派在提示词发出前先记一笔未知金额的凭证（不带任务与运行维度——账本不收运行中的运行，这也是管家那样记的原因），完成后按操作键幂等，仍是同一凭证。记不上就不发（`COST_RECORD_FAILED`）：发出去了却不在账上，比拒绝更糟。
- **用例**：每日上限 1 次，第一笔挂在途，第二笔在发出前被 `COST_SUBSCRIPTION_QUOTA_EXHAUSTED` 拒绝；账上只有一笔、金额未知。变异：去掉发出前的记账 → 1 条失败。

### 7.3 握手之后、派发之前再过一次费用闸门（AT16 的补全）

- **问题**：费用闸门只在选 Runtime 时过一次，之后 `openForRun` 要等外部握手（真实 Codex 约 5 秒）。这段时间里授权被撤销，提示词照发。会话打开这个 `await` 之后只复查了取消信号。
- **改成**：`openForRun` 返回后再过一次闸门，不通过就按调用前拒绝处理（释放预占、运行落 failed、关会话、抛 `DelegationRefusedError` 带闸门的拒绝码）。核对时把本次自己刚预占的金额从已占用里扣掉，否则会被自己挤爆。
- **用例**：真实会话服务，在「会话打开之后、返回之前」撤权 → 提示词没有发出、预占释放、没有凭证；上限刚好够这一笔时第二次核对不会被自己的预占挤掉。变异：去掉第二次核对 → 1 条失败；去掉扣减 → 2 条失败。

### 7.4 调用发出后被打断时取 REL-10 的停止处置

- **问题**：只有外部取消信号会触发 `cancelAgent`。超时、驱动失败这些「调用发出后没有正常收尾」的路径只把运行行落成 failed，没有去取停止处置、也不落停止阻断——而会话服务自己在超时时不做停止确认。回合可能还在跑，同一归属 Task 上却可以立刻再派一笔。
- **改成**：`send` 抛错或返回非 `end_turn` 时，先 `cancelAgent` 取处置：未确认或在途未结算就落停止阻断（`cancelAgent` 既有逻辑），再把处置写进运行行。
- **用例**（把原来的超时用例拆成两种情形）：停手得到确认 → 不落阻断、会话关闭；关闭确认不了 → 落阻断，同一 Task 的下一笔被 `STOP_BLOCK_UNRESOLVED` 拒绝。变异：去掉取处置 → 失败。
- **实测中的一处更正**：假驱动超时后会话服务回的处置是 `confirmed`——它的回合已经结束，没有在途的东西可停。所以「超时必然落阻断」是错的；要不要落阻断由停止处置决定。

### 7.5 停止阻断检查改用任务级的现成函数

- **问题**：交付自己扫子运行上的阻断，漏掉了任务自身的 `blockedReason`（任务执行器的停止闸门会把未核实的停止写在 Task 上）。
- **改成**：用 `getTaskUnresolvedStopBlockReason(store, task)`，与任务执行器的闸门同一口径。用例：Task 自身带阻断、没有任何子运行被阻断时拒绝委派。变异：退回只扫子运行 → 1 条失败。

### 7.6 会话用完即关

- **问题**：一笔委派开一个会话，用完不关，全靠宿主 30 分钟的空闲回收。一个十节点的图会留下十个驻留的原生进程。
- **改成**：回合正常结束后关闭会话；停止已确认或已可靠隔离的也关；停止未核实的保留现场；派发前被拒的关掉那个没用过的会话。用例：成功后驱动已关闭。变异：去掉关闭 → 1 条失败；被拒后不关 → 1 条失败。

### 7.7 核对过、没有改的

- **非标量输出不做结构校验**：这个仓库的 Kit 设计是把结构校验交给图里的显式校验步骤（如 `story.validate`），没有中心化的 Schema 注册表。端口层不虚构一个。真实 Kit 必须自带校验步骤，否则真实模型的畸形输出会被当成产物登记——这要写进 Kit 编写规范。
- **提示词只给 SchemaRef 的名字、不给结构**：同上，没有注册表可查。结构由 Kit 的 `goal` 文本与 `acceptance` 负责。真实运行前这是 Kit 编写者必须处理的。
- **`budget` + 订阅计费一律拒绝**：保守且可回退，但意味着声明了 budget 的节点在订阅 Runtime（本机 Codex 就是）上一律跑不了。夹具 Kit 目前都没声明 budget，暂不阻塞。budget 在订阅口径下该怎么读，是一个待定的设计问题。
- **能力名只认 `agent_session_execution`**：三组夹具 Kit 的能力名（`video_generation` 等）在真实端口下一律被拒。这是如实的——没有任何验证记录能支撑它们。真实端口的双 Runtime 交接要用声明 `agent_session_execution` 的 Kit 来验。
- **ZCode 那条线给 `cli_zcode` 补了会话适配器验证机制**（`feat/zcode-runtime-channel`）。合并后 `sessionAdapterFingerprint('cli_zcode')` 不再是 null，端口在验证记录新鲜且已授权时会接受它——决定 5 的前提随之变化，合并时核对。

### 7.8 修正后的验证

环境同 §2。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node + web） |
| `pnpm vitest run`（05A 两个文件 + v15-04 九个文件 + 费用 / 护栏 / 执行器相关：core-06-actual-costs、cost-reservation-bridge、cost-reservation-rpc、fix-01-expired-reservation-reentry、db-migration-v23、cost-authorization、rel-07-usage-budget、native-session-executor、manager-cost-gate、bot-manager-cost） | 21 files passed，153 tests passed（`v15-05a-delegation-port` 由 18 条增至 23 条；`core-06-actual-costs` 增 1 条） |
| 全量 `pnpm test` | 未跑（合并进 `feat/v1.5-05-ade-execution` 之后统一跑） |

变异检查共 9 项（MA–MI），每一项都有对应用例失败，明细分列在上面各条里。做法同 §2.3：临时改源码、跑、从字节副本恢复。

### 7.9 对原始报告的更正

- 决定 8「与 manager 调用同口径」：记账时点上原来不同口径，已按 §7.2 改成同口径。
- §6 第 5 条「本分支未触碰 guardrail-engine.ts，合并无交叠」：复审动了 `guardrail-engine.ts`（§7.1，加一个可选入参）。
- 真实 Codex 那一次（§2.4）是在修正之前跑的，结论（只读、未知费用记未知、无美元扣费）不受这些修正影响；修正后没有重跑真实 Codex，合并后再跑一次并记进合并分支的证据。

## 8. 第五轮复审修正 WF-09 / WF-10（主控，2026-12-19，`fix/v1.5-05-review-wf09-12`）

复审对象 `871a8ef`。两条都是 P0，出在同一个间隙上：`openForRun` 等外部握手的那几秒。§7.3 已经在这段等待之后补过一次费用闸门，但只回答了「还放不放行」。握手窗口的打开方式：在真实会话服务外面套一层包装，`openForRun` 真正返回之后、交回端口之前执行一段回调。

### 8.1 WF-09 握手期间计费方式变了，仍用旧的决策发请求

- **问题**：第二次闸门放行，就带着第一次的决策往下走。免费时没有预占；握手期间改成按量付费，闸门仍然放行，提示词照发，这一笔不在任何预占之下。改成订阅同理：没有计数。
- **改成**：`recheckCostGate` 在放行时还要求是同一笔决策（`sameCostDecision`：计费方式、授权记录、预占金额都相同）。不同就返回 `COST_DECISION_CHANGED`，`executeAgent` 按调用前拒绝的同一套处置：释放预占、运行落 `failed`、关会话、抛 `DelegationRefusedError`。订阅的「发出前计数」排在这之后，所以也不会计数。
- **用例**（3 条，「复审修正 WF-09 / WF-10」）：免费改按量付费 → 拒绝、账上没有预占、提示词没发，重试（同一个操作键）先预占再发，只发一次；免费改订阅 → 拒绝、账上一笔也没有，重试先计数再发；计费方式不变但单次上限从 $1 降到 $0.5 → 拒绝，理由里写着前后两次决策（`预占 $1.00` / `预占 $0.50`），旧预占释放，重试按新上限预占。
- **变异**（在 `f7cc30a` 上做，还原后核对与提交一致）：放行即通过 → 3 条全失败；只比计费方式 → 「单次上限变了」失败；不比预占金额 → 没有用例失败（见下）。
- **决定**：判据含授权记录的标识，所以重新确认一份参数相同的授权也算决策变了，这一笔会被拒，重走一次即可。`reserveUsd` 的比较在现有流程里是冗余的——单次上限只能经 `confirmCostAuthorization` 改，每次都是一条新的 `costauth` 记录——没有独立的用例能杀掉它，留着做防御。

### 8.2 WF-10 握手期间这一步的能力授权被撤销，仍发请求

- **问题**：协调器在进入端口之前核对这一步的授权；端口在会话打开之后只复查取消信号和费用闸门。握手期间能力授权被撤销，端口不知道（授权清单在协调器手里），提示词照发。
- **改成**：`AgentDelegationRequest.beforeSend?: () => void`。端口在会话打开、取消复查之后、费用闸门之前调用它；抛错即 `PRE_DISPATCH_REJECTED`（释放预占、运行落 `failed`、关会话）。协调器的 `invokeAgent` 传「运行没有取消 + 这一步的能力授权还有效」。模拟端口不认这个字段，行为不变。
- **用例**：端口层 2 条——核对抛错 → 拒绝码 `PRE_DISPATCH_REJECTED`、消息带原始原因、提示词没发、驱动已关、预占 `released`、运行 `failed`；核对通过 → 它在会话打开之后、提示词发出之前被调用恰好一次。协调器 + 真实端口 1 条（`v15-05a-coordinator-integration.test.ts`）——握手期间撤销 `agent_session_execution` → 条目以 `AUTHORITY_REVOKED` 失败、`unresolvedCalls` 为空、子运行 `failed`、驱动没收到提示词；授权恢复后 `retryItem` 完成，只发一次。
- **变异**（在 `f7cc30a` 上做，还原后核对与提交一致）：协调器不传 `beforeSend` → 协调器层用例失败（条目是 `completed`）；端口不调用 → 端口层两条失败（「核对不通过」没有拒绝，提示词照发；「核对通过」里钩子没被调用）。
- **覆盖边界**：钩子到 `sessions.send` 被调用为止。`send` 内部把回合排进该会话的发送队列，`runTurn` 在几个微任务之后开始、开始后同步走到驱动；这一段里端口与会话服务都不再核对授权。取消在这一段由会话服务的「派发前查取消」兜住。会话服务对所有调用方都是这样，关掉这个缺口要在服务的派发路径上加钩子，属架构改动，这一轮没有做。

### 8.3 实际运行的命令

环境同 §2，在 `f7cc30a` 上。

~~~sh
pnpm run typecheck
# 通过（node + web，0 错误）
pnpm vitest run src/utility/__tests__/v15-05a-delegation-port.test.ts src/utility/__tests__/v15-05a-coordinator-integration.test.ts src/utility/__tests__/v15-05b-run-records.test.ts src/utility/__tests__/v15-05c-at38-acceptance.test.ts src/utility/__tests__/v15-05c-at09-cancel-timing.test.ts src/utility/__tests__/v15-05c-bot-workflow-tools.test.ts src/utility/__tests__/v15-05c-host-registry.test.ts src/utility/__tests__/db-migration-v40.test.ts src/utility/__tests__/v15-04-cancel.test.ts src/utility/__tests__/bot-tools.test.ts src/utility/__tests__/board-and-lifecycle.test.ts src/utility/__tests__/rel-10-stop-task-gates.test.ts src/utility/__tests__/v15-02-delivery-check.test.ts src/utility/__tests__/hc-04-delivery-contract.test.ts src/utility/__tests__/core-06-actual-costs.test.ts src/utility/__tests__/cost-authorization.test.ts
# Test Files 16 passed (16); Tests 174 passed (174)，53.60 s
#   ← v15-05a-delegation-port 由 24 条增至 29 条，v15-05a-coordinator-integration 由 5 条增至 7 条
pnpm test
# 2 既有失败 / 1976 通过 / 3 跳过，明细记在集成分支的证据文档 §6
~~~

变异检查共 7 项（WF-09 三项、WF-10 两项、WF-11、WF-12），六项有对应用例失败；做法是临时改源码、跑、`git checkout` 还原后核对与提交逐字节一致。

## 9. 第六轮复审修正 WF-13 / WF-14 / WF-15（主控，2026-12-19，`fix/v1.5-05-review-wf13-15`）

复审对象 `1106dc7`：§8 的两条通过；新报两条 P0，并指出 WF-01 / 07 / 09 / 10 / 13 / 14 都出在同一个间隙上，建议把派发前的检查收拢。三条都落在同一个位置：`openForRun` 返回之后、`sessions.send` 之前。

### 9.1 WF-13 归属 Task 已取消，仍然发送 Agent 请求

- **问题**：`requireDispatchableTask` 只在进入端口时查一次。握手期间 Task 被取消，端口不知道——§8.2 的 `beforeSend` 是协调器的回调，只看运行取消和能力授权。实测（审核方与我各自复现）：Task 是 `cancelled`，提示词发了 1 次，预占 `reserved`，Workflow 显示成功。
- **改成**：`requireDispatchableTask` 拆出 `inspectDispatchableTask`（返回「能承载」或拒绝码与原因），派发前再查一次。拒绝码沿用 Task 自己的：`TASK_NOT_FOUND` / `TASK_PROJECT_MISMATCH` / `TASK_NOT_DISPATCHABLE` / `STOP_BLOCK_UNRESOLVED`，消息前注明是会话打开之后才不通过的。
- **用例**（端口层 3 条）：握手期间取消 → `TASK_NOT_DISPATCHABLE`、提示词没发、驱动已关、预占释放、没有凭证、运行 `failed`；Task 还在取消状态时重试在打开会话之前就被拒；重新打开后同一个操作键重试，先预占再发，只发一次。进入待验收（general 任务）与等待人工（研究任务进不了待验收，用 `needs_you`）→ 同样拒绝。新增未核实的停止阻断 → `STOP_BLOCK_UNRESOLVED`。协调器 + 真实端口 1 条：条目以 `[TASK_NOT_DISPATCHABLE]` 失败、`unresolvedCalls` 为空、批次 `failed`，重新打开后重试完成只发一次。
- **没有做的**：Task 取消不传递给关联的 Workflow Run。端口只是不再发出新的 Agent 请求；工具步骤不看归属 Task，照常执行。复审建议在 Project Loop 接入时保证传递，已记进集成证据 §9。

### 9.2 WF-14 预占已经释放，Agent 仍继续执行

- **问题**：§8.1 的第二次闸门只重算授权，从不重读那笔预占。握手期间预占被人工释放：它已经不在已占用里，`recheckCostGate` 还按 `first.reserveUsd` 再减一次；授权没变，闸门放行，提示词照发。回执到了之后 WF-08 的保护把预占回到 `expired`——但这次调用本来就不该发出。实测：Task `todo`、预占已释放、提示词 1 次、Workflow 成功、回执后预占 `expired`。
- **改成**：新增 `heldForDispatch`。按量付费的预占必须原样在手里：存在、仍是 `reserved`、属于本项目和本次执行（项目、操作键、供应商、金额、运行、Task 逐项比对）、没过有效期、没绑定凭证；任一不满足就是 `COST_RESERVATION_LOST`，消息列出全部对不上的地方。`recheckCostGate` 改成只扣传进来的 `heldUsd`——也就是刚确认仍然有效的那一笔。审核流程图里费用决策排在预占前面，这里把预占放在前面：预占先失效时报的是具体原因，而不是闸门的「有待对账」；两种顺序的结果差别只有拒绝码。
- **顺带处理的一处**：过期的预占按「明确未扣费」释放。`releaseUnboundReservation` 的调用点都停在提示词发出之前，供应商没有被调用。之前过期的那笔释放不了（`releaseReservation` 对过期的预占要求明确确认），留在 `expired`：护栏不允许同一操作键重新预占，整个项目的按量付费调用也会被「待对账」挡住。现在带上 `confirmNotCharged`，审计记录里留下 `previousStatus: 'expired'`、`confirmedNotCharged: true`。
- **用例**（端口层 3 条）：被人工释放 → `COST_RESERVATION_LOST`、提示词没发、预占停在 `released` 且没有凭证，重试重新预占只发一次；过期 → 同样拒绝，预占释放而不是挂着待对账，重试可以重走；字段对不上 → 项目 / 操作键 / 供应商 / 金额 / 运行 / Task 逐个换掉，各自拒绝。协调器 + 真实端口 1 条：条目以 `[COST_RESERVATION_LOST]` 失败、意图了结、不产生凭证，重试重新预占只发一次。
- **走不到的一种情形**：「在途预占被绑上迟到凭证」。账本不允许给运行中的运行登记凭证（`请在执行结束后登记运行成本`），握手期间这笔预占的运行正是 `running`。`receiptId` 的核对照审核的表保留，没有单独的用例。

### 9.3 WF-15 派发前检查收拢到一处

- **改成**：`validateBeforeDispatch`——运行取消 → 归属 Task → 调用方的 `beforeSend` → Runtime 的验证记录仍然新鲜 → 预占 → 费用决策。任何一项不通过都是调用前拒绝，`executeAgent` 里的清理只有一个地方（去掉中断监听、释放没用的预占、落运行终态、关会话）。判据全部复用已有的，没有新增任何 Manager。运行取消的复查保持在最前面：它的处置不同（运行落 `cancelled`，不是 `failed`）。
- **顺带补上的一处**：「Runtime 仍可用」。验证记录之前只在选 Runtime 时查（`checkRuntimeCandidate`），握手期间过了有效期或指纹变了没人管。现在两处共用 `verificationProblem`。
- **变异检查时发现的缺口**：「会话打开之后取消信号才到」这道检查在收拢之前就有，一直没有用例——协调器层靠 `beforeSend` 里的取消核对兜住了，端口自己那道没人测。去掉它之后 53 条全过。补了一条：取消信号在握手期间到达 → `CANCELLED_BEFORE_DISPATCH`、提示词没发、运行落 `cancelled`、预占释放；去掉这道检查后，这条用例看到的是提示词发了出去再被打断（`stopReason=cancelled`）。

### 9.4 实际运行的命令

环境同 §2，在 `e2be364` 上。

~~~sh
pnpm run typecheck
# 通过（node + web，0 错误）
pnpm vitest run src/utility/__tests__/v15-05a-delegation-port.test.ts src/utility/__tests__/v15-05a-coordinator-integration.test.ts src/utility/__tests__/v15-05b-run-records.test.ts src/utility/__tests__/v15-05c-at38-acceptance.test.ts src/utility/__tests__/v15-05c-at09-cancel-timing.test.ts src/utility/__tests__/v15-05c-bot-workflow-tools.test.ts src/utility/__tests__/v15-05c-host-registry.test.ts src/utility/__tests__/db-migration-v40.test.ts src/utility/__tests__/v15-04-cancel.test.ts src/utility/__tests__/bot-tools.test.ts src/utility/__tests__/board-and-lifecycle.test.ts src/utility/__tests__/rel-10-stop-task-gates.test.ts src/utility/__tests__/v15-02-delivery-check.test.ts src/utility/__tests__/hc-04-delivery-contract.test.ts src/utility/__tests__/core-06-actual-costs.test.ts src/utility/__tests__/cost-authorization.test.ts
# Test Files 16 passed (16); Tests 185 passed (185)，53.88 s
#   ← v15-05a-delegation-port 由 29 条增至 38 条，v15-05a-coordinator-integration 由 7 条增至 9 条
pnpm test
# 2 既有失败 / 1987 通过 / 3 跳过，360.33 s，明细记在集成分支的证据文档 §6
~~~

变异检查 7 项（不再核对归属 Task、不再核对预占、不再核对验证记录、不再查取消、过期预占不按未扣费释放、不调用 `beforeSend`、不比费用决策），每一项都有对应用例失败；明细在集成分支的证据文档 §4.4。做法是临时改源码、跑、从字节副本还原后比对哈希——这一轮不再用 `git checkout` 还原：我在调试一条用例时用它还原过一次，把同一文件里没提交的用例改动一起撤掉了，重写了一遍。

## 10. 第七轮复审修正 WF-16（主控，2026-12-20，`fix/v1.5-05-review-wf16`）

复审对象 `55a5240`：§9 的三条通过；追加并发测试报了一条 P0——已有运行的费用预占可能被另一次失败的委派释放。

### 10.1 同一业务键的预占归属

- **问题**：护栏 `reserveProduction` 对同一业务键的活跃预占是「参数一致就复用」，比较的字段里有 Task、账号、SKU、工具、供应商、金额、上限凭证，**没有运行**。端口 `reserveProductionCost` 只取出 `reservationId`，不看 `reservationReused`。于是并发的第二笔委派（同 Task、同操作键、同 Runtime）拿到的是第一笔正在用的预占；它走到派发前核对，§9.2 的 `heldForDispatch` 发现运行对不上，报 `COST_RESERVATION_LOST`——然后按统一清理把这笔预占释放了。释放的是在途那笔的预占；第三笔再来就是一笔新预占，同一笔逻辑操作被调用两次。实测（修复前）：后来的一笔报 `COST_RESERVATION_LOST`，被拒之后账上一笔在途预占都不剩。
- **改成**（审核给的最小方案，两处，不动架构、不加表）：
  1. `reserveProductionCost`：`reservation.allowed` 但 `reservationReused` 的，直接拒绝 `COST_RESERVATION_IN_USE`，消息带上那笔预占的标识。这发生在建运行行之后、打开会话之前——不开会话、不留会话。
  2. `releaseReservation` 增加可选的 `expectedRunId`：在释放事务内、读完行之后核对，行上的运行与它不一致就抛错、回滚，什么也不改。「已经释放」的短路放在归属核对前面：重复调用不报错，也不改变状态。端口的 `releaseUnboundReservation` 改为传入自己的 `runId`，不再自己先读一遍预占——归属、凭证、状态都在事务里核对，只有一处判据。人工释放（费用面板、IPC、管家工具、复制桥）不带 `expectedRunId`，行为不变。
- **触发面的一处更正（2026-12-20）**：这一条原先写着「触发面比审核说的宽：`retryItem` 不看条目上结果未明的调用，重试同一个步骤会走到端口」。那是我读代码得出的判断，没有实测，现撤回。WF-16 的协调器用例直接调用 `fx.port.executeAgent()`，没有经过 `retryItem()`；而协调器的 `runMetered` 在派发前先按同一个键查回执账本，上一笔只有意图、没有回执时，没有对账器就抛 `OutcomeUnknownError`，到不了端口，有对账器则由对账结论决定。正常协调器重试路径在同一状态下能否触发同样的问题**没有验证**，后续补真实重试路径用例。上面两处端口修复与端口层用例不受影响。
- **用例**（端口层 4 条，「复审修正 WF-16（同一业务键的预占归属）」）：
  - 同一业务键并发：第一笔在途（假驱动的回合停住直到测试放行），第二笔以 `COST_RESERVATION_IN_USE` 被拒，只有一个会话；放行后第一笔照常完成，提示词只发了 1 次。
  - 第二笔被拒时第一笔的预占原样保留：同一笔、仍 `reserved`、运行与金额没变、没有凭证、没有释放审计。
  - 第一笔完成之后再来一笔（假驱动不带用量，预占绑着金额未知的凭证）：同样被拒，不重复调用。
  - 第一笔被打断、预占留着待对账之后重试：先被 Task 的停止阻断挡下；解除阻断后端口拒绝，预占不动；对完账之后护栏拒绝已结算的业务键。自始至终只有一次调用。
  - 协调器 + 真实端口 1 条（`v15-05a-coordinator-integration.test.ts`）：协调器派出的在途委派，用协调器生成的同一个操作键再派一次——端口拒绝，在途那笔的预占不动，整条运行只发生一次调用。
  - 数据库层 1 条（`core-06-actual-costs.test.ts`）：别的运行带着归属声明来释放 → 事务内拒绝，状态、凭证、审计都不动，同一业务键仍不能重新预占；持有它的运行来释放 → 放行；已释放的重复调用不报错；人工释放不带归属声明，任何预占都能释放。
- **变异**（4 项，3 项有用例失败）：端口不拒绝复用的预占 → 端口 3 条、协调器 1 条失败；数据库释放不核对归属 → 数据库层用例失败；端口释放时传了别人的运行标识 → 端口既有 8 条失败（调用前被拒的各场景里预占都该释放，说明「端口传的是自己的运行」被钉住了）；**端口释放时不带归属声明 → 没有用例失败**：有了第一处修复，端口手里永远只会是自己新建的预占，这层声明在现有流程里走不到，是第二道防线。没有为它硬凑用例。
- **没有做的**：免费与订阅计费没有预占，同一业务键的并发委派在端口层没有东西可仲裁（订阅的「发出前计数」按操作键幂等，并发的第二笔不会多计数、也不会被拦），靠协调器的去重。读代码得出的，没有写用例验证。

### 10.2 实际运行的命令

环境同 §2，在 `39e4353` 上。

~~~sh
pnpm run typecheck
# 通过（node + web，0 错误）
pnpm vitest run src/utility/__tests__/v15-05a-delegation-port.test.ts src/utility/__tests__/v15-05a-coordinator-integration.test.ts src/utility/__tests__/v15-05b-run-records.test.ts src/utility/__tests__/v15-05c-at38-acceptance.test.ts src/utility/__tests__/v15-05c-at09-cancel-timing.test.ts src/utility/__tests__/v15-05c-bot-workflow-tools.test.ts src/utility/__tests__/v15-05c-host-registry.test.ts src/utility/__tests__/db-migration-v40.test.ts src/utility/__tests__/v15-04-cancel.test.ts src/utility/__tests__/bot-tools.test.ts src/utility/__tests__/board-and-lifecycle.test.ts src/utility/__tests__/rel-10-stop-task-gates.test.ts src/utility/__tests__/v15-02-delivery-check.test.ts src/utility/__tests__/hc-04-delivery-contract.test.ts src/utility/__tests__/core-06-actual-costs.test.ts src/utility/__tests__/cost-authorization.test.ts src/utility/__tests__/fix-01-expired-reservation-reentry.test.ts src/utility/__tests__/cost-reservation-bridge.test.ts src/utility/__tests__/cost-reservation-rpc.test.ts src/utility/__tests__/bot-manager-cost.test.ts
# Test Files 20 passed (20); Tests 214 passed (214)，71.07 s
#   ← 比上一轮多了费用账本与释放调用方的 4 个文件
#   ← v15-05a-delegation-port 由 38 条增至 42 条，v15-05a-coordinator-integration 由 9 条增至 10 条，core-06-actual-costs 由 8 条增至 9 条
pnpm test
# 2 既有失败 / 1993 通过 / 3 跳过，360.61 s，明细记在集成分支的证据文档 §6
~~~
