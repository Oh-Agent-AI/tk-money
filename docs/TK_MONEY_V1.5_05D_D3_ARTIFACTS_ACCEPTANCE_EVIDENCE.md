# V1.5-05D · D3 真实产物与签收 · 证据

分支 `feat/v1.5-05d-d3-artifacts-acceptance`（worktree `.worktrees/v1.5-05d-d3`），工人交付时基于 `2d5b30f`（05D D2「Project Loop 真实启动」+ 第三方复审四项修正）；**复核时把 D2 修正分支后来的提交合了进来（`8250557`），现在基于 D2 修正分支 `db40630`**（含第二轮复审的 D2-05；**D2 仍未合并进 dev**，本分支没有基于 dev 重新开工，也没有同步 dev）。代码：工人的三笔 `9ab2c6e`（迁移 42 + 输出落库）、`2a33209`（交付登记 + 状态回写 + 闸门扩展）、`3489cb6`（D3 用例与 target 只更新最新运行的修正），以及复核修正 `6386c85`（§11）；文档在其后。**2026-12-20 已推送到 origin 同名分支，未合并**；是否合并由用户决定。只做 D3，不含 D4–D5、06、09。规格：《TK-Money V1.5｜Manager 任务规划、Workflow 执行与产物集成》([TK_MONEY_V1.5_MANAGER_WORKFLOW_INTEGRATION_SPEC_V1.0.md](TK_MONEY_V1.5_MANAGER_WORKFLOW_INTEGRATION_SPEC_V1.0.md)) §5（六条）、§3.3、§9–§11。上游证据：[05D D1 证据](TK_MONEY_V1.5_05D_D1_KIT_CATALOG_EVIDENCE.md)（D1-01 签收闸门）、[05D D2 证据](TK_MONEY_V1.5_05D_D2_PROJECT_LOOP_EVIDENCE.md)（启动路径、状态回写、§8 留给 D3 的唤醒问题）。

本文把**实测**（有命令与用例）、**读代码**（只核对过代码，没有跑）和**推断**分开写；没有跑过的结论不登记成发现。

## 1. 基线、范围、开关与回退

| 项 | 内容 |
|---|---|
| 提交基线 | `2d5b30f`；Node v24.22.3，pnpm 10 |
| 工作包 | 05D D3「真实产物、候选、两条验收入口、单上游交接」。合并前可演示结果：A 交付报告，签收后 B 能读取精确版本 |
| 迁移 | **42** `workflow_item_outputs_v42`：新表 `workflow_item_outputs`（运行交付：(run_id, item_id, output_key) 唯一；端口 Schema、摘要、字节数、规范化值、可空的资产回填）。升级前备份后缀 `workflow-item-outputs-v42`。不改动既有表与数据 |
| 开关 | **没有新增开关**（规格 §9 没有给 D3 单独的开关；`ADE_WORKFLOW_KIT_START` 默认值未动）。D3 的行为挂在既有链路上：输出落库随条目结算发生，交付登记与签收核对挂在状态回写与签收闸门上 |
| 回退 | 表是新增的，旧代码不读它；把闸门与回写退回 D2 行为不需要数据迁移。已登记的运行交付行保留，不删数据。降 `SCHEMA_VERSION` 不建议（同 D2 的理由） |
| 真实支出 | 0 次真实 Agent 调用，0 次订阅调用，0 元。全部用内存库 / 临时目录、假驱动验证 |

## 2. 现在能做什么

