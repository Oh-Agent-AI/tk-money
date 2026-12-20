# V1.5 / 05　ADE 执行与停止

P0 · CF-04 · dev 027bf46 · 05A / 05B / 05C 与复审修正已合并进 dev（`4dade10`）；产品集成（05D）进行中

**前置**　04，真实派工受基线风险约束

**本轮交付**　接通一次 Task 到一次图运行，先只读工具，再验证两个 Runtime 交接。保留现有管家五工具的作用域，图启动走已审批任务。实现状态查询、取消和恢复入口。

**回退**　冻结新认领，保留停止证据与对账通道，确认退出后才释放租约。

**实施状态（2026-12-20）**　§3.3、§3.4、§7 的运行关联、状态投影、控制入口、真实委派端口与宿主入口已随 05A / 05B / 05C 合并进 dev，证据与七轮复审修正见 [05 集成证据](../TK_MONEY_V1.5_05_ADE_EXECUTION_EVIDENCE.md)。把已审批的 Task 接到固定 Kit 的产品集成（Kit 目录、执行契约、静态试算、Loop 启动、产物与签收、管家工具与界面）按《TK-Money V1.5｜Manager 任务规划、Workflow 执行与产物集成》（[规格](../TK_MONEY_V1.5_MANAGER_WORKFLOW_INTEGRATION_SPEC_V1.0.md)，已入库）分 D1–D5 推进：D1（含审核修正 D1-01：工作流未执行不得签收）已合并进 dev，见 [05D D1 证据](../TK_MONEY_V1.5_05D_D1_KIT_CATALOG_EVIDENCE.md)；D2（Project Loop 真实启动：启动、一卡一运行、取消传导、状态回写、认领后中断的补查、手动启动同一路由）已在分支 `feat/v1.5-05d-d2-project-loop` 开发完成，两轮复审修正在 `fix/v1.5-05d-d2-review`，最终复审通过后已合并进 dev（`0068c21`；开关 `ADE_WORKFLOW_KIT_START` 默认关闭），见 [05D D2 证据](../TK_MONEY_V1.5_05D_D2_PROJECT_LOOP_EVIDENCE.md)；D3（真实产物与签收：图输出落库、真实资产登记、两条验收入口、单上游交接）已在分支 `feat/v1.5-05d-d3-artifacts-acceptance` 开发完成并经复核修正；第一轮第三方复审的三项问题已在 `fix/v1.5-05d-d3-review` 修正，最终复审通过后已合并进 dev（`99a535c`；迁移 42），见 [05D D3 证据](../TK_MONEY_V1.5_05D_D3_ARTIFACTS_ACCEPTANCE_EVIDENCE.md)；D4（管家四工具受控注册、计划卡与任务详情）已开发并经集成复核修正（新开关 `ADE_WORKFLOW_KIT_TOOLS` 默认关闭），已推送（分支 `feat/v1.5-05d-d4-manager-controls`）；第一轮复审的三项问题（D4-01 / D4-02 / D4-03）已在 `fix/v1.5-05d-d4-review` 修正并推送，待复审、未合并，见 [05D D4 证据](../TK_MONEY_V1.5_05D_D4_MANAGER_CONTROLS_EVIDENCE.md)（§12）；D5 与 06A（持久恢复、对账钩子、AT08、WF-17）尚未开始。**06A 的真实生产启用阻塞项**：宿主销毁重建之后，结果不明的调用拦不住重新执行——免费、订阅、以及调用回来了但内容不可解析的按量付费三种都会另起运行并再次调用 Agent（[05D D2 证据](TK_MONEY_V1.5_05D_D2_PROJECT_LOOP_EVIDENCE.md) §10.2）；**06A 把调用意图与回执落库之前，不开放带不可逆外部效果的自动重跑**。

**入口边界**　复用 bot/turn-mode.ts 与 mcp/bot-tools.ts。action、envelope、oneshot 只代表会话通道。检查 execution-contract.ts、execution.ts、planner.ts、plan-validation.ts 的输入与输出限制，打通 task-executor.ts 与 task-lifecycle.ts 两条验收入口。REL-06、REL-10 未定位前只启用已验证通道，停止不明不得转移资源。

### 3.3 执行归属与 Agent Team

| 层级 | 唯一推进方 | 停止或恢复时的责任 |
|---|---|---|
| 项目和 Task | 现有 Project Loop | 同一 Task 只认领一次，已挂起图不重新派发 |
| 图及其分支 | LangGraph | 从绑定的 thread 和 checkpoint 恢复节点进度 |
| Agent 与工具调用 | ADE | 复核能力、授权、租约、操作回执、费用、进程退出 |
| 原生子代理 | 所属 Runtime | 内部委派，向宿主提供可核实的归属、用量与停止证据 |

DSH、Codex、MCode、ZCode、AGY、Gemini 等均按能力选择，实际可用性以环境探测为准。内外置及主子 Agent 适用同一准入规则。授权可按项目、操作和期限向下委派，子代理共享父级预算上限。无法验证授权传递或停止范围时，仅阻断受影响的能力并给出原因。不得凭运行时名称默认放行。普通 Task 与图节点复用同一执行服务，节点不得递归创建经营 Task。

首版用产物引用交接。需要协商的节点再接入现有 Worker Inbox、受控消息与共享接口。首轮验证两个不同 Runtime 在同一工单中交接指定版本、拒绝越权读取、重启后消息不重复。自主抢单、独立团队看板和跨项目协作暂缓。

