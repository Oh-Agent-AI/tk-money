# TK-Money MVP 0.1 — First Verified Business Loop

> **真实经营闭环验证与功能优化实施规格**  
> 状态：Draft / 待评审、待实施  
> 日期：2026-12-14  
> 仓库：`Oh-Agent-AI/tk-money`  
> 调研基线：`main@756cd9f879392d6b3e050d79b65429b0df22cedd`  
> 适用对象：CEO / 产品负责人、研发团队、Codex Cloud、测试与运营人员  
> 上位架构：Accountable Bot Manager Harness V1.3.1、Enterprise Knowledge Base RFC V1.4.1

---

## 0. 执行摘要与实施决策

TK-Money 已经拥有项目、账号、SKU、Bot 对话、Agent Runtime、任务看板、素材工坊、分镜拆解、视频导出、发布审批、人工发布登记、平台数据录入、OKR 和 Project Memory 等基础能力。当前需要优先验证的不是通用 ADE 基础设施是否齐全，而是这些能力能否连接为一个具有真实产物、真实平台反馈和可复算经营结果的闭环。

**本版本目标：CEO 下达一个真实经营目标，Bot Manager 组织 Agent 完成内容生产与质量验收，经过人工授权发布，回收真实经营数据，完成复盘，并据此制定下一轮计划。**

核心决策：

- **Business Loop First**：以真实业务拉动架构能力，不将 AC-00～AC-07、KB1/KB2 全部作为 MVP 前置条件。
- **Human-in-the-loop**：第一阶段允许人工提供素材、质量验收、平台发布、数据录入和成本补录；必须记录人工介入的原因与耗时。
- **Verified Outcome**：任务完成、质量通过、平台发布、数据获取和商业结果是不同事实，不能相互替代。
- **Reuse First**：优先使用现有 SQLite、Task、AgentRun、Benchmark、Asset、Approval、PublishRecord、MetricSnapshot、OKR、Memory 和 Guardrails；仅为明确缺口进行最小改造。
- **不推翻 ADE 目标架构**：异构 Agent、Skills、Knowledge Base、管理 Harness 保持长期方向；实施范围按真实业务瓶颈逐步扩大。

第一阶段不承诺盈利，也不要求全自动运营。先验证经营实验能在可控成本、可信数据和人工授权条件下完整结束，再验证效率、商业潜力和自主程度。

## 1. 调研依据与事实边界

### 1.1 基线状态

- `main`：`756cd9f879392d6b3e050d79b65429b0df22cedd`，2026-12-14 02:34:45 UTC（北京时间 10:34:45）。
- `feat/bot-memory` 已经通过 `47fa1b96bd3b4dd06efab4faf38139d8aef047f0` 合并进入 main；其 HEAD 为 `43db1a9bbe4df468786b6c679f07493d3bb59c3e`。
- 项目记忆进入 Planner、历史分页修复、文件所有权校验、导出串行化、会话可靠性及多会话 UI 并发修复已经有代码提交；不再重复规划整个 Memory 基础设施。
- `43db1a9` 提交说明报告类型检查通过、47 个测试文件、546 个用例通过、1 个跳过。该结果是提交者报告，并非本次重新执行的测试结果。
- V1.3.1、V1.4.1 和 Codex Cloud 任务包已经收录于当前 main 的 `docs/`；它们是目标架构和历史实施建议，不代表所有功能已实现。

### 1.2 调研范围

本次依据 GitHub 仓库文件树、分支及提交记录，并检查主要实现文件：Bot 对话与执行循环、Planner、任务执行器、4A Bridge、发布登记、平台指标、OKR、记忆、工具登记表与关键界面。源码链接固定在上述提交，见附录 A。

未执行本地 `git pull`、桌面真机操作、模型真实调用、真实 TikTok 发布或全量测试；未读取真实客户经营数据。以下能力状态为静态审查结果，缺陷需要补充回归测试，实验规模和验收阈值为建议值。

### 1.3 验证层级

| 层级 | 需要回答的问题 | 可接受证据 |
|---|---|---|
| L1 生产闭环 | AI 团队能否完成真实生产任务？ | 可播放且通过审核的 MP4、来源、执行记录 |
| L2 经营闭环 | 能否运营真实账号并获得业务反馈？ | 平台发布凭证、真实数据、成本、OKR 评估 |
| L3 自进化闭环 | 能否根据经营反馈改善下一轮工作？ | 经确认的复盘经验、引用证据的下一轮实验计划 |

L1 不代表 L2，L2 不代表盈利，L3 的计划引用也不代表优化策略已经有效；策略效果需要后续真实数据验证。

## 2. 当前代码能力地图

状态说明：**已有**表示源码存在对应功能；**部分**表示存在实现但仍依赖人工、配置或未完成真实验收；**缺失**表示此次检查未见对应完整实现。不能将此表当作测试通过率。