- **输出落库（D3-1）**（`src/utility/workflow/run.ts` + `src/utility/db/workflow-runs.ts`）：条目停靠结算时，把 Kit `outputs` 声明的输出（输出名、端口 Schema、内容摘要、规范化值、字节数）与条目状态**在同一个事务里**写进 `workflow_item_outputs`。落库入口选了**中性命名的写入函数**（`persistWorkflowItemOutputs`，与 `updateWorkflowItemState` 同处一文件），由 `projectItemSettlement` 在结算分支调用——没有采用「宿主注入停靠接收器」，理由：协调器的 `store` 本来就是必填依赖（不做静默降级），沿着既有投影写穿的路径走不新增装配点，也不触碰 WK01 的领域词约束；理由的另一半是幂等裁决——唯一约束（run、item、outputKey）放数据库层，同键不同摘要在写入层报冲突，两个实例竞争时结论一致。没有新表语义的路径（暂停可见输出、失败与取消条目）不落输出，05 既有行为不变。
- **输出 → 真实资产（D3-2）**（`src/utility/executor/workflow-deliverables.ts`，新）：从**落库的输出**（不碰协调器内存）登记交付——文本写 `<dataDir>/runs/<运行目录名>/outputs/<itemId>--<outputKey>.txt`（值 + 换行；运行目录名由运行编号清洗而来，见 §11），JSON 写 `.json`；先写文件并核对非空与哈希，再在**一个事务**里建资产行、回填运行交付表的 `asset_id / asset_version`、更新任务的目标产物。`metadataJson` 带 `outputKey / outputKind / executorId=workflow_kit / workflowRunId / revision / itemId / outputDigest / outputSchema`。**`assets.run_id` 外键留空**：WorkflowRunId 与 AgentRunId 是不同标识，运行、修订、条目与输出键的对应关系记在运行交付表里，不混填。重放同一候选只登记一次（唯一键 + 内容摘要）；同键不同摘要报冲突；合法返工另起运行行，天然产生新候选版本。孤儿暂存可清理（`cleanupWorkflowOutputStaging`：只删没有任何回填资产行引用的文件）。**资产登记失败幂等重试、不重跑付费节点**：登记的全部输入是落库数据，重试路径上 Agent 调用次数为 0（实测见 §6）。
- **Kit 输出检查在交付时执行**：D1 登记的具名检查（`research-report` 的 report：类型、非空、可读、长度、引用能在输入材料中找到）在交付登记时用落库值执行（`runOutputChecks`），失败的原因定位到条目与输出键，不产生任何资产——可签收的空资产不会出现（05D 规格 §5 第 1 条「实际文件和内容」）。
- **候选与通知（D3-3）**（`src/utility/bot/workflow-run-sync.ts`）：批次 succeeded 时回写先登记交付——登记齐了任务进 `review`，发一张「待验收」卡（替换 D2 那张「成功只说明图跑完了」的进度卡），并经**现有的** `task_review_ready` 事件让 Manager 知道；没登记齐保持 `running`，进度卡写明原因与「宿主会幂等重试登记，不会重跑已成功的付费节点」。回写键带上交付阶段（`pending`/`delivered`），两个阶段各处理一次：先见到 pending 卡、登记重试成功后再转待验收，不会互相覆盖。循环的待验收指引卡跳过工作流任务（它们的待验收卡由回写即时发），既不双发也不会让循环空转（空转是本轮实测修掉的一个问题，见 §5）。
- **两条验收入口（D3-4）**（`src/utility/db/task-lifecycle.ts`）：只扩展 `workflowAcceptanceRejectionReason` 这一个入口，直接完成与人工验收都经它：无在途运行；最近一次登记的运行 succeeded；批次覆盖（冻结条数 = 落库条数 = 完成条数）对得上；**冻结 itemId 集合完全一致**（数量相同而 itemId 被换过也拦）；候选按**最新一次运行的运行交付行**绑定——旧运行的登记重试即使拿到更高的资产版本号也进不了候选；摘要与必需资产仍可读（落库摘要 ↔ 资产 metadata ↔ 磁盘文件哈希三层核对）。拒绝理由定位到 itemId 与 outputKey。旧审批不接受新产物（既有 `candidateBindingRejectionReason`）；工作流任务仍必须人工验收（`requiresHumanArtifactReview` 不变）；普通任务行为不变。
- **签收后的单上游交接（D3-5）**：签收的路径不变（`transitionTask → done` 与 `reviewTask approve` 两个调用点都已在 D2 之前接了 `shareAcceptedTaskArtifactsWithDownstream`），D3 没有改它，只验证了工作流资产（`run_id` 为空）能被现有的 WorkerScope 匹配规则共享到同工单同基线、显式引用产物系列的下游任务；共享失败记下可操作的原因（`worker_collab.artifact_share_blocked` 审计）并阻塞消费方，不撤回已经成立的上游验收。缺工单链接 / WorkerScope 时现有的创建与授权流程照旧（工单提案 → 确认基线 → `linkTask` → `createWorkerScope`），共享路径不绕过权限。
- **运行交付表是候选的事实来源**：验收、下游依赖、原始状态写入、登记发布四条路径共用的闸门都按它解析候选；迁移 42 之前的旧运行没有交付行，沿用 D1-01 的旧判据（本任务名下按输出键登记、类型相符的产物）——旧库上的历史任务行为不变（见 §7 解读 3）。