### 3.4 试点必须解决的调度问题

现有循环等待 runTask 返回。长图启动后应持久化运行关联并返回已接收状态，等待结果时释放调度执行槽，允许其他就绪任务继续。保留任务占用标记，避免重复派工。图完成后由宿主按 runId 与 revision 幂等更新 Task 并通知 Manager。人工等待期间不得一直占用推理名额，停止未确认的排他资源仍须保留。

### 7.1 状态与操作

| 层级 | 状态 | 规则 |
|---|---|---|
| Run | draft、queued、running、pausing、paused、needs_review、cancelling、succeeded、partial、failed、cancelled | 单条异常不阻塞其余条目。所有可运行项耗尽且仍有待处理项时进入 needs_review |
| Item | pending、running、needs_review、succeeded、failed、cancelled | 一项一本书或一条视频。只有必需产物全部通过校验才成功 |
| Node | pending、ready、running、retry_wait、blocked、reconciling、succeeded、failed、skipped、cancelled | blocked 记录可操作原因。外部结果不明进入 reconciling |
| Attempt | claimed、started、settled、unknown、aborted | 对应一次调用，费用与业务结果分列。追加对账记录可将 unknown 转为 settled |

- **暂停**停止认领新节点，允许已发调用结算。尚有在途项时显示 pausing。恢复需校验版本、剩余额度和权限。
- **取消**先持久化取消意图，再发中断信号。禁止启动后继。超时且结果不明的动作保留待对账标识与费用预留。外部发布需要独立撤回流程。
- **批次汇总**未取消时，全成功为 succeeded，全失败为 failed，部分成功为 partial。已取消的批次保留成功项和费用。终态后重跑创建关联新运行。
- **任务签收**批次成功只生成候选交付。partial 默认不可整批签收。接受部分交付须重新明确范围和余项，保留原目标及审批记录。
- **超时恢复**可安全重放的本地节点才自动重排。模型调用需先查费用及回执，发布或扣款先查远端状态。旧租约持有者仅能追加晚到证据。

### 7.2 数据库与事务

在现有 SQLite 迁移链末尾按需追加。先验证现有表能否承载字段。金额按宿主统一口径换算，保留原始币种和凭证。禁止混币直接相加。

| 数据 | 权威来源与约束 |
|---|---|
| 模板与快照 | workflow_definitions 或版本化文件。项目、模板、版本唯一，固定依赖摘要 |
| 任务关联 | workflow_runs 记录 projectId、taskId、runId、parentRunId、requestId、planHash、revision、threadId、控制意图。项目内请求幂等 |
| 批次清单 | workflow_items 固定父项、业务键、顺序、预期数量及独立 thread 引用。状态是查询投影 |
| 节点与恢复 | LangGraph checkpoint 为执行位置依据。按需建立可重建的节点索引，无额外 ready 队列 |
| 执行与费用 | ADE 保存 attemptId、agentRunId、operationKey、租约、预留与回执。复用 production_cost_reservations 和 cost_entries，缺失操作去重能力时在宿主补齐 |
| 产物与事件 | 复用宿主版本、血缘、审计。补足缺失的端口关联与可靠通知，按运行和事件序号去重 |

图快照与 ADE 数据库允许分开提交。先保存宿主调用结果，再向图返回引用。若图快照落后，重放节点先按 operationKey 查询宿主，已完成直接取回原结果，未知进入对账。图内仅保存稳定 ID 和产物引用。

**一次运行的提交顺序**

1. 图确定可执行节点后，宿主短事务检查取消标志、并发名额和余额，以条件更新认领本次调用，递增租约版本，创建 attempt、预留费用及操作记录。
2. 事务外读取授权输入并调用执行器。执行前再查撤权。调用外部服务前持久化意图和稳定操作键。远端支持时传相同幂等键。
3. 输出写入临时目录，检查大小、摘要、Schema、路径和业务约束，再移入不可变内容存储。失败时隔离无效输出。
4. 短事务核对租约、项目和运行状态，提交引用、结算记录、调用结果及待投递事件，再由图保存进度。失去租约时禁止写当前结果，晚到回执交对账处理。
5. 崩溃后扫描未引用文件和未投递事件。先核对引用与保留期限再清理。消费者以 run_id 与 seq 去重，重复通知不会再创建任务。

## 本轮验收

| 编号 | 操作 | 通过条件 |
|---|---|---|
| AT07 | 双击启动，两进程竞争同一节点 | 一个运行、一个有效租约、一次预留 |
| AT08 | 在暂存后提交前及提交后通知前分别杀进程 | 恢复后无悬空成功产物，无重复逻辑事件 |
| AT09 | 在调用进行时暂停、取消并模拟迟到回执 | 不再派工，迟到证据可对账，不覆盖新状态 |
| AT16 | 节点排队后撤销权限或改变运行时指纹 | 调用前拒绝，不退回旧执行路径 |
| AT34 | 取消带原生后代的节点 | 未确认期间禁止重派、转交租约或虚报完成 |
| AT36 | 两个不同 Runtime 交接产物，尝试跨项目读取 | 可追踪真实版本，越权被拒。消息通道启用时另验重启去重 |
| AT38 | 普通任务与 Workflow 分别尝试直接完成和人工验收 | 两条入口都校验范围、版本和必需产物，普通任务无回归 |

交付时附提交号、测试命令、实测结果、未验证范围和回退记录。模拟与真实执行分列。
