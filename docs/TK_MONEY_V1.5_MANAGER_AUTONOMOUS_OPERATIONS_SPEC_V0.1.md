# 管家自主运营（Manager Autonomous Operations V1.0）规格 V0.1

状态：草案，待 CEO 确认 §12 的待确认项后立包。实现时新建证据文档 `docs/TK_MONEY_V1.5_MANAGER_AUTONOMOUS_OPERATIONS_EVIDENCE.md`。

基线：`dev` `25666e8`，`SCHEMA_VERSION` 60（2026-12-26）。本文 §2 的现场与能力盘点来自读代码和正式库副本（副本用完已删，未改正式库），没有在真机运行。相关规格：`docs/TK_MONEY_V1.5_SESSION_CONTEXT_INJECTION_SPEC_V0.1.md`（正文 V0.4，会话上下文）、`docs/TK_MONEY_V1.5_MANAGER_TASK_CONTROL_SPEC_V0.1.md`（改派与取消）。

## 0. 一页看懂

**解决什么。** 2026-12-26 晚（本地 19:42），CEO 在项目群聊发「@文案写手 请给我个文案」。管家没有派活，自己写了一版草稿，解释是成员的引擎 `cli_agy` 被宿主判定「降级」（协议握手未验证、最近一次执行失败），按规则「降级引擎不派新工作」。这不是管家不听话：它照做的是一条写死的规则，而当时那个项目里**所有引擎都显示降级**——连管家自己跑的 `cli_dsh` 也显示降级，却照常回答。真正缺的有三样：

1. **一条死路规则**：提示词只说「降级或不可用的引擎不要派给它新工作」，没说「那接下来由谁、怎么把事做成」，也没说「继续解决直到交付」是管家的责任。
2. **一套真实的委派动作**：信封 17 个动作里没有一个能在项目群聊里以管家身份 @ 成员并建立真实工作请求；管家现有的 49 条群消息全部是回复投影，0 条带 @。
3. **一份请求义务记录**：`ceo_request` 事件处理完只表示「管家回了一轮话」；「已经安排 Agent 工作」「已经满足 CEO 的需求」没有各自的宿主记录。

**这条规格做什么。** 按用户定下的「Manager Autonomous Operations V1.0」与产品原则：管家保留为统一群聊入口和项目负责人，在已有授权、预算与权限范围内自主组织团队、解决人员与执行能力问题并交付结果。不新造 Manager Framework：现有的管理动作、事件队列、动作账本、权限门禁全部复用，做的是补上「真实委派 + 能力自愈 + 请求义务 + 继续解决的职责与策略」。

**四个工作包。**

| 包 | 内容 | 对应 MAO |
|---|---|---|
| A 提示词、身份与技能 | 新增常驻说明块 `MANAGER_DUTY`（核心职责原文）；新管理技能 `autonomous-operations`；「指定成员」从「仅供参考」改为「优先派给他」；`get_runtime_capabilities` 的「降级不要派」规则改成「结论只是参考，问题由你解决」；失败事件提示补「继续解决」 | 01、02、03 |
| B 能力结论与成员验证 | 能力结论四档（可用 / 记录过期 / 降级 / 不可用）；引擎身份不再绑应用包路径；启动自动重握手、真实成功刷新；成员实测改为「最小成员式交付」并绑定引擎身份与交付契约版本；绑定成员必须有通过的有效实测；同名/同角色新建成员先给候选 | 02、04、09（去重） |
| C 委派动作、群聊动态与数据层 | 新动作 `delegate_member_work`：同一事务校验成员与引擎、设任务执行人、建成员回合、发宿主渲染的 @ 成员群消息、写关联；成员回复与建成员/停用等动态由宿主写回群聊；迁移 v61（义务表与成员回合新列） | 05、10 |
| D 请求义务、失败再入与恢复 | 义务状态机（已回复 / 已安排 / 已满足分开记录，已满足只由宿主按事实判定）；未完成请求进管家提示词与开场简报；失败事件带回原请求与上次原因；恢复、交接与替代按技能执行 | 06、07、08、09（恢复）、11 |

**一次理想回合（改后）。**

1. CEO 发「@文案写手 请给我个文案」。消息照旧只进管家（不恢复直接投递）；管家提示词里「这条消息指定的成员」一栏写着「用户点名，优先派给他」。
2. 管家查 `get_team` 与 `get_runtime_capabilities`：文案写手的引擎 `cli_agy` 没有通过交付实测。按技能里的策略，它先尝试恢复（重新验证 / 重测）；不行就换已有可用成员；没有就在预算内新建成员并完成实测；然后委派。
3. 委派走 `delegate_member_work`：宿主在同一事务写任务执行人、成员工作回合、一条带 @ 的群消息（模板由宿主渲染，模型只填 `instruction` 与 `expectedResult`），并把任务、回合、委派消息挂到这次 CEO 请求的义务上。
4. 成员执行完，宿主把成员回复写回群聊（`replyToConversation: true`）；任务到待验收；管家验收或向 CEO 交付。关联任务被签收后，义务才算「已满足」。
5. 中间任何一步失败（成员引擎坏、任务失败），`task_failed` / `member_turn_finished` 事件把管家再叫起来，事件里带着原 CEO 请求与上次失败原因，提示词告诉管家「继续解决，不要只回一句就完」。

**不变量。**

- 所有 CEO 群聊消息仍只进管家；不恢复「直接投递」（MAR-03 已撤回）。
- 可见的 @ 消息只能由宿主根据真实生效的 `delegate_member_work` 生成；模型自由文本里的「已派给 X」不产生任何群消息。
- 宿主只提供事实、结构化动作与不变量；「遇到什么情况用哪种策略」写在管理技能里，不写 `if (degraded) createNewAgent()`。
- 不绕过授权、预算、验收与既有保护操作；发布、对外花费、预算与目标变更仍按既有规则需 CEO 决定。
- 能力结论是参考信息，不是派发否决；「记录过期」由宿主自愈，不阻断派工。
- 成员侧不变：引擎由任务契约钉定、一任务一会话、不做交接与会话续接。

**术语。**

| 词 | 意思 |
|---|---|
| 指定成员 | CEO 在群聊消息里 @ 的 Agent 成员（`team_messages.mention_ids_json`） |
| 能力结论 | `buildRuntimeCapabilityProfile` 按固定规则给出的 `ready / stale / degraded / unavailable` |
| 记录过期（stale） | 引擎曾通过握手或实测，但记录的引擎身份与当前不一致（升级、重打包、换版本），不是真实故障 |
| 引擎身份 | 引擎自身的版本，加内置引擎的内容哈希（外部 CLI 用解析路径加版本）；不含应用包路径 |
| 交付实测 | 用该引擎跑一次最小成员式交付，过与真实任务相同的交付解析与契约，证明「能交付」而不只是「连得上」 |
| 委派 | `delegate_member_work` 生效后的真实工作请求：成员工作回合 +（任务型）任务执行人绑定 + 群聊 @ 消息 |
| 请求义务 | `ceo_request` 对应的追踪记录：一条 CEO 请求 → 关联任务 / 成员回合 / 委派消息 → 是否已满足 |

**依据标注。** §2 是读代码与查正式库副本得出（2026-12-26，dev 25666e8）；其余代码事实在正文按文件与行号注明；凡属推断的在原处写明。真机验收步骤见 §10，尚未执行。

## 1. 定位

### 1.1 产品原则

以下为管家的核心职责（用户原文，进常驻说明块与管理技能）：

> 你是项目负责人，对 CEO 委托的工作结果负责。
>
> 你有权在项目已有授权范围内自主组织团队、选择执行资源、创建合适的 Agent、委派任务、调整分工并检查交付。
>
> 当成员无法工作、工具不可用或执行失败时，应主动分析原因，寻找可行的替代方案，利用现有资源解决问题，并验证解决结果。
>
> 当 CEO 指定某个成员时，优先尊重该选择。如果该成员确实无法完成工作，可以在授权范围内安排其他合适成员接手，并说明必要的变化。
>
> 不要将可以自行解决的技术问题转交 CEO。只有涉及额外授权、重要经营决策、缺少外部凭据，或者合理解决方案已经耗尽时，才请求 CEO 介入。
>
> 在真实结果得到验证之前，持续保留对原始需求的跟进责任。

### 1.2 与上一轮决定的关系

- **撤回**上一轮审核里「MAR-03：恢复 CEO @ 成员的直接投递」的建议：CEO 的 @ 仍经管家，`db/team-collaboration.ts` 的 `routeTeamSend` 里 `isMixedManagerAgentRoute = false`（1968 行）不动。
- **取代** 2026-12-26 更早的口径「@ Agent 默认就是点名派工、必须派给被点名成员不得换人」「管家默认不代写」：改为「优先尊重指定；确实无法完成时在授权内换人、补新成员或自行处理并说明变化」；简单且紧急的任务管家可以自行完成（条件写在管理技能里）。
- **沿用不变**两条：升级后自动握手直接放开（零提示词握手，不花 token）；绑定成员时需要真实实测（并按 §5.3 做成交付实测）。

