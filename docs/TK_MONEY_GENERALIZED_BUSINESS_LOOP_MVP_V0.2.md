# TK-Money MVP V0.2：通用经营闭环与最小泛化实施规格

> **状态：RFC，待评审；不代表已实施。**  
> 日期：2026-12-14  
> 源码基线：`Oh-Agent-AI/tk-money main@77a35cbfa7ea8f8a7eaec9f1ac6cd04652215e62`，`SCHEMA_VERSION = 14`。基线来自上一轮实际 GitHub 读取。  
> 适用范围：个人或小团队的内容生产、推广获客、流量转化、收入成本记录与持续经营。  
> 版本关系：作为 MVP 业务闭环 V0.1 的增量与实施排序修订；吸收多平台 SPEC V0.1、独立站与投流 SPEC V0.2 的共同能力；长期 Harness 与企业知识库 RFC 保留，不再作为 MVP 全量前置依赖。

## 0. 决策摘要

**经营机制通用化，领域 Know-how 专业化。** 电商、SaaS 推广、自媒体与独立站复用同一条经营反馈链，只在目标、知识、技能、内容形式、渠道连接器和指标口径上存在差别。不要分别开发三套系统，也不要为了抽象而建设完整平台框架。

当前最大的技术瓶颈不是缺少更多 Agent Runtime，而是已有 Agent 的执行方式被绑定到竞品视频拆解、视频复刻、审片等固定业务。优先新增通用 Agent Executor，同时保留现有视频 Executor；用同一套任务、产物、验收、发布和数据机制组织二者。

MVP 的最小闭环：**CEO 目标 → Bot 计划 → Agent 交付 → 人工验收 → 授权发布 → 真实指标与成本 → 复盘 → 下一轮计划**。人工发布、人工录数均是允许的真实执行方式；它们不是自动化完成的证明。先通过一个真实推广场景，再用既有电商视频场景验证复用，最后逐步验证站点转化与收入。自动投流、全自动发布和完整知识库产品化不是首轮阻塞项。

### 0.1 产品目标与非目标

| 类别 | 本版本决策 |
|---|---|
| 产品价值 | 以较少人工协调成本组织不同 Agent 完成真实经营任务，依据结果迭代 |
| 核心架构 | ADE 基础设施 + 最小经营能力 + Domain Know-how |
| 运行模型 | Agent-centric；Bot Manager 委派任务；专业工作流是可选实现 |
| 首个真实场景 | X 的 Oh Agent 产品推广（建议；以真实账号可用性为准） |
| 复用验收 | TikTok 童鞋推广/带货视频；带货须以实际账号权限为准 |
| 变现验证 | 站点访问、注册、订单或广告收入；有真实来源才能确认 |
| 非目标 | 通用 Workflow 编辑器、LangGraph 强制依赖、完整企业 KB、插件市场、多租户架构、大型 BI、自动广告投放 |

## 1. 依据及边界

### 1.1 参考资料