**还不能做什么**：

- **MW19 真实 Runtime 交接没有执行**（没有真实调用的授权与预算）：A → B 的交接在假驱动上实测，真实环境、指纹、费用与停止结果按规格 §11 标「未执行」。
- 失败条目按条目重发仍要先对账（06A 的对账钩子）；失败原因仍不落库（06A）；重启后活动运行不自动恢复（06A）。
- 多条目 Kit、审批步骤（review 停靠）的真实推进仍没有内置 Kit 可测：`mustPass` 布尔端口、按条目覆盖只有在手工构造的运行行上测过（条目集合不一致、同名输出多条目两条），真实多条目协调器运行未测。
- 多产物「以清单为主交付」只做到资产逐项登记 + 目标产物指向第一个必需输出；任务详情的清单展示、逐项验收界面归 D4。
- 循环外的签收动作（用户在界面上批准）不会自动唤醒一轮循环：下游任务在下一轮循环（恢复执行 / 新派工）才启动——与普通任务行为一致，没有改（见 §5 第 4 条的结论）。
- 对账器、意图与检查点落库、重启恢复（06A）；管家工具注册与界面（D4）；任务绑定与多上游汇合（D5）；09 模板提取，均未动。

## 3. 变更文件

| 文件 | 责任 |
|---|---|
| `src/utility/db/schema.ts` | 迁移 42：`workflow_item_outputs`（运行交付表）、两个索引、备份清单加 `workflow-item-outputs-v42` |
| `src/utility/db/workflow-runs.ts` | `persistWorkflowItemOutputs`（幂等写穿 + 同键不同摘要冲突）、`listWorkflowItemOutputs(OfItem)`、`linkWorkflowItemOutputAsset`（只回填空行，重放不覆盖） |
| `src/utility/workflow/run.ts` | `projectItemSettlement`：结算条目把输出与状态在同一事务里写穿（`settledOutputs` 只取 Kit outputs 声明的输出）；其余投影路径不变 |
| `src/utility/executor/workflow-deliverables.ts`（新） | 从落库输出登记真实交付：规范化落盘、输出检查、唯一事务里的资产 + 回填 + 目标产物、幂等重放、冲突、孤儿清理；只有最新运行的登记更新目标产物 |
| `src/utility/executor/workflow-kit-service.ts` | `outputKindFor` 改为导出（交付登记与闸门共用同一份端口 → 种类映射） |
| `src/utility/bot/workflow-run-sync.ts` | succeeded 分支先登记交付；delivered → review + 待验收卡 + `task_review_ready`；pending → 进度卡（原因 + 重试说明）；回写键带交付阶段 |
| `src/utility/bot/workflow.ts` | 待验收指引卡与「未指引」判定都跳过工作流任务（卡由回写发；同时消除循环空转） |
| `src/utility/db/task-lifecycle.ts` | `resolveWorkflowDeliveries`（按最新运行的交付行绑定候选，旧运行回退 D1-01 判据）；`workflowDeliveryRejectionReason` 带条目与输出键定位；`workflowRunCoverage` 增加 itemId 集合一致性 |
| 测试 | 新增 `db-migration-v42`（3 条）、`v15-05d-d3-item-outputs`（3 条）、`v15-05d-d3-deliverables`（8 条，复核后 10 条）、`v15-05d-d3-acceptance`（11 条，复核后 12 条）、`v15-05d-d3-downstream`（5 条）；`SCHEMA_VERSION` 钉到 42 的 16 份既有用例 + 迁移名清单（`contract-v12-v14`、`manager-task-contract`、各 `db-migration-v*`、`runtime-executor-integration` 的全量版本清单、`ade-db-maintenance`）；D2 用例随 D3 语义同步（见 §7 解读 4）；`db-migration-v41` 的「迁移中断」中间断言改为断言 v41 记录缺失（库已到 v42，最后一条不再是 v40） |
| 文档 | 本文；规格 §10 的 D3 状态行。路线图与 05 迭代文档的进度登记未动（不在本任务书范围内，见最终报告） |