| 能力 | 现状 | 源码 / 说明 | MVP 决策 |
|---|---|---|---|
| 项目、SKU、账号轨道 | 已有 | `db/projects.ts`、`db/account-tracks.ts` | 保留，简化配置 |
| Bot 对话与意图 | 已有 | `bot/conversation.ts`、`bot/runtime.ts` | 保留，补关键业务输入 |
| Agent Session 与异构绑定 | 已有 | `agent-session/`、`db/agent-runs.ts` | 复用，真实运行验证 |
| OKR 与周期 | 已有 | `okr/service.ts`、`okr/due-checks.ts` | 修目标与计划一致性 |
| Planner | 部分 | `coordinator/planner.ts` | 拒绝非法依赖、固定任务输入 |
| 任务与 Kanban | 已有 | `db/tasks.ts`、`db/task-lifecycle.ts` | 强化验收及阻塞原因 |
| Skills | 已有基础 | `skills/skill-loader.ts`、`executor/skill-prompt.ts` | 按业务需要补充 |
| Project Memory | 已有 | `memory/prompt-memory.ts`、`bot/context.ts` | 保留 CEO 与复盘来源区分 |
| 素材导入及版本 | 已有 | `db/assets.ts`、`assets/import-copy.ts` | 明确任务与 SKU 关联 |
| 竞品拆解 | 部分 | `replication/fast-clone-analyzer.ts`、Research 执行器 | 首轮导入有权使用的本地素材 |
| 在线竞品发现 | 缺失 | `competitor_public_inspect` 为 planned | 先人工提供参考视频 |
| 分镜与脚本润色 | 已有 | `executor/task-executor.ts` | 精确绑定蓝图版本 |
| 独立图片生成 | 缺失 | 未见通用真实执行闭环 | 非首轮必要项；按真实需求接入 |
| 视频生成 | 部分 | `runtime/mmx-media-adapter.ts`、4A Bridge | 实拍素材优先，真实验证付费生成 |
| MP4 / 剪映导出 | 已有 | `replication/four-a-bridge.ts` | 强化媒体验证；草稿不是首轮必需 |
| 合规审核 | 部分 | 文件校验、SHA-256、可选 CLI 审片 | 人工终审兜底，拒绝虚假质量通过 |
| 发布审批 | 已有 | `db/publish.ts`、`PublishPanel.tsx` | 加强文件内容与审批的绑定 |
| 真实平台发布 | 部分 | 账号隔离浏览器 + 人工发布登记 | 首轮人工；后续半自动 |
| 平台数据回收 | 部分 | `OkrMetricForm.tsx`、`db/metrics.ts` | 先人工，修统计口径后支持 CSV/API |
| OKR 评分、复盘 | 已有基础 | `okr/metrics.ts`、`okr/retro.ts`、`okr/review.ts` | 验证经营证据到下一轮计划 |
| 成本台账 | 部分 | `db/analytics.ts`、Guardrails | 区分实际、预估、未知、人工时间 |
| 投流执行 | 缺失 | `ads_spend_execute` 为 planned | 暂缓；需预算与结果对账 |
| Manager 自主恢复 | 部分 | `bot/workflow.ts` 阻塞、人工指引 | 只补高频真实阻塞 |
| 企业知识库 | 缺失 | RFC V1.4.1，未见完整实现 | 暂缓产品化，项目经验先入 Memory |

`tool-registry.ts` 登记 18 项工具，其中 3 项标记 implemented，15 项 planned。该标记反映登记状态，并不意味着登记的每项描述都已通过真实运行验收；例如现有合规执行器可调用模型审片，但 `compliance_vlm_audit` 独立工具仍登记为 planned。

## 3. MVP 实验范围与进入条件

### 3.1 建议首个经营实验

| 项目 | 建议范围 |
|---|---|
| 项目 | 一个非演示项目，例如现有童鞋项目（以真实账号与商品准备情况为准） |
| 平台 / 账号 | TikTok，一个有权使用且具备所需能力的真实账号 |
| SKU | 一个真实 SKU；未取得商品挂载能力时不得强行挂车，可先做非挂车内容验证 |
| 视频 | 3～5 条拟发布的真实视频；建议 2～3 种钩子策略 |
| 实验周期 | 7～14 天；数据观察建议发布后 24h / 72h / 7d |
| 生产方式 | 现有商品素材与 FFmpeg / 4A 优先；按需要使用真实 MiniMax 视频生成 |
| Agent | Coordinator、Research、Creative、Compliance；可选择不同已安装 Runtime |
| 人工步骤 | 素材准备、计划确认、质量审核、授权发布、数据/成本录入 |
| 投流 | 第一轮不投流 |

上述数量与周期是试验设计建议，不是经营预测。首条视频先做完整纵向演练；其余视频复用通过验收的路径。内容策略结论以实际曝光、账号状态和样本量解释，少量样本只能形成下一轮假设，不能证明因果关系。

### 3.2 进入条件（Gate G0）

- [ ] 账号所有者授权使用，能够在平台官方页面正常登录，明确账号阶段及发布、挂车权限。
- [ ] 有真实商品资料、授权素材、可合法参考的竞品素材及明确商品信息。
- [ ] Coordinator / Research 的运行时绑定可用，实际执行器能启动；Creative / Compliance 使用确定的运行配置。
- [ ] FFmpeg / ffprobe 可运行；如要求可编辑剪映草稿，再验证 `FOUR_A_ROOT` 和对应脚本。
- [ ] 明确项目预算与人工操作负责人；首轮广告花费上限为 0。
- [ ] 约定平台数据时区、币种、统计窗口和证据保存方式。
- [ ] 不使用 demo 数据代替真实账号数据。

无法满足 G0 时明确显示阻塞原因，先修复具体配置或权限，不启动付费生成和外部发布。

## 4. 最短业务闭环

```mermaid
flowchart TD
  A[CEO 下达目标] --> B[Bot Manager 生成 OKR 与计划]
  B --> C[确认目标、依赖与预算]
  C --> D[Research: 竞品拆解]
  D --> E[Creative: 分镜与素材]
  E --> F[真实视频生成/剪辑]
  F --> G[机械校验 + 合规 + 人工验收]
  G --> H[绑定账号、成片和文案的发布审批]
  H --> I[人工真实发布]
  I --> J[登记平台内容 ID、URL、凭证]
  J --> K[采集真实指标与成本]
  K --> L[OKR 评分与经营复盘]
  L --> M[CEO 确认经验]
  M --> N[Project Memory]
  N --> O[下一轮计划与实验假设]
  O --> D
```

### 4.1 首轮任务契约与证据

