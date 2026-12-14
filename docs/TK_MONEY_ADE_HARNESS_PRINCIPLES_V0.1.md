# TK-Money ADE / Harness 设计原则与改造清单 V0.1

> **状态：工作草稿，待评审。**  
> 日期：2026-12-14  
> 适用范围：TK-Money 的 ADE（Agent Development / 经营环境）与 Harness（Agent 运行时底座）设计，以及现有代码的演进方向。  
> 关联文档：[MVP V0.2 RFC](./TK_MONEY_GENERALIZED_BUSINESS_LOOP_MVP_V0.2.md)、[MVP V0.1 实施计划](./TK_MONEY_MVP_BUSINESS_LOOP_IMPLEMENTATION_PLAN_V0.1.md)、[Accountable Bot Manager Harness V1.3.1](./TK_MONEY_ACCOUNTABLE_BOT_MANAGER_HARNESS_V1.3.1.md)

---

## 1. 一句话原则与判定标准

**机制在代码里，策略在配置里，内容在数据里，判断交给模型。**

Harness/ADE 的职责是让 Agent **安全、可观察、可恢复、可评估**地工作；它不应替 Agent 决定业务内容、营销策略或创意方向。

一条快速判定标准：

> 如果某条规则需要不断往词表、短语列表、固定模板里加新例子才能工作，它大概率放错了层。  
> 如果某条规则能用「状态 + 权限 + 证据 + 显式策略」表达，它才应该留在 Harness/ADE。

注意：**不是反对一切硬约束。** 安全、不可逆、花钱、对外发布、权限、数据完整性这些必须确定性执行；问题在于用脆弱的自然语言匹配或封闭 Schema 替代可验证的结构与状态。

---

## 2. 分层与职责

| 层 | 应负责 | 不应负责 |
|---|---|---|
| **Harness（运行时底座）** | 模型/CLI 适配、会话与运行、工具调用、上下文装配、沙箱/浏览器、检查点、取消/恢复、审批、日志与成本、可观测与评测 | 判断“这句话是不是带货”、替模型写计划模板、决定营销策略 |
| **ADE（应用/经营环境）** | 项目、账号、任务、产物、审批、发布、指标、预算、复盘、经营状态机、多 Agent 协作 | 决定文案/创意/假设、把平台规则或领域策略写死进核心代码 |
| **Agent / Model** | 理解目标、拆解任务、选择工具、规划、创作、提出假设、根据反馈修正、请求澄清 | 自我授权、跳过审批、伪造完成证据、绕过预算 |
| **Domain Pack** | 领域 know-how、平台规则、技能手册、模板、案例、评测集 | 进入内核逻辑变成 if/else 或长词表 |
| **Policy Config** | 预算阈值、审批要求、平台能力/限制、允许的主机/工具、费用模型、风险等级 | 靠自然语言关键词去猜用户或模型的意图 |

---

## 3. 核心设计原则

### P1 确定性核心，概率性边缘

文件存在、哈希、版本、权限、审批、预算、幂等、事务、审计必须确定性执行；规划、文案、创意、优先级判断允许概率性、多方案和人工确认。

### P2 安全硬门禁与业务偏好分离

- **硬阻断**：安全边界、不可逆操作、对外发布、真实花费、权限越界、数据完整性破坏。
- **需要确认**：高风险、高成本、平台规范、预算接近阈值、经验引用不完整。
- **仅提醒**：业务偏好、措辞可疑、领域约定、风格问题。

建议统一为：

```ts
type Issue = {
  severity: 'block' | 'confirm' | 'warn'
  code: string
  message: string
  subject?: string
  resolution?: string
}
```

只有安全/不可逆类 `block` 才直接终止；`confirm`/`warn` 应能进入用户确认或模型重规划流程。

### P3 契约优先，边界强制，内部宽松

在边界定义稳定契约，但模型输出要允许可选字段、扩展字段和解释字段。按任务类型使用 discriminated union，而不是一个对象所有字段都必填、`additionalProperties: false` 直接拒绝。未知字段应忽略并记录，校验失败应返回结构化错误供模型修复。

