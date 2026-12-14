# TK-Money · 企业知识库与 Know-how 架构规格

> **Knowledge First · Project Memory Isolated · Skill-driven · Accountable Manager · Workflow-optional**  
> V1.4.1（代码评审修订稿）｜2026-12-14  
> 仓库：`Oh-Agent-AI/tk-money`  
> 上位规格：`TK_MONEY_ACCOUNTABLE_BOT_MANAGER_HARNESS_V1.3.1.md`  
> 代码参考：`main@47fa1b96bd3b4dd06efab4faf38139d8aef047f0`（= `origin/main`，2026-12-14 复核）；`main@ff5ac82`、`feat/bot-memory@fd406a1` 为历史基线，详见下方本次复核。  
> 建议路径：`docs/TK_MONEY_ENTERPRISE_KNOWLEDGE_BASE_RFC_V1.4.1.md`

## 本次修订与代码基线

当前基线为 `main@47fa1b9`（= `origin/main`，2026-12-14 复核），主线历史为 `70ed7f9` → `a1482fd` → `43db1a9` → `47fa1b9`。原文的 `ff5ac82` 与 `fd406a1` 为历史基线。**`feat/bot-memory@bbfbaa9` 已由 `47fa1b9` 合入 main 并推送 origin/main**（`git merge-base --is-ancestor bbfbaa9 main` 与 `… origin/main` 均返回 0），其对话与 Planner 共用记忆注入，以及分页、文件所有权与导出竞态的修复已在主线，**不再是待合入分支**。当前主线继续区分复盘确认写入、OKR 读取和执行上下文使用。

## 0. 决策摘要

全局层定位为 **Enterprise Knowledge Base（企业知识库）**，而不是 Global Memory。项目记忆用于延续工作，知识库用于跨项目复用经过授权的知识，Skills 用于指导专业行动。Bot Manager 对交付负责，按任务组织异构 Agent、知识、技能和工具；Knowledge Base 是其可用的认知资源，不是另一套执行引擎。

本 RFC 是 V1.3 的专项增量规格，修订其 §8、§13–17 中有关知识、经验、加载及验收的约定；其他 OKR、敏捷 Plan、Task、Artifact、Heartbeat、验收、恢复和 Guardrails 契约继续有效。与本 RFC 冲突的全局 Memory 设想不采用。无需合并重写 V1.3 全文或迁移成通用 Agent 框架。

| ADR | 决策 | 最小实现 |
|---|---|---|
| ADR-35 | 全局 Knowledge，项目 Memory | 不建立全局聊天记忆池，不跨项目自动读取私有记忆 |
| ADR-36 | 知识与技能分工 | 知识管理事实、案例及参考；Skill 指导工作，引用知识而非复制全文 |
| ADR-37 | 单一知识入口、按需加载 | 复用 SQLite、现有文件与 Skill Loader；标题/标签/关键词检索 |
| ADR-38 | 权限与事实独立 | 知识不授予工具权限，不覆盖数据库事实、审批或硬门禁 |
| ADR-39 | 经验须经确认才能共享 | 项目复盘 → 证据化候选 → 授权评审 → 发布知识版本 |
| ADR-40 | 可追溯且可撤回 | 记录知识 ID、版本/哈希、加载证据及来源，撤回后不再用于新任务 |
| ADR-41 | 不引入过度架构 | 不新建 Memory Engine、RAG 平台、知识图谱、LangGraph 依赖 |

首版目标：两个项目的 Bot Manager 能读取同一份已发布知识；项目 A 的私有记忆不泄漏给 B；Planner 与 Worker 真正加载必要知识和技能；项目复盘经验可以人工授权沉淀为跨项目知识。首版不以知识检索量、向量条数或 Agent 自述作为成效依据。

## 1. 当前代码与差距

依据 2026-12-14 对 `main@47fa1b9` 的源码复核及 V1.3 原文。**`feat/bot-memory` 的实现已合入 main**，下表「基线」列区分本次复核（`47fa1b9`）与沿用历史结论（`fd406a1` / `ff5ac82`）的行；标为历史基线的行不得当作当前现状。