| 步骤 | 执行者 | 输入 | 输出 / 验收证据 |
|---|---|---|---|
| 1. 初始化 | CEO | 真实项目资料 | projectId、accountTrackId、skuId |
| 2. 下达目标 | CEO / Bot | 经营需求、项目记忆 | Objective、KR、Plan Preview |
| 3. 确认计划 | CEO / Kernel | 目标、合法任务依赖 | plan token、task IDs、objectiveId |
| 4. 竞品拆解 | Research | 明确 benchmarkId、素材 | 分镜蓝图、版本/哈希、runId |
| 5. 生产 | Creative | 已验收蓝图、商品素材 | MP4 assetId、来源、runId、SHA-256 |
| 6. 验收 | Compliance / CEO | 指定版本成片与商品事实 | 检查报告、人工质量决定 |
| 7. 发布授权 | CEO | 账号、视频版本、文案 | approvalId、审批快照 |
| 8. 发布 | 人工运营 | 审批通过的素材与账号 | platformContentId、URL、截图/凭证 |
| 9. 数据回收 | 人工 / 后续采集工具 | 内容 ID、统计窗口 | 真实指标快照、来源及采集时间 |
| 10. 核算 | CEO / Bot | 成本、实际时间、指标 | 成本台账、计算过程与未知项 |
| 11. 复盘 | Bot / CEO | KR、任务、内容实验数据 | retrospectiveId、已确认经验 |
| 12. 再规划 | Bot Manager | 已确认经验、真实数据 | 第二轮计划、引用证据、待验证假设 |

不要求把所有步骤预先实现为 Graph 节点。现有任务执行、发布登记、OKR 和 Memory 能够承载大部分业务步骤；需要补足的是严谨的连接和证据语义。

## 5. P0 代码缺陷与最小优化方案

### 5.1 MVP-01：合法计划与 OKR 原子确认

**事实：** `planner.ts:765–770` 会将不存在或指向自身的依赖静默设为 null；`bot/actions.ts:82–130` 先确认任务，再尝试创建 OKR，失败后仍调用 `startWorkflow`。

**风险：** 非法依赖变成并行任务，或任务执行脱离经营目标。

实施要求：

1. 统一验证任务 key 唯一、依赖存在、无自依赖、无环、范围合法。若护栏过滤上游任务，必须报告受影响下游，不能静默清空依赖。
2. 对需要创建新 Objective 的计划，验证草案与 KR；目标、任务、确认记录应作为一个可一致提交的业务操作。复用现有事务能力；若存在外部或异步步骤，先验证并持久化可恢复状态，完成后才允许派工。
3. 对已有有效 Objective 的项目，明确复用关系，不重复创建周期。
4. 重复确认相同 preview token 必须幂等；失败后的再次确认不能生成重复任务或孤儿目标。

验收：非法依赖、重复 key、循环依赖、确认时范围变化、OKR 创建失败、重复确认均有回归测试；任何失败不得启动对应任务执行。

### 5.2 MVP-02：任务验收与依赖门禁

**事实：** `bot/task-selection.ts:17–20` 把不存在的父任务及 `review` 状态视为依赖满足；`task-executor.ts:502–540` 同样允许 review，父任务缺失也不阻塞；`bot/workflow.ts:110–155` 会自动通过有下游的待验收任务。

实施要求：

- 区分没有依赖与存在依赖但找不到父任务。后者明确阻塞并告警。
- `review` 代表候选产物等待验收，不等于可供下游使用。首轮默认仅 `done` 且必要产物有效的任务放行；若未来允许草稿协作，需显式契约和不同的使用权限。
- Research 蓝图可按结构化验收规则通过；Creative 成片与发布前 Compliance 必须满足对应质量标准。缺少质量证据时进入人工验收，而不是 Bot 自动批准。
- 调度器、手动执行入口和发布审批入口共用依赖判断，避免通过其他入口绕过门禁。
- 返工导致成片、文案或关联范围改变时，相关下游验收和发布审批需要失效或重新确认。

验收：缺失父任务、待验收上游、被拒绝上游、取消分支、成片更换、手动执行绕过、发布审批绕过均不应进入非法执行。

### 5.3 MVP-03：精确的 Agent 产物交接

**事实：** Research 缺少有效 benchmarkId 时会回退至项目第一个本地竞品；Creative 缺少指定蓝图时会选择第一个具有 blueprintJson 的 Benchmark（`task-executor.ts:775–810、1064–1088`）。Creative 还会更新 Benchmark 蓝图（约 1160–1185 行）。在多条内容生产时可能出现错误引用与版本干扰。

建议最小交接：

```text
ResearchTask -> Blueprint(benchmarkId, version/hash, producerRunId)
CreativeTask -> Video(assetId, versionNo, sha256, producerRunId)
ComplianceTask -> ReviewEvidence(videoAssetId, sha256, result)
PublishTask -> ApprovedVideo(assetId, sha256, accountTrackId, copyHash, approvalId)
```

- 不新建通用 Artifact Engine；先扩展或复用 Task、Benchmark、Asset 和 AgentRun 关联字段。
- 明确缺失输入时返回 `needs_you` 与具体补齐动作，不选取不相关的首个项目素材。
- 固定任务使用的蓝图版本，避免某次脚本润色覆盖其他任务的输入；若旧数据不能确定版本，要求确认或重新绑定。
- 批次内至少两条不同蓝图的视频测试，证明不会交叉使用商品素材或分镜。

### 5.4 MVP-04：真实视频与发布质量门禁

**事实：** 自动执行链路已使用 `placeholderPolicy: 'reject'` 拒绝缺少真实镜头的产物；人工素材工坊的导出默认允许 warn。`four-a-bridge.ts:575–615` 在 ffprobe 失败时仍可能用估计时长登记 `verificationStatus: 'verified'`。Compliance 已有文件检查、SHA-256 重复检查及可选模型审片，但抽帧失败可能继续执行，不能将其描述为完整视频质量已确认。

