# Night Shift MVP — 项目级定时经营

基线：12c1d25（既有工作流启动容量）；远端 dev 在开发时为 c2cc0c2，c2c530d 是独立文章审核分支。本切片不合并其他分支、不修改正式项目。

## 能力与明确边界

- 默认手动经营、定时关闭；未启用过的定时草稿不改变当前普通调度。持续模式未实现。
- 项目设置可保存 IANA 时区、跨午夜窗口、晨报时点、现有目标、签收任务数、固定任务范围、周期尝试上限、并发上限与最大派发窗口。默认 Asia/Shanghai 22:30—次日 06:30，07:00 晨报；每张任务最多一次自动尝试。
- **只自动派发现有已批准 Workflow 任务**（普通、内容、研究，非发布、非演示）。不是让 Manager 自动创作计划/新任务，未接文章级产量指标。签收任务不等于文章篇数或已发布数。目标关联原本 active objective，冻结候选的执行提案、授权、计划、依赖及引用；不创建第二套任务、目标、执行器。
- 用户显式启用后，定时模式接管项目普通自动循环并暂停 Manager 自动事件消费（事件保留，不丢弃）。未启用过的禁用草稿无影响；曾启用后停用保留接管以防普通循环补跑；手动模式明确恢复普通调度。其他项目保持原行为。
- 既有 10 分钟 scheduler / OKR timer 附加 Night Shift tick，不新增全局定时器；已有 Workflow 结算回调也可唤醒补位；每 tick 最多两次有界尝试，受项目/设备原生 cap 限制。桌面应用离线时无法执行，启动后只补当前未截止窗口；错过的窗口不补跑。原有 IANA DST 规则：缺失时间顺延，重复时间只一次。
- 使用原生 BotRuntime → startWorkflowOnHost → canonical startWorkflowTask → 正常授权、确认、成本门禁及 claim fence。不注册第二个 Task，不替换模型/调用授权。启动前的计划、截止、版本、租约、任务权限重新检查。真实执行能否启动仍取决于 Runtime、Kit、成本和现有项目授权。
- 可测硬限制：周期认领/尝试次数、固定任务数、现有工作流并发、准入截止。maxAdmissionMinutes 是**停止新派工**时限，不是强杀或运行墙钟硬时限。费用仍遵守原有成本授权；Night Shift 未单独测量模型实际计费，不提供硬 USD 预算，不填造 0。未核实启动禁止自动重派。

## 持久化 / 受控执行

migration v67（与另两条独立 v67 分支合并时必须重新编号、更新备份表与测试）。

- night_shift_plans：project 主键，revision（乐观并发），明确授权 opt-in 与接管状态、固定 digest；UI 不能伪造接管字段。
- night_shift_cycles：project+当地起始日期唯一，epoch 固定计划版本，UTC start/cutoff/reportAt，phase closed/stopped 冻结，不因重新保存而重开同一窗口。
- night_shift_admissions：project+cycle+task 唯一，独立 lease ID、期限、task digest、run ID。reserved 先持久化，然后调用唯一宿主启动；失联/逾期 = unknown，不回收再派；明确拒绝 = rejected，仍消耗一次尝试。真实 registered 只在原生 workflow_task_starts run receipt 复核后记录。已尝试的任务即便跨周期也不自动重派。
- 计算差额时将 pending/unknown 保守计入目标缺口；未知、健康失效、授权/目标缺失、截止或上限停止新派发，已发生运行由既有安全收尾/对账机制处理。未结束的旧运行不会被自动重启。人工对账/重试和主动设置新的固定计划后续可增强。
- 只读项目状态从同项目账本取事实；真实签收需任务 done + 原生最新 review approved + 同一登记运行 + canonical workflow acceptance gate，无演示、无待审核候选计入。发布单独统计项目原生 publish_records（周期起点至晨报时点），不替代签收。晨报在计划时点过后首个可用 tick 原子冻结只读快照并记录 night_shift.report_ready 本地审计/通知契约，generatedAt 是实际时间，不能假称准时发送、不能倒推离线期间历史状态。AIE/Feishu 通知未接，不发送任何真实消息。

## 验收

1. 假时钟+SQLite：跨午夜/DST、启用前/窗口外、无合法目标或候选、跨项目隔离、演示任务、版本陈旧、实际并发容量、pending 差额、未知启动、截止领取复核、用户停止、持久化重启、不可重复晨报；不产生真实业务、模型费用或发布。
2. 原生 BotRuntime 集成：通过真实 Workflow host 和 SQLite claim/run/output receipt，测试模型明确是 fake driver，其合成产物只作候选（0真实签收/0发布），未选中的任务保持 todo。
3. Electron 真实界面+IPC：独立 profile 空项目保存默认关闭的定时草稿、模拟预览、保存/重读；独立合成 QA profile 从 native ledger 读取晨报；不启用真实经营。
4. 正式经营仍需用户明确选择真实项目的已审批任务，先现有 Manager+Runtime+成本+权限健康验收。现有通用手动/用户直接 Agent 行为不是 Night Shift 预算范围；本计划只约束自动定时派发。实际业务长期运行、真正文章量验收、周期计划自动生成、运行级成本计量、外部通知交付、跨 devices 调度、连续经营未宣称支持。

源文件：shared/night-shift.ts、utility/scheduler/night-shift.ts、既有 utility/index.ts scheduler timer、bot/runtime.ts、项目设置 NightShiftSection、preload/main IPC。无真实外部副作用。
