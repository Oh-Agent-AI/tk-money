# V1.5-05D · D1 Kit 注册、发现、契约、试算 · 证据

分支 `feat/v1.5-05d-d1-kit-catalog`（worktree `.worktrees/v1.5-05d-d1`），基于 dev `4dade10`。**未合并、未推送**；只做 D1，不含 D2–D5、06、09。规格：《TK-Money V1.5｜Manager 任务规划、Workflow 执行与产物集成》(`docs/TK_MONEY_V1.5_MANAGER_WORKFLOW_INTEGRATION_SPEC_V1.0.md`) §3、§9–§12——该规格文件在本次提交时仍是仓库外的未入库文件，由用户决定是否入库。上游证据见 [05 集成证据](TK_MONEY_V1.5_05_ADE_EXECUTION_EVIDENCE.md)。

## 1. 基线、范围、开关与回退

| 项 | 内容 |
|---|---|
| 提交基线 | dev `4dade10`（05 集成分支合并提交）；Node v24.22.3，pnpm 10 |
| 工作包 | 05D D1「注册目录、契约、固定 Kit 与静态预览」。合并前可演示结果：没有 Kit 仍可提普通计划；精确 Kit 可试算，错误版本被拒 |
| 迁移 | **无**。`SCHEMA_VERSION` 保持 40；方法与绑定存在 `tasks.execution_json` 的 `workflow` 字段里。§9 的 Task 方法快照等表留到 D2「仅缺失时」再加 |
| 开关 | `ADE_WORKFLOW_KIT_PLANNING=1` 打开规划；**默认关闭**。只管新提案（Manager 预览、Coordinator 预览、确认、Plan Patch、手工创建走同一份规则）。启动路径**没有开关**：D2 接线前一律不启动 |
| 回退 | 关掉开关（或不合并本分支）即可：新提案里的工作流任务项被 `WORKFLOW_KIT_DISABLED` 拒绝，已有任务保持 `todo`、可取消，普通任务不受影响。没有表结构变更，不需要数据回退，也不删除任何数据 |
| 真实支出 | 0 次真实 Agent 调用，0 次订阅调用，0 元。全部用内存库、桩运行器与注入目录验证 |

## 2. 现在能做什么

- **目录**：`src/utility/workflow/kit-catalog.ts` 是纯模块。显式登记的定义先过 `validateKit`，再做运行端可执行性核对，最后给出摘要（版本、输入、输出、依赖、效果、能力、兼容性、审批点、不可用原因）。相同 ID + 版本 + 不同内容隔离为冲突项，互不可用，正常模板不受影响。`lookup` 对未知的 Kit、未知的版本、冲突都给出具体原因并列出可用项。
- **内置 Kit**：`research-report@1.0.0`（`src/utility/kits/`，规格 §3.2 原文）可用——两步 agent 委派、只用项目提供的文本、一个输入 `source`、一个必需输出 `report`。Kit 是领域内容，放在通用执行层之外；`v15-04-compile` 的 WK01 静态检查已扩到新增的两个通用层文件。
- **执行契约**：`executorId=workflow_kit` + `mode=builtin` + 受限 `workflow` 字段（`method` / `bindings` / `selectionReason`）。JSON Schema、Zod、严格解析、提示词形状同源于 `execution-contract.ts`；为表达「按输入端口名索引的绑定」，形状 DSL 新增了 `record` 与 `scalar` 两种字段。配套规则在 `workflowContractIssues`，提案与历史行共用：
  - 执行器、模式与字段不匹配，未知字段，空输入，重复输出键，浮动版本（范围、通配、前缀、latest）一律拒绝，并定位到字段路径；
  - 草稿方法（M1）与任务绑定（D5）给出明确的「尚未启用」；工作流任务不接受 `runtimeId`、`runtimeMode`、工作区预算与 `browserResearch`；
  - 宿主从 `asset` 绑定派生 `inputArtifactIds`：模型留空就补齐，另填了列表就必须一致；
  - 历史行读取兼容：没有 `workflow` 的旧任务读出来一字不差。