最小验收标准：

| 检查层 | 项目 | 结果 |
|---|---|---|
| 机械 | 文件存在、非空、SHA-256 | 失败则不验收 |
| 媒体 | ffprobe 成功、可解码、有视频流、时长与计划匹配、首轮要求 9:16 | 失败则不登记为合格成片 |
| 来源 | 无占位镜头、素材与任务绑定 | 缺失则返工或人工补素材 |
| 内容 | 商品外观、功能表达、前 3 秒钩子、字幕、声音 | AI 辅助，人工审核 |
| 合规 | 授权、版权、水印、虚假表达、账号阶段、平台声明 | 必须通过发布前复核 |
| 版本 | 成片实际文件哈希与已批准版本一致 | 变化即重新验收/审批 |

剪映草稿可作为附加产物，缺少 4A 脚本时可使用真实 FFmpeg 成片，不得把降级素材包称为已验证的可编辑工程。不得把静态图片转视频、模型生成成功或文件存在直接当作符合经营内容质量。

发布登记已有账号、assetId、copyHash 与审批校验，仍需对实际文件内容重新计算哈希、确认质量审批引用同一版本。人工发布凭证标记为 manual，不冒充 API 验证。

### 5.5 MVP-05：指标可信性和统计口径

**事实：** `OkrMetricForm.tsx:47–94` 支持部分字段录入；`db/metrics.ts:40–69` 将缺失值通过 `?? 0` 保存，`rowToSnapshot` 也直接使用 `Number(...)`。`okr/metrics.ts:53–135` 对账号、SKU、视频组合分组取最新值后汇总，存在混合统计粒度及跨周期累计值的风险。

第一阶段保留 `metric_snapshots`，做最小兼容迁移：

- 区分 `null`（未采集/未知）和 `0`（真实为零）。读写、UI、KR、复盘必须端到端一致。历史零值无法区分时标记来源不确定，不能一律回填为真实零或未知。
- 每条记录明确统计粒度（account/video/sku），项目范围、平台内容 ID、统计区间、采集时间、来源（manual/csv/api）、证据引用与币种。优先用现有字段补充必要元数据。
- 每个指标从一个明确粒度计算：账号粉丝不按视频求和，账号总播放量与视频播放量不相加；视频完播率区分简单平均与按播放量加权，样本数不足时说明口径。
- 期内累计指标使用合适的起止差值或平台提供的周期统计；不得直接以历史累计值除以本周期天数。
- 校验 accountTrackId、skuId、projectId、platformContentId 的归属；发布后数据必须可追溯至真实 PublishRecord，账号级指标不要求绑定单个视频。
- 同组、同时间、同来源的重复导入不重复计数；补录有留痕。不完整快照不能用未填字段覆盖历史已知值，需按明确的字段/观测语义处理。

最小验收数据集（合成测试数据，仅用于测试）：一条快照仅有 views=1200；下一次记录 clicks=8。验证 GMV、完播率仍未知，已知播放量未被错误抹零；再录入账号总播放量，确保视频粒度统计不重复计算。跨周期与重复录入另加固定测试。

### 5.6 MVP-06：真实成本与人工时间

**事实：** `db/analytics.ts` 已有成本台账、日/月花费查询。当前执行器部分 Run 结算写 `costUsd: 0`，4A Bridge 不把工具估价写为实际本地导出花费，这是避免虚假计费的正确方向，但真实模型费用还未形成完整自动核算。

- 复用 `cost_entries`，允许实际账单、用量、人工登记等来源，绑定 project/task/run；记录币种、换算方式、费用类别及证据。
- 区分 estimated、actual、unknown；使用订阅额度时区分边际成本与分摊成本，不能凭空计算。
- 记录每条视频的人工操作时间与介入原因；必要时按用户提供的人工时薪计算，不要求第一轮自行估价。
- 总预算检查使用已知实际费用加待执行估价；未知费用明确警告。第一阶段付费任务串行并逐次授权；并发付费或自动投流上线前补预算预占、结算、释放与未知结果对账。
- 不记录假成本、假零利润或不存在的收入。经营报告注明成本覆盖率与缺失项。

## 6. MVP-A：Human-in-the-loop 真实经营验收

### 6.1 首条纵向演练

先完成 G0，使用一个真实 SKU 和一组合法素材跑首条视频。首条通过后再按同一路径生产剩余样本；任何阶段失败，保留 runId、错误原因、人工处理及后续验收证据。

建议 CEO 输入（可在实际项目中调整）：

> 使用当前已授权的童鞋商品和参考素材，围绕实物功能展示制作一条 9:16 短视频。先给我审核，不要自行发布或投流。审核通过后安排授权发布、记录平台视频 ID，并在约定观察窗口回收真实数据，形成复盘与下一轮实验建议。

系统必须根据已有能力明确哪些工作由 Agent 执行、哪些需人工，不得承诺未接入的工具。第一轮发布通过人工操作完成，使用现有 `PublishPanel` 回填真实内容 ID 与 URL；运营人员保留截图或官方页面凭证。不得要求跳过平台安全措施。

### 6.2 验收门禁