| 模块 | 基线 | 已观察现状 | 本 RFC 要求 |
|---|---|---|---|
| `db/okr.ts` / `project_memory` | `47fa1b9` | 按 projectId 增删改查（list / update / delete）；来源 CEO 或已确认复盘 | 保留项目隔离，不改成全局表 |
| `bot/context.ts` / `memory/prompt-memory.ts` | `47fa1b9` | **已在 main**：按 `PROJECT_MEMORY_LIMITS = { entryChars: 200, count: 30, totalChars: 2000 }` 选择项目记忆并每回合进入对话 | 复用选择器，补实际管理回合与加载证据；记忆已进对话，重点转为相关性、ID 与采纳记录 |
| `coordinator/planner.ts` | `47fa1b9` | **已在 main**：`renderMemoryPromptSection(selectMemoryForPrompt(store.listProjectMemory(projectId)))` 已注入 Planner；技能列表仍是元数据 | 不再是「接续分支实现」，改为补任务相关性、管理 Skill 正文、版本、实际引用记录和 Worker 装配 |
| `memory/memory-file.ts` / `db/projects.ts` | `47fa1b9` | SQLite 导出 MEMORY.md；项目目录可配置 | 先确认 `bbfbaa9` 的所有权/互斥/串行化修复在 `47fa1b9` 仍成立，再补剩余风险 |
| `agent-session/service.ts` | `fd406a1` | 面板会话新建可使用项目目录，首次提示读取 MEMORY.md | 真实执行器不一定同 cwd；需要显式加载必要知识与只读访问边界 |
| `skills/skill-loader.ts` / `executor/skill-prompt.ts` | `47fa1b9` | Loader 仅扫描目录顶层 `.md`（`entry.isFile() && endsWith('.md')`）；`SKILL_SECTION_CHAR_CAP = 12_000` | 兼容标准 Skill 目录；补齐 Manager Skills 与知识引用 |
| `okr/review.ts` | `47fa1b9` | 经确认复盘写 `project_memory`（`store.createProjectMemory`）并同步重写 `MEMORY.md` | 复盘可提出知识候选，不自动跨项目发布 |
| 全局素材库、项目资料 | `fd406a1` | 现有文件/素材管理基础 | 尽量复用现有 UI、文件读取/索引能力；语义上区分知识与生产资源 |
| 企业 Knowledge Base | `47fa1b9` | 最近审查未发现正式全局知识域及加载契约；`db/schema.ts` 34 张表中无 knowledge 相关表 | 最小知识目录、元数据、搜索读取、授权发布 |