- **分类**：契约成立的工作流任务是一种独立的分发（`kind: 'workflow'`），不是 `run`：`canAutoExecute` 为假，Project Loop 不认领，通用执行器在创建任何 Run 之前拒绝，任务保持 `todo`。契约不成立的按原因 `blocked`。两种结果都不会落到 agent / builtin 分支，**不会降级给 `generic_agent`**。
- **静态试算**：开关打开且契约成立时，五个入口都会按目录核对 Kit 与精确版本、绑定是否覆盖全部输入且类型相称、产物是否已验收可读且版本一致、输出是否与 Kit 的必需输出一致，全部通过后用 `compileKit` + `planRun` 试算，把结果盖在任务项的 `workflowTrial` 上（宿主计算，模型提交的同名一律丢弃）。试算是纯推导：不调用执行器、不预占费用、不写运行记录。一个输入映射成一个 `RunItemSpec`，`itemId` 只由 Kit 与输入身份决定，重试不重排。
- **输出检查**：必需的文本输出由宿主核对类型、非空、可读、长度；`research-report` 的 `report` 另要求引用能在输入材料中找到。检查是可执行的（`output-checks.ts`），本阶段只列在试算里，产物提交时的执行在 D3。非标量的输入输出、子 Kit 步骤、外部效果、条件下的必需输出、没有实现的检查，都让模板不可用。
- **Manager**：上下文与 Coordinator 能力表带目录摘要。开关关闭时明确告知「不要提交 `executorId=workflow_kit`」，不列任何 Kit；打开时列出可用 Kit 及其输入、输出、能力与审批点。提示词写明：用户明确指定 Kit 时优先按 Kit 规划，不可用时如实说明并请用户决定，不要自行改成普通任务；明确要求普通任务时不要选 Kit。

**还不能做什么**：工作流任务确认后**不会启动**（试算里 `execution.ready` 恒为 `false` 并列出原因）；没有 Run、Item、产物、候选与验收；计划卡只显示「执行器未接入」徽标与「内置 · 工作流 Kit research-report@1.0.0」，试算摘要没有在界面展示（D4）；四个管家工具没有登记进对话工具面（D4）；任务绑定（D5）、草稿（M1）、多项清单（06）未启用。

## 3. 变更文件

| 文件 | 责任 |
|---|---|
| `src/shared/execution-contract.ts` | `EXECUTOR_IDS` 加 `workflow_kit`；`TaskExecution.workflow`；`WorkflowMethod` / `WorkflowBinding` / `ProposedWorkflow` 类型与形状；形状 DSL 的 `record`、`scalar` |
| `src/shared/execution.ts` | 精确版本判定、`workflowContractIssues`、`derivedWorkflowInputIds`；严格解析与历史行读取；`classifyExecution` 的 `workflow` 分支；`nonAutomaticReason`、`executionBadge` |
| `src/shared/contracts.ts` | `PlanPreviewItem.workflowTrial` 与 `WorkflowTrialSummary` |
| `src/utility/contract-zod.ts` | `record`、`scalar` 的 Zod 生成 |
| `src/utility/workflow/kit-catalog.ts`（新） | 纯目录：登记、校验、可执行性、摘要、`lookup`、冲突隔离 |
| `src/utility/workflow/output-checks.ts`（新） | 可执行的输出检查 |
| `src/utility/kits/research-report.json`、`index.ts`（新） | 内置 Kit 原文与显式 import 清单 |
| `src/utility/coordinator/workflow-kit-policy.ts`（新） | 宿主开关 |
| `src/utility/executor/workflow-kit-service.ts`（新） | 按目录核对、解析绑定、静态试算、条目标识、就绪度、规划提示用的目录摘要 |
| `src/utility/coordinator/plan-validation.ts` | 统一规则里加入工作流分支（开关、目录核对、试算）；`PLAN_ISSUE_CODES` 并入工作流问题码；工作流任务的派生输入不再被判成「执行器不接受输入」 |
| `src/utility/coordinator/manager-plan-preview.ts` | 丢弃模型提交的 `workflowTrial` |
| `src/utility/coordinator/planner.ts` | 能力表里 `workflow_kit` 的输出约束、Runtime 约束与目录摘要 |
| `src/utility/executor/task-executor.ts` | 工作流任务在创建任何 Run 之前拒绝 |
| `src/utility/executor/artifact-input.ts` | `loadArtifactInputs` 的任务参数放宽到只用到的两个字段（尚无 Task 行的试算走同一条读取路径） |
| `src/utility/bot/workflow.ts` | 工作流任务的待办提示卡只发一次，文案不再说成「角色没有自动执行器」 |
| `src/utility/bot/preflight.ts` | 确认前预检对工作流任务的说明 |
| `src/utility/bot/management-context.ts`、`manager-runtime.ts` | 上下文里的目录小节；提示词里的工作流字段说明与「不无声切换」规则 |
| `src/utility/tools/tool-registry.ts` | `EXECUTOR_ENTRY_TOOLS.workflow_kit` → `workflow_kit_run`（宿主工具，`planned`，不进内置工具清单；对非渠道角色开放，渠道与发布任务只能人工执行） |
| 测试 | 新增 `v15-05d-kit-catalog`、`v15-05d-execution-contract`、`v15-05d-plan-entry-points`；三处既有测试随契约同步（见 §6） |
| 文档 | 本文；[05 集成证据](TK_MONEY_V1.5_05_ADE_EXECUTION_EVIDENCE.md) 开头的合并状态更正；路线图与 05 迭代文档登记实施状态 |