### 1.3 与既有规格的关系

- 会话上下文规格（V0.4）：本文不改它的台账与期次。新增的 `MANAGER_DUTY` 是第六个带键常驻块（§4.2），相应的基线断言随之更新。
- 管家任务控制规格：`reassign_task` / `cancel_task` 语义不动；`delegate_member_work` 是新增动作，与 `assign_member_work` 并存。
- 运行时能力档案（能力补全第一批）：本文把结论从三档扩为四档、改引擎身份判定（§5.2），是修正，不重写。
- 成员侧执行与任务契约：不动（引擎由契约钉定、一任务一会话）。
- 能力缺口与 MCP 补全方案：`delegate_member_work` 是信封动作；将来动作进 MCP 时可按 C1「一份定义两个出口」同源生成，本文不依赖 C1。

## 2. 现状核对（读代码 + 正式库副本，dev 25666e8）

### 2.1 那次现场

| 项 | 值 |
|---|---|
| CEO 消息 | 2026-12-26T11:42:06Z（本地 19:42）「@文案写手 请给我个文案」，`team_messages` 一条 user 消息 |
| 管家回合 | 11:42:34Z 发送 37,443 字符的提示词；11:42:47Z 回复（未派工，自写草稿） |
| 项目策略 | `app_settings` 里没有这个项目的 `manager_settings:<projectId>` 行 → 用产品默认 `defaultManagerPolicy()`（`db/manager-policy.ts` 37–51 行）：`autoTeamMemberLifecycle`、`autoReassignTasks`、`autoDispatchApprovedTasks`、`autoConfirmPlan`、`autoRecoverFailedTasks`、`autoCancelTasks`、`autoWriteMemory` 全为 true；`maxRecoveryAttempts` 3、`maxAdditionalTasks` 20。管家有自主建成员的授权 |
| 管家提示词里的引擎结论 | `coordinator → cli_dsh`：管家降级、成员降级（协议握手未验证或已失效）；`research / creative / compliance → local_builtin`：不可用；成员名册里「文案写手」引擎 `cli_agy` |
| 握手记录 | `runtime_protocol_observations_v1` 只有 `cli_dsh` 一条（12-25 04:03，`binaryPath` 指向旧运行包 `dist/TK-Money-ADE-0.1.0-darwin-x64/…`）→ 重打包后 `runtimeBinaryIdentityChanged` 判为过期（`runtime-protocol-state.ts` 22–32 行） |
| 成员引擎 `cli_agy` | `runtime_adapter_observations` 没有它的记录；最近一次运行 failed（交付解析：zod 缺 `summary`）；`team_member_runtime_prefs.runtime_id = cli_agy` |
| 管家群消息 | `author_kind = manager` 49 条，全部 `source_kind = bot_message` 投影，`mention_ids_json` 非空 0 条 |

### 2.2 能力盘点（对用户清单的核对）

| 能力 | 代码现状（依据） | 缺什么 / 本文做什么 |
|---|---|---|
| 检查成员状态 | `get_team` 只读工具（`READ_TOOL_GUIDE`，`manager-runtime.ts` 257 行起）；成员名册含引擎、在办任务、回合、最近简报 | 够用；`delegate_member_work` 回执补群消息 id |
| 查询所有引擎 | `get_runtime_capabilities` 只读工具 + `listRuntimeCapabilityProfiles`（`runtime-capability-profile.ts`） | 够用 |
| 判断引擎可用性 | `evaluateRuntimeCapabilityVerdict`：`ready / degraded / unavailable`，原因文本 | 两档过粗：记录过期被当降级（§5.2） |
| 创建 Agent | `team_member_invite`（action，`pre_authorized`，受 `autoTeamMemberLifecycle` 门；payload 有 `reuseExisting`、`separateIdentity`、`parallelReason`） | 未验证「能工作」；同名/同角色去重只有参数、没有宿主候选回报（§5.3） |
| 选择可用引擎 / 验证实际可工作 | `team_member_invite` 可用 `runtimeId`；`defaultRuntimeAvailability` 把 degraded 也判可用（`team-member-lifecycle.ts` 535–544 行） | 真实实测只是最小 JSON 推理（`testRuntimeConnectivity`：`请只返回 {"ok": true}`，`cli-detector.ts` 1493–1596 行）；绑定不要求实测通过（§5.3） |
| 设置成员职责 | 邀请 payload 的 `role` / `responsibility` / `tools` | 够用 |
| 委派成员工作 | `assign_member_work`（action：task 绑已确认计划里的 todo 任务，inquiry 问询；只 `createMemberWorkTurn`，`manager-executor.ts` 1630 行起） | 不写 `tasks.assignee_member_id`；执行器按 `resolveTaskAgentMember` 用 `assigneeMemberId` 选成员（`team-member-lifecycle.ts` 1632–1653 行）；不发群消息；没有 `sourceMessageId`、`expectedResult`、`replyToConversation`（§5.4） |
| 改派任务 | `reassign_task`（任务级运行控制包，走停止链与 `handoffNote`） | 可用；失败再入后的策略放技能（§5.7） |
| 停用故障成员 | `team_member_deactivate`（`wait` / `handoff` / `cancel`） | 可用 |
| 追踪工作结果 | `member_turn_finished`（`member-work-turns.ts` 209–230 行）、`task_failed` / `task_review_ready`（`bot/workflow.ts` 228、287、337、406 行）、`task_accepted`、`manager_action_ledger`、`get_task_briefs` | 没有 CEO 请求关联；`ceo_request` 的 `processed` 只代表「已回复」（§5.6） |
| 验收交付 | `review_delivery`（`accept` / `rework`）；签收发 `task_accepted` | 可用；「已满足」判定接它 |
| 群聊动态 | 成员回合收口 `postTurnNotice` 写系统消息（`member-work-turns.ts` 190–207 行）；管家回复经 `bot_message` 投影 | 委派 @、成员回复、新建成员等缺（§5.5） |
| 自主完成故障恢复闭环 | 无 | 本文主题 |

### 2.3 缺口与根因

1. **规则死路 + 结论全降级。** `manager-runtime.ts` 266 行 `READ_TOOL_GUIDE` 的 `get_runtime_capabilities` 一行与 `management-tools.ts` 1144 行工具描述都写着「结论是降级或不可用的引擎不要派给它新工作」。按 `evaluateRuntimeCapabilityVerdict` 的规则（`runtime-capability-profile.ts` 86–130 行），需要握手的引擎协议状态不是 `verified` 就判降级；而协议记录按二进制路径加版本判失效，应用一重打包，全部引擎同时降级。管家照规则办 → 无路可走 → 自己写稿或把技术问题交给 CEO。
2. **没有可见的委派动作。** 信封动作联合（`shared/manager-contracts.ts` 103–126 行）没有发群消息或 @ 成员的动作；`assign_member_work` 只建成员回合；`routeTeamSend` 写死 `isMixedManagerAgentRoute = false`（`db/team-collaboration.ts` 1968 行，注释「@ 不再作为派发主路径」）；提示词里「这条消息指定的成员」段的标题是「用户点名，仅供参考，不构成直接投递」（`bot/runtime.ts` 1000–1016 行）。团队 MCP 工具 `ade_team_send_message` 允许管家身份调用（`resolveMcpTeamPrincipal` 对总管会话返回 manager，`mcp/team-tools.ts` 301–307 行），带 `mentionIds` 加 `requestReply` 会生成定向投递——但那是聊天回合，不是任务委派，也不在信封的 `reads` / `actions` 里。
3. **请求义务缺位。** `bot/runtime.ts` 1132–1140 行把 CEO 消息入队为 `ceo_request` 事件（`ref = 用户消息 id`）；处理完只把事件标为 `processed`。没有记录连接「这条请求 → 创建了哪些任务 / 委派给谁 → 是否被签收」。
4. **失败再入有通道、没有职责。** 成员回合结束（含失败）会入队 `member_turn_finished`（`member-work-turns.ts` 209–230 行，仅 manager 启用时）；普通任务失败由 Project Loop 发 `task_failed`（`bot/workflow.ts` 337 行）。事件提示（`manager-events.ts` 470–520 行附近）只说「请向用户确认该次结果，或要求返工」与「请结合当前经营上下文判断是否需要管理动作」，没有说「继续解决直到交付」。
5. **绑定不验证「能工作」。** `team_member_invite` 只按 `evaluateTeamMemberRuntimeAvailability`（degraded 也算可用）把关；真实实测是最小 JSON 推理（`CONNECTIVITY_INFERENCE_PROMPT = '这是连通性测试，请只返回 {"ok": true}'`，`cli-detector.ts` 1494 行），agy 能过它却败在交付缺 `summary`；而且实测记录按二进制路径加版本判失效（`runtimeBinaryIdentityChanged`），重打包即作废。
6. **新建成员没有去重。** 只有模型自己传 `reuseExisting` / `separateIdentity`，宿主不主动给候选、不要求理由。

## 3. 目标与非目标

### 3.1 目标（MAO 清单 → 本文落点）

