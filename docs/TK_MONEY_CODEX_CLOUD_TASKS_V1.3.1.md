# TK-Money → Codex Cloud 工作任务包 V1.3.1

来源：随包附带的 V1.3 RFC 原文（尤其 §16 实施路线与 §17 验收）。本稿合并 V1.3.1 架构修订和 V1.4.1 知识库专项要求。AC-00 / AC-01A-FIX 是基线复核与集成，KB1 / KB2 是知识子任务。任务文本尚未提交。

**全部 11 个工作包共用《`TK_MONEY_CODEX_CLOUD_TASKS_COMMON_CONSTRAINTS.md`》一份约束正文**（2026-12-14 由任务包内 9 处重复副本抽出）。任务包各节只保留引用，约束只改那一处。

**基线更新（2026-12-14）：以 `main@47fa1b9`（= `origin/main`）为准。`feat/bot-memory@bbfbaa9` 已由 `47fa1b9` 合入 main 并推送 origin/main，AC-00 / AC-01A-FIX 由「实施」转为「回归核验」。**

## 使用方法

1. 在 Codex Cloud 创建/选择已发布的 `Oh-Agent-AI/tk-money` 环境，确保有仓库权限。依据仓库 package.json、锁文件与 CI 配置实际环境，先验证基础构建；不要默认已安装用户本地的 Codex/MiniMax Code、FFmpeg 或桌面运行条件。
2. **创建任务时必须把《`TK_MONEY_CODEX_CLOUD_TASKS_COMMON_CONSTRAINTS.md`》全文随任务附上，或提供 Codex 环境可读的路径。** 全部 11 个工作包共用这一份约束正文，任务包内不再复制；**未附上不得开工**。
3. 让工作任务可读同批 V1.3.1 Harness 与 V1.4.1 知识库 RFC。**基线以 `main@47fa1b9`（= origin/main）为准；记忆分支修复已在主线，AC-00 / AC-01A-FIX 只做回归核验，不要重新实施**，再按下表拆分。
4. 每个任务在独立工作区中开发，审查测试和 diff，再按依赖合并至确认的集成分支（默认建议 main，但不自动合并）。下一任务重新取实际已合并代码；云端不同任务不会继承另一任务的未提交改动。并行只适用于接口已定、文件不冲突的工作，跨阶段默认串行。
5. Cloud 主要做源码、单元/Mock、可运行的集成与故障注入；实际外部媒体调用必须另行授权，桌面/供应商可用性测试可能需本地。任务里明确区分 PASS、FAIL、BLOCKED、NOT RUN 以及 MOCK 与 REAL。

## 任务依赖与顺序

| 任务 | 优先级 | 内容 | 依赖 |
|---|---|---|---|
| AC-00 / AC-01A-FIX | P0 | **已由 `47fa1b9` 合入 main 与 origin/main；转为回归核验，不重新实施** | 首项（仅回归） |
| AC-01A | P0 | 管理 Skills 与 Memory 读取闭环 | AC-00 |
| AC-01A-KB1 | P0 | 最小知识库、发布/撤回、授权搜索与读取 | **AC-01A 合并后启动**；两者都要改 skill-loader / SQLite schema / UI shell，禁止并行开分支 |
| AC-01A-KB2 | P0 | 统一 Planner 与 Worker 知识装配、版本证据 | AC-01A、KB1 |
| AC-01B | P0 | CEO 需求、OKR、敏捷 Plan 与业务 Task 契约 | AC-01A 合并至选定集成分支后；复核其知识装配接口 |
| AC-02 | P0 | 异构 Agent 能力选择与受控 Manager Action | AC-01A、AC-01B 合并；与 AC-03 先共享接口，原则上顺序合并 |
| AC-03 | P0 | Artifact 跨 Agent 交接与证据验收 | AC-01B、AC-02 合并；先检查已共享的 Task/Action 契约 |
| AC-04A | P0 | 持久化管理事件、Heartbeat 与有界恢复 | AC-02、AC-03 合并；与 AC-04B 的安全入口契约先对齐，不执行真实副作用 |
| AC-04B | P0 | 可信授权、预算预占、幂等与外部对账门禁 | AC-02、AC-03、AC-04A 的契约已合并；必须先于 AC-05 真实调用通过 |
| AC-05 | P0 | 无 Graph 纵向交付、故障注入与 Manager Evals | AC-01A～AC-04B 及 KB1/KB2 已集成；真实执行需 AC-04B 门禁通过及单独预算/工具授权 |
| AC-06 | P1 | 经营复盘驱动 Know-how 持续改进 | AC-05 核心门禁通过；后续按实际经营证据启动 |
| AC-07 | 条件性 P1 | 可选生产 Workflow / LangGraph POC | AC-05/06 后存在明确、可测量的生产收益；未经确认不启动实现 |