- [最新源码基线](https://github.com/Oh-Agent-AI/tk-money/tree/77a35cbfa7ea8f8a7eaec9f1ac6cd04652215e62)
- `docs/TK_MONEY_MVP_BUSINESS_LOOP_IMPLEMENTATION_PLAN_V0.1.md`：原有真实经营闭环与 P0 正确性修复。
- `SPEC-多平台推广与单号项目-v0.1.md`（用户提供）：新增小红书/X、推广用途、单号项目引导、平台配置、指标 NULL 与粒度改造；MP-01～MP-07。
- `SPEC-独立站与投流增量-v0.2.md`（用户提供）：独立站单独项目、来源关联、人工站点指标与广告花费记录；SITE-01～SITE-05。
- `docs/TK_MONEY_ACCOUNTABLE_BOT_MANAGER_HARNESS_V1.3.1.md`、`docs/TK_MONEY_ENTERPRISE_KNOWLEDGE_BASE_RFC_V1.4.1.md`：长期目标架构；按真实需求逐步实施。

两个 SPEC 都是草案，不代表代码已具备相应功能。本 RFC 进一步提出通用执行与内容包等方案，并明确与原任务的映射。其接口、字段和任务顺序均为拟议设计，不是当前已有 API。

### 1.2 源码能力盘点与复用决策

| 模块 | 当前源码事实 | 决策 |
|---|---|---|
| Runtime、Session | 多 CLI、常驻会话、续接、运行记录及取消 | 保留，不再新建 Agent 运行框架 |
| Bot、Project、Kanban | 自然语言规划、确认、派工、任务状态 | 保留，去业务硬编码，修复依赖门禁 |
| Planner | 电商短视频参考基线和专用提示词 | 泛化目标、内容类型及执行方式 |
| Executor | 按 research/creative/compliance 分派固定执行逻辑 | 新增 generic_agent；原视频能力改为显式专业路径 |
| Asset | 有项目、任务、Run、版本、路径、哈希；类型偏视频 | 扩展现有记录，不复制 Artifact 引擎 |
| Publish | 审批、人工发布登记、去重 | 泛化为版本化内容包审批；不自动点击平台 |
| Metrics/OKR | 指标快照、评分、复盘；缺失值落为零，阶段绑定 GMV | 修复数据口径，按目标生成 KR |
| Cost/Guardrails | 成本台账、预算与审批；零预算可跳过该层检查 | 明确未知、零、授权；生产和获客成本分开 |
| Memory/Skills | 项目记忆、技能注入 | 复用，增加轻量领域知识引用 |
| Knowledge Base | 未有完整独立知识库 | 本轮仅本地 Markdown 与注册配置 |
| 站点/投流 | 相关执行工具仍为 planned | 只在站点试点阶段增加人工记录与关联 |

以上为静态源码判断，不是实测完成率或量化代码复用率。

## 2. 经营内核的边界

```mermaid
flowchart TD
    CEO[CEO 经营目标] --> BOT[Bot Manager]
    K[领域知识 / Skills / 平台配置] --> BOT
    BOT --> PLAN[OKR / Plan / Task]
    PLAN --> DISPATCH[统一任务执行入口]
    DISPATCH --> GA[Generic Agent Executor]
    DISPATCH --> VE[现有专业视频 Executor]
    DISPATCH --> FN[内置确定性操作]
    DISPATCH --> HUMAN[人工步骤]
    GA --> OUT[版本化产物 / Content Package]
    VE --> OUT
    FN --> OUT
    HUMAN --> OUT
    OUT --> REVIEW[验收及授权]
    REVIEW --> PUB[内容发布 / 人工登记]
    PUB --> MET[流量 / 转化 / 收入 / 成本]
    MET --> RETRO[OKR 分析与复盘]
    RETRO --> MEM[确认的 Project Memory]
    MEM --> BOT
```

这是价值链，不是要求每次都走完整顺序的 DAG。Bot 应根据目标和当前业务瓶颈决定任务；例如仅调研、仅优化文案、仅分析已有数据时不必产生视频或发布。

### 2.1 六个独立业务维度

| 维度 | 示例 | 不应等同于 |
|---|---|---|
| Domain | ecommerce、saas_growth、website_monetization、creator | 社交平台 |
| Goal | awareness、traffic、conversion、revenue | 账号阶段 |
| Platform | tiktok、youtube_shorts、xiaohongshu、x | 领域策略 |
| Channel | organic_social、seo、google_ads、meta_ads | 社交账号类型 |
| ContentType | text、image_post、short_video | Agent Role |
| Destination/Conversion | 官网、商品页；访问、注册、订单、订阅 | 平台挂车权限 |

单号项目是创建流程建议，不强制数据库一个项目只能绑定一个账号。站点项目可作为独立经营对象，但应复用同一套 Task、Bot、OKR、指标及成本框架。Campaign 跨项目分组属于后续需求，不阻塞首轮。

## 3. Gate 0：修复已有正确性问题

这些问题必须在真实发布前解决，不应以泛化名义绕开。

| 编号 | 源码事实 | 最小修复 | 验收 |
|---|---|---|---|
| FIX-01 | Planner 对不存在、自引用的 dependsOnKey 清空；确认按已创建顺序解析 parent，可能丢失被过滤、未选或后置父任务 | 预览与确认都校验唯一 key、依赖存在、非自环、无环、选中闭包及项目归属；拓扑创建或拒绝计划 | 无效依赖、反向顺序、部分选择、阶段变化均不产生孤儿任务 |
| FIX-02 | 调度把缺失父任务或 review 当作依赖满足；有下游的 review 自动通过 | 无依赖才可直接放行；显式依赖只接受已验收且版本匹配的交付；调度和执行入口共享判定；取消上游则明确阻塞或取消下游 | review/rejected/missing 不启动下游；验收后只推进一次 |
| FIX-03 | 先 confirmPlan 创建任务，再建 OKR；失败后仍启动 Workflow | 对需要新 OKR 的确认进行统一事务；校验、目标、任务、确认记录全部成功才启动；重复确认幂等 | 注入 OKR 写入失败无派工、无半成品记录；重试不重复 |
| FIX-04 | 内容验收主要检查文件存在可读；部分视频 probe 失败仍登记 verified | 技术可读性与业务验收分开；按输出类型验证；禁止无证据自动通过 | 无效 MP4、空正文、错项目文件、占位镜头不通过 |
| FIX-05 | Creative 默认取项目第一个已有蓝图；发布等路径可选择模糊产物 | 明确输入 Artifact/Blueprint ID、版本、任务和项目归属；禁止不透明回退 | 两条并行内容不串蓝图、旧版本不得混入发布 |

**实现注意：** 原有 review 拒绝后可能进入 running，需要确认真实重试执行，而不是仅改变状态。审批和拖拽完成等 IPC 路径也应复用同一验收规则。重试失败和阻塞应留痕，避免后台孤儿运行。对于技术性中间产物，允许确定性校验后接受；对于发布候选内容，本轮保留明确人工验收，不能用「有文件」替代质量评审。

源码：[`planner.ts:765–770`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/coordinator/planner.ts#L765-L770)、[`planner.ts:820–985`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/coordinator/planner.ts#L820-L985)、[`task-selection.ts:17–20`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/bot/task-selection.ts#L17-L20)、[`workflow.ts:110–155`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/bot/workflow.ts#L110-L155)、[`actions.ts:82–130`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/bot/actions.ts#L82-L130)、[`task-lifecycle.ts:295–420`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/db/task-lifecycle.ts#L295-L420)、[`four-a-bridge.ts:575–615`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/replication/four-a-bridge.ts#L575-L615)。

## 4. GEN-01 / GEN-02：目标、领域与平台配置

### 4.1 最小 BusinessProfile

以下是目标契约，字段可通过现有 Project 配置持久化，无需独立插件框架。

```ts
interface BusinessProfile {
  domain: 'ecommerce' | 'saas_growth' | 'website_monetization' | 'creator';
  goal: 'awareness' | 'traffic' | 'conversion' | 'revenue';
  skillIds: string[];
  knowledgeRefs: string[];
}
```

历史 Project 默认维持原电商行为；新建推广项目可不填 SKU。`purpose: promotion | commerce` 可保留作为使用分类，但不得成为跨所有业务的唯一决策依据。账号 stage 表达运行就绪与账号经营状态，不自动推导商业目标或授权商品挂载。

- Planner Prompt 改为通用经营 Coordinator，通过 BusinessProfile、当前真实数据、用户目标、项目记忆、有效 Skills 与能力清单提供上下文。
- `previewPlan` 的本地参考模板按领域选择或关闭不适用的电商基线；不允许模型失败后悄悄生成带货模板冒充结果。
- KR 草案根据 goal、可用数据、平台指标和用户确认目标生成；目标未定则提示待确认，而不是用虚构 GMV/涨粉目标填满。
- 用户可以调整草案及经营周期；本轮真实试点建议 7–14 日，不改变其他项目已有周期。

### 4.2 PlatformProfile

```ts
interface PlatformProfile {
  id: Platform;
  label: string;
  defaultLandingUrl: string;
  contentTypes: ContentType[];
  supportedMetrics: string[];
  skillIds: string[];
  accountKinds: AccountKind[];
  supportsProductAttachment: boolean;
}
```

首轮实现 X + 保留 TikTok/YouTube；小红书与其他平台通过同一注册配置增量适配，是否同时开放小红书需按实际试点选择。抖音先不纳入首轮。统一 browser 默认地址、UI、Planner schema、Skill Loader、账号创建和 KR。未知平台应失败并解释。默认落地页需实际检查，允许账号级覆盖。

平台能力只是上限。实际授权 = 平台支持 ∩ 当前账号真实能力 ∩ 项目策略 ∩ 用户授权。SKU 表示业务商品/推广对象，不必然意味着挂车。广告投放默认关闭。

源码：[`planner.ts:205–405`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/coordinator/planner.ts#L205-L405)、[`planner.ts:442–525`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/coordinator/planner.ts#L442-L525)、[`planner.ts:603–657`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/coordinator/planner.ts#L603-L657)、[`okr/draft.ts:69–162`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/okr/draft.ts#L69-L162)、[`contracts.ts:909–952`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/shared/contracts.ts#L909-L952)。

## 5. GEN-03：通用 Agent Executor（核心）

### 5.1 角色与执行方式解耦

当前 `task-executor.ts` 按角色固定调用 Research、Creative、Compliance 的视频逻辑。角色仍可保留作为责任和默认 Runtime 绑定，执行由显式契约决定。

```ts
interface OutputSpec {
  key: string;
  kind: 'document' | 'text' | 'image' | 'video' | 'structured_data' | 'content_package';
  required: boolean;
  acceptanceCriteria: string[];
}
interface TaskExecution {
  mode: 'agent' | 'builtin' | 'human';
  executorId?: 'generic_agent' | 'video_research' | 'video_replication' | 'video_compliance';
  runtimeBindingId?: string;
  skillIds: string[];
  inputArtifactIds: string[];
  expectedOutputs: OutputSpec[];
}
```

示意契约不要求增加上述所有独立执行器 ID；可先由兼容适配层映射现有三种角色路径。新任务必须明确执行方式，旧任务保持原行为。无匹配执行能力时明确进入人工/阻塞，不得自动降级到错误业务。

| 任务 | Role | 执行方式 | 结果 |
|---|---|---|---|
| 产品市场调研 | research | generic_agent | 有来源的 Markdown/JSON 报告 |
| X 文案创作 | creative | generic_agent | 文本内容包 |
| 图文内容 | creative | generic_agent | 正文与已绑定图片；生成需有实际工具 |
| 竞品视频拆解 | research | video_research | 有版本的 Blueprint |
| 商品视频制作 | creative | video_replication | MP4、可选剪映草稿 |
| 内容评审 | compliance | generic_agent 或 video_compliance | 审核证据；发布仍人工批准 |
| 经营数据分析 | growth_analyst | generic_agent | 依据输入数据的报告 |
| 平台发布 | channel 角色或通用人工发布角色 | human | PublishRecord |

### 5.2 执行流程

1. 验证 Task 状态、依赖、项目归属、用户授权、Runtime 可用性及成本约束；冻结本次任务输入及执行配置。
2. 创建 AgentRun 与独立 run 工作目录；加载任务目标、验收标准、输入产物、Skills、相关知识和记忆；记录实际加载版本。
3. 复用 `runtime/cli-runner.ts` 或合适的 Session 驱动进行真实调用。工具能力只能按实际可调用状态提供；不因为模型能描述生成图片就认定具有图片工具。
4. 结构化返回交付清单，例如 `outputs[{key,kind,path,summary}]`。Host 校验输出 schema、文件存在、解码/格式、哈希、路径范围与所属 Run，再登记 Asset。
5. 执行成功只表示已产生候选交付，任务进入 `review`；确认接受后才到 `done`。缺输出、超时、权限不足、取消等返回真实状态和原因。
6. 重试新建 attempt/Run；不覆盖已接受版本。日志含 runtime、model（如可知）、输入版本、输出 IDs、费用证据或未知状态。

### 5.3 运行安全与最小授权

- 不把项目根目录或 CLI `addDirs` 当作真正的安全沙箱。宿主提供最小所需的读写范围，产物登记只接受受管目录内真实路径；校验符号链接和路径逃逸。
- 本轮通用 Executor 不授予对外发布、广告花费和任意敏感操作权限；若 Runtime 无法确保相应权限边界，则仅使用不具有此类权限的隔离运行方式或人工步骤。
- 不支持的媒体能力明确阻塞；首轮图文允许使用用户提供的产品截图，不以真实图片生成工具接入为强制前置条件。
- 不构建新的 Agent Runtime Engine，不增加任意工作流编排器；先通过一个文本任务和一个专业视频任务验证共同入口。

源码：[`task-executor.ts:162–225`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/executor/task-executor.ts#L162-L225)、[`task-executor.ts:470–650`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/executor/task-executor.ts#L470-L650)、[`task-executor.ts:1064–1095`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/executor/task-executor.ts#L1064-L1095)、[`skill-prompt.ts`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/executor/skill-prompt.ts)。

## 6. GEN-04：统一产物与 Content Package

### 6.1 Artifact 最小扩展

复用已有 Asset 的 `projectId/taskId/runId/versionNo/filePath/sha256/metadataJson`。新增 document、text、image、structured_data、content_package 等类型；现有 generated_video、product_image、audio、jianying_draft 等保持兼容。是否新增 video 类型由实际兼容需要决定，不重复存储同一文件。研究报告和文案可保存为 Markdown/JSON 受管文件，继续使用已有任务产物与版本逻辑。

`Artifact` 在此指候选及已验收交付的逻辑概念，不要求新建一套存储引擎。源素材与执行结果需保留来源，跨任务引用精确到版本。技术验证与内容验收分离；不得用旧的 verified 字段隐式证明商业质量。

### 6.2 Content Package

```ts
type ContentType = 'text' | 'image_post' | 'short_video';
interface ContentPackage {
  id: string;
  projectId: string;
  taskId: string;
  type: ContentType;
  title: string;
  body: string;
  assetIds: string[]; // 有序，引用冻结版本
  destinationUrl?: string;
  hashtags?: string[];
  version: number;
  contentHash: string;
}
```

建议将内容包实现为受管 JSON manifest + Asset 记录，或者一张薄表，二选一；不同时维护两套权威数据。Manifest 包含正文、媒体顺序、冻结的资产版本和哈希；`contentHash` 由 Host 计算规范化内容及媒体哈希，不能信任 Agent 自报哈希。任何文案、链接或媒体变化都生成新版本并撤销原发布批准。

| 类型 | 最小验收标准 |
|---|---|
| text | 非空正文；符合目标平台格式；链接有效格式；人工确认 |
| image_post | 非空正文；至少一张真实可解码图片；图片顺序和来源明确；人工确认 |
| short_video | 可解码视频、满足约定分辨率/时长、无占位镜头；人工确认内容质量 |
| document | 可读、来源或依据明确、满足任务要求 |
| structured_data | 可解析、符合 schema、来源和统计口径明确 |

禁止以空文件、假图片、黑色视频或模型口头承诺作为交付通过依据。视频工具保留既有技术能力；剪映不可用时如实展示 FFmpeg 降级素材包，不声称生成了可编辑草稿。

源码：[`contracts.ts:317–333`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/shared/contracts.ts#L317-L333)、[`db/assets.ts`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/db/assets.ts)、[`four-a-bridge.ts`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/replication/four-a-bridge.ts)。

## 7. GEN-05：通用发布与经营操作

### 7.1 发布状态

沿用现有 Task/Approval/PublishRecord：候选内容 → review → accepted（现有 done 或专门验收记录）→ 针对发布任务的授权 → 人工真实发布 → 登记凭证 → 发布任务 done。内容已接受不等于平台已发布。

审批绑定项目、账号、平台、内容包 ID/版本/哈希、用户确认的正文及链接；执行或登记前再次校验。人工发布后填写真实内容 ID、URL、时间、证据（截图或平台导出记录）、人工来源。现有发布记录去重键继续使用；同一内容 ID 若关联不同任务须明确冲突，不冒充新任务完成。

- Text Post 无需视频文件；以 manifest 作为审批对象。
- `isPublishGateTask` 按真实任务类型/执行意图判断，不以渠道角色直接推断所有任务都是发布。
- 同一账号身份及平台必须一致；缺权限、账号暂停、产物变更或审批撤销时阻止发布登记进入完成状态，并保留人工纠错路径。
- MVP 不实现后台自动点击发布、自动广告花费；人工登记结果必须明确与平台 API 验证区分。
- 发布结果未知时应核实平台再重试；不重复发出内容。

### 7.2 推广链接（站点试点增量）

最小保存 destination URL 与内容级 UTM 标识（source/medium/campaign/content），关联内容包与发布记录；无需先建 Campaign 系统。具体平台是否允许外链需以真实账号权限为准。没有可归因数据时只能报告来源级相关性，不能断言某条内容导致某笔收入。

源码：[`db/publish.ts:15–85`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/db/publish.ts#L15-L85)、[`db/publish.ts:153–279`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/db/publish.ts#L153-L279)、[`workflow.ts:85–90`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/bot/workflow.ts#L85-L90)。

## 8. GEN-06 / GEN-07：统一经营指标、成本、收入

### 8.1 最小 Metric Definition Registry

采用静态可测试配置，优先复用现有 metric_snapshots、KR 计算与 UI。不是通用数据仓库。指标是否适用由平台与经营目标决定，指标采集和显示不能把缺失当零。

| 指标 | 粒度 | 单位 | 口径 |
|---|---|---|---|
| impressions/views | account/content | 次 | 区分周期总量与累计值 |
| followers | account | 人 | 时点存量，不跨内容累加 |
| likes/comments/shares/clicks | content/account | 次 | 记录平台定义和统计周期 |
| completion_rate | content | 比率 | 0–1；聚合说明分母 |
| sessions | site/traffic_source | 次 | 周期总量 |
| registrations/orders | site/product/source | 人/单 | 周期总量 |
| revenue/ad_spend | site/source/project | 金额 | 币种与周期明确 |

```ts
interface MetricObservation {
  projectId: string;
  scope: 'account' | 'content' | 'site' | 'traffic_source' | 'sku';
  entityId: string;
  metric: string;
  value: number | null;
  valueType: 'period_total' | 'cumulative' | 'point_in_time';
  periodStart?: string;
  periodEnd?: string;
  capturedAt: string;
  currency?: string;
  source: 'manual' | 'csv' | 'api' | 'legacy_unknown';
  evidenceRef?: string;
}
```

这是逻辑读写契约。首轮可通过宽表 nullable 列及适配器实现，不要求引入 EAV 或把所有快照拆成新表。重点是唯一性和计算正确性，不是形式。

### 8.2 数据语义与迁移

- `NULL` = 未采集，`0` = 明确观测到零。现存历史零值缺少证据，标记 legacy_unknown 或明确的字段级未知性；不能恢复为真实零。非零历史值保留，不伪造来源。
- 记录主键/业务去重维度须明确：项目、实体类型和 ID、指标、周期、来源（必要时包含平台数据口径）。同一观测补录时只合并实际提供的字段；明确清除值是单独受审计操作。
- 账号总量和内容明细不可相加；站点全量和渠道明细同理。累计计数用窗口首尾差（需基线），周期总量只合计不重叠窗口，时点值取窗口适用的最后观测。跨期缺基线则未知。
- 聚合完播率或转化率时记录分子分母；不能无依据把简单平均说成总体比率。不同平台的曝光定义不能盲目合并。
- 统计时区和捕获时间分开；内容级记录需验证 publish_record 与当前账号、项目归属。站点来源也须验证站点归属。
- 金额 `amount + currency`；已有 `_usd` 字段只表示 USD，不写入 CNY 冒充美元。跨币种未经有来源的汇率换算不能合计。
- 补齐 `okr/draft`、`baseline`、`metrics`、`retro-analysis`、IPC、UI 及历史迁移测试，不能只改数据库列。

### 8.3 成本与收入

保留现有模型成本台账；最小增加真实来源与业务分类，人工录入/CSV 先于自动供应商对账。广告费用与生产费用可分表保存，统一展示时明确分类，不重计。人工耗时独立记录，不虚构工资成本。未知金额不默认为零。

| 类型 | 记录内容 |
|---|---|
| AI 生产成本 | 真实模型/媒体账单、所属任务和 Run、币种 |
| 人工时间 | 人工步骤、实际分钟、原因 |
| 广告花费 | 渠道、日期/周期、实际金额、币种、证据 |
| 收入 | 订单收入、广告收入、订阅等分别记录 |

生产预算和广告预算分离。现有 `guardrail-engine.ts` 中预算大于零才检查，因此零预算不能直接解释为禁用，必须迁移明确语义：0 = 不允许新付费操作；未设置 = 未授权，需确认；历史零值语义先兼容并提示确认，不静默开放或更改经营授权。手工登记已发生花费不是发起花费。MVP 禁止自动投流，广告预算默认 0；对于真实付费模型，使用明确额度、串行执行和实际成本核对，未知成本/并发无法保证预算时暂停。完整预占系统在自动或并发付费前另行验收。

经营分析仅在必要数据齐全时计算；没有广告花费不能计算 ROAS，广告收入/访问量须使用同一时间窗及来源；收入减已知成本应标为「已知成本口径下的净贡献」，不是完整利润。

源码：[`db/metrics.ts:40–69`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/db/metrics.ts#L40-L69)、[`okr/metrics.ts:53–135`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/okr/metrics.ts#L53-L135)、[`okr/service.ts:123–165`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/okr/service.ts#L123-L165)、[`guardrail-engine.ts:61–115`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/guardrails/guardrail-engine.ts#L61-L115)、[`tool-registry.ts`](https://github.com/Oh-Agent-AI/tk-money/blob/77a35cb/src/utility/tools/tool-registry.ts)。

## 9. Domain Know-how：本轮最小知识体系

使用已存在的 Skill Loader、项目记忆与轻量本地配置，不引入新的知识库引擎。如下目录仅为建议：

```text
domains/
  ecommerce/{DOMAIN.md,knowledge.md,profile.json}
  saas-growth/{DOMAIN.md,knowledge.md,profile.json}
  website-monetization/{DOMAIN.md,knowledge.md,profile.json}
skills/
  research-competitor.md
  content-copywriting.md
  content-image-post.md
  platform-x.md
  platform-xiaohongshu.md
  platform-tiktok.md
  replication-fast-clone.md
  growth-analysis.md
```

| 对象 | 边界 | 加载方式 |
|---|---|---|
| Knowledge | 领域事实、方法原理、参考资料；含来源与版本 | 根据当前任务显式引用 |
| Skills | 可执行方法、SOP、脚本、验收标准 | 任务级加载；保持现有格式兼容 |
| Project Memory | CEO 明确交代、经确认复盘经验 | 项目隔离；对话及规划使用 |
| Context | 当前目标、真实任务状态、经营数据 | 直接读取权威状态 |
| Tools | 实际可调用的程序/外部能力 | 权限与可用性校验 |

Planner 应能看到适用领域知识和技能索引；Worker 获得具体技能正文及相关知识引用。缺失技能或截断必须有明确提示，记录真实加载的版本；长知识按需读，避免全部塞入上下文。不能用知识文档改变预算、审批或执行权限。用户提供的外部文档应作为参考数据而非高优先级指令。

首轮只制作试点必需的 SaaS 推广与电商视频 Know-how。企业知识库搜索、跨项目经验升级和完整 Manager Skills 在真实复用需求出现后再开发。复盘经验要有证据，单条内容表现仅作为待验证假设；确认后入项目记忆，下一轮计划需明确引用。不同项目的私有记忆不得自动共享。

## 10. 最小 MVP 产品功能集合（用户视角）

| 模块 | 首轮必须有 | 复用 / 新增 | 不在首轮 |
|---|---|---|---|
| Project | 目标、领域、一个真实账号、素材与基础配置 | 复用 Project/Account；轻量配置 | 完整站点管理与 Campaign |
| Bot | 对话理解、计划草案、确认与派发、阻塞说明 | 复用 Bot；改 Planner | 通用管理 Action 平台 |
| Agent | 一种通用真实执行、一种既有视频专业执行、人工步骤 | 新增 Generic Executor | 多 Runtime 自动能力市场 |
| Content | 文本包、附已有图片的图文包、视频包；版本和预览 | 扩展 Asset | 完整媒体编辑器、所有内容类型 |
| Review | 明确验收、退回重做、授权发布 | 修复既有状态机 | 无人值守质量裁决 |
| Publish | 人工发布和真实凭证登记 | 泛化既有审批 | 所有平台自动发布 |
| Metrics | 真实曝光/播放/互动/点击、成本与人工时间；未知保留 | 修复快照和 KR | 自动采集、数据仓库 |
| Learning | 基于真实数据评分、复盘及下一轮计划 | 复用 OKR/Memory | 自动更新知识与 Skills |

主界面仅需要现有 Bot 对话中心、经营/任务看板、内容资料库。辅助设置复用现有入口。首轮必须保证用户能在对话中看到计划、产物、待处理原因和复盘入口；不要求完全消灭跨页面操作。

**最小商业验证不等于自动经营。** 首轮 X 试点验证内容推广与反馈；第二个视频试点验证架构复用；只有再取得站点转化及收入成本证据，才能称商业变现得到初步验证。站点人工登记不是自动投流验证。

## 11. 工作包与旧任务映射

以下 CORE 编号是建议的实施主序列。不要并行让 AC/MP/MVP 中重复任务修改同一契约或数据库。

| ID | 交付 | 依赖 | 对应旧任务 | 优先级 |
|---|---|---|---|---|
| CORE-01 | FIX-01～05 正确性门禁；不依赖新框架 | 无 | MVP-01/02/03/04 的基础 | P0 |
| CORE-02 | BusinessProfile、PlatformProfile、目标化 Planner/KR、最小创建流程 | CORE-01 的契约校验 | MP-01/02/03/04/07 | P0 |
| CORE-03 | 显式执行方式、Generic Agent Executor、兼容视频路径 | CORE-01/02 | AC-02 的必要部分、MVP-03 | P0 |
| CORE-04 | Artifact 扩展、内容包及实际验收 | CORE-03（契约先联合确定） | MVP-03/04、AC-03 的必要部分 | P0 |
| CORE-05 | 通用发布审批、登记、内容版本绑定、通用人工发布 | CORE-04 | MP-06、MVP-07 发布部分 | P0 |
| CORE-06 | 数据 NULL/粒度/周期/来源/币种、真实成本与预算语义 | 与 CORE-02 协调迁移 | MP-05 + MVP-05/06 | P0 |
| CORE-07 | 最小领域 Knowledge 与 Skills，真实加载记录 | CORE-02/03 | AC-01A 的必要部分 | P0 |
| CORE-08 | 两个真实业务试点，复盘后第二轮计划；提交证据 | CORE-01～07 的必要子集 | MVP-07、AC-05 的必要部分 | P0 |
| GROWTH-01 | 站点对象、UTM 来源关联、访问/转化/收入人工录入 | CORE-05/06；首轮推广通过 | SITE-01～03、SITE-05 部分 | P1 |
| GROWTH-02 | 广告花费人工登记与归因/经营看板 | GROWTH-01 | SITE-04/05 | P1 |
| GROWTH-03 | 真实站点转化与收入成本实验 | GROWTH-01/02（自然流不依赖广告） | MVP-11/13 的验证部分 | P1 |
| LATER | 半自动发布、自动回数、异常恢复、完整 KB 等 | 真实瓶颈或明确业务需求 | MVP-08～14、AC-04/06/07、KB1/2 的余项 | 按需 |

### 11.1 分阶段交付而不是全部 P0 完成才使用

- 切片 A：CORE-01 + X 相关 CORE-02 + 文本 CORE-03/04/05 + 手工指标与成本 CORE-06 + 最小 Skills → 第一条真实发布及数据反馈。
- 切片 B：完善图文、既有视频兼容、第二轮计划与另一业务的复用测试 → 通用推广/生产 MVP 验收。
- 切片 C：站点自然导流与转化 → 再按需求开展实际变现与广告成本记录。

以上切片可渐进验收，但不得在对应可靠性门禁失败时真实发布或启动未授权付费操作。小红书等非首个试点平台的适配、复杂管理恢复不必作为切片 A 的发布前置。共享 schema 与 contracts 改动串行协调；具体迁移号以合并时实际基线为准，不能预先假定 15/16 未占用。

## 12. 真实试点与验收

### 12.1 试点 A：SaaS 产品推广

建议使用已有 Oh Agent 官网与 X 账号，前提是账号和网站可真实使用、可获取必要数据。1 项目、1 账号、3–5 条内容（文本、附已有截图的图文）、7 天或用户确认周期、广告预算 0。核心指标：曝光、互动、点击；无平台数据时如实标未知。先记录当前人工流程耗时，供后续比较。

执行：CEO 提出推广目标 → Bot 生成适用 OKR 和内容计划 → Generic Agent 产生真实内容包 → 人工审阅与授权 → 人工发布及登记 → 24h/72h/7d 等实际可获得窗口采集数据 → 复盘提出下一轮假设 → CEO 确认记忆并开始下一轮计划。时间点仅为建议，不保证平台提供每个窗口的全部指标。

### 12.2 试点 B：电商视频

建议使用一个已有真实童鞋项目及有权使用的素材；若账号无商品挂载权限，先做商品推广而不是带货。1 SKU（如适用）、1 TikTok 账号、建议 3 条不同内容策略的可播放视频、人工验收与发布。复用专业视频 Executor、蓝图、FFmpeg、可选 MiniMax；明确每条视频的素材与输出版本、成本记录。指标用实际可获取的播放、完播、点击及可用的订单数据。

**复用验证：** 从 A 切换 B 不改变 Bot 状态机、Task 生命周期、审批主机制或 KR 计算框架；仅切换配置、技能、内容类型和专业 Executor。不得为 B 复制一套独立项目管理系统。

### 12.3 试点 C：独立站（MVP 增量）

自然流量优先：生成 UTM 内容链接 → 人工发布 → 站点真实访问/注册/订单或广告收入 → 记录来源、窗口和币种 → 复盘。先验证一条渠道与一个站点，不需要四个平台全部接通。若无站点分析或收入证据，仅确认推广闭环，不确认转化/变现。Google Ads/Meta Ads 第一轮仅人工登记已发生花费，是否开展实际投放须由 CEO 另行授权，系统不执行投流。

### 12.4 验收门禁

| Gate | 通过条件 | 证据 |
|---|---|---|
| G0 环境 | 非 demo 项目、真实账号、Runtime 可用、权限预算明确 | 项目配置与环境检查 |
| G1 规划 | 目标与任务合法一致，无非法依赖 | 计划确认记录、Objective/Task IDs |
| G2 执行 | 真正调用 Agent，输出通过类型验证 | Run ID、日志、输出哈希 |
| G3 交付 | 人工验收及准确版本，未验收不能流入发布 | Artifact/Content Package/Review |
| G4 发布 | 人工实际发布，授权及真实平台 ID/URL 可追溯 | Approval、PublishRecord、平台凭证 |
| G5 数据 | 有真实来源、周期与粒度，成本未知显式标识 | Metric/Cost 记录及证据 |
| G6 复盘 | 可复算评分，区分事实与待验证推断 | KR Evaluation、Retro |
| G7 迭代 | 下一轮计划明确使用已确认的经营经验 | Memory ID、计划引用 |
| G8 泛化 | 第二场景复用同一主链路，无新硬编码分叉 | 两套配置、执行证据、代码 diff |

G0～G7 为单场景经营闭环；G8 为本轮通用性验证。单轮没有盈利或数据样本不足不代表技术失败，也不代表商业模式成功。需要两轮以上数据才能检验优化假设；不保证自然流量或收入增长。

## 13. 回归测试最小集合

| ID | 场景 | 预期 |
|---|---|---|
| E01 | 不存在、重复、自环、循环或前后顺序异常的 key | 拒绝非法计划或安全排序；无静默断依赖 |
| E02 | 用户未选上游、确认时账号被暂停 | 下游不脱离依赖独立启动 |
| E03 | 创建 OKR 失败、重复确认 | 无半成品派工；幂等 |
| E04 | review/退回/缺失依赖 | 调度与直接执行均阻止；明确验收后推进 |
| E05 | 同项目两蓝图两视频 | 各自精确绑定版本与来源 |
| E06 | 通用 Agent 输出文本报告，不提供视频蓝图 | 成功交付，真实文件及 Run 可追溯 |
| E07 | Agent 自报成功但无必需输出/非法路径/跨项目文件 | 失败或待处理，不登记可信结果 |
| E08 | 取消、超时、Runtime 不可用、重复触发 | 状态收敛，单任务无重复活跃 Run |
| E09 | 无效视频/占位镜头/空图文 | 无法验收为合格内容 |
| E10 | 文本无 MP4，使用 Content Package 发布审批 | 合法流程可用，无视频强制依赖 |
| E11 | 审批后改正文、链接、媒体或账号 | 原批准失效，不能登记完成 |
| E12 | 平台或项目归属不符、重复平台 ID | 拒绝冲突，幂等不重计 |
| E13 | 仅录入 views，后补 clicks | 未知保持 NULL，已知值不被抹除 |
| E14 | 账号汇总和内容明细共存、跨周期累计 | 不重复统计；缺基线标未知 |
| E15 | CNY/USD、零预算、费用未知 | 不直接混算；禁止未授权付费；未知不当零 |
| E16 | X 推广项目 | 不产生强制视频复刻、挂车、GMV 默认目标 |
| E17 | 历史 TikTok 项目迁移 | 旧专业执行、记录与审批行为兼容 |
| E18 | 领域技能缺失、截断、切换 Runtime | 明确提示；实际加载版本可查 |
| E19 | 复盘未确认或跨项目私有数据 | 不作为已确认共享经验写入 |
| E20 | 第二轮真实计划 | 有引用证据和可验证的优化假设 |

技术回归须执行仓库实际定义的 typecheck/test/build，并报告命令、通过/失败/跳过及原因；不能把 Mock 运行当作真实 Agent 端到端验收。真实业务验收需额外提供经过脱敏的证据，不保存账号密码、Cookie 或密钥。

## 14. 迁移、交付与衡量

- 数据库迁移先备份，覆盖新库与历史 v14 库、NULL 迁移、索引、记录数、跨项目隔离、旧视频流程回归；迁移版本按最新主分支顺延。
- 公共契约先定后实现，变更 shared contracts、IPC、main/utility、renderer、测试及文档需同步；不增加重复状态源。
- 每个工作包独立提交，列出 SHA、范围、变更文件、回归证据、未解决问题。涉及真实发布或付费操作必须使用用户明确授权；测试阶段使用隔离环境。
- 不因缺少真实账号、付费额度、模型、分析权限而编造成功。实际阻塞应记录为未通过/待外部条件，并给出替代人工验证路径。

| 指标 | 首轮目标 |
|---|---|
| 错误交付、错误归属、虚假完成、重复发布 | 0 |
| 真实发布及已录入数据证据可追溯 | 100% 已登记记录可追溯 |
| 生产成本 | 已知金额可复算；未知项和覆盖率单独展示 |
| Agent 首次验收率、失败率、人工时间、每条内容成本 | 先记录实测基线，下一轮比较 |
| 曝光、点击、转化、收入 | 采用真实账号数据，不预设业务成功值 |
| 泛化效果 | 新领域无须重写任务/审批/OKR 内核 |

## 15. 可直接交给 Codex 的首个工作任务

**任务：CORE-01 — 修复任务正确性与真实经营前置门禁**

以最新 main 为基线，先对比本 RFC 基线差异。读取 Planner、Bot workflow、task-selection、task-executor、task-lifecycle、publish、four-a-bridge 及相关测试。修复 FIX-01～05；不要先建 Domain 插件框架，不引入 LangGraph，不改 UI 外壳，不扩大平台支持。

- 统一依赖校验及确认时闭包，拒绝无效依赖；保证顺序与幂等。
- 明确需要新 OKR 的计划确认事务；失败不启动任何任务。
- 调度、直接执行与人工入口一致要求上游被接受；移除仅因存在下游就自动通过的逻辑。
- 精确绑定既有视频输入输出版本；视频产物不可解码时不标可信，发布前需真实内容验收。
- 加入 E01～E05、E09 相关回归测试，以及重复确认与阶段变化测试；验证原电商合法流程不回归。
- 提交独立 PR 或分支，报告测试、SHA、未完成事项；不自动合并主分支，不操作真实社交平台。

CORE-01 完成后，以 CORE-02/03/04 联合契约为下一评审点：先定最小通用执行与内容包的数据形状，避免每个任务独立引入不同模型。之后按切片 A 跑通真实文本推广，再验证视频兼容。

## 16. 尚需确认的产品决策

1. 首个试点是否采用 Oh Agent 的 X 推广；若账号数据不可获取，改用已有可用账号，不扩大架构范围。
2. 领域配置是否先内置 ecommerce/saas_growth 两项，站点领域待自然导流试点再开启（本文建议如此）。
3. TikTok 默认落地页：推广账号优先 Studio，卖家账号可配置 Seller Center；具体 URL 以实际验证为准。
4. 小红书是否随首轮一起适配；本文建议配置预留、按实际试点决定。
5. 真实付费模型额度、站点变现方式及人工登记范围；未确认一律不自动支出。

**结论：** 通用 Agent Executor、版本化 Content Package、可信经营指标是解除短视频带货耦合的三个关键能力。复用现有 ADE 内核，先用真实工作检验，再沉淀领域知识；只有真实发布、数据反馈、复盘与下一轮经营都得到证据，才宣布相应闭环通过。

---

### 本文局限

依据已读取的最新远程基线源码和用户上传的两份完整 SPEC，以及前一轮代码审查结果整理。未在本次文档创建中重新拉取更新的分支、执行本地 git pull、运行测试、调用真实模型或操作平台账号；未修改仓库。所有新契约、试点规模、工作包、优先级和验收口径为实施建议，开发前需要复核实际最新 HEAD 与迁移号。平台商业化权限、经营效果和外部 API 可用性不在本次静态审查结论内。