| 编号 | 任务 | 优先级 | 落点 |
|---|---|---|---|
| MAO-01 | 保留管家统一群聊入口，识别明确指定的成员 | P0 | §5.1、§4.3 |
| MAO-02 | 解除降级引擎相关的过度提示限制 | P0 | §5.2、§4.3 |
| MAO-03 | 增加管家自主解决问题与团队管理技能 | P0 | §4.1、§4.2、§4.4 |
| MAO-04 | 管家自主发现、创建和验证可用 Agent | P0 | §5.3 |
| MAO-05 | 管家真实 @ 成员并委派工作 | P0 | §5.4 |
| MAO-06 | 成员失败后自动重新进入管家决策回合 | P0 | §5.7 |
| MAO-07 | 原始 CEO 请求持续追踪与完成验证 | P0 | §5.6 |
| MAO-08 | 成员工作的上下文交接与替代执行 | P1 | §5.7 |
| MAO-09 | 故障成员恢复、停用和重复成员治理 | P1 | §5.3、§5.8 |
| MAO-10 | 群聊展示组队、委派、执行及交付动态 | P1 | §5.5 |
| MAO-11 | 减少低风险任务的人工确认 | P1 | §5.9（本轮只做审计） |
| MAO-12 | 真实多 Agent 自主恢复联合验收 | P0 | §10 |

### 3.2 非目标

- 不恢复 CEO @ 成员的直接投递（MAR-03 撤回）。
- 不新造 Manager Framework；不改授权、预算、验收门禁、保护操作、发布与花费规则。
- 不改成员执行车道（一次性 / 原生会话 / 受控工作区）与「契约钉引擎、一任务一会话」。
- 不在宿主里硬编码管理策略；不因为这次事故写「degraded → 新建成员」。
- 不改既有只读工具与既有动作的语义；新增字段、新增动作、新增表都是增量的。
- MAO-11 本轮只出审计清单，不改确认门槛（除 CEO 另点）。

### 3.3 回退

- 每个包单独提交、单独回退。回退代码后：迁移 61 新增的表与带默认值的列旧代码不读；新动作留在枚举里也不再被提示词引导；`assign_member_work` 原路径保持。
- 自动重握手默认开，可用环境变量关掉（实现定名，写进证据文档）。
- 绑定门与去重收紧了两条既有路径（成员引擎 / 新建成员）：回退 B 包即恢复现状。

## 4. 职责、身份与技能（MAO-01、02、03）

### 4.1 六项管理责任

| 管理责任 | 管家应该自主完成的事情 | 对应机制 |
|---|---|---|
| 需求负责 | 理解 CEO 的目标，持续追踪到交付 | 请求义务（§5.6）、开场简报 |
| 人员负责 | 自主组队、补充成员、调整分工 | `get_team`、`team_member_invite`、`team_member_deactivate`、去重（§5.3） |
| 执行负责 | 委派工作、检查启动、追踪进度 | `delegate_member_work`（§5.4）、任务 / 回合状态、`get_task_briefs` |
| 异常负责 | 诊断、恢复、改派、寻找替代方案 | 能力结论（§5.2）、`reassign_task`、失败事件再入（§5.7） |
| 质量负责 | 检查交付物、要求返工、确认质量 | `read_artifact`、`review_delivery`、工作简报 |
| 结果负责 | 验证真实结果，向 CEO 如实汇报 | 义务的「已满足」由宿主按事实判定（§5.6） |

### 4.2 核心原则的两处落点

1. **常驻说明块 `MANAGER_DUTY`**（新，`manager-runtime.ts`）。`buildManagerPrompt` 的 `segments` 在 `PLATFORM_RULES` 之后增加 `{ key: 'duty', text: MANAGER_DUTY }`，文字为 §1.1 原文（可改标点，不改语义）。它是有键说明块：一条原生会话第一次发送时带上，之后由会话上下文台账去重。现在 `buildManagerPrompt` 的 `segments` 里有六个带键块：`skills`、`readToolCatalog`、`conversation`（增量块，不是说明块）、`outputContract`、`payloadGuide`、`readGuide`，其中五个是说明块；加 `duty` 后说明块变成六个。准确口径以实现时的台账测试清单为准。
2. **新管理技能 `skills/management/autonomous-operations.md`**：`id: autonomous-operations`，加进 `MANAGEMENT_SKILL_IDS`（`skills/management-skill-registry.ts` 18–23 行，现四个：`goal-management`、`task-decomposition`、`agent-delegation`、`delivery-review`）。内容：职责表、§4.4 的策略表、升级边界（什么时候才找 CEO）、尊重指定成员并说明变化、先查 `get_team` 不重复建人、返工/换人前先看 `get_task_briefs`、失败后继续解决。同步在 `agent-delegation.md` 补一句指向新技能（该文件目前没有「降级」字样，不冲突）。

副作用（必须随包更新）：会话上下文台账的块集合与首回合基线断言（`bot-turn-ledger`、`bot-turn`、`bot-manager-runtime` 里关于「五个说明块」与首回合全文的用例）；`management-skills.test.ts` 按 `MANAGEMENT_SKILL_IDS` 动态枚举的多数断言会自动覆盖新技能，写死数量或名字的用例要改。

### 4.3 提示词要改的三处

| 位置 | 现在 | 改为 |
|---|---|---|
| `bot/runtime.ts` 1000–1016 行「这条消息指定的成员」段 | 标题「【这条消息指定的成员（用户点名，仅供参考，不构成直接投递）】」 | 标题「【这条消息指定的成员（用户点名，优先派给他）】」，并加一行：「先查这个成员与它的引擎；它能工作就由你委派给它；确实不能工作时，在授权范围内换人、补新成员或自己处理，并在回复里说明变化，不要默默换人。」 |
| `manager-runtime.ts` 266 行 `get_runtime_capabilities` 指引 + `management-tools.ts` 1144 行工具描述 | 「结论是降级或不可用的引擎不要派给它新工作；真实实测没做过（liveTest 为 not_run）时…」 | 「结论只作判断参考：不可用（未安装、缺登录）的引擎派了也会被宿主拒绝；结论是记录过期或降级的，按原因处理（宿主会自动重验，或换引擎、换成员、新建成员、自己处理），不要把事放下，也不要把技术问题交给 CEO。liveTest 为 not_run 表示这个引擎的交付能力还没验证过，派工前先完成实测。」 |
| `manager-events.ts` 事件提示（`member_turn_finished`、`task_failed` 分支） | 「成员回合已结束。请向用户确认该次结果，或要求返工；…」/「请结合当前经营上下文判断是否需要管理动作；…」 | 增加：「成员回合失败或任务失败时，先核对原因与原 CEO 请求；按管理技能继续解决（恢复、改派、换人、重新委派，或自己处理），直到交付或确实没有可行方案；只有需要 CEO 授权、经营决策、缺少外部凭据，或可行方案已耗尽时才请求 CEO 介入。原请求与已尝试的方案见【原 CEO 请求】段（有则附带）。」 |

### 4.4 不做硬编码：判断归模型与技能，事实与不变量归宿主

| 情况 | 宿主提供什么（事实 / 动作） | 技能里写的策略（模型决定） |
|---|---|---|
| 临时网络错误 | 事件与回执带错误原因 | 重试 |
| 协议握手未验证 / 记录过期 | 结论 `stale` + 原因；宿主自动重验 | 等宿主重验或重查，仍不行才换 |
| 原引擎故障 / 缺登录 | 结论 `unavailable` / `degraded` + 原因 | 用获准的备用引擎、换成员或新建成员 |
| 已有其他合适成员 | `get_team` 名册、在办任务数、最近简报 | 调配现有成员 |
| 团队缺专业能力 | `team_member_invite`（带实测门与去重） | 先查重、再新建 |
| 成员持续失败 | 工作简报、失败原因、回合历史 | 换成员并交接（`reassign_task` + `handoffNote`） |
| 简单且紧急的任务 | 既有动作（直接回复、`propose_plan`、派工） | 管家自行完成（技能写明判断条件） |
| 所有资源不可用 | 回执与结论 | `request_approval` / 向 CEO 请求最小必要支持 |

**宿主不变量（写进代码门禁与测试，不交给模型）：**

- 可见 @ 消息只能由生效的 `delegate_member_work` 产生（§5.4）。
- 绑定成员必须有通过的有效交付实测（§5.3）。
- 同名 / 同角色新建成员必须先给候选；除非 `reuseExisting` 或 `separateIdentity` + `parallelReason`（§5.3）。
- 不可用引擎的派发由宿主拒绝并返回结构化回执。
- 「已满足」只由宿主按事实写入（§5.6）。

## 5. 机制设计

### 5.1 统一入口与指定成员（MAO-01）

- `routeTeamSend` 不动：CEO 在项目群聊的发言（除 `notice`、带 `taskId` 的回复）一律进管家（`usesBotGroupRoute`，`db/team-collaboration.ts` 1966–1968 行）。
- 「指定成员」段文案按 §4.3 改；mention 的 Agent 成员 id 同时写进请求义务的 `designated_member_id`（§5.6），供开场简报与事件提示引用。
- 不新增任何「CEO 消息直投成员」的路径。