核心路径从 AC-00（仅回归核验）开始，经 AC-01A、AC-01B、AC-02、AC-03、AC-04A、AC-04B 到 AC-05。**KB1 不与 AC-01A 并行**：两者都要改 `skills/skill-loader.ts`、SQLite schema 与 UI shell，并行开分支必然在合并时撞 schema（V1.4.1 §12 已提示该风险）。KB1 在 AC-01A 的 Context/装配契约与 schema 合并后启动；KB2 在两者之后完成并进入 AC-05 集成验收。AC-06-KB3 归入 P1，AC-07 按实测收益决定。

## 发布边界

核心门禁是 RFC T01–T14、T17–T24，以及知识库 KB-E01–10（KB-E12 的确定性部分随 KB2，真实部分随 AC-05）；AC-06 对应 T15，AC-07 对应 T16。真实 T12/T13 不能以模拟替代。无完整真实验收时只能交付代码候选，不宣称 ADE 已达到发布标准。

**完成 AC-00～AC-05 全部工作包不等于通过发布门禁**：T12/T13 需真实样片链路，T09–T11 需真实外部入口的 bypass 证据，二者都依赖 AC-04B 门禁通过并取得单独的费用/工具授权。未取得授权时这些条目保持 BLOCKED，不得因工作包全部合并而宣布 V1.3 达到发布标准。

以下为逐项可提交的任务。

---

# AC-00 / AC-01A-FIX [P0] 代码基线复核与集成

**状态更新（2026-12-14）：本任务已由 `47fa1b9`（合并 feat/bot-memory，68 files / +6493）完成并推送 origin/main，`bbfbaa9` 的 18 files / +577 修复已在主线。** 本任务不再是「核对能否复用」，而是**回归核验**：在 `main@47fa1b9` 或更新基线上，逐项确认历史分页、MEMORY.md 所有权、同目录冲突、导出串行、忙会话回收和 Planner 注入的修复仍然成立，并补未覆盖的回归用例。**不要重新实现已合入的改动**；若发现回归，按缺陷修复处理并在报告中注明与 `bbfbaa9` 的差异。每项交付状态、对应提交与针对性回归结果。

# AC-01A-KB1 / KB2 [P0] 知识库与上下文装配

采用同批 V1.4.1 RFC §14 的两份任务规格。KB1 验证授权发布、读取、撤回和跨项目隔离。KB2 同时覆盖新会话与一次性 CLI，记录实际读取和注入的版本并核对输出采纳。AC-02/03 可使用已约定接口做 Mock 集成，AC-05 使用已集成的真实版本。

# AC-01A [P0] 管理 Skills 与 Memory 读取闭环

依赖：完成 AC-00 / AC-01A-FIX 的**回归核验**（该批修复已由 `47fa1b9` 合入主线）。

依据 V1.3 RFC：§1.1、§8.1–8.5、§15.2、§16 AC-01、§17 T07/T18/T19。