| Gate | 通过条件 | 证据 | 不通过时 |
|---|---|---|---|
| G0 准备 | 第3.2节条件具备 | 配置及授权检查结果 | 停止并补配置 |
| G1 计划 | 真实目标、合法依赖、确认成功 | Objective/KR/Task/Plan | 修复计划，不执行 |
| G2 生产 | 至少首条真实 MP4，通过机械校验 | Blueprint、Asset、Run、哈希 | 返工或补素材 |
| G3 质量 | 人工/规则验收合格、发布审批绑定版本 | 审核结论、approvalId | 不发布 |
| G4 发布 | 在真实账号成功发布并登记 | platformContentId、URL、凭证 | 结果未知先核实，禁止盲目重发 |
| G5 数据 | 有至少一个实际观察窗口的可信数据及成本覆盖说明 | MetricSnapshot、来源、账单/时间 | 标记缺失并补采 |
| G6 复盘 | 评分可复算，CEO 确认经验 | KR evaluations、retrospectiveId | 退回补数据/修口径 |
| G7 再规划 | 新计划显式引用真实经验，提出可检验的下一轮假设 | 计划、memoryId/证据链接 | 不宣称自进化通过 |

G0～G7 全部满足才宣布第一条纵向经营闭环通过。扩展至 3～5 条样本并完成相同记录后，才进入规模化实验；若真实数据需要等待观察窗口，标记 `pending_observation`（建议的验收记录状态，非必需数据库状态），不得用模拟数据提前宣布完成。

## 7. MVP-B：Semi-autonomous Business Loop

首轮真实经营通过后，按人工耗时和重复频率决定自动化顺序。原则上优先提高数据回收效率，再减少发布操作；如果实测发布操作才是主要瓶颈，可调整顺序。

### 7.1 发布优化

现有 `BrowserWorkspaceView` 支持账号隔离浏览器；`tiktok_studio_prefill` 和 `tiktok_studio_publish` 仍为 planned。先利用官方支持且已获授权的接口/操作方式，优先实现：

1. 打开正确账号的发布页面，确认账号及平台状态。
2. 准备已通过验收的上传文件、文案、标签及平台要求的披露字段。
3. 展示待发布内容，CEO 明确确认。
4. 获取真实发布结果和平台内容 ID，与原有 PublishRecord 关联。
5. 处理登录失效、限流、验证提示和未知结果；失败不得伪造成功，未知先核实，不盲目重发。

API 权限、平台政策、地区能力和应用审核属于外部依赖，具体选型应在实施时按平台官方资料验证；本次仓库审查未验证这些外部条件。

### 7.2 数据回收优化

| 阶段 | 交付 |
|---|---|
| MET-01 | 修复人工录入口径，记录来源、区间与内容 ID |
| MET-02 | CSV 导入预览、字段映射、重复检查、人工确认、错误报告 |
| MET-03 | 获授权 API 同步，处理分页、限流、部分数据、失败重试、时间窗口 |

保持同一数据契约和评分口径，采集方式不同不应改变经营结果。没有接口权限时保留人工/CSV 路径，不阻塞业务验证。

## 8. MVP-C：内容实验与自进化

### 8.1 内容实验最小模型

为每条视频关联下列数据（建议契约，按现有 Asset/Task/PublishRecord 扩展，不要求独立引擎）：

```ts
interface ContentExperiment {
  projectId: string
  skuId: string | null
  accountTrackId: string
  hookType: string
  creativeStrategy: string
  hypothesis: string
  benchmarkId: string
  blueprintVersionRef: string
  videoAssetId: string
  platformContentId?: string
  publishRecordId?: string
}
```

第一轮可选择痛点展示、实物功能、使用场景等内容假设。尽量固定商品、账号和观察窗口，记录发布时间、视频时长、流量来源等干扰变量。样本有限时不将表现较好的视频直接定性为确定的最佳策略。

### 8.2 复盘和下一轮计划

现有 `okr/retro.ts` 已能构建任务统计、KR 表现、GMV 来源与 Skill 优化建议，`okr/review.ts` 能将经确认经验写入 Project Memory。MVP 补强：

- 将视频策略与真实指标关联，标记样本量、数据覆盖、实际成本和不确定性。
- 复盘区分事实、分析、假设、待执行动作；禁止无证据声称护栏已避免实际损失或策略必然有效。
- CEO 明确交代（`source=ceo`）与批准复盘经验（`source=retro`）均可作为 Planner 输入，但区分偏好/要求和经验；会话摘要仅供上下文恢复，Agent 未确认推断不进入正式记忆。
- 与预算、权限、平台红线有关的硬约束必须由结构化规则与 Guardrails 强制执行，不能仅靠记忆。
- 下一轮计划记录引用的经验或证据 ID，以及要验证的假设、调整内容和评价指标。无相关经验时如实说明。

示例（非真实经营数据）：若实物功能展示在相近窗口的完播率和商品点击表现较好，下一轮增加实物展示变体，同时保留对照；不直接承诺提升 GMV。只有后续数据支持才沉淀为可复用经验。

## 9. 产品功能优化清单

产品优化以降低首轮操作成本为目标，不重构当前整个 UI。

| 功能 | 建议优化 | 优先级 / 触发条件 |
|---|---|---|
| 项目初始化 | 集中检查真实账号、SKU、素材、Runtime、媒体工具和预算 | 首轮必需检查；完整向导 P1 |
| 对话中心 | 明确目标和计划、展示阻塞及下一步、确认前允许修改 | P0：无法确认合法计划时；其他 P1 |
| 对话素材 | 商品图片/视频及竞品资料可关联到指定项目、SKU、任务 | P0：正确关联；拖拽/快捷交互 P1 |
| 素材工坊 | 明确缺失镜头、素材来源与绑定状态；支持镜头级返工 | P0：真实成片阻塞；效率优化 P1 |
| 产物预览 | 成片播放、版本和验收结果、人工反馈 | P0：质量门禁；复杂版本比较 P1 |
| 待办与审批 | 关联准确账号、文件、文案、原因；定位任务与返工入口 | P0 |
| 数据录入 | 真实内容 ID 选择、缺失值与零、来源、统计时间 | P0 |
| 成本登记 | 费用来源、Run/Task 关联、未知费用、人工耗时 | P0 |
| 经营数据面板 | 发布量、播放、完播、点击、成本、GMV、数据覆盖 | P1；先复用 OKR 界面 |
| 计划协商 | 运行中调整指定 SKU / 账号，保留审计和任务范围 | P1：真实使用需要 |
| 发布效率 | 正确账号的发布准备和结果登记 | P1：MVP-A 后 |
| 数据采集 | CSV/API 与口径统一 | P1：MVP-A 后 |
| Manager Skills | 将高频人工管理处理提炼为可测试技能 | P1：真实阻塞出现后 |
| 异常恢复 | 受控重试、补素材、重新派工、超时与人工升级 | P1：真实阻塞出现后 |
| 企业知识库 | 跨项目知识复用与授权 | P2：实际复用需求 |