### 5.2 能力结论四档、引擎身份与自动重验（MAO-02 机制部分）

**结论分档。** `RuntimeCapabilityVerdict` 增加 `'stale'`：`ready | stale | degraded | unavailable`。

- `stale`（记录过期）：没有任何不可用或降级原因，只是曾有有效记录、因引擎身份变化或交付契约版本变化而失效——宿主能自愈，不是故障。
- `degraded`（降级）：真实可疑原因——本进程未探测到；需要握手而无有效记录；握手 failed；真实实测 failed；最近连续 3 次运行失败；交付实测 failed / not_run（`liveTest` 未通过）。
- `unavailable`（不可用）：不在推理引擎名单，或未检测到可执行程序，或缺少登录授权。
- 优先级：`unavailable` > `degraded` > `stale` > `ready`；原因文本照旧按命中顺序列全。

实现建议（实现时可调，保持纯函数可测）：`evaluateRuntimeCapabilityVerdict` 的入参增加 `protocolRecordExpired: boolean`、`liveTestRecordExpired: boolean`；`RuntimeCapabilityVerdict` 与 `formatRuntimeCapabilityVerdictSuffix` 的标签加 `stale: '记录过期'`；管家提示词里的绑定行渲染（`management-context.ts` 1580 行附近用该函数）随之出现「记录过期」。

**引擎身份（不再用应用包路径）。** 现在的 `runtimeBinaryIdentityChanged`（`runtime-protocol-state.ts` 22–32 行）比对 `binaryPath` 与 `version`；内置 DSH 位于 `process.resourcesPath/dsh-runtime`（`dsh-runtime.ts`），每次重打包路径都变，记录全过期。

- 协议记录与实测记录新增身份字段 `engineIdentityKey`（实现名可定）：`version` 加指纹——内置引擎取运行时内容哈希（或构建时写入的引擎版本 + 内容哈希），外部 CLI 取解析后的路径加版本；不含应用包绝对路径。
- 比对函数改为按 `engineIdentityKey` 判过期（旧记录没有该字段 → 视为过期，`stale`，不是 failed）；`binaryPath` 仅作展示。
- `RuntimeSetupProtocolState`、`RuntimeSetupLiveTestState`（`shared/runtime-setup-contracts.ts` 39–55 行）加字段；`runtime-setup-service.ts` 的 `verify`（843 行起）与 `runRealProbe`（886 行起）写入当前身份。

**自动重握手（用户已定：直接放开）。**

- 启动后（`utility/index.ts` 运行时服务就绪之后）调用新函数 `reverifyStaleProtocolsOnStartup`：对需要协议（`protocolRequired`：acp / codex_app_server）且状态为过期或未验证（不是 `failed`、不是 `not_applicable`）的引擎，若它被角色绑定（`runtime_bindings` / `project_runtime_bindings`）或被 active 成员使用（`team_member_runtime_prefs` / `team_members.runtime_binding_ref`），依次 `runtimeSetup.verify(runtimeId, 'protocol')`（既有的零提示词握手，不花 token）；单飞、不阻塞启动、每个引擎每进程最多一次；写审计 `runtime.protocol_reverified` / `runtime.protocol_reverify_failed`。
- **真实成功刷新。** 一条正常结束（`end_turn`）的会话回合结束后，若该运行时需要协议，把当前身份的协议记录刷新为 `verified`（详情「真实会话成功自动刷新」）；失败不刷新。若该回合是某个任务的成功交付且过了解析，可同时刷新该引擎的交付实测为 `passed`（同一身份与契约版本）。
- 能力档案的 `buildRuntimeCapabilityProfile` 保持「绝对被动、只读」：它只反映当前记录状态；自动重验是启动任务，不在读档案时触发。

**派发闸门的回执。** 管家派发时若引擎不可用（`unavailable`）或成员的引擎没有通过有效交付实测（§5.3），宿主拒绝并返回带原因码、原因与修复建议的回执（`MEMBER_RUNTIME_UNAVAILABLE`、`MEMBER_RUNTIME_NOT_VERIFIED`），管家据此改道（换引擎 / 换成员 / 新建成员 / 请求 CEO）。

### 5.3 成员交付实测、绑定门与去重（MAO-04、09 部分）

**交付实测（delivery-shaped live test）。**

- 新增 `MEMBER_DELIVERY_CONTRACT_VERSION = 1`（导出位置实现定，建议 `executor/generic-agent.ts` 或 `shared/execution-contract.ts`）；交付输出解析变化时递增。
- 新增 `runMemberDeliveryLiveTest(store, deps, runtimeId)`（建议 `src/utility/runtime/member-delivery-live-test.ts`）：用该引擎跑一次最小成员式交付——与 `generic-agent.ts` 的 inference 交付同一协议（「只输出一个 JSON 对象，字段为 summary 和 body」，`generic-agent.ts` 217–218 行附近），期望输出一项，用同一套解析与契约校验（`GenericDeliverySchema` 94–101 行、`GenericMultiDeliverySchema` 135–140 行、`parseGenericDeliveryPayload`）判定；通过记 `passed`，失败记 `failed` 并带截断原因（例如「交付缺 summary」）。记录写进 `runtime_live_test_observations_v1`（`db/runtime-setup.ts`），带身份与契约版本。
- 设置页的「真实实测」入口（`runRealProbe`，`runtime-setup-service.ts` 886 行起）默认 runner 改为它（`testRuntimeConnectivity` 保留原样供连接性检查，不再用于成员绑定）。
- 实测是真实模型调用：花钱、要用户确认（`approved === true`）。管家发起时的批准规则见 §12 第 1 项（建议：在已有预算与授权内由宿主自动跑一次；超预算或未授权才出卡给 CEO）。

**绑定门。** 任何把引擎绑给成员的入口（`team_member_invite` 新建或复用、成员设置里改绑、其它写 `team_member_runtime_prefs` 的入口，实现时列全）都要求该引擎在当前引擎身份与 `MEMBER_DELIVERY_CONTRACT_VERSION` 下有 `passed` 的交付实测：

- 管家 `team_member_invite` 指向没实测的引擎：宿主先按 §12 第 1 项的规则跑交付实测；通过 → 创建/绑定；失败 → 拒绝回执带原因（如交付缺 `summary`），管家按技能换引擎或换人；需要 CEO 批准而未获批 → `approval_required` 回执 + 待办卡。
- 存量成员（如文案写手绑着 `cli_agy`）：`get_team` 的成员条目显示引擎实测状态，`get_runtime_capabilities` 显示 `liveTest`；`delegate_member_work` 预检拒绝（`MEMBER_RUNTIME_NOT_VERIFIED`，回执带原因与修复建议：验证引擎 / 换引擎 / 换成员），不建任务回合、不发群消息。

**去重与新建治理。**

- `performTeamMemberInvite` 创建前查同项目 active agent 中同 `display_name`（忽略大小写与首尾空白）或同 `role` 的成员：有候选且既没有 `reuseExisting: true`、也没有同时给 `separateIdentity: true` 与 `parallelReason` → 拒绝，回执列出候选（id、名字、角色、引擎、状态、在办任务数）并建议 `reuseExisting`。
- `team_member_deactivate` 的 `handoff` 策略沿用既有实现；读代码已知它在途任务的收口有既有缺口（见改派/取消事实记录），不在本文范围，验收时记录现象。

### 5.4 真实委派动作 `delegate_member_work`（MAO-05）

新增信封动作 `delegate_member_work`，payload（zod `.strict()`）：

```ts
interface DelegateMemberWorkPayload {
  memberId: string
  /** CEO 原消息 id；缺省取本回合 ceo_request 事件的 ref（有义务时）；两者都没有就拒绝 */
  sourceMessageId?: string
  /** 有：任务型委派（同 assign_member_work 任务口径）；无：问询型委派 */
  taskId?: string
  instruction: string
  expectedResult: string
  /** 缺省 true：成员回合收口后由宿主把成员回复写回群聊 */
  replyToConversation?: boolean
}
```

**语义与事务（全部在一个事务内，模型只填 payload，群消息正文由宿主渲染）：**

1. **校验**：成员存在、属于本项目、`status = active`、`kind = agent`；`sourceMessageId`（若给出）是本项目 `team_messages` 的一条消息；引擎门（§5.3）：成员的引擎必须通过有效的交付实测，否则拒绝（回执带原因与修复建议）；`instruction`、`expectedResult` 非空。
2. **任务型（给了 `taskId`）**：校验同 `assign_member_work` 任务型（`task.status = todo`、在已确认计划中、依赖满足、`automaticRunAllowed`），并把 `tasks.assignee_member_id` 设为 `memberId`（走 `assignTeamMemberTask`；执行器按它解析成员，`resolveTaskAgentMember`，`team-member-lifecycle.ts` 1632–1653 行）；创建 kind = task 的成员工作回合。
3. **问询型（没给 `taskId`）**：创建 kind = inquiry 的成员工作回合（与 `assign_member_work` 问询同语义：不改任务状态、不产生交付）；回执生效后立即 `pumpMemberWorkInquiries`（既有流程，`member-work-turns.ts` 568 行）。
4. **写成员工作回合**：沿用 `createMemberWorkTurn`，新列 `source_message_id`、`expected_result`、`reply_to_conversation`、`obligation_id`（§5.6 迁移）。
5. **写群聊消息（可见的 @ 必须对应真实委派）**：`team_messages` 一条：`author_kind = 'manager'`、`author_member_id = manager.id`、`mention_ids_json = [memberId]`、`reply_to_id = sourceMessageId`、`task_id = taskId ?? null`、`source_kind = 'manager_delegation'`，正文由宿主模板生成：
   ```
   @<displayName> <instruction>
   预期结果：<expectedResult>
   ```
   不写 `request_reply`、不建 `team_deliveries`（唤醒靠成员回合 / 任务调度，不靠群聊投递）。模型若想补充说明，写在 `instruction` 里（那是委派指令的一部分）。