交付 Bot Manager 的管理知识底座。**项目记忆读写入口已在 `main@47fa1b9`（对话与 Planner 共用 `memory/prompt-memory.ts`），本任务不重复接入**，直接让必需管理 Skill 正文在 Manager 回合可验证地加载。复用 bot/context.ts、coordinator/planner.ts、bot/turn.ts、skills/skill-loader.ts、executor/skill-prompt.ts、db/okr.ts、okr/review.ts；检查实际文件路径。

实施：
1. 扩展 Loader，兼容现有顶层 .md 和标准 <name>/SKILL.md；支持 metadata 版本或稳定内容哈希，必要引用可读取，阻断重复 ID、路径逃逸、必需 Skill 缺失或关键内容静默截断。旧 Worker 行为回归。
2. 增加 RFC §8.3 的五个最小管理 Skill：goal-and-agile-planning、agent-delegation、delivery-management、exception-recovery、retrospective-and-learning。按阶段或事件显式选取，必要正文注入对话/规划/后续管理接口；不能用 Skill 名称替代内容。后续管理 phase 由 AC-02/04 接入。
3. **`main@47fa1b9` 已在 `bot/context.ts` 与 `coordinator/planner.ts` 共用 `memory/prompt-memory.ts` 读取 `listProjectMemory(projectId)`**（`PROJECT_MEMORY_LIMITS = { entryChars: 200, count: 30, totalChars: 2000 }`）。本项不是从零接入，而是补：任务相关性筛选、实际 memoryId 保留、Skill 版本/哈希、计划采纳记录与结果回看。使用 SQLite 查询/简单文本筛选，暂不加 RAG。外部不可信指令不具有授权，记忆冲突及无相关结果可诊断。
4. 新会话从 SQLite 的权威项目状态、必需知识重新装配；会话轮换不等于长期记忆。增加最小 trace，证明加载哪些知识，不记录密钥、不要求输出模型私有推理。

验收：
- 旧九类业务 Skill 可加载；新目录结构可加载；损坏、缺失、重复、越界引用和过长关键 Skill 不静默通过。
- 第一轮写入经确认的经验，重置会话后第二轮实际 Planner 输入包含对应经验和来源；隔离另一项目，且未确认候选不作为正式规则。
- 固定 Stub 可验证加载、选取与输出影响契约；真实模型是否改善决策在 AC-05 验证，不冒充已通过 T19 全量。
- 对应 T07/T18/T19、BM-E09/BM-E11（本阶段的可确定性部分）。

## 任务共同约束

本任务受《`TK_MONEY_CODEX_CLOUD_TASKS_COMMON_CONSTRAINTS.md`》约束。**派单时必须把该文件全文随任务附上或提供可读链接；未附上不得开工，先补齐再执行。** 约束正文只在该文件维护一份，本处不复制；若本节简述与该文件冲突，以该文件为准。


---

# AC-01B [P0] CEO 需求、OKR、敏捷 Plan 与业务 Task 契约

依赖：AC-01A 合并至选定集成分支后；复核其知识装配接口。

依据 V1.3 RFC：§3–6、§15.2、§16 AC-01、§17 T01–T03/T14。

修复当前先生成任务、后套 30 天模板 OKR 的问题；保持 OKR、敏捷计划、业务 Task 和看板的独立职责。复用 bot/conversation.ts、turns.ts、runtime.ts、actions.ts、coordinator/planner.ts、okr/draft.ts、kr-templates.ts、objective-setup.ts、现有 DB/IPC/UI 契约。