## 4. 一条可复现的项目示例

规格 §3.3 的样例，开关打开后经 Manager 预览 → 确认：

```json
{
  "mode": "builtin", "executorId": "workflow_kit", "inputArtifactIds": [],
  "expectedOutputs": [{ "key": "report", "kind": "text", "required": true, "acceptanceCriteria": [] }],
  "workflow": {
    "method": { "source": "kit", "kitId": "research-report", "version": "1.0.0" },
    "bindings": { "source": { "from": "literal", "value": "材料 A 第 1 页：样本组共 20 人。" } },
    "selectionReason": "用户明确要求复用已验收的双步骤简报流程"
  }
}
```

| 环节 | 结果 |
|---|---|
| Task | `todo`；`execution_json` 原样保存上面的契约；`executorSupported=false`；徽标「内置 · 工作流 Kit research-report@1.0.0」 |
| 试算 | `kitId=research-report`，`version=1.0.0`，`contentHash=5790cd8f…c24a4`（Kit 规范化内容的 sha256），`maxExpansion=1`，`requiredCapabilities=[agent_session_execution]`，`meteredOps=[extract, compose]`，`humanDocks=[]`，`unknowns` 两项（两步委派的费用未知），`outputChecks=[report: 类型、非空、可读、长度、引用可在输入中找到]`，`execution.ready=false`（启动路径未接入；候选 Runtime 没有有效的会话适配器验证记录） |
| Item | 一个条目：`item-<24 位十六进制>`，只由 Kit 与输入身份决定；同一输入两次试算得到同一个 `itemId` 与 `planHash`，输入变了两者都变 |
| Run | **未执行**（D2） |
| Artifact · 候选 · 验收 | **未执行**（D3） |

复现：`pnpm test v15-05d-plan-entry-points`（「Manager 预览给工作流任务项盖上宿主试算」「四个入口对合法的工作流任务项都放行」）。演示普通卡与工作流卡互相交接要等 D3。

## 5. 测试矩阵（规格 §11）

| ID | 归属 | 状态 | 说明与证据 |
|---|---|---|---|
| MW01 无 Kit、功能关闭、历史任务重开 | D1 | **通过** | 默认关闭时四个入口都得 `WORKFLOW_KIT_DISABLED`，任务、计划预览、确认、Agent Run、工作流运行、费用预占、提示卡、目标、KR 的行数一行不变；同一项目普通计划照常预览、确认、建任务（开关开关各验一遍）；旧任务与开关打开期间确认的工作流任务都原样读出。`v15-05d-plan-entry-points` |
| MW02 重名异内容、未知执行器、坏端口、循环图 | D1 | **通过** | 两份冲突都隔离、`lookup` 报冲突、正常模板仍可用；未知执行器定位到 `steps.1.use`；坏端口定位到 `steps.1.in.facts`；循环图定位到闭合的那条引用；目录构建与查询零执行器调用。入口层：错误版本、未知 Kit、输出不匹配在四个入口同一个错误码且零副作用；冲突与不可用 Kit 不给试算。`v15-05d-kit-catalog`、`v15-05d-plan-entry-points` |
| MW03 明确指定 Kit 或普通任务 | D1 | **通过（宿主侧）** | 同一份提案里工作流任务保持工作流、普通任务保持普通；Kit 不可用时整项被拒并说明原因，不换成普通任务；能力表与提示词写明规则。**未验证**：真实模型是否照此如实说明（需要真实 Agent） |
| MW04 改输入、预算、版本或候选后用旧批准 | D1 / D2 | **D1 部分通过** | 同一输入两次试算结果相同；输入变了 `planHash` 与 `itemId` 都变、模板段不变；模板内容变了模板段变；`verifyPlanHash` 对旧确认报出变化的是哪一段；预览后关掉开关，确认整单被拒且零任务；同一份预览确认两次只建一次。**未执行**：启动时的旧批准比对、预算与候选变化（D2 / D3） |
| MW05–MW10 启动、调度、取消、回写、签收 | D2 / D3 | 不适用于 D1 | 本阶段不启动任何运行 |
| MW11–MW15 跨卡读取、汇合、查询、重启 | D2 / D3 / D5 / 06A | 不适用于 D1 | — |
| MW16 一次性探索 / 已有 Kit / 临时图 | 09（M1） | 不适用于 D1 | 当前只有显式选择固定 Kit |
| MW17 模板提取与发布 | 09（M2） | 不适用于 D1 | — |
| MW18 关闭开关、升级旧库、按原任务入口继续 | D1 / 06A | **D1 部分通过** | 关闭后新提案被拒；已有工作流任务仍可读；调度器宁可空手也不认领，普通任务照常认领；通用执行器在创建任何 Run 之前拒绝（开关开关都一样），零 Agent Run；项目循环只发一张说明卡且不重复。「升级旧库」不适用：本阶段无迁移 |
| MW19 两个已验证 Runtime 经真实 Task 交接 | D2 / D3 | **未执行** | 没有真实 Agent 调用；本机没有已验证的会话 Runtime |

