# P0 Manager Configuration API — 项目管家代配设置

基线 2b311350af08a51f20ec0313fd2b7977c6341981（Night Shift 已验收）。独立 worktree，不合并、不推送。无新数据库迁移：沿用原生 manager_actions、approvals / ManagerDecisionCard 与 append-only audit_logs，不能新增第二套任务或审批系统。

## 用户体验

用户在项目的私有管家聊天中说「夜班每天 22:30 至次日 06:30，07:00 晨报，先只保存草稿」「把创意角色切到 Codex」「并发改为 1」。Manager 首先只调用 get_project_configuration 得到当前域合法字段和真实版本；然后调用 propose_configuration_patch，创建待 CEO 决策卡。卡片显示宿主计算的真实差异、影响、有效期，不要求用户自己找设置。点击原项目原始聊天卡确认后，现有设置页读取同一真实记录；拒绝、不确认、过期或冲突均不修改设置。

## 契约 / 三域白名单

- get_project_configuration: input={}，宿主绑定当前 projectId。返回三类域、当前有效值/合法范围、候选目标和明确同项目已批准 Workflow 任务、每个角色版本及设备 Runtime 能力摘要；绝不返回密钥、真实路径、endpoint ID、其他项目任务/错误日志、未批准私密聊天。
- propose_configuration_patch: ManagerAction targetRef=当前项目，expectedVersion=0（项目级动作）；payload={domain,baseVersion,changes}。baseVersion 为宿主返回的真实域快照 SHA-256（runtime_binding 对应选定角色）。严格 Zod discriminated union，未知域/字段、任意 actor/projectId/hash/approval ID 嵌入 payload 均拒绝。没有任意 RPC/SQL/命令执行口。
- night_shift: mode/enable/timezone/start/end/report/现有 objective/目标签收任务数/周期派发与并发/最大派发窗口/已批准任务 ID；每次限定最多50个固定任务，沿用原生 Night Shift 范围及调度。默认不启用，只有用户明确要求且 CEO 确认精确合法范围才可启用；无合法任务拒绝。启用前核对所有任务摘要及授权版本、目标、依赖、宿主空闲与停止风险。未启用的草稿不接管普通调度；停用不会立即新派工。
- runtime_binding: 只允许 project-scoped role + runtimeId；不接受任意模型、endpoint、命令或 key。读到真实 install/auth/liveTest/verdict、项目费用授权必须当前有效（动态计费还要求可测量硬额度）才允许实际绑定；未验证可预览、不能执行。具体绑定走 store.setRuntimeBinding 的项目级写入与 coordinator 现有路径，变更引擎将按原规则重置模型/effort/endpoint override，卡片明确说明。原 Manager request_decision/role_binding 旧路径也在批准写入前核验相同门禁，不能作为绕过。人工 Runtime setup 流程未改变。
- manager_policy: 每张卡仅一个现有策略字段，严格字段和数值范围；不允许 patch enabled、成本授权或自行提权。扩大权限显式标注，逐项 CEO 确认才生效，仍受原有预算/发布/执行/审批限制，不立即派发任务。

域注册表由宿主静态代码列明每域快照与授权；新增发布、来源、预算、飞书必须分别增加严格 schema、快照/版本、审批影响与可验证宿主执行器；不允许模型动态注册。提示词与 ManagerAction 执行器枚举、ManagerReadTool JSON schema 从同一份常量派生；示例明确先读再提案、未授权不假称完成。

## 不可变提案与裁决

1. Manager 动作宿主校验当前项目、真实版本、授权、单域 whitelist，计算 diff、影响、候选 Task digest，生成随机 proposalId、30分钟 expiresAt、整份结构化 digest。不存在实际配置写入。
2. 在既有 Manager Action 事务内创建 approvals 决策卡并追加 actor=host:configuration 的冻结 audit_logs 证据，绑定真实 approvalId/projectId/actionId、版本、diff、权限、digest；审批卡两选项仅持该摘要和 approve/reject。此内部 proposal kind 不在通用模型 request_approval/request_decision schema 中。
3. 只有原生 BOT_ACT 对当前项目原始 needs_you 消息的 CEO 点击携带 host-only projectId/messageId context。普通 APPROVALS_RESOLVE 或伪造 actor 无权执行此类卡（请回原项目聊天操作）；这也是现阶段 Inbox 卡配置审批的明确限制。
4. 同一事务中核对原卡、封存 audit 唯一记录、摘要、显示差异、optionKey、期限、当前域版本和固定任务权限/摘要；重新验证运行能力/费用授权和宿主健康；只调用已有合法服务，不调用模型、不立即派工。执行成功写 manager.configuration_resolved 唯一 receiptId，再由原 approvals response/state + audit 结算；重复相同决定得到已有回执，换选项/陈旧/取消/跨域/无权拒绝。执行回执写入失败则整个设置事务回滚。
5. 现有 Manager Action receipt status=applied 仅代表「待审配置提案已创建」，不是设置生效；CEO 真实裁决 effect/receipt 后才允许声称设置生效。无外部消息、发布或付费调用。

## 验收范围

- 结构化负例：越权 actor、跨项目、非法字段、空目标或任务、授权撤销、过期、摘要篡改、同域陈旧版本、拒绝、重复提交和重启、未检测 runtime（含旧绑定路径）、策略多字段与上限、事务回滚。
- 真实 BotRuntime 的自然语言事件和 Manager read/action 路径使用测试假驱动返回结构化调用（不验证真实模型能否自主选择工具）；读取真实版本，然后创建持久 pending 卡。
- BEAR4090 独立 Electron 桌面 QA：真实聊天的合成输入与真实审批卡；真实用户点击的 BOT_ACT IPC，将 night_shift 关闭草稿保存为 22:45 / 07:15、revision1，切换原项目设置并重载一致，enabled=false / holdAutomatic=false / 无任何周期、付费模型、秘密或发布。Runtime 未检测只做预览负例；没有实际切换正式 Runtime。
- 本机 Strata 健康接口 200，模型列表 401，当前进程没有现成 Key；不读取/传递私密配置、不请求外部付费、不启动模型。真实模型自主 read→proposal 的工具选择留待真实场景验证。
- 待集成：与最新 dev/内容、Feishu、审核分支整合后统一回归。Night Shift 基线 migration v67 与其他分支冲突仍需集成时统一重编号，本切片无新增迁移。未实现配置域之外其他类别、后台多租户权限体系和自动批量启用。