6. **义务关联**：插入 `manager_obligation_links`：`delegation_message`（群消息 id）、`member_turn`（回合 id）、有任务时 `task`（任务 id）；义务状态 → `in_progress`（§5.6）。
7. **唤醒**：任务型沿用 `assign_member_work` 的 `wakeWorkflow = true`（`options.startWorkflow?.(projectId)`，`manager-executor.ts` 2016–2018 行附近），让 Project Loop 认领任务；问询型立即 pump。

**回执**：`applied` 带 `{ turnId, messageId, taskId?, obligationId, memberId, engine: { runtimeId, verdict, liveTestStatus } }`。

**成员回复写回群聊**（收口时，`finishMemberWorkTurn` 或其后）：`reply_to_conversation = 1` 时——成功：写一条 `team_messages`，`author_kind = 'agent'`、`author_member_id = memberId`、`reply_to_id = 委派消息 id`、`source_kind = 'member_reply'`，正文取回合的 `result_summary`（任务型由宿主附任务标题 / 产物引用，不编造）；失败：不发冒充成员的回复，改发宿主系统消息（`source_kind = 'delegation_failed'`，带失败原因）。`replyToConversation = false` 时只进任务看板与回执。

**与 `assign_member_work` 并存。** `assign_member_work` 原语义、原回执、原测试不动（旧技能、旧路径可能还在用）；新技能与 `ACTION_PAYLOAD_GUIDE` 引导管家派工用 `delegate_member_work`。读代码发现 `assign_member_work` 任务型只 `createMemberWorkTurn`、不写 `tasks.assignee_member_id`——它能否真把任务交给被点名成员没有真机验证；本文不修改它，只在证据文档记一条待查。

**新增一个信封动作要改的 7 处**（沿用改派/取消包核过的清单，基线上重新核对行号）：`shared/manager-contracts.ts`（`ManagerAction` 联合 + `MANAGER_ACTION_TIER`：`pre_authorized`，taskId 时受 `autoDispatchApprovedTasks` 门，问询不受）、`bot/manager-actions.ts`（zod `.strict()` 判别联合）、`bot/manager-executor.ts`（`MANAGER_ACTION_KINDS`、`createActionHost` 的 target / version 两个 switch、perform 分发、`exhaustive: never`）、`bot/manager-policy.ts`（`preAuthorizedDenial`）、`bot/manager-runtime.ts`（`OUTPUT_CONTRACT` 的 kind 清单 + `ACTION_PAYLOAD_GUIDE`；清单与联合的同源用例会强制一致）、`bot/manager-reply-quote.ts`（任务级 kind 列表如有需要）。`targetRef` / `expectedVersion` 口径同 `assign_member_work`：给 taskId 时用 taskId 与该任务 stateVersion，否则用 memberId 与该成员 version。

### 5.5 群聊动态（MAO-10）

- 委派消息与成员回复见 §5.4。
- 宿主在动作生效后写系统动态（`team_messages`，`author_kind = 'system'`，正文由宿主渲染、不取模型自由文本）：`team_member_invite` applied →「项目管家邀请了「X」加入项目」；`team_member_deactivate` applied →「「X」已停用」；`delegate_member_work` applied 已有可见消息（不再重复）；成员回合收口的 `postTurnNotice` 已有（`member-work-turns.ts` 190–207 行）——同一收口只保留一条，避免与成员回复重复（委派回群时成员回复优先，系统提示可省）。
- 群聊消息只能由宿主在真实动作生效后写入；任何模型文本都不写 `team_messages`。

### 5.6 请求义务与完成验证（MAO-07）

**迁移 61**（`SCHEMA_VERSION` 60 → 61，名 `manager_autonomous_operations_v61`，实现时可调）：

```sql
CREATE TABLE IF NOT EXISTS manager_request_obligations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_message_id TEXT NOT NULL,
  source_event_id TEXT,
  designated_member_id TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN
    ('open','answered','in_progress','needs_followup','waiting_ceo','satisfied','closed')),
  replied_at TEXT,
  satisfied_at TEXT,
  closed_at TEXT,
  resolution_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, source_message_id)
);
CREATE INDEX IF NOT EXISTS idx_manager_obligations_project_state
  ON manager_request_obligations(project_id, state, updated_at);

CREATE TABLE IF NOT EXISTS manager_obligation_links (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  obligation_id TEXT NOT NULL REFERENCES manager_request_obligations(id) ON DELETE CASCADE,
  link_kind TEXT NOT NULL CHECK (link_kind IN ('task','member_turn','delegation_message','artifact')),
  link_ref TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (obligation_id, link_kind, link_ref)
);
CREATE INDEX IF NOT EXISTS idx_manager_obligation_links_obligation
  ON manager_obligation_links(obligation_id);
```

`member_work_turns` 加列（`addColumnIfMissing`）：`source_message_id TEXT`、`expected_result TEXT`、`reply_to_conversation INTEGER NOT NULL DEFAULT 0`、`obligation_id TEXT`。回填：已有行保持 null / 0。升版本要同时补版本钉子（写规格时 39 个 `toBe(60)` 用例文件、19 个列迁移名的用例文件，合入前重新 grep 核实）并在定稿树上跑全量。

**状态含义（已回复 / 已安排 / 已满足分开记录）：**

| 状态 | 含义 | 写入者 |
|---|---|---|
| `open` | 收到 CEO 消息，事件还没处理完 | 宿主（入队 `ceo_request` 的同一事务） |
| `answered` | 管家回复了，但没有关联任务 / 委派，也没有向 CEO 提问 | 管家回合完成时 |
| `in_progress` | 已安排工作（有关联任务 / 成员回合 / 委派消息）且未满足 | `delegate_member_work` 生效时 / 回合完成时 |
| `needs_followup` | 关联的任务失败或被取消、或问询回合失败，且没有其它未结束的关联 | 任务 / 回合收口时 |
| `waiting_ceo` | 管家向 CEO 提了问题或提交了 `request_approval` | 管家回合完成时（有 `request_approval` applied 或回复含 questions） |
| `satisfied` | 宿主按事实确认满足：关联任务被签收 / 完成且有交付，或问询回合成功 | 任务签收（`task_accepted`）或任务 `done` / 回合 succeeded 时 |
| `closed` | 非任务型闲聊已读；或 CEO / 系统关闭 | 宿主（可选，实现定） |

**写入点：**

- `bot/runtime.ts` 1132–1140 行 `enqueueManagerEvent(ceo_request)` 同一事务建 `open` 义务：`source_message_id = ref`（消息 id），`designated_member_id` = 该消息 `mention_ids_json` 里第一个 active agent 成员（没有则 null），事件 payload 带 `obligationId`。
- 管家回合完成（`completeManagerEvents` 等收口处）：写 `replied_at`；按回合里 applied 的动作与 replies 的 questions 决定下一状态（有 `delegate_member_work` / links → `in_progress`；有 `request_approval` 或 questions → `waiting_ceo`；否则 `answered`）。
- `delegate_member_work` 生效：写 links（§5.4）并把义务推到 `in_progress`。
- 任务签收 / 完成：按 link 找义务；当该义务的关联任务被签收（`task_accepted` 事件已存在）或 `done` 且有交付 → `satisfied`（写 `satisfied_at`）。任务失败 / 取消、或问询回合 failed / uncertain，且没有其它未结束的关联 → `needs_followup`。
- **完成验证的硬规则**：`satisfied` 只由上述宿主事实写入；管家回复文本里的「已完成」「已交付」不改变状态（现有宣称事后核对机制可复用；未满足而宣称完成的，审计记录并保持 `in_progress` / `needs_followup`）。
- 纯回复（没有链接、没有提问）：`answered`，`answered` 不展示为「未完成」。`in_progress`、`needs_followup`、`waiting_ceo` 才展示为待跟进。

**进提示词。** `renderManagementContextAsText`（`management-context.ts`）增加一节【未完成的 CEO 请求（宿主记录）】：每条列来源消息摘录（≤200 字）、指定成员、状态、关联任务及状态 / 最近失败原因，以及一句「按管理技能继续跟进：查看 `get_task_briefs` 的简报后恢复、改派、换人或重新委派；确实无可行方案再请求 CEO」。只列本回合受众可读的消息（沿用 `botMessageReadableInTurn` 的口径：`team` 回合不出现 private 请求）。开场简报（`opening-brief.ts`）的「等 CEO 决定的事」或新节用同源数据（实现按现有 `opening-brief` 结构接）。