## 4. 一条可复现的项目示例

D1/D2 证据的同一张任务（`research-report@1.0.0`，字面量输入「材料 A 第 1 页：样本组共 20 人。」），开关 `ADE_WORKFLOW_KIT_START=1`、Runtime 已验证、费用授权 free。实测用例：`v15-05d-d3-downstream`「端到端：Task → Run → Item → 交付文件 → Asset → 候选 → 人工签收 → 下游读到精确版本」。

| 环节 | 实测结果（每步断言副作用计数） |
|---|---|
| Task → Run | `todo → running`；一个运行挂在这张任务上，启动记录 `registered` |
| Item | 一个条目，两个 agent 步骤（extract + compose），**Agent 调用恰好 2 次** |
| 输出落库 | `workflow_item_outputs` 一行：`output_key=report`、`port_schema=string`、`sha256=digestOf(report)`、规范化值、字节数；条目状态 `completed`（同一事务） |
| 交付登记（回写触发） | 文件 `runs/<运行目录名>/outputs/<itemId>--report.txt` 存在且内容 = `report + '\n'`；`assets` 一行（v1、kind=text、run_id 为空、pending_verification、metadata 带 outputKey/workflowRunId/outputDigest）；交付行回填 `asset_id/asset_version=1`；`targetArtifactId` 指向它 |
| 候选 | 回写 `{transitions: 1, cards: 1}`：任务进 `review`，一张 needs_you 待验收卡 |
| 人工签收 | `reviewTask approve (user)` → `done`；资产 `verified` |
| 下游交接 | B（显式引用产物系列、同工单同基线）拿到共享行：`artifactId / versionNo=1 / sha256` 精确；`loadArtifactInputs` 读回的 id、版本、内容、哈希与文件一致 |

复现：`pnpm test src/utility/__tests__/v15-05d-d3-downstream.test.ts`。

## 5. 本轮带出来的问题（均为实测，除非注明）

1. **循环空转（D3 自己引入，已修）**：待验收指引卡跳过工作流任务之后，`runWorkflowLoop` 的「还有没指引过的待验收任务就继续转」判定仍把它算进去——循环在 `continue` 上热循环不停（第一次跑 D2 用例整文件挂起 300 秒超时）。修法：「未指引」的判定同样跳过工作流任务。这条用例没有单独立项，由 D2 的循环用例（停靠后循环正常结束）覆盖。
2. **旧运行的登记重试会把目标产物摆回旧资产（登记顺序交叉时的设计问题，已修）**：MW09 的幂等重试与「候选被替换」交叉时——最新运行的候选先登记（v1），旧运行的中断登记后到（v2）——旧运行的登记会把 `targetArtifactId` 覆盖回旧资产，验收卡与下游绑定的候选随之指错。修法：只有最新一次运行的登记更新目标产物；旧运行的登记只补齐资产行与回填（那是当年中断的工作），候选与目标产物留给最新运行。变异检查 M6 钉住（见 §6）。
3. **D2 夹具的假驱动回话过不了 D1 登记的输出检查**（读代码 + 实测）：`research-report` 的 report 在交付时执行 `quotes.in_inputs`，而 D2 假驱动的回话没有保留任何引用片段——所有走真实协调器链路的用例都会停在「登记没齐」。把回话改为带「样本组共 20 人」这处引用（材料里原样可找到）。这是夹具内容随 D3 语义的必要同步，不是放宽检查。
4. **D2 §8 的结论（循环正忙时停靠的唤醒不需要补回）**：成功在 D3 里仍然不解锁下游——解锁下游的是人工签收，签收是人的动作，之后由下一轮循环（恢复执行 / 新派工）接手，与普通任务签收后的行为一致。停靠本身的状态回写与卡片不依赖循环：循环被普通任务占住时，成功停靠的登记、转待验收、待验收卡立即发生（D2 的忙循环用例随 D3 更新后实测）。实测用例：`v15-05d-d3-downstream`「D2 §8 的结论 · 循环正忙时停靠不需要补唤醒」——A 停靠即时回写；A 在待验收时下游 C 不被 `pickReadyTask` 捡起；签收后 C 可被下一轮捡起。如果后续要让「批准签收」直接唤醒一轮循环，那是签收入口的产品行为，归 D4。
5. **`retryItem` 在投影行缺失时直接拒绝**（实测确认的既有行为，没有改）：条目行被丢掉的极端现场里，重试在「先写投影」一步就被同一个事实拦下，不会派发调用。D3-1 的回滚用例据此断言「重试 0 次新调用」。
6. **待确认**：`mustPass` 布尔端口只有同时也是 Kit outputs 的那份才有落库值可核对（要求为 `true`）；其余端口的通过性由结算缺口（跳过的步骤喂必需输出 → `needs_review`）与人工验收覆盖。规格 §5 第 1 条的 mustPass 检查在这个意义上是部分实现，等有多端口布尔输出的真实 Kit 再补全。