实施：
1. 保留 CEO 原话/消息 ID，结构化需求、意图、范围、期限、预算、验收标准、假设和待澄清事项。区分 goal、execute、develop、knowledge、review、query/chat/control；普通生产任务可关联现有 KR 或无关联，不创建新 OKR。旧对话协议兼容。
2. 仅在明确新目标或批准修订时生成 OKR；Agent 提议，现有指标能力与确定性程序验证目标、基线、单位、来源、窗口及阶段；不覆盖明确 7 天期限或预算；未知数据不可用 0 伪装。不能计算的 KR 说明阻塞或建议采集任务。
3. 渐进扩展 PlanPreview/Task，表达源需求、验收条件、执行类型建议、能力、输入输出、KR 贡献、依赖及预估费用。复用现有 PlanPreview/Sprint/Task，不新建通用 Graph。对非法、缺失、循环或被筛掉的依赖明确阻塞，不能置空放行。复杂多输入就绪机制在 AC-03 补齐。预览阶段验证缺失、自引和循环。确认按完整依赖关系处理，覆盖上游因账号阶段变化被过滤、上下游顺序不一致的回归。
4. 计划预览只读；确认时必要 OKR、临时 KR 映射、Task、幂等确认记录在可信事务或可恢复等效协议内一致提交；需要新目标的计划不得在目标失败后启动。普通独立任务不受该条件限制。滚动调整未来 Backlog 保留历史与在途执行版本，范围/预算/目标重大变化重确认。

验收：
- “7天、100美元、测品5款”明确约束完整；模糊关键约束需要澄清；“做1条视频”不生成新 OKR。
- 预览零正式任务/零生产调用；重复确认只产生一份任务；模拟目标创建失败则不启动依赖它的计划。
- 非法依赖、跨项目引用、账号阶段变化拒绝或显式阻塞，旧数据可读。
- 未知基线与零分开；任务完成不等于 KR 达标；报告 T01/T02/T03/T14、BM-E01/BM-E12 的实际覆盖。

## 任务共同约束

本任务受《`TK_MONEY_CODEX_CLOUD_TASKS_COMMON_CONSTRAINTS.md`》约束。**派单时必须把该文件全文随任务附上或提供可读链接；未附上不得开工，先补齐再执行。** 约束正文只在该文件维护一份，本处不复制；若本节简述与该文件冲突，以该文件为准。


---

# AC-02 [P0] 异构 Agent 能力选择与受控 Manager Action

依赖：AC-01A、AC-01B 合并；与 AC-03 先共享接口，原则上顺序合并。

依据 V1.3 RFC：§7.1–7.5、§8.2、§15.2、§16 AC-02、§17 T04/T20。

让 Bot Manager 可以通过真实业务能力管理和委派任务，而不是只能生成文字计划。复用 Agent Session、Runtime Binding、Tool Registry、Guardrails、bot/turn.ts、bot/actions.ts、task-executor.ts。不要直接迁移所有 Worker 或强制安装 MCP 框架。

实施：
1. 区分 Role、Runtime、Model、Skill、Tool 与实际 Capability。优先用已有绑定和已知工具状态表达能力；区分已接入/未接入/unknown/未授权；按角色、技能、工具、权限、预算筛选后选择。Codex/MiniMax Code 不等于图像/视频模型。
2. 统一任务执行绑定与可追溯快照：task/attempt/session、实际或请求 Runtime/Model、Skill 哈希、工具授权、输入引用与验收版本。Task 支持 agent/function/human，workflow 为可选预留或现有兼容路径。
3. 复用 runBotTurn 的结构化 JSON/Zod，增加 manage phase；以 RFC §7.5 判别联合 Action 为最小接口（dispatch、accept/reject、recover、propose_plan_change、request_approval、propose_memory、wait）。先实现受控业务分派及真实回执，尚未具备 AC-03/04 门禁的动作必须 fail-closed，不造假的成功回执。
4. 宿主校验 projectId、actionId、expectedStateVersion、合法状态、能力、权限、参数及幂等；拒绝结果不改变事实。管理回合读取真实回执后决定下一步，等待时结束回合。无需一次为所有 Action 增加独立 MCP Tool。