### 5.7 失败再入、交接与替代（MAO-06、08）

- **回流通道已有，补职责与上下文：** `member_turn_finished` 的 payload 增加 `obligationId`、`sourceMessageId`、`expectedResult`（来自回合新列）；`task_failed` 事件在 `manager-events.ts` 拼装事件文本时，按 ref（taskId）查关联义务与来源消息，附【原 CEO 请求】段（消息摘录 + 指定成员 + 关联任务 + 已尝试次数）。事件提示按 §4.3 补「继续解决」。
- **交接与替代：** 复用 `reassign_task`（已含停止链与 `handoffNote`）、`task_handoffs` 快照、`get_task_briefs` 工作简报；`delegate_member_work` 在任务已有前次失败尝试时，宿主把上次失败原因与最近简报摘要放进成员回合的 `instruction` 前缀（宿主生成，不改模型的字段）。技能写明「返工、换人、换引擎前先看 `get_task_briefs`，不要原样再派一次」。
- 失败再入的出口：`resolve_blocker`（retry / escalate）与 `reassign_task`、`delegate_member_work` 都能用；没有任何可行方案时才 `request_approval` 或回复 CEO 说清楚卡在哪。

### 5.8 故障成员恢复、停用与去重（MAO-09）

- 恢复顺序放技能（重新验证握手 → 交付实测 → 重试 → 换引擎 → 换成员 → 停用）；宿主提供：自动重握手（§5.2）、交付实测（§5.3）、`team_member_deactivate`、`reassign_task`。
- 停用沿用既有 `team_member_deactivate`（`wait` / `handoff` / `cancel`）；既有缺口（handoff 时在途任务收口）不在本文范围。
- 去重见 §5.3：候选回报 + `reuseExisting` / `separateIdentity` + `parallelReason`；技能要求先 `get_team`、先修旧成员、再考虑新建。

### 5.9 低风险任务的人工确认（MAO-11，本轮只审计）

- 现状：项目没有保存策略时用 `defaultManagerPolicy()` 全开（§2.1 已核实这个项目如此）；`MANAGER_ACTION_TIER` 里的 `pre_authorized` 动作在默认策略下自动生效；仍停在人工的是受保护操作（发布、对外花费、预算 / 目标变更、浏览器来源批准等，按 AGENTS.md 与既有规格保留）。
- 本文不改这些门禁；出包时在证据文档列一份审计清单：常规流程里哪些路径还会 `approval_required` 或 `ceo_confirm`、为什么必须保留、哪些可议。CEO 点头后再另开小包。

### 5.10 联合验收（MAO-12）

见 §10。

## 6. 工作包与顺序

| 包 | 范围 | 依赖 | 主要交付 |
|---|---|---|---|
| A 提示词、身份与技能 | `MANAGER_DUTY` 常驻块；`autonomous-operations` 技能注册；三处提示词改写；更新会话上下文基线断言 | 无 | 代码 + 用例 A + 变异 |
| B 能力与验证 | 四档结论；引擎身份；自动重握手与真实成功刷新；交付实测；绑定门；去重候选 | 无（与 A 并行） | 代码 + 用例 B、C + 变异 |
| C 委派、群聊与迁移 | `delegate_member_work` 动作及 7 处；宿主渲染 @ 消息；成员回复写回；群聊系统动态；迁移 61（义务表与成员回合新列）；版本钉子 | 可与 A 并行；与 B 的绑定门接口先约定 | 代码 + 迁移 + 用例 D、H + 变异 |
| D 义务、再入与恢复 | 义务状态机与写入点；提示词【未完成的 CEO 请求】；开场简报接线；事件文本与 payload；技能里的恢复/交接策略核对；MAO-11 审计清单 | C（迁移与动作回执） | 代码 + 用例 E、F + 变异 |
| 验收 | 真机脚本与证据文档 | A–D | 证据文档 |

建议顺序：A、B 并行先合；C 随后（迁移先落）；D 最后。A、B 不改 schema；C 升 60 → 61。

## 7. 改动清单

包 A：

| 文件 | 改动 |
|---|---|
| `src/utility/bot/manager-runtime.ts` | 新增 `MANAGER_DUTY`；`buildManagerPrompt` 的 segments 加 `{ key: 'duty', text: MANAGER_DUTY }`；266 行 `get_runtime_capabilities` 指引改写；`ACTION_PAYLOAD_GUIDE` 加 `delegate_member_work`（A/B/C 协同，见 C） |
| `src/utility/bot/management-tools.ts` | 1144 行 `get_runtime_capabilities` 工具描述改写 |
| `src/utility/bot/runtime.ts` | 1000–1016 行「这条消息指定的成员」标题与指引改写 |
| `src/utility/bot/manager-events.ts` | 事件提示增加「继续解决」与【原 CEO 请求】段（与 D 协同） |
| `skills/management/autonomous-operations.md`（新） | 六项职责、策略表、升级边界、尊重指定、去重、先读简报 |
| `skills/management/agent-delegation.md` | 补一句指向新技能（引擎不可用时的处理顺序） |
| `src/utility/skills/management-skill-registry.ts` | `MANAGEMENT_SKILL_IDS` 加 `autonomous-operations` |
| 会话上下文相关用例（`bot-turn-ledger.test.ts`、`bot-turn.test.ts`、`bot-manager-runtime.test.ts`） | 说明块数量与首回合基线断言更新 |

包 B：

| 文件 | 改动 |
|---|---|
| `src/utility/runtime/runtime-capability-profile.ts` | `RuntimeCapabilityVerdict` 加 `'stale'`；`evaluateRuntimeCapabilityVerdict` 的过期判定；`buildRuntimeCapabilityProfile` 传 expired；`formatRuntimeCapabilityVerdictSuffix` 标签 |
| `src/utility/runtime/runtime-protocol-state.ts` | 引擎身份比对（`engineIdentityKey`）；旧记录视为过期 |
| `src/shared/runtime-setup-contracts.ts` | 协议 / 实测记录加身份字段与契约版本字段 |
| `src/utility/runtime/runtime-setup-service.ts` | `verify`、`runRealProbe` 写新身份；默认实测 runner 改交付实测；触发启动自动重验 |
| `src/utility/runtime/member-delivery-live-test.ts`（新） | `runMemberDeliveryLiveTest` 与 `MEMBER_DELIVERY_CONTRACT_VERSION` |
| `src/utility/runtime/cli-detector.ts` | `testRuntimeConnectivity` 保留；不再作为成员绑定的实测（如删改用例，按实现定） |
| `src/utility/index.ts` | 启动后 `reverifyStaleProtocolsOnStartup`；会话成功刷新钩子 |
| `src/utility/agent-session/service.ts` | 正常 `end_turn` 后刷新协议 / 实测记录 |
| `src/utility/db/team-member-lifecycle.ts` | 绑定门、`performTeamMemberInvite` 的去重候选；`get_team` 显示成员引擎实测（`management-tools.ts` 的输出若有需要） |
| `src/utility/bot/manager-executor.ts` | `team_member_invite` 遇到未实测引擎时的自动实测 / 批准分支（与 §12 第 1 项一致） |

包 C：

| 文件 | 改动 |
|---|---|
| `src/shared/manager-contracts.ts` | `ManagerAction` 加 `delegate_member_work`；`MANAGER_ACTION_TIER` 加 `pre_authorized` |
| `src/utility/bot/manager-actions.ts` | 新动作 zod `.strict()` 联合 |
| `src/utility/bot/manager-policy.ts` | `preAuthorizedDenial`：taskId 时看 `autoDispatchApprovedTasks`，问询不受 |
| `src/utility/bot/manager-executor.ts` | 新动作的 target / version / perform / 唤醒 / 回执；写群消息、成员回复、义务链接（与 D 协同） |
| `src/utility/bot/manager-runtime.ts` | `OUTPUT_CONTRACT` kind 清单与 `ACTION_PAYLOAD_GUIDE` 新动作条目（与 A 同文件） |
| `src/utility/bot/manager-reply-quote.ts` | 任务级 kind 列表（如涉及） |
| `src/utility/db/schema.ts` | 迁移 61：两张表 + `member_work_turns` 四列；`SCHEMA_VERSION` 60 → 61 |
| `src/utility/db/member-work-turns.ts` | 新列读写；成员回复写入群聊；`member_turn_finished` payload 加 `obligationId` / `sourceMessageId` / `expectedResult` |
| `src/utility/db/team-collaboration.ts` 或新模块 | 宿主渲染的委派消息与系统动态写入（`insertTeamMessage` 同源路径） |
| `src/utility/db/manager-obligations.ts`（新） | 义务与链接的读写、状态转移、`renderOpenObligationsForPrompt` |
| `src/utility/db/manager-policy.ts`、`manager-settings-service.ts` | 不动（默认值已全开） |