## 6. 验证

环境：macOS（darwin 24.6.0 x64），Node v24.22.3，pnpm 10，PATH 带 ffmpeg / ffprobe。所有命令在冻结的最终树上跑完（变异检查在中间态逐个跑、按字节恢复并核对 sha256，恢复核对全部一致）。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node 与 web），0 错误 |
| `pnpm test src/utility/__tests__/db-migration-v42.test.ts` | 3 条全过（v41→v42 升级备份 / 表列索引唯一约束 / 外键生效 / 幂等 / 中断重跑 / 空库） |
| `pnpm test src/utility/__tests__/v15-05d-d3-item-outputs.test.ts src/utility/__tests__/v15-05d-d3-deliverables.test.ts src/utility/__tests__/v15-05d-d3-acceptance.test.ts src/utility/__tests__/v15-05d-d3-downstream.test.ts` | 4 个文件 27 条全过 |
| `pnpm test v15-05d` | 9 个文件，211 条全过（D1 + D2 + D3 全部） |
| `pnpm test v15-05d v15-05a v15-05b v15-05c v15-04 v15-02`（规格 §11 第一组） | 24 个文件，400 条全过，90.3 秒 |
| `pnpm test execution-contract manager-task-contract cost-reservation fix-01 bot-tools ade-tool-labels db-migration`（规格 §11 第二组） | 18 个文件，143 条全过，32.7 秒 |
| `pnpm test bot- workflow- task-lifecycle needs-you dependency contract-v12-v14` | 32 个文件，407 条全过，51.4 秒 |
| `pnpm run build` | 通过（主进程、preload、renderer） |
| `git diff --check` | 干净 |
| 变异检查 | 6 个变异全部有用例失败：归属绑定（闸门侧资产归属核对）、最新修订（候选按最旧运行解析）、摘要核对（登记侧重放不比对落库摘要）、冻结 itemId 集合（恒等于一致）、run.taskId 绑定（登记侧归属核对）、目标产物只更新最新运行。脚本与备份还原在 `/tmp/d3-mutations.sh`，两份源文件的 sha256 恢复前后一致 |

**关于既有失败的基线**：本轮没有跑全量 `pnpm test`（任务书要求只跑相关文件）。已知的两条 macOS 既有失败（`r4-aa08-executor-wiring.test.ts:243`、`rel-05-native-resources.test.ts:444`，临时目录符号链接）与本改动无关、未触碰。**复核时在合并、修正后的最终树上补跑了全量，见 §11.3。**

## 7. 测试矩阵（规格 §11 中与 D3 有关的条目）