所有新增用例都核对实际副作用：被拒绝的提案前后对比十一张业务表的行数；试算只多出一份计划预览；执行器与循环零 Run、零预占。

### 变异检查

对关键守卫逐个做反向检查（去掉守卫 → 跑对应测试 → 按字节备份还原并比对 sha256），最终在冻结的工作树上重跑，**35 个变异全部有失败用例**：开关恒开、模式配套、草稿放行、任务绑定放行、输入一致性（两处）、空列表不补齐、降级为 `run`、执行器改成「假失败 Run」、规划层忽略开关 / 跳过目录核对 / 不盖试算 / 保留模型摘要、条目标识随机化 / 不看输入、冲突不隔离（两处）、来源留存恒通过、不可用 Kit 放行、版本不核对、提示卡重复、输出种类 / 必需输出 / 可选声明 / 越权必需 / 额外输出不核对、缺绑定放行、未知端口放行、字面量类型不核对、产物绑到非文本端口、字面量上限、跳过输入预检、恒就绪、执行器拒绝文案。脚本在 `/tmp/tk-money-review-scripts/d1-mutations*.py`（仓库外）。

第一轮有 4 个变异存活（必需输出不核对、缺绑定放行、未知端口放行、额外输出放行）——内置 Kit 只有一个输入一个输出，盖不住这几条规则；补了一组「两个输入、两个必需输出」的 Kit 用例后全部杀掉。补测过程中发现并修掉的缺陷（都是先有失败用例）：

1. 模型把 `inputArtifactIds` 留空、只用 `asset` 绑定时，严格解析把空列表当成「不一致」拒掉了——契约测试首次运行即失败。
2. 成对引号里的引用跨行时（材料本身带换行），来源留存检查判成「没有引用」；以及比较时对空白敏感——目录测试首次运行即失败。现在引号可跨行、比较时去掉全部空白，并限制单段引用长度，免得落单的左引号把整份文档吞成一段。
3. 任务把 Kit 的必需输出声明成可选时没有拒绝——变异「必需输出不核对」存活后补的多输出用例抓到。

## 6. 实际运行的命令与结果

环境：macOS 14（darwin 24.6.0 x64），Node v24.22.3，pnpm 10，PATH 带静态 ffmpeg / ffprobe。`ADE_WORKFLOW_KIT_PLANNING` 未设置（测试内自行开关）。下表全部在**同一份冻结的工作树**上跑完（期间没有改任何源码、用例或文档）。