包 D：

| 文件 | 改动 |
|---|---|
| `src/utility/bot/runtime.ts` | `ceo_request` 入队同事务建 `open` 义务，`payload.obligationId`；回合完成写 `replied_at` 与状态 |
| `src/utility/db/manager-events.ts` / `bot/manager-events.ts` | 任务 / 回合收口时更新义务；事件文本按义务附【原 CEO 请求】；`task_failed` 关联查找；事件 payload 透传 |
| `src/utility/db/team-lifecycle` 相关（`task-lifecycle.ts`、`manager-obligations.ts`） | `task_accepted` / `done` / 失败 / 取消时推进义务状态 |
| `src/utility/bot/management-context.ts` | `renderManagementContextAsText` 增【未完成的 CEO 请求（宿主记录）】 |
| `src/utility/bot/opening-brief.ts` | 未完成请求并入开场简报（按现有结构） |
| `src/utility/__tests__/` 新用例 | 见 §8；迁移用例和版本钉子按 C 的 v61 补 |

依赖方向：A 只改提示词与技能（`manager-runtime.ts` 里 `ACTION_PAYLOAD_GUIDE` 的条目归 C）；B 改运行时档案 / 设置 / 成员生命周期；C 改动作与迁移；D 改义务与提示词上下文。`manager-runtime.ts`、`manager-executor.ts`、`manager-events.ts`、`bot/runtime.ts`、`schema.ts` 是多包共享文件，派工时按文件归属划清或在同一 worker 顺序做（实现时在任务书里列明）。

## 8. 用例与变异

沿用假端口写法；每条断言实际副作用（`team_messages` 行、`member_work_turns` 行、`manager_action_ledger`、`tasks.assignee_member_id`、审计、`send` 全文），不只断言文本包含。

**A. 身份、技能与提示词（MAO-01、02、03）**

- A1 管家提示词含 `MANAGER_DUTY`（在 `PLATFORM_RULES` 之后），首回合全文含；同一原生会话第二回合按台账不再重发；`duty` 在块清单里。
- A2 管理技能加载 5 条，含 `autonomous-operations`；`MANAGEMENT_SKILL_IDS` 含它；技能正文含六项职责与策略表的关键句。
- A3 指定成员段标题为「用户点名，优先派给他」，含「不要默默换人」的说明。
- A4 `READ_TOOL_GUIDE` 与 `get_runtime_capabilities` 工具描述都不再含「降级或不可用的引擎不要派给它新工作」，含新的参考式表述。
- A5 `member_turn_finished` / `task_failed` 事件文本含「继续解决」职责句，有义务时附【原 CEO 请求】段。

**B. 能力结论、身份与重验（MAO-02 机制）**

- B1 协议记录身份变了（engineIdentityKey 不同）→ verdict `stale`，原因「记录过期」；无记录 / failed → `degraded`；缺登录 → `unavailable`；正常 → `ready`。
- B2 启动自动重验：stale 且被角色或成员使用的引擎被 `verify(runtimeId, 'protocol')` 重验并写当前身份与审计；未被使用的引擎不跑；单飞、不重复。
- B3 真实成功回合刷新协议记录（写 verified + 当前身份）；失败回合不刷新。
- B4 引擎身份不含应用包路径：路径变（模拟重打包）不使记录过期；引擎版本 / 内容哈希变或 `MEMBER_DELIVERY_CONTRACT_VERSION` 变 → 过期。
- B5 `stale` 在 `defaultRuntimeAvailability` 里算可用（带 notes），不阻断；`unavailable` 仍阻断。

**C. 交付实测、绑定门与去重（MAO-04、09）**

- C1 `runMemberDeliveryLiveTest`：引擎返回合法 `{summary, body}` → `passed`；返回缺 `summary` 的 JSON → `failed` 并记录原因；记录带身份与契约版本。
- C2 管家 `team_member_invite` 指向没实测的引擎：按 §12 第 1 项（推荐默认：自动实测）在预算内跑一次；通过后成员创建并绑定；失败则不创建、回执带失败原因；需批准而未获批时回执 `approval_required` 且不创建。
- C3 存量成员绑着未实测引擎：`get_team` 显示未实测；`delegate_member_work` 预检拒绝 `MEMBER_RUNTIME_NOT_VERIFIED`，不建回合、不发群消息；实测通过后同一成员同一动作成功。
- C4 去重：同名 / 同角色已有 active agent，未传 `reuseExisting` 且未同时给 `separateIdentity` 与 `parallelReason` → 拒绝，回执带候选（id、名字、角色、引擎、在办任务数）；传 `reuseExisting` 返回现有成员；传 `separateIdentity` + `parallelReason` 允许新建。
- C5 成员设置 / 其它绑引擎入口同样要求有效实测（实现时列全入口，逐个用例）。

**D. 真实委派（MAO-05）**

- D1 任务型 `delegate_member_work` applied：`tasks.assignee_member_id = memberId`；`member_work_turns` 新行（kind task，`source_message_id`、`expected_result`、`reply_to_conversation`、`obligation_id` 正确）；`team_messages` 新行（`author_kind = manager`、`mention_ids_json` 恰为 `[memberId]`、`reply_to_id = sourceMessageId`、`task_id`、正文为宿主模板：`@<name> <instruction>` + 「预期结果：…」）；`manager_action_ledger` 记账；回执带 `turnId` / `messageId`；调度被唤醒。
- D2 问询型（无 taskId）：kind inquiry 回合；不写任务状态；`pumpMemberWorkInquiries` 被调用并派发；成功后成员回复写入群聊（`author_kind = agent`、`author_member_id = memberId`、`reply_to_id = 委派消息 id`）。
- D3 校验失败（成员停用 / 不存在 / 任务不是 todo / 未确认计划 / 依赖未满足 / 引擎未实测 / `sourceMessageId` 不存在 / `instruction` 或 `expectedResult` 空）：回执 rejected，`team_messages` 不新增、成员回合不新增（可见 @ 不能在没有真实委派时出现）。
- D4 `sourceMessageId` 缺省取本回合 `ceo_request` 的 ref；两者都没有 → 拒绝 `SOURCE_MESSAGE_REQUIRED`。
- D5 `replyToConversation = false`：成功后不写成员回复群消息，只进回合 / 回执。
- D6 成员回合失败：不写冒充成员的 `member_reply`，写 `delegation_failed` 系统消息（有原因）；义务进 `needs_followup`。

**E. 请求义务与完成验证（MAO-07）**

- E1 `ceo_request` 入队同事务建 `open` 义务（`source_message_id = 消息 id`、`designated_member_id` 取第一个 active agent mention）；事件 payload 带 `obligationId`。
- E2 管家只回复、没有委派：义务 `answered`（或 `waiting_ceo` 当有 `request_approval` / questions）；不算 `satisfied`。
- E3 `delegate_member_work` 生效：links（delegation_message、member_turn、task）写入，义务 `in_progress`；关联任务被签收（`task_accepted`）→ `satisfied`；管家回复自称「已完成」但任务未签收 → 仍 `in_progress`，不出现 `satisfied`。
- E4 关联任务失败 / 取消且无其它未结束关联 → `needs_followup`；下一次管家 prompt 的【未完成的 CEO 请求】列出它；`team` 回合不出现 private 请求。
- E5 迁移 61：旧库升级后两表与四列存在；已有行默认值（`reply_to_conversation = 0`、其余 null）；源表数据逐字节不变；`schema_migrations` 末行是 v61；版本钉子全部更新。
- E6 纯回复（无链接无提问）→ `answered`，不展示为「未完成」。

**F. 失败再入（MAO-06）**

- F1 成员回合失败（问询型 / 任务型）入队的 `member_turn_finished` payload 带 `obligationId`、`sourceMessageId`、`expectedResult`；事件文本含「继续解决」与原请求段。
- F2 任务失败 `task_failed` 事件文本按 ref 找到义务并附原请求；无义务时照旧。
- F3 再入后管家用 `delegate_member_work` 重新委派 / 用 `reassign_task` 改派：义务添加新 link，旧失败回合不再挡路（`needs_followup` → `in_progress`）。

**G. 恢复、交接与去重（MAO-08、09）**

- G1 `reassign_task` 带 `handoffNote` 后新成员的 `get_task_briefs` / 交接快照可用（既有路径回归 + 新 link 写入）。
- G2 `delegate_member_work` 在已有失败尝试的任务上，成员回合 `instruction` 前缀含上次失败原因与最近简报摘要（宿主生成，不改模型字段）。
- G3 停用成员（`team_member_deactivate`）的既有行为不被本文破坏（回归）。

**H. 群聊动态（MAO-10）**

- H1 `team_member_invite` applied → 一条 `author_kind = system` 的入队消息（「项目管家邀请了「X」加入项目」）；`team_member_deactivate` 类似。
- H2 一次委派 → 群聊顺序：管家委派消息（@）→ 成员回复（或失败系统消息）；同一收口不重复两条提示。
- H3 模型文本里出现「已派给 X / 已创建 Y」但没有对应生效回执：不产生任何 `team_messages`（沿用既有宣称核对）。