### 9.1 Bot Manager 的最小管理闭环

Bot 应当从真实任务状态产生可执行的下一步，而不是重复提醒或仅做对话。首轮保留已有确定性执行循环，补齐任务依赖与验收后，记录人工介入事件：缺素材、模型不可用、质量不通过、审批等待、发布失败、数据缺失、预算未知。

先用现有 `needs_you`、Run 日志、Task 状态与重试入口解决上述问题。出现需要持续跟进且人工频繁补救的真实场景时，再增加事件唤醒、有限恢复和管理 Action。无需一次性实现通用 Heartbeat 与全套 Manager Evals。

## 10. 实施任务包与依赖

以下任务用于替代「全部 AC 为 P0」的实施排序；原架构文档作为参考继续保留。P0 指首轮可信经营验证的门禁，P1 指真实经营之后的效率或自主能力优化，P2 指规模化扩展。

| ID | 任务 | 优先级 | 依赖 | 完成定义 |
|---|---|---|---|---|
| MVP-01 | Planner 与 OKR 正确性 | P0 | 无 | 非法计划拒绝；失败不派工；幂等确认 |
| MVP-02 | 任务验收与依赖门禁 | P0 | MVP-01 契约 | 无待验收、缺失依赖或旧审批绕过 |
| MVP-03 | 精确产物交接 | P0 | MVP-02 | 多条视频不串蓝图、素材、版本 |
| MVP-04 | 成片真实验收 | P0 | MVP-02/03 | 可解码、无占位、实际内容哈希及人工质量门禁 |
| MVP-05 | 指标数据正确性 | P0 | 无，可并行 | 未知/零分离；粒度、窗口、归属与复算正确 |
| MVP-06 | 真实成本登记 | P0 | 无，可并行 | 有来源的成本/时间；未知项可见 |
| MVP-07 | 第一轮真实经营验收 | P0 | MVP-01～06、G0 | 完成 G0～G7 并提交真实证据 |
| MVP-08 | Bot 交互与素材关联效率 | P1 | MVP-07 反馈 | 减少关键人工跨页面操作 |
| MVP-09 | 半自动发布 | P1 | MVP-07、平台授权 | 真实发布凭证、无重复发布 |
| MVP-10 | 数据采集 | P1 | MVP-05、MVP-07 | CSV 或授权 API 获取一致口径数据 |
| MVP-11 | 内容策略实验与归因 | P1 | MVP-07 | 策略与视频、指标可追溯，下一轮可检验 |
| MVP-12 | Manager 恢复与管理 Skills | P1 | MVP-07 真实阻塞 | 针对高频问题有界恢复并验收 |
| MVP-13 | 广告建议与授权投流 | P2 | 经营证据、预算与对账能力 | 授权、预占、真实花费、结果核实 |
| MVP-14 | 企业知识库 | P2 | 多项目复用需求及授权 | 知识版本、按需加载、隔离与真实复用 |

MVP-01～04 涉及任务及产物契约，建议顺序实施。MVP-05 与 MVP-06 可单独开展，但若触及共用 schema/contract，需约定迁移编号、合并顺序并避免冲突。MVP-07 是运营与工程共同完成的验收任务，不是仅靠 Codex 修改代码就能完成的 PR。

### 10.1 与原 AC / KB 路线的对应关系

| 原任务族 | 本次裁剪后的处理 |
|---|---|
| AC-00 Session Reliability | 保留已合并修复；新缺陷按真实业务阻塞处理 |
| AC-01A Skills / Memory | 保留已实现 Memory，管理 Skills 按 MVP-12 按需建设 |
| AC-01B 目标 / Plan / Task | MVP-01、MVP-02 最小修复 |
| AC-02 能力选择 / 管理 Action | 首轮复用角色绑定；需要的新能力按 MVP-03、MVP-12 增量实现 |
| AC-03 产物交接 / 验收 | MVP-02～04 |
| AC-04 事件 / 恢复 / 授权与预算 | MVP-06、MVP-09、MVP-12、MVP-13 按风险触发 |
| AC-05 真实多 Agent 交付 | MVP-07 经营闭环验收，扩展真实异构协作案例 |
| AC-06 Know-how 进化 | MVP-11、MVP-12、MVP-14 |
| AC-07 LangGraph | 暂缓，不是本版本依赖 |
| KB1 / KB2 | MVP-14，保持 Knowledge 与 Project Memory 的职责边界 |

此表为本次建议的范围映射，不声称原文件编号已经被修改或完成。

## 11. 质量、测试及 Codex 交付标准

### 11.1 最小回归测试矩阵