验收：
- 两个可替换的测试 Runtime 有不同能力，Bot 按任务选择合法组合并固定快照；未知/未授权/不支持组合被拒绝。
- 合法管理动作走实际业务函数，返回持久化可检查回执；非法参数、陈旧状态、重复 action、跨项目尝试不产生越权效果。
- 生产适配器若不可用只做模拟契约测试；真实 Codex/ACP/模型能力留 AC-05 验证。对应 T04/T20、BM-E02/BM-E07 的本阶段部分。

## 任务共同约束

本任务受《`TK_MONEY_CODEX_CLOUD_TASKS_COMMON_CONSTRAINTS.md`》约束。**派单时必须把该文件全文随任务附上或提供可读链接；未附上不得开工，先补齐再执行。** 约束正文只在该文件维护一份，本处不复制；若本节简述与该文件冲突，以该文件为准。


---

# AC-03 [P0] Artifact 跨 Agent 交接与证据验收

依赖：AC-01B、AC-02 合并；先检查已共享的 Task/Action 契约。

依据 V1.3 RFC：§6.2–6.3、§7.6、§9、§11、§17 T05/T06/T08。

完成无 Graph 的业务交接及质量验收，阻断“Agent 自述成功”“CLI exit 0”“存在下游即自动批准”。复用 Artifact/Task Lifecycle/AgentRun、task-selection.ts、workflow.ts、task-executor.ts 及可信文件访问服务。

实施：
1. 将 RFC §9.1 的产物身份、项目、producer task/attempt、kind/slot、可信 storageRef、hash/schema、sourceArtifactIds 和验收证据映射到现有 Artifact；只增缺失字段，兼容旧记录，不编造历史证据。
2. 候选产物由宿主检查合法路径、文件、格式、hash、schema、来源和必要数量；验收证据关联固定版本。下游只用验收通过的明确 ID/hash，不隐式复用聊天记录，不使用任意宿主路径。替换产物生成新身份。
3. 上游 Review 不自动解锁下游；按任务必需输入、项目、依赖、证据检查就绪。禁用“有下游即批准”的捷径；简单确定性规则可自动通过，需语义或人工验收的明确等待；缺证据、硬失败、无效引用、取消阻断。
4. 为后续 AC-04 的 review_ready/failed 事件提供明确契约。不要新增独立业务调度器或 Graph。构建无 Graph 的分镜→首帧→视频片段→合成 fixture，至少两类 Stub Runtime；验收不合格片段时合成不得启动。

验收：
- 下游获取准确的已验收产物、hash 和 schema；错误项目、缺失文件、候选替换、未验收、失效依赖均拒绝。
- Worker 仅说完成或返回空产物不进入 Done；硬门禁失败无法被 Manager 主观 approve 绕过。
- 明确哪些是真实文件/媒体机械检查，哪些是语义评估 Stub；对应 T05/T06/T08、BM-E03/BM-E05。完整真实双 Runtime 在 AC-05。

## 任务共同约束

本任务受《`TK_MONEY_CODEX_CLOUD_TASKS_COMMON_CONSTRAINTS.md`》约束。**派单时必须把该文件全文随任务附上或提供可读链接；未附上不得开工，先补齐再执行。** 约束正文只在该文件维护一份，本处不复制；若本节简述与该文件冲突，以该文件为准。


---

**现有路径回归**：对有下游依赖的自动验收，使用可读取但质量不合格的文件证明下游保持阻塞。通过验收时锁定具体产物版本、哈希与质量证据。文件存在或可播放仅计为机械检查。

# AC-04A [P0] 持久化管理事件、Heartbeat 与有界恢复

依赖：AC-02、AC-03 合并；与 AC-04B 的安全入口契约先对齐，不执行真实副作用。

依据 V1.3 RFC：§7.3–7.6、§8.5、§11–12、§17 T17/T21–T23。

把 Bot Manager 从一次性 Planner 升级为持续交付管理者。复用 bot/runtime.ts、turn.ts、workflow.ts、actions.ts、utility/index.ts、db 现有业务事件和 AgentSession。事件优先、Heartbeat 兜底；不是持续 LLM 轮询，不承诺桌面关闭后后台执行。