**变异检查（必做，逐项写进证据文档）**

| 编号 | 变异 | 应失败的用例 |
|---|---|---|
| M1 | 去掉 `MANAGER_DUTY` 块 | A1 |
| M2 | 技能不加进 `MANAGEMENT_SKILL_IDS` | A2 |
| M3 | 指定成员段保留旧标题 / 旧「仅供参考」 | A3 |
| M4 | 保留「降级或不可用的引擎不要派给它新工作」 | A4 |
| M5 | `stale` 仍按 `degraded` 算（或不存在 stale 档） | B1 |
| M6 | 启动不自动重验 | B2 |
| M7 | 真实成功不刷新协议 / 实测记录 | B3 |
| M8 | 引擎身份仍用应用包路径 / 忽略契约版本 | B4 |
| M9 | 交付实测只看 JSON 能否解析、不看 `summary` / `body` | C1 |
| M10 | 绑定成员不要求交付实测 | C2、C3 |
| M11 | 存量成员的委派不查实测 | C3 |
| M12 | 去重候选不返回 / 不拒绝 | C4 |
| M13 | `delegate_member_work` 不设 `assignee_member_id` | D1 |
| M14 | 委派消息不写 `mention_ids_json` 或用模型自由文本作正文 | D1、D5 |
| M15 | 校验失败仍写群消息 / 成员回合 | D3 |
| M16 | 缺 `sourceMessageId` 时随便填一个 / 不拒绝 | D4 |
| M17 | 不建请求义务 / 义务 `satisfied` 由回复文本写入 | E1、E3 |
| M18 | 任务失败不推进义务到 `needs_followup` | E4、F2 |
| M19 | 事件 payload 不带 `obligationId` / 事件文本不附原请求 | F1、F2 |
| M20 | 成员回复发成错误作者（不是 `agent`+memberId） | D2 |
| M21 | 新成员加入不写系统动态 | H1 |

变异脚本必须 `finally` 还原并给子进程显式 `PATH`；开变异前先确认未变异的树全绿。

## 9. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm test bot-turn-ledger bot-turn bot-manager-runtime bot-manager-events bot-manager-policy bot-manager-actions bot-manager-executor bot-turn-mode management-skills runtime-capability-profile runtime-setup cli-detector agent-session-service bot-runtime opening-brief db-migration
pnpm run build
git diff --check
```

包 C 升 schema（60 → 61）后按既有约定跑**全量** `pnpm test`（在定稿的树上，先冻结工作树并检查磁盘余量）；定向过滤覆盖不到迁移与版本钉子用例。全量之前重新 grep 钉着 60 的用例文件（写规格时是 39 个 `toBe(60)`、19 个列迁移名）。

## 10. 真机验收

### 10.1 真机前置

- 从新 dev 打包重启（先退旧实例），备份数据目录；项目用默认策略（或显式打开 §2.1 列出的开关）。
- 至少一个可用引擎（通过交付实测）与一个健康成员。

### 10.2 真机验收：MAO-01、05、07、10（正常路径）

1. 项目群聊 @ 一名可用成员，发「请给我个文案」。
2. 预期：管家提示词含【这条消息指定的成员（用户点名，优先派给他）】；管家调用 `delegate_member_work`（`manager_action_ledger` 有记录）；`team_messages` 出现 `author_kind = manager`、带 @ 的 `manager_delegation` 消息；成员回合创建、任务 `assignee_member_id` 为该成员；成员执行成功；群聊出现该成员的 `member_reply`；任务到待验收；管家验收后 `manager_request_obligations.state = satisfied`。
3. 量与记录：`agent_session_events`（无重复整包，见会话上下文规格）、`member_work_turns` 新列、`manager_obligation_links` 行数。

### 10.3 真机验收：MAO-02、04、09（故障路径，复现原截图）

1. 让一名成员的引擎不通过交付实测（如沿用当前绑着 `cli_agy` 的文案写手，或新绑一个坏引擎）。@ 该成员发需求。
2. 预期：管家提示词中该引擎结论是记录过期 / 降级 / liveTest not_run；管家不自己写稿也不直接问 CEO；先查 `get_team`、`get_runtime_capabilities`；按技能尝试恢复 / 换人 / 新建成员；新建成员时引擎先过交付实测（看自动批准是否按 §12 第 1 项生效）；新成员实测通过后 `delegate_member_work` 生效，群聊出现 @新成员消息；成员交付；管家检查质量并向 CEO 交付；原成员异常在回复里说明并在看板留痕。
3. 预期不出现：同名重复成员（「文案写手 2」等）被无故创建；没有生效回执就宣称已建成员 / 已派工。

### 10.4 真机验收：升级后自动重握

1. 不重做握手，直接从新包启动（内置 DSH 路径变化）。
2. 预期：`runtime_protocol_observations_v1` 的 `cli_dsh` 记录被启动任务刷新为 `verified`（当前身份），审计有 `runtime.protocol_reverified`；管家提示词里 `cli_dsh` 不再显示「协议握手未验证」；@ 成员仍能派工。

### 10.5 真机验收：失败再入

1. 让一个被委派的任务失败（例如引擎返回缺 `summary`）。
2. 预期：`task_failed` / `member_turn_finished` 事件文本带【原 CEO 请求】与「继续解决」；管家新回合按技能重试 / 改派 / 换人 / 重新委派；义务从 `needs_followup` 回到 `in_progress` 或最终 `satisfied`；确实无解时 `request_approval` 或如实说明。

## 11. 未验证范围与留给后续

- 真机模型行为：技能 + 提示词能否让管家稳定地选择正确策略（而不是全部自己写或全部新建成员）——未测，靠 §10。
- 自动重握手的耗时、与 DSH 首次初始化的竞争、启动时序——未测；实现时注意不阻塞启动。
- 交付实测的花费与时长（每个引擎一次真实调用）——未测；预算记账依赖既有费用授权。
- `assign_member_work` 任务型在现状下是否真把任务交给被点名成员（读代码：只建回合、不写 `assigneeMemberId`）——未真机验证，留一条待查。
- 群聊新 `source_kind`（`manager_delegation`、`member_reply`、`delegation_failed` 等）在渲染层的展示未核对；实现时确认现有聊天列表按 `author_kind` / `source_kind` 都能正常渲染。
- `team_member_deactivate` 的 `handoff` 策略在途任务收口的既有缺口不在本文范围。
- agy / Codex 等其它引擎的交付实测通过率未测（已知 agy 交付契约缺口）。
- MAO-11 的确认门槛审计只出清单，不改门禁。
- 成员侧（检索、会话、交接）不做。

## 12. 解读与待确认

1. **管家发起创建 / 换绑时，宿主能否在已有预算内自动跑交付实测？** 建议：能。交付实测是一次真实模型调用，计入预算；预算不足或未授权时回执 `approval_required` 并出卡给 CEO。若要求每次都 CEO 点批准，「管家自主创建并验证」每建一个成员都要 CEO 介入，MAO-04 不成立。
2. **迁移 61 新建两张表 + `member_work_turns` 四列。** 备选是只写审计行 / 事件 payload，不推荐（义务要按状态扫描、按项目展示、与任务 / 回合互查）。升 60 → 61 要跑全量并补版本钉子。请确认接受这次 schema 变更。
3. **`delegate_member_work` 作为新动作，与 `assign_member_work` 并存**（旧动作语义不动，新技能与提示词引导用新动作）。备选是扩展 `assign_member_work` 的 payload（改动小但把「可见委派」与旧问询语义混在一起）。请确认取舍。
4. **`MANAGER_DUTY` 作为第六个带键常驻块进提示词**（同时进新管理技能）。它会让会话上下文台账的块集合与首回合基线断言变化（那批测试要更新）。备选：只放技能文件，不加常驻块（少改测试，但职责原则每回合只在技能正文里出现一次，不显眼）。建议两者都放。
5. **交付实测取代最小 JSON 推理成为「真实实测」**：`runRealProbe` 默认 runner 改为 `runMemberDeliveryLiveTest`；`testRuntimeConnectivity` 保留供连接性检查。请确认。
6. **引擎身份去应用包路径，改用 `engineIdentityKey`（版本 + 内容哈希 / 外部路径+版本）**；旧记录无身份字段按「记录过期」处理（自动重验即可，不要求 CEO 操作）。请确认。
7. **绑定门与去重收紧了两条既有路径**：把成员绑到没通过交付实测的引擎会被拒绝；新建同名 / 同角色成员未说明理由会被拒绝。请确认这是想要的效果。
8. **`delegate_member_work` 的 `sourceMessageId` 可省略**（宿主从当前 `ceo_request` 事件自动填；没有事件也没有值就拒绝）。用户的接口草案里是必填；为了让模型不必记住消息 id，建议宿主兜底。
9. **义务「已满足」只由宿主按事实判定**（关联任务签收 / 完成且有交付，或问询回合成功），管家回复自称不算；`answered` 的纯闲聊不展示为未完成。请确认。
10. **MAO-11 本轮只出审计清单**，不改确认门槛；要放开哪几项请单独点。