| 命令 | 结果 |
|---|---|
| `git status --short --branch` | `## feat/v1.5-05d-d1-kit-catalog`；提交前 20 个改动文件、10 个新增文件（9 个代码 / 用例 + 本文），没有无关改动 |
| `git rev-parse HEAD` | `4dade10de565272d4e85709bb95941824474c820`（提交前的工作树基于它） |
| `node -v` | v24.22.3 |
| `pnpm run typecheck` | 通过（node 与 web），0 错误 |
| `pnpm test v15-05d v15-05a v15-05b v15-05c v15-04 v15-02` | 21 个文件全部通过，287 条（原有 187 + 新增 100），74.7 秒 |
| `pnpm test execution-contract manager-task-contract cost-reservation fix-01 bot-tools ade-tool-labels db-migration` | 23 个文件全部通过，137 条，40.7 秒 |
| `pnpm test` | 214 个文件：**2 失败 / 2093 通过 / 3 跳过（共 2098）**，345 秒。两条失败是 macOS 既有失败（`r4-aa08-executor-wiring.test.ts:243`、`rel-05-native-resources.test.ts:444`，临时目录符号链接），与 dev `4dade10` 的清单相同；通过数比基线（1993）正好多 100，没有新失败 |
| `pnpm run build` | 通过；`out/main/utility.js` 里能找到内置 Kit 原文 |
| `git diff --check` | 干净 |

基线对照：dev `4dade10` 在同一台机器上是 2 失败 / 1993 通过 / 3 跳过（共 1998，211 个文件）；本分支多出的 3 个文件、100 条用例全部是新增的 `v15-05d-` 三份。

三处既有测试随契约同步，都是应该跟着变的：

1. `execution-contract.test.ts`「每个已登记执行器都有入口工具」原本对 `workflow_kit` 没有标准样例（第一次跑失败），补上规格 §3.3 的样例后通过——现在这条测试同时证明工作流执行器的标准契约能穿过 Manager 与 Coordinator 的 Zod 和严格解析。
2. `v15-04-compile.test.ts` 的 WK01 文件清单加入 `kit-catalog.ts` 与 `output-checks.ts`，两个新文件同样不带领域词与 Runtime 名字。
3. `planner-v02-fixes.test.ts:623` 钉着「按角色可用的自动执行器」这张表：`workflow_kit` 的入口工具对非渠道角色开放，表里相应多出这一个执行器（全量第一轮跑出来的唯一新失败）。同步了断言，并顺带把入口工具的角色从「全部角色」收窄到与通用文本交付相同的非渠道角色。

## 7. 未验证范围与已知限制

- **没有真实 Agent**：模型是否按提示词选对 Kit、是否如实说明不可用，没有验证。结构化输出的 JSON Schema 只由宿主写进 `.host/schema.json` 与提示词，不作为 provider 级的严格 Schema；`record`（`additionalProperties` 为子 Schema）在各 Runtime 上的产出质量未验证。
- **桌面界面未改**：试算摘要没有展示入口，计划卡只有徽标与「执行器未接入」（D4）。没有做真机演示。
- **就绪度是静态的**：只读会话适配器验证记录，不做握手；候选 Runtime 取常驻会话驱动的登记顺序，与端口实际候选（还要会话服务的适配器指纹）可能有出入。D2 启动时以端口在派发前的复核为准，试算里的 `ready` 现在恒为 `false`。
- **来源留存是启发式**：成对引号里至少 8 个字符的片段，去掉空白后在输入文本里逐字找到一处即通过；它能拦「完全没有引用」与「引用是编的」，不能证明内容可信——可信度仍由人工验收。
- **规模上限**沿用现有输入规则：单个字面量 16 KiB，输入合计 64 KiB，产物必须已验收、文本类、哈希未变。
- **方法存在任务行里**：D1 没有建 Task 方法快照表；启动请求号、已批准范围等 D2 再按「仅缺失时」加。
- **macOS 既有失败**两条（`r4-aa08-executor-wiring:243`、`rel-05-native-resources:444`，临时目录符号链接）与本改动无关，仍待单独分支修复。

## 8. 交叉引用

- 05 已接通的入口、WF-01 … WF-16 的关闭记录、WF-17 归入 06A：[05 集成证据](TK_MONEY_V1.5_05_ADE_EXECUTION_EVIDENCE.md)（开头已更正为「已合并进 dev」）。
- 06 仍缺：持久恢复与公平调度、AT08 崩溃恢复、WF-17 调用去重（06A）。
- 09 的模板复用：尚未开始。目前只有 05 要求的「显式选择固定 Kit」；自动选择、临时图、模板提取与 AT39 归 M1 / M2。
- 路线图与 05 迭代文档的实施状态已同步（`TK_MONEY_V1.5_ROADMAP_REV1.3.md`、`ITERATIONS_REV1.3/05_ADE 执行与停止.md`），编号不变。