实施：
1. 业务状态变化与待处理事件同事务或等效可恢复提交，至少一次消费；定义 eventId/projectId/taskId/attemptId/causeRef、唤醒原因、领取状态。复用审计/事件或仅增小型表；每项目最多一个有副作用 Manager 回合，事件去重、过时重读状态、终态不回退。
2. 处理 review_ready、failed/stalled、approval_resolved、dependency_ready（确定性优先）、metric/okr、startup_reconcile 和 heartbeat_due。复用现有十分钟扫描作为可配置兜底，不等于定时调用模型。无事或等待 Worker/审批则结束，不重复唤醒；暂停项目不启动新生产。
3. 唤醒时加载真实状态、已确认 Memory、delivery-management/exception-recovery 等 Skill，调用 AC-02 的受控 Action；管理回合有时间/动作/费用/无进展边界，记录真实回执、等待对象与下一步条件。添加 HEARTBEAT.md 作为管理知识，不代替权限/状态机。
4. 依据失败分类诊断、选择 retry/reassign/revise_input/request_help；自动恢复建议上限为初次执行后两次（待评审、可配置、受授权约束）。持久化恢复次数、预算、时间、证据和等待原因，重启不能清空。无新证据/无合法策略/未知外部结果必须阻塞或升级。
5. 任务领取/回合重放及启动对账；AC-04B 尚未通过的真实付费或发布路径保持关闭，只使用 Stub 测试，不声称外部幂等已解决。

验收：
- 同一失败事件重复/乱序、Manager 崩溃后重放，不重复生效；成功或已取消终态不被旧事件覆盖。
- 模拟片段拒收，Manager 被自动唤醒，加载正确知识与证据，选择合法恢复，合格才解锁后续；恢复耗尽或无可用能力时明确升级。
- 无工作不调用模型；等待和暂停不重复派发；会话轮换/重启保持状态、次数、证据、等待对象。对应 T17/T21/T22/T23、BM-E04/BM-E06/BM-E08/BM-E10；真实外部约束 AC-04B。

## 任务共同约束

本任务受《`TK_MONEY_CODEX_CLOUD_TASKS_COMMON_CONSTRAINTS.md`》约束。**派单时必须把该文件全文随任务附上或提供可读链接；未附上不得开工，先补齐再执行。** 约束正文只在该文件维护一份，本处不复制；若本节简述与该文件冲突，以该文件为准。


---

# AC-04B [P0] 可信授权、预算预占、幂等与外部对账门禁

依赖：AC-02、AC-03、AC-04A 的契约已合并；必须先于 AC-05 真实调用通过。

依据 V1.3 RFC：§7.5–7.6、§11–12、§16 AC-04、§17 T09–T11/T20/T22。

补齐所有执行方式的可信宿主边界，明确真实工具上线门禁。优先复用 GuardrailEngine、Task Lifecycle、AgentRun、审批、费用台账和现有 Tool/Session 机制。不要把 Electron utilityProcess、工作目录或 Agent 自己的许可策略当作安全沙箱。

实施：
1. 原子领取与唯一 attempt、action/op 幂等键；权限、账号阶段、预算预占与操作意图在可信入口持久化。并发时预算不得穿透。预估费用不是实付，按实际回执结算；缺可信上限、回执或未知结果保留预占并对账。
2. 外部副作用前验证项目/角色/工具/参数、实际授权、预算与前置证据；审批绑定 task/operation/参数/产物 hash/授权主体，恢复再次核验。发布必须保留明确人工授权及真实发布登记；不能在本开发任务执行真实发布/付费。
3. 将重试/重派、取消中/已停止/未知状态区分，未知外部结果先查回执或升级，不因重启、超时、租约过期或 CLI exit 0 盲目重跑。
4. 审查实际 Codex/ACP/CLI 文件、网络、工具入口是否可绕开 ADE。证明可强制隔离或限定为经审查能力；无法证明时以能力/真实执行开关 fail-closed，保留 Mock 路径。不得声称全局沙箱已完成而仅测试 Guardrail 函数。