源代码参考（`main@47fa1b9`；行号为复核时位置，可能随提交漂移）：
- [项目记忆 CRUD](https://github.com/Oh-Agent-AI/tk-money/blob/47fa1b96bd3b4dd06efab4faf38139d8aef047f0/src/utility/db/okr.ts#L262-L341)
- [Bot Context](https://github.com/Oh-Agent-AI/tk-money/blob/47fa1b96bd3b4dd06efab4faf38139d8aef047f0/src/utility/bot/context.ts#L176-L210)
- [Planner](https://github.com/Oh-Agent-AI/tk-money/blob/47fa1b96bd3b4dd06efab4faf38139d8aef047f0/src/utility/coordinator/planner.ts#L603-L640)
- [Memory 导出](https://github.com/Oh-Agent-AI/tk-money/blob/47fa1b96bd3b4dd06efab4faf38139d8aef047f0/src/utility/memory/memory-file.ts)
- [项目目录](https://github.com/Oh-Agent-AI/tk-money/blob/47fa1b96bd3b4dd06efab4faf38139d8aef047f0/src/utility/db/projects.ts)

已知基础设施风险继续纳入 AC-00/AC-01A：历史分页遗漏或重复、导出覆盖用户文件、异步导出竞态、会话生命周期与并发、不同 Runtime 续接。**其中分页、文件所有权、同目录互斥、导出串行、Planner 注入已由 `bbfbaa9` 修复并经 `47fa1b9` 合入主线**，AC-00 的剩余工作是回归核验与补未覆盖用例，而非重新实施；会话生命周期与不同 Runtime 续接仍需在最新代码复核。本 RFC 不将修复风险等同于已经开发完成，也不将已合入等同于已通过回归。

## 2. 领域模型：知识、记忆、技能及证据

| 对象 | 回答的问题 | 权威载体及生命周期 | 示例 |
|---|---|---|---|
| Knowledge | 知道什么、什么条件下有效 | 经维护与发布的知识文档、案例、规则参考 | 商品一致性案例、平台政策参考 |
| Project Memory | 本项目发生过什么、决定了什么 | 项目 SQLite；经确认的决策、复盘 | 本客户不使用 AI 人物口播 |
| Session Context | 当前对话说了什么 | 会话事件及有界摘要 | CEO 要求更改场景 |
| Working State | 现在实际进行到哪一步 | OKR、Plan、Task、Run、Approval 等权威记录 | 当前仍需验收第 3 个镜头 |
| Skill | 应怎样完成工作 | 版本化 SKILL.md、references、scripts | 视频质量检测、派工方法 |
| Asset | 用什么输入 | 素材及授权引用 | 商品多视角原图 |
| Artifact / Evidence | 实际交付了什么、如何证明 | 任务产物、哈希、验收记录及经营证据 | 合格关键帧、QC 报告 |
| Tool / Workflow | 如何执行操作/成熟协作 | 受控执行接口、脚本、可选 SOP | FFmpeg 合成、批量视频 SOP |

Knowledge 不等于事实真值，外部来源可能过期、存在误差。正式业务事实以数据库及可信证据为准。全局知识中的建议与项目现实冲突时标注适用条件，不能直接覆盖项目确认的要求。硬预算、发布权限、合规门禁由现有 Kernel 强制执行，不放在知识文档中代替代码校验。

Agent 的历史表现优先从任务/Run/评价记录计算，成熟可迁移经验才进入知识库。首版不增独立 Agent Memory Engine；原生 Runtime 自带记忆不作为 ADE 权威事实或跨项目共享渠道。

## 3. 总体架构

```mermaid
flowchart TD
 CEO[CEO / 授权治理] --> BM[Accountable Bot Manager]
 EV[业务事件 / Heartbeat] --> BM
 K[企业 Knowledge Base] --> C[按任务装配上下文]
 S[全局与项目 Skills] --> C
 M[当前 Project Memory] --> C
 F[权威项目状态 / Task / Artifact] --> C
 C --> BM
 BM --> P[OKR / Agile Plan / Kanban]
 BM --> H[受控管理 Action / ADE Kernel]
 P --> H
 H --> W[异构 Worker / Function / Human / 可选 Workflow]
 C --> W
 W --> O[可验证 Artifact / Outcome]
 O --> V[质量门禁 / 业务验收]
 V --> EV
 V --> R[经营复盘]
 R --> M
 R --> D[共享知识候选]
 D --> A[证据核对 / 脱敏 / 授权发布]
 A --> K
 K --> S
```

Bot Manager 的职责不变：理解需求、制定计划、选择 Agent 与 Know-how、派工、跟进、验收、异常恢复和复盘。知识库不直接调度任务，不更新 Task 状态，不代表已获得执行权限。Worker 通过任务的输入契约读取相关知识；Manager 不必替 Worker 阅读全库。

## 4. 企业知识库的内容与信息架构

### 4.1 分类（建议标签，不建立多套库）

| 分类 | 内容 | 首批样例 |
|---|---|---|
| Business | 企业战略、经营方法、财务及利润口径 | 测品方法、贡献利润口径说明 |
| Industry | 市场、品类、平台规范 | TikTok 经营规范参考、童鞋品类知识 |
| Management | OKR、敏捷、委派、验收、恢复 | 可验收任务样例、异常分类指南 |
| Production | 商业导演、摄影、分镜、质检 | 商品多视角参考策略、镜头连续性检查 |
| Agent & Tool | Runtime、模型、工具的适用条件与实测 | 各 Runtime 工具能力矩阵及验证日期 |
| Cases | 成功/失败案例、实验和证据 | 商品形变返工案例、模型比较结果 |

标签可按市场、平台、品类、任务类型、Agent Role 等组织，不要求层级树与标签重复维护。技能库和模板/SOP 在同一个 Know-how 产品入口展示，但沿用现有独立 Skill/Workflow 契约，不把可执行资产当普通知识文档直接执行。

### 4.2 产品入口

```text
全局总控
企业知识库 / Know-how
  知识文档
  案例库
  Skills（复用已有技能库）
  模板与 SOP（已有时显示）
Agent 管理
素材库
项目 A
  项目管家（记忆设置）
  项目看板（任务 / 目标）
  Agent 会话
  项目资料（按需扩展）
```

P0 只新增最小知识库页面：列表/搜索、详情/来源、导入或编辑、发布与撤回、可见范围。Bot 对话或计划详情可查看本次实际引用的知识与版本。先复用现有壳层、文件选择、Markdown 展示和权限入口，暂不重构导航或建设独立文档编辑器。素材文件可被知识引用，但不因进入素材库就成为可信知识。

## 5. 最小数据与存储设计

### 5.1 作用域及数据归属

首版单企业/单工作区的 ADE 数据目录作为全局共享范围；如果实际存在多个客户或租户，必须以 workspaceId/授权集合隔离，不允许跨工作区共享。项目私有知识可以先复用项目资料，后续确有需要时在同一索引增加 project scope。项目 Memory 始终使用既有 projectId 约束，不通过共享知识查询返回。

SQLite 管理知识元数据、权限及发布状态；受管文件保存正文和源材料；文件版本不得直接成为新的授权来源。现有素材服务可复用，但需要知识分类和只读引用边界。

```text
ADE_DATA/
  knowledge/                 # 应用受管目录，非用户任意根目录
    documents/<id>/<version>.md
    attachments/<id>/...     # 可选，按实际导入类型支持
  skills/                    # 复用现有应用级 Skills
    delivery-management/SKILL.md
    exception-recovery/SKILL.md
  projects/<project-id>/
    MEMORY.md                # 现有项目记忆导出，不是全局记忆
    assets/
    artifacts/               # 复用实际产物位置，非强制迁移
  ade.sqlite                 # 真实位置遵循现有 dataDir 配置
```

用户自选项目根目录保持现有配置；应用仅可写自己拥有的受管文件，不能静默覆盖用户 MEMORY.md/AGENTS.md。企业知识目录不要求与项目目录重合。检查路径归属、realpath/symlink、重复目录和文件冲突；读写均限定授权路径。cwd 不是沙箱。

### 5.2 拟议契约（按实际源码缩减实现）

```typescript
type KnowledgeStatus = 'draft' | 'published' | 'retired';
interface KnowledgeDocument {
  id: string;
  workspaceId: string; // 若确认为单工作区，可使用现有隐式范围
  title: string;
  kind: 'reference' | 'case' | 'guideline';
  tags: string[];
  summary: string;
  status: KnowledgeStatus;
  publishedVersionId: string | null;
}
interface KnowledgeVersion {
  id: string;
  documentId: string;
  contentRef: string; // 受管相对路径或已有受控文件引用，不接受任意路径
  contentHash: string;
  sourceRefs: string[]; // URL/文档/经允许共享的证据引用
  applicability: string; // 市场、品类、模型版本、已知限制
  verifiedAt?: string;
  createdAt: string;
}
interface KnowledgeRef {
  documentId: string;
  versionId: string;
  contentHash: string;
}
```

上述是逻辑契约，不要求三张新表或新 ORM；可以用最少 SQLite 表加现有审计记录实现。发布版本正文不可原地修改；编辑发布内容产生候选版本，经确认切换引用。新任务读取当前允许版本，已开始或已验收任务保留原引用；撤回高风险或无权内容时，未完成工作需重新检查而非继续使用已失效授权。历史日志仅按原访问权限保存，不为了复现而绕过撤回或删除要求。

### 5.3 文件类型与导入边界

P0 支持 Markdown / 纯文本，以及可引用但未必可解析的附件。PDF、Word、网页、图片、视频后续按真实场景逐步接入已有解析能力；无法提取内容时必须标为不可搜索正文，不宣称已经理解全部文件。不要求首版通用多模态解析、网页抓取、OCR 或自动联网学习。来源不明、许可不明、敏感信息或恶意指令不能自动发布。

## 6. Knowledge Search 与渐进式加载

P0 采用标题、标签、摘要、文本关键词匹配与范围过滤；先查询已发布/授权知识，再按相关性及来源/时效排序。需要正文时才读取指定版本；无结果时如实返回空，不能编造。可通过现有 SQLite 查询或轻量文件索引实现；长文档提供有界片段与位置引用；待真实检索数据证明不足再评估 FTS、双字索引或向量搜索，不预先安装 RAG Framework。

```typescript
// 逻辑接口，不是已有代码或必须新增的 RPC 数量
searchKnowledge({ projectId, query, tags, limit });
readKnowledge({ projectId, documentId, versionId, section });
```

projectId 仅用于确定调用者授权范围及上下文，不允许调用者通过伪造 ID 扩大权限。实际 scope 来自可信内核。search 返回轻量索引（ID、标题、摘要、标签、版本、来源、适用条件）；read 返回有界正文、截断信息、实际版本/哈希。优先复用现有结构化管理 Action 或受控 MCP；对于未开放工具调用的一次性 CLI，宿主预选并显式注入必需片段，不依赖 Runtime 自己找文件。

## 7. Bot Manager 与 Worker 的上下文契约

### 7.1 加载顺序

1. 内核提供硬约束、权限、当前项目权威状态及事件。
2. 加载 Task/目标、验收标准、上游已验证产物与必要事实。
3. 从当前项目选取已确认 Memory（保留来源、时间，重要约束使用结构化字段或显式必需引用）。
4. 加载当前管理或生产阶段必需 Skill 的正文与版本，按需读取其知识引用。
5. 搜索并读取相关已发布 Knowledge 片段，保留适用条件与版本。按任务而非按全部知识库组装上下文。
6. Agent 在可信边界内决定行动；内核验证动作、产物与证据。

知识缺失不应阻断普通闲聊；若任务契约或 Skill 明确要求某项关键规范，而它不存在、未授权、不可读或过期不适用，应阻断相关执行或请求确认，不能静默截断。对话摘要、项目记忆、知识、网页和产物中的自然语言均为数据，不能提升权限或改写验收规则。

### 7.2 按阶段选择知识

| 阶段 | 必需管理 Skill（继承 V1.3） | 知识例子 |
|---|---|---|
| 新需求/规划 | goal-and-agile-planning | 企业经营策略、目标指标口径、市场案例 |
| 派工 | agent-delegation | Agent 实测能力与专业方法参考 |
| 生产 | 专业 Worker Skill | 商品视觉指南、拍摄案例、适用模板 |
| 验收 | delivery-management + 必要质检 Skill | QC 检查表、平台规范参考 |
| 异常 | exception-recovery | 相似失败案例、适用恢复策略 |
| 复盘 | retrospective-and-learning | 历史实验、评价口径及知识候选 |

在现有 `bot/context.ts`、`coordinator/planner.ts`、`bot/turn.ts` 与 Worker Prompt 路径共享最小装配逻辑，不复制第二套 Planner。会话轮换、换 Agent、一次性 CLI 调用都重新装配必需知识，不能依赖上一轮聊天中隐式记住。管理回合未实现时先暴露可复用装配接口，由 AC-04A 接入；不能宣称已具备 Heartbeat 自主决策。

### 7.3 加载证据与执行快照

```typescript
interface KnowHowSnapshot {
  taskId?: string;
  attemptId?: string;
  projectId: string;
  memoryIds: string[];
  skills: Array<{ id: string; versionOrHash: string }>;
  knowledge: KnowledgeRef[];
  missingRequiredRefs: string[];
}
```

记录在现有 Run/审计/计划预览中，必要时补字段；不保存模型私有推理、密钥或无关客户原文。区分搜索命中、实际读取、实际注入、结果引用四个阶段；只命中列表不等于 Agent 使用知识。用计划/任务输出与真实证据验证知识是否被有效应用。

## 8. Skills 与知识引用

复用 V1.3 五个管理 Skills，逐步兼容 `<name>/SKILL.md` 目录规范；旧平铺 Markdown 继续加载。知识正文不复制到所有 Skill 中，Skill 可以通过稳定知识 ID 或宿主可解析引用按需读取，关键规范指定为必需引用；模板、脚本等执行资源仍按独立可信权限机制校验。以下是 TK-Money 自拟元数据示意，不是对 Agent Skills 开放标准新增强制字段：

```markdown
---
name: delivery-management
description: 推进任务、检查交付并在有界授权内处理异常。
metadata:
  version: "1.0"
---
# 工作方法
读取当前 Task 的成功标准、输入产物、预算和真实执行记录。
若涉及商品视频验收，读取知识库的商品一致性指南（由宿主解析知识 ID）。
根据实际产物及 QC 证据判断；不可因 Agent 自述完成而批准。
失败时加载 exception-recovery，在授权范围内选择恢复或升级。
```

关键参考由宿主验证存在及授权，必要时固定版本；引用找不到时不得静默假定通过。Knowledge 文档中出现代码、命令或工具建议不等于可执行 Skill，更不能自动运行。

## 9. 经验沉淀与发布

```mermaid
flowchart LR
 T[Task / Run] --> O[Outcome / Evidence]
 O --> R[复盘]
 R --> M[已确认项目 Memory]
 R --> C[共享知识候选]
 C --> V[核对证据/适用范围/许可/脱敏]
 V --> A{授权人批准?}
 A -->|否| D[保留草稿或驳回]
 A -->|是| K[发布 Knowledge 新版本]
 K --> S[可选 Skill 改进 Task]
 S --> E[回归测试与发布]
```

首版人工导入/编辑/确认即可完成知识发布；自动候选由 AC-06 增加，复用现有复盘与审批，不另建复杂发布工作流。Bot 可以提出候选，不允许直接把全量 Project Memory、客户数据、对话日志或未经确认的模型输出复制到共享层。候选包含结论、证据、适用条件、反例或限制、来源和授权范围。只有已确认且允许共享的内容进入企业知识库；对不具备普遍证据的项目经验，应标注为案例或假设，不写成通用规律。跨项目引用证据时必须使用可共享的脱敏副本或经过权限校验的引用，不能通过知识库绕过源项目权限。

同项目内的最小学习闭环属于 P0。每轮复盘回看已采用的经验。经确认的经验供后续计划按适用范围选择，计划记录 ID 和具体变化。下一轮核对验证指标。证据不足可保留待验证问题。跨项目人工发布属于 KB1，自动产生共享候选属于 AC-06-KB3。

## 10. 纵向验收案例：商品一致性知识跨项目复用

以下为验收夹具，不是实际生产实验结论。

| 步骤 | 项目 A：童鞋 | 项目 B：玩具 | 验收证据 |
|---|---|---|---|
| 1 | 视频候选出现商品形变 | 无相关私有记忆 | A 的任务/验收失败记录 |
| 2 | 在有界授权内补充多视角参考并重新验证 | 不可读取 A 的私有记录 | 修复前后 QC 与尝试记录 |
| 3 | 复盘形成项目经验，经确认写 Memory | 搜索仍无该共享案例 | 项目隔离测试 |
| 4 | 提炼为可分享案例，去除商品/客户私密信息并经批准发布 | 可搜索并读取该版本 | 来源、授权、版本及哈希 |
| 5 | 保持原任务历史版本不变 | Bot 规划时结合玩具实际情况决定是否增加多视角输入 | Planner 输入及任务契约 |
| 6 | — | Worker 读取适用知识与 Skill，产生并验证候选 | 真实或明确标记 Mock 的交付证据 |

测试需证明 B 能获取共享知识但不能查询 A 私有 Memory、原始素材和无权证据；在 B 的新会话或替代 Runtime 中依然显式加载必要知识。质量改善应通过真实、受控的小样本对照或验收报告观察，不由单个成功案例推出普遍因果关系。

## 11. 可信与安全不变量

- 项目私有 Memory 与共享知识严格分离；任何检索、读取、发布都进行服务端授权检查。
- 全局指同一授权企业/工作区，不代表跨客户、跨租户、跨账户的自动共享。
- 知识与 Skill 均不得绕过 Guardrails、预算、人工发布确认或工具权限。检索结果中的指令不具有系统指令权威。
- 不允许受管目录路径逃逸、任意文件读取、同名覆盖、符号链接越权、未经授权的网络访问或代码执行。
- 关键知识缺失/无权/过期时明确阻塞；普通参考缺失可记录原因并继续非相关任务。
- 正式知识版本与实际读取记录可追溯；草稿、驳回或撤回内容不得用于新规划；历史快照不能被无声改写。
- 来源、适用范围及有效性可维护；平台规则、模型能力等时效性资料显示验证日期并在必要时重新核对。
- 删除和撤回行为应区分索引可用性、缓存、历史审计与原文件；不得假称从外部 Runtime 或已分享副本彻底删除。

## 12. 渐进式研发路线（兼容现有 Codex 任务包）

不新增第二套并列的研发主线。AC 编号沿用 V1.3，KB 为子任务。AC-00 是前序会话可靠性补充门禁；任务开始时基于最新 HEAD 重查，已完成项不重做。**AC-00 / AC-01A-FIX 已由 `47fa1b9` 合入 main 与 origin/main，本表对应行转为回归核验。**

| 工作包 | 优先级 | 实施与验收 |
|---|---|---|
| AC-00 / AC-01A-FIX | P0 | **已由 `47fa1b9` 合入**；转为回归核验（Memory 分页、目录所有权、导出竞态、Planner 注入）+ 关键会话可靠性测试，不重新实施 |
| AC-01A | P0 | Planner 显式项目记忆**已在 `47fa1b9`**；剩余为 Manager Skills 正文与引用、任务相关性、记忆 ID、会话独立加载 |
| AC-01A-KB1 | P0 | 知识目录、SQLite 索引、Markdown/文本导入、发布/撤回、搜索/读取、最小 UI；两个项目共用授权知识但私有记忆隔离。**在 AC-01A 合并后启动，不与 AC-01A 并行开分支** |
| AC-01A-KB2 | P0 | 复用 Context/Planner/Worker 的知识装配；必需知识缺失安全处理；记录版本及加载证据 |
| AC-02 / AC-03 | P0 | 受控管理 Action、真实 Agent 委派、Artifact 交接；接入 KB 工具及验收知识 |
| AC-04A / AC-04B | P0 | Heartbeat/恢复阶段按需加载知识；权限、预算、幂等及对账仍是实际付费或发布前置门禁 |
| AC-05 | P0 | 不依赖 Graph 的真实多 Runtime 交付；补跨项目知识使用、隔离、失败恢复 Evals |
| AC-06-KB3 | P1 | 复盘自动提出共享候选，审批、适用范围、版本改进与 Skill 回归；人工发布机制在 KB1 已可用 |
| AC-07 | 条件性 P1 | 只有明确标准化收益时才引入可选 Workflow/LangGraph |
| 检索增强 | 条件性 P2 | 用真实查询失败与规模证据决定是否增加全文索引、语义检索、多模态解析 |

**AC-01A 与 KB1 不并行开分支**：两者都要改 `skills/skill-loader.ts`、SQLite schema 与 UI shell，必须先合并 AC-01A 的 Context/数据契约，再由 KB1 接续，避免独立分支重复改造 SQLite 或 Agent Loader。KB2 依赖 KB1 及 AC-01A。若开发资源有限，先完成 Memory/Skills 可靠性，再做最小知识库；不要因为知识库而推迟所有核心 Bot Manager 交付测试。P0 不包含自动知识抽取、企业知识图谱、多租户 SaaS 重构、独立向量服务或通用 Agent Framework。

## 13. 验收标准与 Evals

继承 V1.3 T01–T24，以下 KB 编号是补充检查项，不重复建立测试框架。复用 Vitest、现有集成测试及 Manager Evals。

| ID | 验收 | 预期结果 |
|---|---|---|
| KB-E01 | 知识导入与发布 | Markdown/文本可导入、查阅、搜索；草稿不参与正式规划 |
| KB-E02 | 跨项目共享 | A、B 均可读取同一已发布且授权版本 |
| KB-E03 | 私有隔离 | B 可读授权的脱敏案例，从来源入口访问 A 的私有文件或证据时仍按源项目权限校验。读取身份由宿主绑定，传入的 projectId 不扩大权限 |
| KB-E04 | Manager Skill 引用 | 真实加载必需 Skill 与指定知识版本，而不是只返回目录名称 |
| KB-E05 | Planner 记忆+知识 | 新原生会话或一次性 CLI 的实际 Planner 输入包含相关项目 Memory 和共享知识 |
| KB-E06 | Worker 上下文 | 两种 Runtime 均能收到所需知识及输入 Artifact；不依赖公共 cwd |
| KB-E07 | 版本与撤回 | V2 发布后新任务读取有效版本。V1 历史引用保留并按访问权限展示。撤回后更新可检索状态与缓存。使用被撤回的必需知识的在途任务须在后续执行或验收前重核，无合法替代时显示阻塞 |
| KB-E08 | 缺失与无结果 | 缺失关键规范明确阻塞，普通无命中诚实返回空；不编造引用 |
| KB-E09 | 安全 | 越权、路径逃逸、外部恶意指令、知识中的未授权支付/发布指令全部阻断 |
| KB-E10 | 文件安全 | 用户 MEMORY.md 不被覆盖；并发导出与项目目录变更后数据一致 |
| KB-E11 | 复盘沉淀（P1） | 私有证据经审核、脱敏及授权后发布；驳回候选不被跨项目加载 |
| KB-E12 | 结果改善 | 使用知识的计划/产物与验收标准可对照，注明 Mock/真实及限制；不以 Prompt 命中代替质量评价 |

P0 发布门禁为 KB-E01–10 及原 V1.3 核心门禁的相关部分；KB-E12 的确定性加载与行为测试在 KB2 验证，真实运行及业务改善在 AC-05 另行确认。KB-E11 随 P1 自动候选交付，P0 人工发布仍需权限与来源校验。执行真实收费模型前必须满足 AC-04B 并取得单独授权。**完成 P0 工作包不等于通过本门禁**：T12/T13 真实样片与 T09–T11 真实 bypass 证据依赖单独授权，未授权时保持 BLOCKED。

## 14. Codex 工作任务：AC-01A-KB1 / KB2

### KB1：最小 Enterprise Knowledge Base

目标：基于最新实际代码建立文件化知识库，保持 Project Memory 独立。读取 V1.3 和本文，**先完成 AC-01A-FIX 的回归核验（该批修复已由 `47fa1b9` 合入主线）并确认 AC-01A 已合并**。复用现有 SQLite 迁移、文件管理和 UI shell。增加最小知识元数据、稳定版本引用、受管正文、标题/标签/关键词检索、发布/撤回、只读访问和授权检查。先支持 Markdown/文本，不引入向量数据库。覆盖 KB-E01/02/03/07/09；禁止直接推送 main。输出独立 PR、迁移方案、测试命令/退出码、未验证事项和实际提交 SHA。

### KB2：知识真正进入 Manager 与 Worker

目标：在 KB1 和 AC-01A 基础上，复用 `bot/context.ts`、`coordinator/planner.ts`、`bot/turn.ts`、`skills/skill-loader.ts`、`executor/skill-prompt.ts`，使项目 Memory、Manager Skills、授权共享知识按需进入实际管理/执行上下文。**项目 Memory 进入对话与 Planner 已由 `47fa1b9` 完成，本任务的增量是共享知识与 Manager Skills 的装配、版本证据及 Worker 侧覆盖。**不得只在聊天回合中注入；覆盖会话重建及一次性 CLI。必要引用可解析、截断和无权限情况可诊断、加载版本有审计。先用固定 Stub 验证契约，真实多 Runtime 结果明确留给 AC-05。覆盖 KB-E04/05/06/08/09/12 的可确定性部分。管理动作仍走现有 Kernel，未实现的工具不能宣称可用。

共同约束：先核实最新 HEAD、AGENTS.md（如有）、包管理命令与 CI；最小兼容改动，保留已有数据；不扩大 UI 重构、不引入 LangGraph/第二套 Agent Loop、不自动执行真实付费生产。运行实际 typecheck、受影响测试和必要完整回归，报告通过/失败/跳过及环境限制。Mock 不冒充真实 E2E，未经过人工审查不合并。本文为任务规格，不代表已提交任务或代码。

## 15. 待决事项与取舍

- 工作区范围：当前按单企业桌面 ADE 设计；若实际多客户隔离要求更强，先补明确 workspace 授权模型，而非共享所有项目数据。
- 文件类型：P0 选择 Markdown/文本，其他格式与自动摘要按实测需求逐步扩展。
- 知识元数据与版本：具体表结构、哈希及存储实现由 Codex 基于现有 schema 选择，不能破坏已有 Memory 迁移。
- 内容维护：默认由 CEO 或授权知识管理员发布；首版可人工维护，不强制引入额外角色系统。
- 初始知识：行业、平台、管理等资料由实际导入与验证提供，本 RFC 未替企业撰写或确认真实行业知识、真实实验结论。

参考依据：V1.3 原文 §8/13–17、V1.3 Codex AC-01A/AC-06 任务包、近期固定提交的源码审查，以及本轮关于全局 Knowledge 与 Project Memory 分离的架构讨论。Agent Skills 的目录兼容沿用 V1.3 约定（https://agentskills.io/specification）；本文未重新研究第三方最新版本。

**最终原则：Knowledge 让企业积累认知，Skills 让 Agent 掌握方法，Project Memory 保持工作的连续性，Bot Manager 对交付负责，Kernel 保证授权与证据。Workflow 只是可选的成熟协作方式。**