### P4 能力声明与注册表驱动

平台内容类型、媒体限制、发布角色、允许域名、支持的指标、技能、审批要求、费用模型，应由注册表/配置声明，内核只做通用能力校验。新增平台或领域不应修改核心逻辑。

### P5 证据由宿主采集，不信任 Agent 自报

哈希、文件路径、媒体解码、工具返回、发布回执、成本凭证、Skill 实际加载内容哈希都由宿主计算。Agent 只能说「我做了什么」，不能定义「事实是什么」。低层数据（如 `outputs.path`）只作为线索，不能替代宿主登记。

### P6 上下文是检索与装配问题，不是填鸭问题

技能、项目记忆、知识、历史复盘应可检索、带来源/版本/哈希；明确告诉模型哪些没加载、为什么没加载，允许它请求加载更多。避免静默截断（固定字符/条数上限）和不可逆的摘要压缩。

### P7 给模型重规划的机会

规则命中、计划不合法、验收不通过时，优先把结构化错误返回给模型做一轮修复，或让用户选择修改/忽略/接受风险。不要静默删除任务、改写标题/技能/执行方式而不给理由和重试机会。

### P8 审批分级与可恢复

花费、发布、删除、账号访问、破坏性操作需要明确授权；审批绑定具体版本、参数、哈希和主体。运行可重试、可取消、可回放；重复提交幂等；状态转换有明确的重开规则和重新审批要求。

### P9 平台、领域、技能可扩展

平台能力、领域知识包、技能、内容包类型、KR 模板、发布域名等应可配置/插件化。领域 know-how 不进内核条件分支；`X` 这类单平台特判应回到平台注册表/领域包。

### P10 可观测、可评估、可替换

记录 runtime/model、上下文引用、工具调用、被拒计划与原因、修复次数、token/费用、耗时、验收与经营结果；建立 holdout/改写集和真实试点评估，支持模型/运行时切换，不把某个模型的临时缺陷写成永久规则。

### P11 计划与学习结构化

“是否进入第二轮/是否引用复盘经验”应由显式命令/状态或结构化字段表达，不依赖自然语言关键词；复盘经验与记忆保留版本、内容哈希和批准记录，编辑记忆不自动等同于已确认复盘经验。

### P12 MVP 优先，避免平台化过早

先用两个真实业务试点跑通：目标 → 计划 → 执行 → 人工验收 → 人工发布 → 真实数据/成本 → 复盘 → 下一轮计划。领域知识库、通用 Artifact 引擎、完整工作流平台在首轮验证后再抽象。

---

## 4. 应该关注 / 不应该关注

### 应该关注

- **运行环境**：模型/CLI 适配、沙箱、浏览器隔离、文件系统边界、凭据隔离、网络限制、超时、取消、并发。
- **状态与真相**：项目/账号/任务/产物/审批/发布/指标/成本/记忆的最小一致模型；事务、迁移、审计。
- **工具与能力**：统一工具注册表，明确副作用、风险等级、成本模型、权限、审批要求；为 Agent 设计接口而非简单包装 API。
- **上下文工程**：技能/知识/记忆的选择、来源、版本、哈希、截断告知、按需检索。
- **人工门禁**：批准/驳回/撤销，发布/花费/破坏性操作前确认，明确的 blocked reason 与下一步。
- **产物与证据**：受管资产、版本、哈希、解码/校验、发布回执、人工凭证。
- **可观测与评估**：运行轨迹、成本、失败原因、被拒计划、模型对比、复盘。
- **恢复能力**：重试、检查点、幂等、断点续跑、冲突检测、可解释失败。

### 不应该关注