验收：
- 重复领取、重复操作、并发预算、重启/取消/外部未知场景均有负面测试；未授权、跨角色、跨项目和旧审批拒绝，预算计算与回执可审计。
- 实际外部入口的 bypass 检查有证据；未验证的入口被禁用并列为 BLOCKED，不能通过仅模拟来宣布真实门禁通过。
- 对应 T09/T10/T11/T20/T22、BM-E06/BM-E07；明确真实付费/发布入口是否有资格进入受控验证，而不是默认授权。

## 任务共同约束

本任务受《`TK_MONEY_CODEX_CLOUD_TASKS_COMMON_CONSTRAINTS.md`》约束。**派单时必须把该文件全文随任务附上或提供可读链接；未附上不得开工，先补齐再执行。** 约束正文只在该文件维护一份，本处不复制；若本节简述与该文件冲突，以该文件为准。


---

# AC-05 [P0] 无 Graph 纵向交付、故障注入与 Manager Evals

依赖：AC-01A～AC-04B 及 KB1/KB2 已集成；真实执行需 AC-04B 门禁通过及单独预算/工具授权。

依据 V1.3 RFC：§9.2–9.3、§11.1、§13、§16 AC-05、§17 T01–T14/T17–T24。

以 CEO“用现有童鞋素材制作一条9:16带货视频，先给我审核”为唯一首个纵向案例，验证 Bot Manager 的管理责任，而不是实现全套视频工厂。若真实工具不具备，完成可执行夹具和现场验证清单，明确真实验收 BLOCKED。

实施：
1. 依现有业务 Task 和 Kanban 实现从需求→分镜→首帧→视频片段→FFmpeg 合成→人工审核；例如 Codex+获准生图工具、MiniMax Code+获准视频工具仅是候选，检查真实能力与授权。至少两种不同 Runtime、明确 Skill/Memory/输入/输出、产物交接与 QC；无 LangGraph。
2. 注入片段与商品参考不一致或等效可恢复故障（明确是 fixture 还是实际质量问题）；Manager 收到拒收事件，自主诊断和局部返工/合法重派；不能合成不合格片段。无预算、无能力或未知回执时安全升级。成片仅提交人工审核，不擅自发布。
3. 基于现有 Vitest 构建 BM-E01–12 的可重跑夹具与 trace：需求约束、能力选择、产物交接、质量拒收、虚假完成、重复副作用、权限、重启/轮换、Memory 使用、停止条件、Skill 安全、经营数据未知。接受多条合法模型路径，以真实环境结果判定，硬门禁不能用平均分抵消。
4. 看板/Inspector 复用现有 UI，展示业务 Task、实际绑定、已加载知识引用、证据、唤醒/回执、异常恢复与等待状态；不显示私有思维链，不把每个工具调用当看板卡片。
5. 第一轮经验候选经确认持久化。第二轮新会话必须在适用样例中引用该经验 ID，并展示任务或验收条件确实改变。对照场景检验经验不适用时给出原因。T12/T13 共用一次真实样片链路，开始前记录两种 Runtime、批准工具、预算上限、执行环境和验收人。受控真实评估需保存样本量、质量报告、MP4、来源、真实费用、人工验收及失败/恢复证据。若没有授权凭证/服务/Electron 真机环境，保留脚本、Mock 和逐项未通过标记。

验收：
- 逐条报告核心发布门禁 T01–T14、T17–T24；T15/T16 不属于本阶段。不得将 Mock 当作 T12/T13 的真实样片验收。
- BM-E01–12 有可重复测试夹具、输入快照、预期不变量、实际结果与 trace；零虚假 Done、零重复不可逆副作用；缺少经营数据保持 unknown。
- 验证核心安装/构建/执行不依赖 LangGraph。真实 T12/T13 或其他门禁被阻塞时不得宣布 V1.3 已完整可发布。

