# P0-3 可信经营调度：从 Noodle mise 借鉴，到 Oh Agent Work 最小增量

## 对照来源和结论
已浅克隆官方公开 `https://github.com/poteto/noodle`，完整提交 82d2921c52370f23f29086de81ccfb600939c037，MIT，代码只读，未运行其脚本。官方文档：https://poteto.github.io/noodle/concepts/scheduling 、https://poteto.github.io/noodle/concepts/modes 、https://poteto.github.io/noodle/concepts/skills 。

Noodle mise 的有效点不是多一层 Agent，而是宿主先把事实装成结构化经营快照；调度员只提议，宿主决定是否接纳、启动与结算。
- `mise/types.go` 的 Brief 记录待办、任务/状态/运行时维度的 active 汇总、事件票据、最大并发/占用/剩余资源、历史时长及完成时间、近期事件、默认路由/可用 runtime、可调度技能条件、告警；`mise/builder.go` 忽略生成时间比较内容，发生变化才原子写入。可借鉴变更检测、简洁资源容量、近期真实结果，不能把生成时间当状态版本。
- `loop/loop_cycle_pipeline.go` + `loop/orders.go:286+` 将 scheduler 的下一版提案解析、验证、promote，失败保留坏提案以复盘；持久化成功才移除提案，重启重放按订单 ID，继承已完成前缀与当前匹配阶段。OAW 已使用 SQLite 和 Action/Plan/WorkOrder，不移植 JSON 文件队列。
- `internal/mode/gate.go` 的 auto/supervised/manual 阶段门禁分别决定 schedule、dispatch、auto_merge；`internal/mode/mode.go` 持久 requested/effective mode、单调 epoch、发起者及原因，执行前和提交结果时检查 epoch。应借鉴阶段独立与模式修订围栏，不复制其 code merge 权限到经营发布；非法模式必须 fail closed。
- 不照搬 `loop/loop_cycle_pipeline.go:cancelSupersededCook` 中 ForceKill 失败仍登记 cancelled 并删除 active cook 的行为；OAW 已有 stop unknown/在途未结算封锁，必须保留，不允许用逻辑状态释放实际资源。

## OAW 已有能力（基准 ddb8cd9，source分支已含7c6de0e）
| 阶段 | 已有宿主/Manager | 缺口与本次选择 |
|---|---|---|
| 经营状态 | `src/utility/bot/management-context.ts:buildManagementContext` 每回合只读九层 business/objective/delivery/resource/team/finance/growth/learning/constraint；最近任务 stateVersion、WorkOrder baseline/revision、产物、技能/Kit/runtime profiles、团队在办、预算/实际/预占、真实发布回执、只批准学习；索引有限额并说明截断。`manager-runtime.ts` 取读工具的结构化 context/render text | 不是空白；缺直接可运行 capacity/unknown事实；近期失败/工作简报自述要明确可信来源，别把自述当产物。无需再做平行 mise.json。 |
| 调度提案 | `shared/manager-contracts.ts` ManagerActionEnvelope：宿主填 projectId，模型给 actionId/expectedVersion/dependencies，`manager-actions.ts` strict Zod，`manager-executor.ts` 做权限/version检查并返回 applied/approval_required/rejected/conflict；回执入账可重放 | 模型不得写任务/资源状态；现有 action receipt 最接近 orders-next promote。补 snapshot digest/version 作为只读观察，不取代目标版本、预算或权限。 |
| 工单/计划 | `manager-runtime.ts` 指令 + `manager-executor.ts:2897` propose_work_order 只生成 pending_confirmation；`WORK_ORDERS_CONFIRM` 由 CEO 确认基线，`link_work_order_task` 校验 stateVersion 和基线，原有 Goal→Task DAG、Kit/普通执行契约 | 当前自由模型 JSON 提案真机出现 non-JSON，不能靠反复提示；常规固定内容工单应提供结构化 host template/CLI/UI；Manager继续负责选择和提出，不必创建另一个 scheduler。 |
| 执行派发 | `task-execution-authorizations.ts` proposalDigest/授权记录，任务claim、依赖/产物共享、WorkOrder WorkerScope、runtime/cost/guardrails；`workflow-start.ts` 持久启动及事务claim；ddb8cd9加入workflow-specific cap | 普通/native session 与workflow尚非同一 GPU semaphore；同一DB workflow保守占位，不能声明全设备/所有执行模式。补单一全路径容量lease（含远端共享设备）、公平队列与恢复；跨DB不能靠SQLite单实例锁。 |
| 阶段/交付 | Kit三步source→draft→独立检查→真实Asset/候选；独立 verification、签收与发布适配器受控；source QA50真实合成host测试45候选/5拒绝，无人工确认/发布；`MANAGER_ACTION_TIER` auto/pre_authorized/ceo_confirm/host_gate；`manager-policy.ts` 发布/花费/预算/目标受保护独立审批 | 不把auto当无保护；需要明确运行模式与 policy revision 的关系、审稿/来源技术验收/商业编辑/外部效果分别设 gate。 |
| 结果与学习 | manager事件/回执、实际成本与预占、状态回写、组织学习批准现已存在 | 需要可持久收敛的每日候选 ledger、真实 source provenance、验证反例、host attempt duration/cost等；学习只消费已验证真实 facts，合成fixture不得进入组织经验经营统计。 |