- 用不断加长的中英文词表判断“带货/推广/复刻”等业务语义。
- 把营销策略、内容创意、账号定位、发布节奏、KR 权重模板写死在核心代码里。
- 要求模型严格输出某个固定 JSON 形状、固定标题、固定 summary 标签，多一个字段就判失败。
- 静默丢弃模型提出的任务、改写模型标题、强制覆盖执行方式而不给理由/重试。
- 让“文件存在/JSON 合法/关键词不命中”冒充内容质量或业务验收。
- 把平台限制、允许域名、角色映射、工具名、领域知识写死在 if/else。
- 用正则/提示词去模拟模型行为或防 prompt injection；安全应靠权限、隔离、审批和证据。
- 采集思维链、保存无上限 prompt、把模型特定行为写进持久状态。
- 在没有真实试点前建设庞大的通用知识库/工作流框架。

---

## 5. 文献依据

> 说明：Anthropic/OpenAI 的文章是工程实践报告而非同行评审论文；arXiv 论文用于论证评测、可靠性、安全与接口设计。两者结合使用。

| 来源 | 关键结论 | 对 TK-Money 的启示 |
|---|---|---|
| [Building effective agents（Anthropic）](https://www.anthropic.com/research/building-effective-agents) | 区分 workflow 与 agent；能简单解决就不上 agent；简单、透明、重视 Agent-Computer Interface；只为开放式问题使用 agent | 确定性审批/预算/审计用 workflow；开放计划/文案/创意交给模型；工具接口和文档比提示词技巧更重要 |
| [Harness design for long-running application development（Anthropic）](https://www.anthropic.com/research/harness-design-long-running-apps) | Harness 每个组件都编码了关于模型能力不足的假设；模型升级后假设会过时，要逐项移除；planner/generator/evaluator、sprint contract、context reset、结构化 handoff | 当前词表、固定模板、封闭 Schema、字符上限都应可配置、可评估、可逐步撤掉；不要让为旧模型写的补丁变成永久内核 |
| [Scaling Managed Agents: stable interfaces（Anthropic）](https://www.anthropic.com/research/managed-agents) | 解耦 session（持久事件日志）/ harness / sandbox；上下文可存于上下文窗口之外并切片读取；凭据不进入沙箱；meta-harness 对接口有主张、对具体实现保持中立 | 稳定可回放的事件/会话日志、审批与证据；模型/运行时/平台适配器可替换；安全边界在宿主而非提示词 |
| [Writing effective tools for AI agents（Anthropic）](https://www.anthropic.com/research/writing-tools-for-agents) | 工具是确定性系统和不稳定 Agent 的契约；少量高价值工具；返回高信号、token 高效、可操作错误；避免过严 verifier 和过度规定解题策略；评测驱动迭代 | 用结构化工具/能力替代关键词过滤器；验收断言避免只认固定措辞/格式；补真实任务评估集 |
| [Effective context engineering for AI agents（Anthropic）](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents) | 上下文是有限注意力预算；不仅是写更长的 prompt，而是给对信息、结构和检索路径 | 不要静默截断技能/记忆；给模型可检索、带来源的上下文与省略提示 |
| [A Practical Guide to Building Agents（OpenAI）](https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf) | 从简单清晰设计开始；单 Agent 优先；guardrails 分级、失败阈值升级人工、高风险/不可逆操作需人工监督 | 保留人工审批与风险分级；避免“出错就永久硬阻断且无升级路径” |
| [AI Agents That Matter（Kapoor et al., 2024, arXiv:2407.01502）](https://arxiv.org/abs/2407.01502) | 许多 agent 评测只看准确率、缺成本与 holdout，导致过拟合与脆弱；提出联合优化准确率+成本和防过拟合框架 | 固定短语测试不足以证明规则泛化；需要改写集、留出集、误杀/漏判率、修复次数与成本评估 |
| [τ-bench（Yao et al., 2024, arXiv:2406.12045）](https://arxiv.org/abs/2406.12045) | 工具-Agent-用户交互应以最终数据库状态对照目标状态；`pass^k` 衡量一致性；SOTA 成功率低且不稳定 | 验收看真实状态/证据，而非措辞；规则遵守应在 API/状态层校验并可重复验证 |
| [The Shift from Models to Compound AI Systems（BAIR, 2024）](https://bair.berkeley.edu/blog/2024/02/18/compound-ai-systems/) | SOTA 越来越来自复合系统；系统设计、资源分配、端到端优化、监控/日志/追踪/安全是核心难题 | Harness/ADE 的价值在系统设计、可观测、可恢复和评估；不是提示词堆砌 |
| [Agentic Context Engineering（ACE, arXiv:2510.04618，ICLR 2026）](https://arxiv.org/abs/2510.04618) | 上下文应是持续演化的 playbook；要防止 brevity bias（丢领域洞见）和 context collapse（摘要侵蚀细节） | 不要把复盘/经验压成固定三行或 200 字摘要；保留可回溯版本与增量更新 |
| [A Survey of Context Engineering for Large Language Models（Mei et al., 2025, arXiv:2507.13334）](https://arxiv.org/abs/2507.13334) | 上下文工程涵盖检索/生成、处理/管理、RAG/记忆/工具推理/多 Agent；系统化框架 | 技能、记忆、知识、复盘统一纳入上下文工程：来源、版本、哈希、检索、管理 |
| [SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering（Yang et al., NeurIPS 2024, arXiv:2405.15793）](https://arxiv.org/abs/2405.15793) | 为 Agent 设计专用计算机接口（命令、视图、历史管理）能显著提升任务能力 | 与其加更多词语规则，不如把意图、能力、审批、预算做成清晰的 Agent 接口 |
| [Defeating Prompt Injections by Design / CaMeL（Debenedetti et al., 2025, arXiv:2503.18813）](https://arxiv.org/abs/2503.18813) | 通过系统层显式分离控制流与数据流，用 capability 在工具调用时执行安全策略，不可信数据不能改变程序流程 | 安全边界在宿主能力/权限/数据流层强制，不靠提示词或词表 |
| [Design Patterns for Securing LLM Agents against Prompt Injections（Beurer-Kellner et al., 2025, arXiv:2506.08837）](https://arxiv.org/abs/2506.08837) | 提供可证明抗 prompt injection 的设计模式与效用/安全权衡 | 沙箱、凭据隔离、路径校验、审批等硬约束值得保留，和模型自由不矛盾 |
| [Reflexion（Shinn et al., 2023, arXiv:2303.11366）](https://arxiv.org/abs/2303.11366) | 不改权重，用语言反馈让 Agent 从环境反馈中学习 | 复盘/记忆闭环方向正确；关键是保留反馈来源、版本和批准记录，而非固定文本标签 |

**推荐阅读顺序**：Building effective agents → Harness design for long-running apps → AI Agents That Matter → Writing effective tools for AI agents → Scaling Managed Agents → CaMeL；上下文部分读 Context Engineering Survey 和 ACE。

---

## 6. 当前代码 vs 文献原则逐项清单

> 文件路径相对于仓库根目录。优先级：P0 = 直接限制 agent 或造成死锁/高风险；P1 = 结构性问题；P2 = 长期演进。  
> 注意：`task-lifecycle`、审批、哈希、路径、审批绑定、预算授权、审计这些**硬约束应保留**，不在下表“放松”范围内。

| # | 位置 | 现状 | 问题类型 | 风险 | 改造方向 | 优先级 |
|---|---|---|---|---|---|---|
| 1 | `src/utility/coordinator/promotion-baseline.ts` | 中英文带货词表、否定/缓和/双重否定词、clone 动词表、逗号后动词表；`looksLikeCommerceTemplate` 命中即删任务/改写执行；X 平台 + coordinator/creative 特判内容包 | 硬编码 / 过拟合 / 过严 | 新措辞漏判或误杀；规则被评审样例牵着走；模型无法解释/重规划 | 计划 schema 增加结构化 `intent/contentClass` 字段；词表只做 `warn` 或复核器；拒绝时把结构化原因返回模型重规划；平台特判移入平台注册表/领域包 | P0 |
| 2 | `src/utility/coordinator/planner.ts` | `CoordinatorPlanCliSchema` + JSON Schema `additionalProperties:false`，13 个字段全必填；`isNextRound` 靠 6 个关键词；要求 summary 三行固定标签；prompt 塞入大量硬约束与本地规则基线 | 过严 / 过拟合 | 合法计划因多字段/措辞不同被拒；模型被基线锚定，缺乏自由规划空间；英文或中文其他说法不触发经验校验 | 按 taskType 使用 discriminated union + 可选字段；允许额外字段并记录；`learning` 作为结构化字段；显式下一轮状态/flag 替代关键词；基线改为可选参考 | P0 |
| 3 | `src/utility/coordinator/plan-learning.ts` | 从 summary 文本解析 `经验引用：`、`待验证假设：`、`验证方式：`；依赖 `mem_` ID 正则 | 过拟合 | 模型换个表达就整份计划抛错；无法区分真实引用与格式巧合 | 让 `PlanLearning` 进入规范化输出 Schema；标签解析只作为兼容兜底；经验绑定内容哈希与批准记录 | P1 |
| 4 | `src/shared/execution.ts` | 通用执行器只支持 `document/text/content_package/structured_data`；多条必需输出含内容包/结构化数据直接 blocked；角色到执行方式固定映射 | 过严 | 模型无法一次交付多个产物或多模态成果；不能选择更适合的执行方式 | 执行器能力清单/插件化；按执行契约支持多产物；允许角色建议执行路由，由宿主校验可行性并解释拒绝原因 | P1 |
| 5 | `src/utility/executor/generic-agent.ts` | 模型只能输出 `{summary, body, outputs?}`；`outputs` 只校验路径不登记资产；提示词要求只交付文本/Markdown、不制作视频 | 过严 + 硬编码 | Agent 的多文件、多模态、多产物能力被压成单一 body；创意产物形态受限 | 支持结构化交付清单并登记为多个 Asset；对图片/文档/数据等类型开放受控工具；错误/不支持类型返回可修复说明 | P1 |
| 6 | `src/utility/acceptance/content-package.ts` / `assemble-content-package.ts` | `.strict()` 封闭 Schema；固定 3 种类型；标题强制等于 `task.title`；hashtags≤30、媒体≤9、body≤10 万字符、包≤1MiB；`contentHash` 依赖 `JSON.stringify` 键顺序 | 过严 / 硬编码 | 第三方或模型无法合法扩展字段/编辑；键序变化导致同内容哈希不同；平台差异被全局固定值覆盖 | 允许命名空间扩展字段；内容类型/媒体上限由平台注册表提供；标题可独立填写；规范化 JSON（稳定键排序）后哈希；Schema 校验失败给修复提示 | P1 |
| 7 | `src/utility/guardrails/guardrail-engine.ts` / `src/utility/replication/four-a-bridge.ts` | `ads_spend_execute` 工具名硬拦截；80%/100% 阈值写死；`charge.maxUsd` 当作预期成本；仅 MiniMax 路径传 `productionCharge:{maxUsd:null}`；未对账成本按项目整月阻断 | 硬编码 / 过严 | MiniMax 实际永远过不了门禁；预算被上限值悲观熔断；一条未知凭证拖死全部付费操作；其他付费 Agent 调用没有同等级门禁 | 工具能力声明费用模型与上限来源；审批/预算阈值配置化；`maxUsd` 仅作上限、另设预计成本/预算策略；未知成本按影响范围/严重度处理并给对账/豁免路径；所有付费工具统一接入能力检查 | P0/P1 |
| 8 | `src/utility/db/metrics.ts` / `src/utility/okr/platform-observations.ts` | 严格 valueType/字段组合校验（完播率/粉丝/分子分母）；`recordMetric` 固定 `source:'manual'`；内容指标必须已有 PublishRecord；数据不完整/混合粒度/窗口缺口直接返回未知 | 过严 | API/批量/累计等合法场景被拒；真实平台数据经常不完整导致 KR 空白；模型/Agent 不能按来源写入观测或提前记录观测 | 区分「未知/零/部分覆盖」并返回覆盖率与提示；允许 `api/csv` 来源；内容归属校验保留但可为候选观测建立暂存；为不完整数据提供可解释的可信度/窗口说明 | P1 |
| 9 | `src/utility/executor/skill-prompt.ts` / `src/utility/knowledge/domain-catalog.ts` | 技能正文 12,000 字符硬截断；按平台/阶段/电商基准过滤；领域知识只有 SaaS/电商两条内置条目、固定角色白名单；`knowledgeRefs` 只按精确 ID 识别 | 硬编码 / 过严 | 领域知识不可扩展；技能/知识/记忆被静默裁剪；模型看不到完整规则；新领域需要改代码 | 上下文改为检索式并按需/分页加载，明确告知省略；领域知识包可插拔并带版本/角色/来源；记忆 200 字/30 条/2000 字上限改为可配置并保留完整原文引用 | P1 |
| 10 | `src/shared/platform-registry.ts`、`src/utility/db/publish.ts`、`src/utility/bot/workflow.ts` | 4 个平台、内容类型、指标、技能、账号类型固定；发布域名 `PUBLISH_HOSTS` 固定；发布关卡只认 `taskType === 'publish'` | 硬编码 | 新平台/域名/渠道角色需要改核心；模型用渠道角色但非 publish 类型时不会进入发布审批 | 平台能力与域名、发布角色配置化；发布关卡由显式任务类型/能力声明共同决定，不要只靠字符串或单一字段 | P1 |
| 11 | `src/utility/okr/draft.ts` / `kr-templates.ts` | KR 模板、权重（如 0.2/0.3/0.5）、目标比例、固定指标结构写死；模型不能建议不同的 KR 结构/目标 | 硬编码 | 业务类型变化只能改代码；Agent 无法贡献更合适的指标体系 | 模板变成数据/领域包；宿主提供硬约束（可量化、可追溯、周期），模型/Agent 可提出候选 KR 与权重，由人确认 | P2 |
| 12 | 测试：`src/utility/__tests__/promotion-commerce-wording.test.ts`、`core-04/05/06/07/08-*.test.ts` | 大量固定短语/合成样例断言；对具体文案、字段形状、固定标签做过拟合式检查 | 过拟合 | 测试全绿不代表真实泛化；规则退化成“让测试通过”；模型升级/说法变化容易破坏 | 增加 holdout/改写集、反例集、真实试点回放；记录被拒计划与修复轮次；做模型切换回归和误杀/漏判统计 | P1 |
| 13 | `src/utility/db/task-lifecycle.ts`、`src/utility/db/publish-binding.ts` 等 | 人工验收、内容包版本/哈希绑定、发布审批、路径检查、成本凭证 | **必要的硬约束** | — | **保留并强化**：只允许用户在明确版本上批准；哈希由宿主重算；审批绑定不可变；不要把这类安全逻辑降级为提示词/警告 | 保持 |

---

## 7. 分阶段改造计划

### Phase 0：先给模型“修复与解释”的权利（高优先、低风险）

- [ ] 计划/执行校验失败时，返回结构化错误（字段、原因、期望），允许模型自动修复 1 轮；不要直接整份失败或静默丢弃。
- [ ] 把“直接删任务/改标题/改技能”改成 `Issue` 输出：`block/confirm/warn`，由用户确认或模型重规划。
- [ ] 排查当前所有 `additionalProperties:false`/全字段必填 Schema：按 taskType 改成 discriminated union，非相关字段可选；未知字段忽略并可选保存诊断信息。
- [ ] `isNextRound`、带货词表、平台特判、硬编码阈值先从核心逻辑中抽到 `policy/` 或配置文件，保留一个兼容层。
- [ ] 为被拒/被改写的计划记录原输入、规则命中、处理结果，作为后续评估数据。

### Phase 1：结构化意图、能力注册表与可扩展交付

- [ ] 计划 schema 增加结构化 `intent / contentClass / commercialIntent / learning` 等可选字段；语义判定优先看结构化字段。
- [ ] 平台注册表扩展为能力声明：内容类型、媒体限制、发布角色/域名、指标、审批要求、技能、默认 landing URL、成本模型。
- [ ] 领域知识/技能改为领域包（版本、来源、角色、适用条件、正文/索引分离），不再写死两套内置条目。
- [ ] 通用执行器支持多产物清单并真正登记多 Asset；输出类型不限于 4 种，按能力声明扩展。
- [ ] 内容包允许扩展字段/类型，平台限制来自注册表，标题独立，内容哈希使用规范化 JSON。
- [ ] 付费工具统一接入 `productionCharge`/费用能力声明；预算与审批阈值配置化，给出对账/授权恢复路径。

### Phase 2：上下文、经验与第二轮的工程化

- [ ] 技能/知识/记忆/复盘统一为可检索上下文：来源、版本、哈希、适用条件、截断/省略说明；允许模型请求完整内容或分页。
- [ ] 复盘记忆保留原始 lesson 版本与批准哈希；编辑记忆后不再自动被视为“已确认复盘经验”（或转为待确认）。

- [ ] “下一轮计划”由显式命令/状态触发（UI 按钮、Bot 指令、Flag），不依赖 prompt 关键词。
- [ ] 经验引用、假设、验证方式进入结构化 `PlanLearning` 字段，移除对 summary 文本标签的强依赖。

### Phase 3：评测驱动与真实试点

- [ ] 建立真实/半真实任务评估集：包含多种措辞、反例、边界条件、被拒计划；保留 holdout/改写集，防止词表过拟合。
- [ ] 记录并度量：计划接受率、被拒原因分布、模型修复成功率、误杀/漏判、工具错误、token/费用、耗时、验收与经营结果。
- [ ] 两个真实试点（SaaS 推广、电商视频）跑通一轮完整闭环并复盘，再决定第二轮计划与通用化范围。
- [ ] 模型/运行时升级时重新评估：哪些 harness 组件已经不再承重，逐项移除或降级为配置。

---

## 8. 反模式检查表（提交前自检）

- [ ] 我是否为了通过一个具体样例而在核心代码里加了一条词/短语/特判？如果是，它应该进配置、领域包或评估集。
- [ ] 我是否用自然语言关键词判断“意图/是否第二轮/是否带货/是否高质量”？能否用结构化字段或状态表达？
- [ ] 我是否因为模型多返回一个字段/换一种格式就拒绝整份输出？能否接受扩展字段并给出修复提示？
- [ ] 我是否把模型给出的方案静默删除、改写标题/技能/执行方式，且不给用户或模型理由？
- [ ] 这个校验是安全/不可逆/费用/权限/数据完整性门禁，还是业务偏好？前者硬阻断，后者应为 confirm/warn 或可配置。
- [ ] 平台/领域/工具/费用模型是否写死？新增平台或领域是否必须修改核心代码？
- [ ] 模型看到的上下文是否被静默截断/摘要？是否告知省略内容与哈希？
- [ ] 我的测试是否只是固定样例重述？是否包含未在提示中出现的改写、反例和 holdout？
- [ ] 我是否记录了拒绝原因、修复轮次、工具调用、费用和真实结果，以支持后续评估？
- [ ] 这条硬约束对应哪个真实风险（安全、资金、不可逆、合规）？如果答不上来，它可能只是过拟合的规则。

---

## 9. 术语与边界

- **Workflow**：LLM 和工具由代码路径预先编排（Anthropic 定义）。
- **Agent**：LLM 动态决定自己的流程与工具使用。
- **Harness**：调用模型、路由工具、装配上下文、维护运行循环的底座。
- **ADE**：承载经营实体、任务、审批、发布、数据与复盘的 Agent 应用/开发环境。
- **Domain Pack**：领域知识、技能、平台规则、模板、评估集与示例。
- **Policy**：预算、审批、权限、平台限制等显式策略配置。

本文件是方向性设计草稿，不替代 [MVP V0.2 RFC](./TK_MONEY_GENERALIZED_BUSINESS_LOOP_MVP_V0.2.md) 中的范围与验收要求；安全、审批、资金和发布门禁始终以 RFC 与代码中的硬约束为准。