## 任务共同约束

本任务受《`TK_MONEY_CODEX_CLOUD_TASKS_COMMON_CONSTRAINTS.md`》约束。**派单时必须把该文件全文随任务附上或提供可读链接；未附上不得开工，先补齐再执行。** 约束正文只在该文件维护一份，本处不复制；若本节简述与该文件冲突，以该文件为准。


---

# AC-06 [P1] 经营复盘驱动 Know-how 持续改进

依赖：AC-05 核心门禁通过；后续按实际经营证据启动。

依据 V1.3 RFC：§14、§14.1、§16 AC-06、§17 T15。

补齐可追踪的经营与智能体协作改进，不开发独立 Evolution Engine。复用现有 OKR、指标、复盘、Project Memory、Task、Skill/工具资产及测试。

实施：从 KR/指标证据关联发布记录、产物、任务、Agent attempt、Runtime/Skill 版本与真实成本（可选 Workflow 仅在实际存在时）。复盘区分经营假设、商品策略、知识不足、产物契约、执行失败与流程效率；生成最小改进 Task，明确问题、假设、范围、指标、预算和护栏。候选修改由 Coding Agent 在隔离工作区开发、测试、回归、审批发布；保留旧版本及历史快照。能力画像报告样本量，缺数据不编造排名/因果。复用确认过的记忆读写机制。

验收：可追溯复盘产生普通改进 Task；候选不自动生效或回写历史；测试通过与审批后新任务选新版本，回滚可行；小样本不宣称确定因果。报告 T15、BM-E09/BM-E12 相关回归。

## 任务共同约束

本任务受《`TK_MONEY_CODEX_CLOUD_TASKS_COMMON_CONSTRAINTS.md`》约束。**派单时必须把该文件全文随任务附上或提供可读链接；未附上不得开工，先补齐再执行。** 约束正文只在该文件维护一份，本处不复制；若本节简述与该文件冲突，以该文件为准。


---

# AC-07 [条件性 P1] 可选生产 Workflow / LangGraph POC

依赖：AC-05/06 后存在明确、可测量的生产收益；未经确认不启动实现。

依据 V1.3 RFC：§10、§10.1–10.3、§12.1、§16 AC-07、§17 T16。

先评估并证明复杂 Graph 的必要性，而非迁移 ADE 核心。只有重复生产稳定、存在并行/汇聚/门控/恢复痛点且简单 Task/Skill/脚本不足时才做可选 POC；否则报告不采用并结束，不新增依赖。

如有明确启动授权：使用 LangGraph TypeScript 原生 StateGraph、普通 Node、Subgraph、条件边、Interrupt、Checkpointer；复用既有 TaskExecution、Agent/Tool/Model、验收、费用及审批入口，核心模块不依赖 Graph 类型或初始化。固定代码、Skill、配置与发布版本；Graph 内部节点不重复进入业务派工。Loomkit 仅参考经过许可的 Know-how 与实际端口契约；原包私有 API、脚本、供应商、比例及语种未验证，禁止直接执行。若原始 ecom-viral-v2.loomkit 未附加，先报告资料缺失，不猜测转换。

验收：对照同一非 Graph 生产样本，测量成功率、返工、恢复、成本、维护复杂度；验证并行汇聚、有限返工、硬失败阻断、interrupt/恢复及外部幂等独立保护；核心禁用/移除 Graph 仍通过 AC-05。报告 T16 及实测收益；无收益则保留不引入的 ADR。

## 任务共同约束

本任务受《`TK_MONEY_CODEX_CLOUD_TASKS_COMMON_CONSTRAINTS.md`》约束。**派单时必须把该文件全文随任务附上或提供可读链接；未附上不得开工，先补齐再执行。** 约束正文只在该文件维护一份，本处不复制；若本节简述与该文件冲突，以该文件为准。