## 本次最小代码增量（不增加新的 Manager）
针对 `management-context.ts:ResourceLayer` 增加可选但宿主实际填充的 `workflowStartCapacity`，复用 `workflowCapacity` 单一事实判定：项目占位/限制，同一Utility数据库总占位/限制，可新启动 slots（非负），项目占位原因计数（running/paused/needs_review/claiming/unknown/registry_inconsistent）。其他项目只计总数，不含ID、标题、任务文本或来源内容，跨项目查询只取 workflow run ID/项目ID/taskId/items数组计数/条目状态计数；不反序列化其他项目 kit/inputs。明确 `ordinaryNativeIncluded:false`、paused和unknown不释放，容量不是授权。Manager prompt真实渲染，并提示为0时排队而非更改并发或换执行路径绕过。缺失或者损坏 registry（items_json 不是合法非空数组、条目数量不齐、无效状态）不应被 `partial` 错当终态；保守占位直到人工核实。此摘要是读时快照，既不创建授权也不保证稍后资源可用；claim时重新计算，旧快照不能通行。

测试：持久 SQLite reopen 保留 running/paused/claiming/persisted stop unknown；确定结算才释放。实际 `buildManagementContext` 不写DB，返回项目原因和跨项目总量，无其他项目ID/标题；历史超额3/2可启动0而非负值；损坏items registry即使item标done仍保守占位；旧快照2 slots在新claim后不可沿用，新host事务重核（ddb8cd9已有beforeClaim竞争回归）。需要后续正式 UI/claim retry/resume全路径确认、全局资源协调与持续模型样本，不宣称完整全设备限流。

## 模式/阶段门禁下一独立增量（SPEC，**本次未实现**）
模式只是阶段授权策略，不是另一个 Manager、模型或执行器。项目配置由 CEO 维护现有 `manager_settings:<projectId>`，可增加一个主 `operatingMode`（缺省 supervised，历史保存的细粒度权限不被放宽；若缺失/损坏/未知 fail closed manual）和 host-only `modeEpoch` 或明确复用现有 `revision`（每次模式/实质策略变化递増）。任何转换保存 actor/time/from/to/reason/expectedRevision；门禁使用较严格的历史授权、当前模式、现有 policy 开关和 scope 交集。模型不能自行写 operatingMode，不能只改UI文案。

| 阶段 | Manual 手动 | Supervised 受监督（万里邻首期推荐） | Autonomous 自动（仅明确批准的低风险范围） |
|---|---|---|---|
| schedule/提案 | 只在用户发起，允许只读整理 | 可以按已批准OKR/每日manifest、限额自主提出 | 同左，不超已确认目标/预算，不自动批准自己提出的工单 |
| confirm/dispatch | 用户逐工单或按明确清单授权后手动启动 | 已批准工单/任务、来源、runtime、预算/容量在门禁内可自主派发 | 同左，可在预批准的稳定模板内重复派发，不自动扩大范围 |
| technical acceptance | 用户验收 | 确定性来源采集/hash/证据的技术验收只有显式预批准 scope 才自动；独立模型审稿不能自动取代编辑 | 预批准低风险内部核验可自动通过严格可重现 evidence，未通过/unknown仍转人工 |
| editorial/final approval | 人工 | 人工（候选≠已发布） | 只对明确预批准的低风险内部结果按同契约自动交付；面向用户内容的编辑、付费、预算/目标与对外发布依既有独立人/host门禁 |
| external effect/publish/spend | 独立明确授权 | 独立明确授权 | 独立明确授权，模式本身**不是**平台凭据、发布或扣费授权。遵循原有风险/审批策略 |

### Fence contract
每次 proposal/host receipt 绑定 `snapshotId`/target version/plan baseline、scope、`modeEpoch`、policy revision、daily manifest ID、明确 budget/approval refs；现有授权摘要不应仅题目，保留作用范围。自动派发前、事务claim内、执行每个受控有副作用phase前，以及结果提交/自动签收/发布执行前核对最新 epoch：旧的批准不能借模式切换从手动/监督路径自动扩权；同名模式或模式调宽也不得复用旧自动执行许可，需新epoch生成/复核。已开始的安全内部任务可继续到定义好的安全落点或请求停止；旧结果可以保留为待人工候选，不能谎报未执行，更不能因模式改了清空 unknown/费用/租约或自动补发。人工基于当前快照明确重新批准后才能续跑；已经实际发生的效果照实保留回执、禁止重放。需要 host single-store/多进程专用容量租约与完整phase fence，所有入口同一判定函数（Manager、手动 IPC、loop、workflow retry/derive/resume、member work/native、scheduled trigger）。先加受监督模式的 typed policy defaults/phase checker 单元测试，再逐入口接线，最后UI和真实运营；不要为改三档而复制整个 Manager。明确谁触发、状态如何持久、未知/停止何时释放、审稿与发布为何分开。

### 生产验收（下一阶段）
1. Manual schedule timer/event不自主派发；用户手动显式触发可按当前权限正常运行。非法mode fail closed。
2. Supervised 在真实可出公网且明确审批的 source/Kit 任务正常指导派发，候选人工验收，不能调用未经批准的发布/扣费。Autonomous只在预批准的任务模式/预算/输出类型范围内；source授权撤销即时拦截，不能 auto-repair 复活。
3. 模式变更发生在 proposal等待、claim竞争、执行中、回执到达及编辑确认之前分别测试；旧 epoch 不放行自动效果，不吞已执行回执，不虚假释放 unknown/lease。合并对照既有 manager policy/Task authorization/WorkOrder/review/worker scoped resources；同项目50队列 cap仍守住，跨项目/全runtime共享设备用实际broker验证。
4. 真实可核验经营结果独立计算：候选数、人工签收、发布回执、拒绝/复盘；每个指标有样本/日期/证据hash，模型建议无权写结果事实；合成测试不计实际生产。配合P0-1验证Kit、P0-2学习反馈，结果必须经人批准的学习才能回流到调度context。