| 测试 ID | 场景 | 预期 |
|---|---|---|
| E01 | 不存在依赖、自依赖、环、重复 key | 明确拒绝计划 |
| E02 | 过滤上游任务后下游依赖失效 | 报告并阻塞，不静默修成无依赖 |
| E03 | 新 OKR 创建失败、重复确认 | 不派工、不重复创建 |
| E04 | 上游 review、缺失、拒绝、取消 | 下游不非法启动 |
| E05 | 两条不同蓝图并行生产或顺序返工 | 不串素材与版本 |
| E06 | 无效 MP4、无视频流、占位镜头 | 不成为合格成片 |
| E07 | 审批后文件内容或文案改变 | 旧审批不能继续放行 |
| E08 | 同一内容重复登记、发布结果未知 | 不重复计数或重发 |
| E09 | 部分字段录入、零值、缺失值 | 保留真实语义 |
| E10 | 账号/视频粒度混合、跨周期累计值 | 无重复统计，按口径复算 |
| E11 | 重复数据导入、跨项目错误 ID | 幂等且隔离 |
| E12 | 预估/实际/未知费用 | 不冒充实际成本 |
| E13 | 复盘批准与拒绝、二次计划 | 仅授权经验进入正式记忆；新计划有引用 |
| E14 | 真实桌面链路 | G0～G7 证据齐备；外部依赖缺失则明确未验收 |

E01～E13 可通过现有 Vitest 与集成测试补齐；E14 需要真实运行环境、真实授权账号、模型及经营数据，Mock 不得替代。

### 11.2 统一 Codex 工作要求

- 开工前 fetch 最新 main、记录实际 SHA、检查现有测试与任务实现，避免重复开发和覆盖他人提交。
- 每项任务独立分支与 PR，范围明确。遵循仓库已有 schema 迁移、IPC、权限及 UI 风格。
- 只修改为完成本任务所需的代码；不引入 LangGraph、独立 Memory/Capability Engine 或不必要的依赖。
- 执行仓库 `package.json` 中实际存在的 typecheck 与 test 命令（开工核对）；补充针对性回归测试。
- 报告修改文件、测试命令和结果、实际 SHA、未测试事项、数据迁移与回滚注意事项、人工验收步骤。
- 真实外部调用、发布、费用操作必须遵守已授权范围。未经人工审核不合并 main。

### 11.3 推荐首批 Codex Prompt（可直接提交）

```text
Repository: Oh-Agent-AI/tk-money
Base: 最新 main（调研基线 756cd9f879392d6b3e050d79b65429b0df22cedd）
Task: MVP-01 — Planner 与 OKR 正确性

先读取本规格 §5.1、§10、§11，以及当前 planner.ts、bot/actions.ts、
目标创建和计划确认实现及相关测试。确认最新代码是否已解决问题。

实施最小修复：
1. 明确拒绝不存在、自引用、循环及重复 key 的依赖；禁止静默清空。
2. 处理护栏过滤导致的依赖失效。
3. 新目标与计划确认形成一致性门禁；OKR 失败不派工、不遗留可执行孤儿任务。
4. 保证重复确认和失败重试幂等。
5. 补充回归测试并执行 typecheck 和全量测试。

不修改无关 UI、不建设通用框架、不启动真实付费/发布操作。
提交独立 PR，报告 SHA、测试结果、未验证项与下一步建议；不直接合并 main。
```

其他任务按 §5 和 §10 的契约拆成独立 Codex 工作项；本文件未创建或提交任何实际云端任务。

## 12. 验收指标与证据记录模板

### 12.1 MVP 指标

| 类型 | 指标 | 建议标准或观察方式 |
|---|---|---|
| 可信性 | 虚假完成、错误产物交接、未授权发布、重复发布 | 0 |
| 数据 | 可追溯经营观测比例 | 100%（已纳入评分的数据） |
| 数据 | 缺失指标及成本覆盖率 | 明确报告，不把未知当零 |
| 效率 | 首条视频总耗时 | 实测，与人工基线比较 |
| 效率 | 人工活跃操作时间/视频 | 实测并观察下一轮变化 |
| 质量 | 首次验收通过率 | 建立基线；返工保留原因 |
| 成本 | 单条验收合格视频成本 | 已知费用可核算，列出未覆盖项 |
| 经营 | 播放、完播、点击、订单、GMV、毛利 | 真实数据，按适用指标及来源统计 |
| 进化 | 下一轮计划是否引用真实经验 | 有引用、可复核、有待验证假设 |

不在无基线条件下承诺固定播放量、GMV、ROI 或转化提升。少量视频的结果只能提供方向性证据。毛利和净贡献须有真实商品成本、平台费用、履约等必要数据；缺失时不计算虚假利润。

### 12.2 每条视频经营记录（填写模板）

| 字段 | 实际填写 |
|---|---|
| projectId / accountTrackId / skuId | 待填 |
| 经营目标 / 内容假设 / hookType | 待填 |
| Research task/run / benchmark/version | 待填 |
| Creative task/run / videoAssetId / SHA-256 | 待填 |
| 媒体验证 / 内容验收结果 | 待填 |
| Compliance / approvalId / copyHash | 待填 |
| PublishRecord / platformContentId / URL / 证据 | 待填 |
| 发布日期 / 时区 / 流量来源 | 待填 |
| 24h / 72h / 7d 观察记录 ID | 待填（未知则标记） |
| 实际模型成本 / 费用来源 / 未知费用 | 待填 |
| 人工操作时间 / 介入次数及原因 | 待填 |
| 复盘记录 / 下一轮假设 | 待填 |

建议将原始凭证保存于项目授权范围内的受管目录或现有资产记录，使用引用而非将敏感账号信息写入公开 PR。

### 12.3 人工介入记录

| 时间 | Task / Run | 介入原因 | 操作 | 活跃分钟数 | 结果 / 证据 |
|---|---|---|---|---:|---|
| 待填 | 待填 | 缺素材 / 质量 / 配置 / 审批 / 发布 / 数据 / 其他 | 待填 | 待填 | 待填 |

下一轮优化优先级依据：介入频次 × 实际耗时 × 对经营结果的影响，并考虑发布、数据、资金及权限风险。