| ID | D3 覆盖 | 状态与说明 |
|---|---|---|
| MW09 | 资产提交时中断（createAsset 注入失败）→ 事务回滚、无资产 / 无回填 / 无目标产物、无悬空成功；重试登记成功且 **Agent 调用 0 次**（该层无驱动）；重放只登记一份资产；落库写入与状态投影同一事务（条目行丢失 → 整体回滚、重试 0 次新调用） | **通过**。「无重复扣费或 Manager 事件」由 D2-03 的既有用例随 D3 更新后继续覆盖（同一状态不重复发卡与事件） |
| MW10 | 最新失败旧版成功（两条入口都拒）；同一毫秒登记（先成功后失败拒、先失败后成功签，按登记顺序）；候选被替换（新候选登记后旧审批被拒、新候选可签） | **通过** |
| MW11 | 缺一项必需输出（定位条目 + 输出键）；条目数相同 itemId 不同（集合不一致）；文件被修改（哈希核对）；content / research 正例可签收；无落库输出的旧运行回退旧判据 | **通过** |
| MW12 | 交接失败（来源 scope 基线漂移）→ 可操作原因 + `artifact_share_blocked` 审计 + 消费方阻塞 + 上游验收不撤销；跨工单消费方不共享不放行；跨项目读取（输入预检 + 共享入口）拒绝 | **通过**。跨基线的读取走同一条基线核对（基线漂移用例实测的是这条核对本身）；两进程竞争由 05A/05C 既有用例覆盖 |
| MW19 | 真实 Runtime 交接 | **未执行**：没有真实调用的授权；本机验证过的会话 Runtime 上未做真实运行 |
| 端到端 | Task → Run → Item → 交付文件 → Asset → 候选 → 人工签收 → 下游读精确版本；每步断言副作用计数 | **通过**（见 §4） |
| 反向检查 | 六处变异全部有用例失败（见 §6） | **通过** |

## 8. 未验证范围

- **真实 Agent 调用 0 次**：所有链路都是假驱动。真实 Runtime 上的第一次真实运行（含 MW19 的真实交接）要在用户给出测试预算时做。
- **桌面界面没有实际操作**：待验收卡、任务详情里的候选与版本展示归 D4；渲染层本轮没有改。
- **真实的进程重启**：交付登记只依赖落库数据（不依赖协调器内存），「重启后只存在于库里的运行同样能登记完」是读代码 + 单元层的结论（`workflow-run-sync` 不需要 `isWorkflowRunLocal` 即可登记），没有真的杀进程再启动验证。
- **多条目真实运行**：条目集合、同名输出多条目的用例在手工构造的运行行上验证；真实协调器跑多条目 Kit（含审批停靠）等有可用 Kit 再测。
- **两连接 / 两进程的交付登记竞争**：唯一约束与回填条件更新在迁移用例里实测，两个进程同时登记同一候选未测。
- **`pnpm test` 全量**：工人按任务书只跑了定向集合；复核时补跑了全量（§11.3）。

## 9. 交给后续阶段的要点

- **D4**：任务详情展示候选清单（运行交付表已可查：run / revision / item / outputKey / 候选版本 / assetId）；待验收卡的动作（查看 / 验收）已在卡上；「批准签收后直接唤醒一轮循环」如果想做，入口在签收动作而不是停靠唤醒；四个管家工具受控注册。
- **06A**：对账钩子（或驱动明确报错时写回执）；失败原因落库（`workflow_items` 没有原因列）；活动运行的重启恢复；待处理事件表。
- **D5**：多上游汇合时复用 `resolveWorkflowDeliveries` 的候选判定与运行交付表；`task` 绑定解析出的输入按同一张表核对；跨基线 / 跨工单的判定已经集中在 `shareAcceptedTaskArtifactsWithDownstream` 与 `shareWorkerArtifact`，不要在依赖门另写一份。
- **M1/M2**：`workflow_item_outputs` 记了候选版本与摘要，模板试跑证据可直接引用。
- **用户**：MW19 的真实交接需要授权与预算；桌面演示（真实应用里点一遍 A → 验收 → B）在 D4 接上界面后最合适，当前可以在终端里复现 §4 的链路。

## 10. 解读与待确认

1. **D3-1 的落库入口选了「中性命名写入函数」**（`persistWorkflowItemOutputs` 放在 `src/utility/db/workflow-runs.ts`，由 `run.ts` 的结算分支在同一事务调用），没有选「宿主注入停靠接收器」。理由：`CoordinatorOptions.store` 本来必填、投影写穿已是既有模式；少一个注入点，幂等裁决（唯一约束 + 冲突）放在数据库层，两个实例结论一致。谁来定：如果 06A 的恢复轮想改成宿主侧接收器，迁移成本低（调用点只有一处）。
2. **输出值整份存 `value_json`**（规范化 JSON），不是只存摘要。理由：交付登记、输出检查、闸门核对都要读值，落库是「重放不重跑付费节点」的前提；文本输出上限沿用输出检查的 64 KiB。若后续要省空间可以只存摘要 + 内容外置文件，属存储策略调整。
3. **迁移 42 之前的旧运行沿用 D1-01 的旧判据**（任务名下按输出键登记的产物），没有一刀切要求运行交付行。理由：升级库上的历史 succeeded 运行没有交付行，一刀切会让它们永远签不了；旧判据是 D1-01 审核修正时确定的行为。风险：改库直插一份带 outputKey 的资产 + 一条无交付行的成功运行仍能签收——这只在绕过产品路径改库时成立，与 D1-01 当时的取舍一致。谁来定：如果要收紧（要求历史运行重跑一次以生成交付行），改 `resolveWorkflowDeliveries` 的回退分支即可。
4. **D2 用例的同步改动清单**（断言随 D3 语义走，不是放宽）：
   - `stepReply` 夹具回话带上引用片段（问题 3）；
   - 「状态回写 · 成功」整条重写：补落库输出 + 带 deps 同步 → 进 `review` + 待验收卡 + 重放不重复（原断言「保持 running + 进度卡」是 D3 明确要替换的行为）；
   - 「重试后接着跑」「Bot 运行时端到端」「运行在循环还忙着的时候停靠」「手动启动入口」「循环开始时补查」的成功侧断言从「进度卡 + 保持 running」改为「待验收卡 + review」（同一个原因）；
   - D2-03 成功去重用例的卡片种类从 progress 改为 needs_you（待验收卡）；
   - `db-migration-v41` 的「迁移中断」中间断言改为断言 v41 记录缺失（库已升到 v42，最后一条不再是 v40）；`runtime-executor-integration` 的全量版本清单补 42。其余 D2 用例（含复审修正的 24 条）原样通过。
5. **规格 §10 的 D3 状态行更新为「已开发，未合并」**——与 D1/D2 交付时的做法一致；路线图与 05 迭代文档的 D3 登记由复核补上（§11）。
6. **`mustPass` 部分实现**（见 §5 第 6 条）。
7. **候选与目标产物的关系**：单产物沿用 `targetArtifactId`（规格 §5 第 4 条）；多产物时目标产物指向声明顺序里第一个必需输出的候选，完整清单在运行交付表——「以清单为主交付」的任务级清单对象没有建（D4/D5 的界面与汇合需要时再建，避免现在造一个没有消费方的表）。

## 11. 复核修正（2026-12-20）

工人交付后由集成方复核：读核心代码（输出落库、交付登记、闸门扩展、状态回写、循环）、用临时用例探边界、重跑工人的变异检查，然后在 D3 分支上追加修正。

**基线合并 `8250557`**：把 D2 修正分支后来的四笔（补强的用例 `39e2ca6`、文档 `862d505`、第二轮复审的 D2-05 `5a4faea`、文档 `db40630`）合进来，D3 现在基于 `db40630`。只有规格提交顺序表里相邻的两行冲突，两边都保留；D2 用例文件自动合并，合并后 72 条全过。

### 11.1 四处修正（`6386c85`）