## 13. 发布决策与暂缓事项

| 决策 | 触发条件 |
|---|---|
| 保留当前手动经营模式 | G0～G7 通过，但尚未证明自动化有明确收益 |
| 优先自动数据回收 | 人工采集耗时显著、数据延迟或缺失阻碍复盘 |
| 优先半自动发布 | 重复上传/文案配置是主要人工成本，且外部权限具备 |
| 补管理 Skills / 恢复 | 真实任务持续阻塞或重复返工，需要明确的管理能力 |
| 开始小额授权投流 | 真实内容潜力、成本与预算可验证，具备审批、预算预占和对账 |
| 建设企业知识库 | 多个项目出现经确认且可授权的知识复用需求 |
| 引入 Workflow / LangGraph | 有稳定重复的复杂 SOP，现有机制确实不能满足 |

暂缓：全面多平台接入、通用 Management Action Engine、完整 Heartbeat、复杂知识管理框架、Agent 自动修改 Skill、无人值守投流、大规模 UI 重构。

不因暂缓而删除现有架构文档或能力；它们在确有需求时可以作为后续实现的设计参考。

## 14. 下一步执行顺序

```mermaid
flowchart TD
  A[最新 main] --> B[MVP-01/02 计划与验收门禁]
  B --> C[MVP-03/04 交接与真实成片]
  A --> D[MVP-05 指标正确性]
  A --> E[MVP-06 真实成本]
  C --> F[MVP-07 G0-G7 真实经营]
  D --> F
  E --> F
  F --> G{首轮是否有可信证据}
  G -->|否| H[定位阻塞并修复具体环节]
  H --> F
  G -->|是| I[第二轮内容实验]
  I --> J[MVP-08/09/10/11/12 按实际瓶颈排序]
  J --> K[MVP-13/14 有条件扩展]
```

**近期决策：** 先提交 MVP-01，随后 MVP-02～04；同时可启动指标正确性和成本登记的独立工作。首条成片与真实经营验证所需的账号、素材、授权可以提前准备，但不能绕过门禁执行。首轮数据和复盘完成后再决定更大的 ADE 研发范围。

---

## 附录 A：源码证据索引

以下链接均固定到本次审查基线；行号为该版本的源码定位。后续开工时应复核最新分支。

- [仓库基线与完整文件树](https://github.com/Oh-Agent-AI/tk-money/tree/756cd9f879392d6b3e050d79b65429b0df22cedd)
- [Planner：依赖清洗，L765–790](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/coordinator/planner.ts#L765-L790)
- [Bot Actions：计划确认和 OKR 创建，L82–130](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/bot/actions.ts#L82-L130)
- [Task selection：依赖放行与下游选择，L17–60](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/bot/task-selection.ts#L17-L60)
- [Bot workflow：自动通过 review，L110–155](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/bot/workflow.ts#L110-L155)
- [Task executor：上游检查，L480–540](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/executor/task-executor.ts#L480-L540)
- [Task executor：Research 竞品输入选择，L775–810](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/executor/task-executor.ts#L775-L810)
- [Task executor：Creative 蓝图选择，L1064–1088](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/executor/task-executor.ts#L1064-L1088)
- [Task executor：真实画面及产物登记，L1200–1306](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/executor/task-executor.ts#L1200-L1306)
- [Task executor：Compliance，L1330–1570](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/executor/task-executor.ts#L1330-L1570)
- [4A Bridge：占位策略及镜头生成，L270–430](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/replication/four-a-bridge.ts#L270-L430)
- [4A Bridge：视频 probe 与验证状态，L575–615](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/replication/four-a-bridge.ts#L575-L615)
- [MiniMax 媒体适配器](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/runtime/mmx-media-adapter.ts)
- [发布登记与审批验证，L153–357](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/db/publish.ts#L153-L357)
- [发布配置及人工登记 UI](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/renderer/src/components/task-card/PublishPanel.tsx)
- [账号隔离浏览器 UI](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/renderer/src/components/BrowserWorkspaceView.tsx)
- [指标录入 UI，L47–110](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/renderer/src/components/okr/OkrMetricForm.tsx#L47-L110)
- [指标缺失值写入与行映射，L7–69](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/db/metrics.ts#L7-L69)
- [指标分组与聚合，L53–135](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/okr/metrics.ts#L53-L135)
- [OKR service：数据录入、评分与周期](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/okr/service.ts)
- [经营复盘生成](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/okr/retro.ts)
- [复盘确认与记忆写入](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/okr/review.ts)
- [Memory Prompt 统一渲染](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/memory/prompt-memory.ts)
- [成本台账，L117–199](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/db/analytics.ts#L117-L199)
- [计划预检](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/bot/preflight.ts)
- [工具登记表：implemented 与 planned](https://github.com/Oh-Agent-AI/tk-money/blob/756cd9f879392d6b3e050d79b65429b0df22cedd/src/utility/tools/tool-registry.ts)

## 附录 B：建议文档位置与变更说明

建议收录至 `docs/TK_MONEY_MVP_BUSINESS_LOOP_IMPLEMENTATION_PLAN_V0.1.md`，作为现阶段 MVP 排序、验收和研发任务拆解的实施参考；V1.3.1 与 V1.4.1 继续保留为目标架构。

本文件整理自对 `main@756cd9f` 的静态代码调研与业务优先级讨论。新增的实验规模、Gate 编号、任务 ID、接口建议、数据记录模板属于本次实施建议，尚未经过真实运营确认。未修改仓库、启动 Codex Cloud 任务、重跑测试或操作平台账号；实际研发应再次核对最新 SHA，并将真实验收证据附于 PR 或项目记录。

**最终原则：先验证一个真实经营循环，再从实际人工介入、成本与经营反馈中提炼可复用的 ADE 能力。**