| 问题 | 怎么发现的 | 修法 | 回归 |
|---|---|---|---|
| 输出目录名直接用运行编号，编号里有冒号 | **读代码**：`workflowOutputsDir` 拼出 `runs/proj_…:research-report:…/outputs`。仓库里多处有 win32 分支，而冒号在 Windows 上不能做文件名——在那边目录建不出来，登记会一直停在「没登记齐」。**没有在 Windows 上实测** | 目录名改为清洗后的运行编号（前 64 位）加编号的短摘要，不同的运行仍是不同的目录 | 「输出目录名是文件名安全的…」；两个变异（直接用编号、去掉摘要）都有用例失败 |
| 交付文件名清洗后撞名 | **探针实测**：把任务契约改成两个必需输出 `re/port` 与 `re_port`（直接改库——契约校验本来就不允许输出键带路径分隔符），登记成功，两份资产指向同一个文件，第一份的哈希与磁盘不一致 | 写任何文件之前先核对全部文件名，有重名就一份都不写，原因点名两个输出名 | 「输出名清洗后撞名…」；变异有用例失败 |
| 闸门不看条目覆盖 | **探针实测**：两个冻结条目只有一个结算出必需输出时，登记一侧会拒绝（正常链路走不到），但闸门只看「这份输出有没有候选」，库里被改出这种状态时会放行。上一轮 D2-05 的教训：最后一道检查不靠「上游一定拦住」 | 每个冻结条目都要有每个必需输出的已登记候选，缺的点名条目与输出键；两条验收入口都拦 | 「条目覆盖：两个冻结条目只有一个…」；变异有用例失败 |
| v41「迁移中断后重跑」的断言被放宽 | **读用例改动**：重开库之后只断言最后一行是 v42——库升到 v42 之后恒成立，不再证明中断的那条 v41 记录被补回来 | 断言 v41 记录回到且只有一条、v42 仍在、记录数等于 `SCHEMA_VERSION` | `db-migration-v41` 3 条 |

### 11.2 复核时确认过的几件事

- **登记重试只在「没登记齐」的阶段发生**（读代码）：回写只扫进行中 / 需要你处理 / 失败的任务，任务进了待验收就不再扫它。所以交付文件不会被反复重写，被改过的文件也不会被悄悄还原——§7 里 MW11「文件被修改」的检测成立（那条用例实测的是闸门本身）。
- **「同一候选内容不一致」的冲突路径走不到**（读代码）：输出只在条目结算时落库，`retryItem` 只接受失败条目，缺必需产物的条目不会被原地重跑。
- **完成的条目一定有每个必需输出的落库行**（读代码）：D1 的契约校验要求任务的必需输出与 Kit 的 `acceptance.required` 一一对应，结算时有缺口就是 `needs_review`、不会是 `completed`。
- **变异检查**：工人的 6 个重跑一遍，全部有用例失败，两份源文件按字节恢复；复核修正的 4 个也全部有用例失败。
- **计费**：D3 的新用例都在免费计费下跑。D3 的改动不碰费用——登记不调 Agent、不动账本；按量付费下的启动、重跑与未知调用核对仍由 D2 的用例覆盖。

### 11.3 验证

环境同 §6。最终树：`8250557`（合并）+ `6386c85`（复核修正），文档在其后。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过，0 个错误 |
| `pnpm test src/utility/__tests__/v15-05d-d2-workflow-start.test.ts src/utility/__tests__/db-migration-v41.test.ts` | 2 个文件，75 条全过（72 + 3） |
| `pnpm test db-migration-v42 v15-05d-d3`（D3 的五个文件） | 5 个文件，33 条全过（3 + 3 + 10 + 12 + 5） |
| `pnpm test v15-05d v15-05a v15-05b v15-05c v15-04 v15-02`（规格 §11） | 27 个文件，407 条全过，94.9 秒 |
| `pnpm test execution-contract manager-task-contract cost-reservation fix-01 bot-tools ade-tool-labels db-migration`（规格 §11） | 25 个文件，143 条全过，43.7 秒 |
| `pnpm test src/renderer/src` | 30 个文件，337 条全过，15.8 秒 |
| `pnpm test bot- workflow- task-lifecycle db- task-selection needs-you task-card rel-10` | 47 个文件，473 条全过，101.3 秒 |
| `pnpm run build` | 通过 |
| `pnpm test`（冻结后全量） | **222 个文件（218 通过、2 失败、2 跳过），2224 条里 2 失败 / 2219 通过 / 3 跳过，431 秒**。两个失败是已知的 macOS 既有失败（`r4-aa08-executor-wiring.test.ts:243`、`rel-05-native-resources.test.ts:444`，临时目录符号链接）；比 D2 修正分支 `db40630` 的 2191 条正好多 33 条 D3 用例，没有新失败。回归期间工作树没有动过（启动前后 `git status` 与 diff 的哈希一致） |
