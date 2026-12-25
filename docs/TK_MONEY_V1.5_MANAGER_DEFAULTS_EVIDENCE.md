# Manager 能力默认解锁 证据文档

状态：已开发。规格依据：[TK_MONEY_V1.5_MANAGER_DEFAULTS_SPEC_V0.1.md](TK_MONEY_V1.5_MANAGER_DEFAULTS_SPEC_V0.1.md)。基线提交：`5cf63fe`（组队包复核头 `27ae6ad` + 默认解锁规格），分支 `feat/v1.5-manager-defaults`。本包代码提交：`f95a945`。

文中标注「实测」的结论都有对应命令输出；「读代码得出」的结论只读了源码未运行；「推断」单独标明。

## 1. 改动文件

生产代码（7 个）：

- `src/utility/db/manager-policy.ts` —— 读取规则与默认值导出（§2.1）
- `src/utility/bot/manager-policy.ts` —— resolveManagerPolicy 合并基底与文件头注释（§2.1 / §2.3）
- `src/shared/manager-contracts.ts` —— DEFAULT_MANAGER_POLICY 注释（§2.1，不改值）
- `src/utility/bot/creation-claim.ts` —— MEMBER_CLAIM_HOST_NOTE 新原文（§2.2）
- `src/utility/bot/runtime.ts` —— 分流处注释（§2.3）
- `src/utility/bot/manager-turn.ts` —— policy 兜底注释（§2.3）
- `src/renderer/src/lib/manager-settings-helpers.ts`、`src/renderer/src/components/settings/ManagerSettingsSection.tsx` —— 界面文案与注释（§2.2 / §2.3）

文档（2 个）：

- `docs/TK_MONEY_V1.5_MANAGER_TEAM_LIFECYCLE_SPEC_V0.1.md` —— 状态行加指向本规格的一句；§2.4 核对说明原文同步（规格 §6 允许的两处）
- 本证据文档

测试（新增 2 个，处置既有 30 个）：

- 新增 `src/utility/__tests__/v1.5-manager-defaults.test.ts`（30 用例）
- 新增 `src/renderer/src/lib/__tests__/manager-defaults-ui.test.ts`（6 用例）
- 既有测试处置见 §4，逐文件列全。

## 2. 规格 §2 各条落点

### §2.1 读取规则（db/manager-policy.ts，实测）

- 新增导出：`DEFAULT_MANAGER_ENABLED = true`、`DEFAULT_MAX_RECOVERY_ATTEMPTS = 3`、`DEFAULT_MAX_ADDITIONAL_TASKS = 20`、`defaultManagerPolicy()`（六开关全 true、上限取上述常量、含 autoTeamMemberLifecycle）。
- `defaultSettings()` 用上述常量与函数。
- 没有设置记录 → `defaultSettings()`（启用、全开、3/20）。
- 记录损坏（空白、非 JSON、数组、JSON 字符串）与 projectId 为空 / 项目不存在 → 新增 `minimalPermissionSettings()`（全关、上限 0），**不调用** `defaultSettings()`。「项目不存在」的判定是本包新增的显式 `store.getProject` 检查：翻转前该路径隐式落到当时的默认值（恰为最小权限），翻转后必须显式回落才能保持同等行为（A7 钉住）。
- 合法记录：六个开关与两个上限严格按存值（布尔以外视为关闭、非法上限取 0）；`autoTeamMemberLifecycle` 键缺失读作 true。
- `policy` 容器非法（数组、字符串、数字）→ 整个策略按最小权限，`enabled` 仍按存值。
- `updateManagerSettings` 写回逻辑不变：读当前值合并 patch 后写整行；默认项目只改一个开关时其余默认值原样落库（A4）。

### §2.1 / §2.3 合并基底（bot/manager-policy.ts）

- `mergePolicy` 的基底从 `DEFAULT_MANAGER_POLICY` 改为 `defaultManagerPolicy()`：合法项目不传 override 时返回解锁后的默认策略（B5）；项目不存在或 projectId 为空仍固定返回 `{ ...DEFAULT_MANAGER_POLICY }`（B4）。
- `DEFAULT_MANAGER_POLICY` 值不变（全关、两个 0），注释改为「最小权限基底……产品默认见 db/manager-policy.ts」。
- 实现细节（读代码得出）：`mergePolicy` 现在总是显式输出 `autoTeamMemberLifecycle` 键（旧实现仅当 override 携带该键时输出）。授权判定语义不变（判定处是 `=== true` 比较），输出形状与持久化读取一致。
- 该函数不读写数据库；生产里 `runManagerTurn` 的 policy 由调用方传入（manager-runtime 传持久化设置），兜底路径见 `manager-turn.ts:346`。

### §2.2 界面文案

- `MANAGER_ENABLE_META.impact`：逐字采用规格原文（「默认开启。……」）。
- `MANAGER_POLICY_META` 五条 impact 全部以「默认开启。」开头；`autoTeamMemberLifecycle` 的「开启后……关闭时由你手动增员」改为「默认开启。……关闭后由你手动增员」，其余四条仅加前缀（原文没有暗示默认关的措辞）。门禁说明（「对外发布仍需单独审批」「不会自动启动推理、不分配浏览器」等）逐字保留。
- `MANAGER_MODE_DETAIL.enabled`：改为「Manager 已启用：自动动作默认开启，可逐项关闭；对外发布、实际扣费、预算变更与主要目标变更永远不会自动执行。」
- `MEMBER_CLAIM_HOST_NOTE`：逐字采用规格 §2.2 新原文（E4 用例与组队包 C6 用例双向钉死）。
- `ManagerSettingsSection.tsx` 头部说明：「自动动作逐项授权」→「自动动作默认开启，可在下方逐项关闭」。
- 既有 renderer 夹具型用例（`useManagerSettingsStore.test.ts`、`v1.5-team-lifecycle-manager-settings-ui.test.ts`、`manager-settings-helpers.test.ts`）的 `enabled:false` / 全关夹具是在构造「关闭」状态，不是钉默认值——按 §2.6 不动，默认开启的正例由新界面用例补（§3 E）。

### §2.3 代码注释（检索「默认关闭 / 默认全关 / 逐项授权」后逐条处置）

改（Manager 相关）：

- `src/utility/db/manager-policy.ts` 文件头：默认能力解锁 + 损坏回落说明。
- `src/utility/bot/manager-policy.ts` 文件头：DEFAULT_MANAGER_POLICY 是基底、产品默认见 db 层。
- `src/shared/manager-contracts.ts` DEFAULT_MANAGER_POLICY 注释。
- `src/utility/bot/runtime.ts`（sendCoreInTurnQuoted 分流处）：「项目显式开启 Manager 后……默认关闭」→「Manager 默认启用……显式关闭的项目保持既有四意图路径」。
- `src/utility/bot/manager-turn.ts`：`policy` 字段注释「默认全关」→「产品默认策略（能力解锁）」。
- `manager-settings-helpers.ts` 两处「旧快照缺省视为关闭」注释 → 「手写旧快照缺键按最严格取值兜底」（界面草稿仍缺键兜底 false，但不再表述为产品默认）。

不改（检索命中但语义仍准确或与本包无关，读代码逐条判断）：

- `MANAGER_MODE_DETAIL.disabled`、`costAuthorizationStatusDetail('unconfirmed')`、`utility/index.ts` 的「请先启用 Manager」、`team-member-lifecycle.ts:809` 的「Manager 自动执行已关闭」等——只在确实关闭时才显示 / 抛出的运行时文案，规格 §2.2 明确保留。
- `MEMBER_CLAIM_RULE_TEXT`（经典路径提示词）——规格 §2.2 明确不改。
- 与 Manager 无关的「默认关闭」注释：`useUiShellStore`（看板投影开关）、看板协作行、`TeamMemorySettingsSection`、MiniMax AI 视频开关、workflow-kit（`ADE_WORKFLOW_KIT_TOOLS`）、`team-memory-settings.ts`、`turn.ts` 格式修复开关等——其他特性的独立开关，不在本包范围。

### §2.4 不变量（全部由 §3 C 类用例实测钉住）

1. 费用门禁：C1 / C2 / C3（回合）与 C4（调度器）——未确认 / 撤销时零模型调用，拒绝码为费用类。
2. 受保护操作：C10 四类全 denied；C6 发布类交付在授权层即被拒（`buildManagerAuthorizationContext` 把发布任务标注为受保护操作，早于执行器的发布门禁——读代码 + 实测）。
3. 确定性护栏：未改任何护栏代码；`MAX_NEEDS_HUMAN_PER_RUN` 等在本包 diff 中零改动（git diff 核对）。
4. 显式关闭与翻转前「关闭」一致：C12、D6。
5. 设置只能由 CEO 改：未改任何写入口（读代码；`updateManagerSettings` 无 Manager 调用方）。
6. 损坏 / 归属无效最小权限：B1–B4、A7。
7. 上限是护栏：C7 / C9（默认正数），C12（调成 0 即关闭）。

### §2.5 行为变化清单

全部落点由 D 类用例实测：D1（runtime.ts 分流）、D2（manager-event-emit）、D3（member-work-turns 确认状态与系统事件文案）、D4（replay 补确认）、D5（processManagerEventsForAllProjects 纳入 + 暂停不处理）、C4（scheduler gate）、C11（team-member-lifecycle 的 managerEnabled 前置）、A1（PROJECT_MANAGER_ENABLED_GET）。`okr/service.ts:170` 的指标事件经既有 bot-manager-events 用例验证（该用例夹具已显式关闭作对照，见 §4）。

### §2.6 既有测试处置原则

按「夹具显式关闭断言不动 / 钉默认值改新默认留对照 / 界面补正例」执行，逐条清单见 §4。未放宽任何断言、未用 it.skip、未加旁路。

## 3. §3 用例落点

新文件 `src/utility/__tests__/v1.5-manager-defaults.test.ts`（30 用例，全部实测通过）：

- A1 默认值 + IPC `PROJECT_MANAGER_ENABLED_GET` 读 true + 库中无设置记录；A3 显式关闭/打开、revision 与审计 actor；A4 只改一个开关；A5 旧记录缺键读 true；A6 显式关闭组队或派发；A7 项目不存在 / 空 projectId 最小权限。（A2 在界面用例，见下）
- B1 四种损坏记录；B2 policy 容器非法三种；B3 enabled 非法三种；B4 DEFAULT_MANAGER_POLICY 逐字段钉死 + missing project 最小权限；B5 合法项目返回解锁默认 + 显式收紧对照。
- C1 未确认费用授权零模型调用 + `COST_BILLING_UNCONFIRMED`；C2 确认后一次调用 + 记账；C3 撤销后再拒；C4 调度门禁 `SCHEDULER_COST_NOT_AUTHORIZED`（不再 `MANAGER_DISABLED`）；C5 派发默认可用 + 计划外 / 上游未完成 / 版本不符仍拒；C6 内部交付复审可用 + 发布类 / 需人工验收仍拒；C7 恢复 0–2 放行、已用 3 拒（含「已用 3 / 上限 3」）；C8 必需质检返工 2 次放行、3 次停（needs_you + 「自动返工上限 3」）；C9 新增任务 20 以内放行、第 21 拒；C10 四类受保护操作 denied；C11 组队默认可用（无任何开启步骤，邀请 applied 成员 +1）；C12 显式关闭对照（派发 / 复审 / 恢复 / 新增全拒）。
- D1 默认项目 CEO 消息走 Manager 回合（ceo_request 事件 + 经典 interpret 零调用）；D2 emitManagerDomainEvent true + 落行；D3 成员回合 `pending_manager` + 提示不带「尚未经 Manager 确认」；D4 直插 `unconfirmed_manager_off` 行 replay 返回 1 且转 `pending_manager`（幂等二次 0）；D5 纳入全项目处理 + 暂停不处理；D6 显式关闭对照（经典路径、事件不入队、`unconfirmed_manager_off`、全项目处理为零、空闲评估 `MANAGER_DISABLED`）。
- E4 MEMBER_CLAIM_HOST_NOTE 逐字等于新原文。

新文件 `src/renderer/src/lib/__tests__/manager-defaults-ui.test.ts`（6 用例）：

- A2 默认快照起草后 `enabled` true、`buildManagerSettingsPatch` 为 `{}`、`isManagerDraftDirty` false。
- E1 启用与五开关 impact 含「默认开启」、无相反表述、门禁文案保留；E2 `deriveManagerMode` 默认 → enabled（显式关闭 / 全关 / 暂停对照不变）；E3 默认项目全开关渲染为勾选、上限 3/20、无差异时保存禁用且提示尚未修改；关掉「启用 Manager」后差异行「开启 → 关闭」+ impact 文本。

E4 说明：常量在 utility 侧，renderer 的 tsconfig 范围不含 `src/utility`，界面用例不复制一份字符串；逐字断言落在 utility 用例与组队包 `v1.5-team-lifecycle-claim-guard.test.ts` C6（两处一致）。

「默认项目用例不得出现启用步骤」：C11 与 D1–D5 的夹具只有建项目与费用授权，无任何 `updateManagerSettings({ enabled: true })` 或策略打开步骤（费用授权是费用前提，规格 §2.4.1）。

## 4. 既有测试逐条处置清单

分类：〔夹具〕＝夹具里显式关闭、断言不动；〔钉默认〕＝改断言到新默认并保留显式关闭对照；〔结构〕＝测试结构随新默认必须调整（审计差异、patch 取值），断言强度不降。

| 文件 | 用例 / 位置 | 类别 | 改了什么 |
|---|---|---|---|
| bot-manager-runtime.test.ts | 「未配置时默认关闭且策略全关」 | 钉默认 | 改「未配置时默认启用且策略全开」；`toEqual(defaultManagerPolicy())`；补 enabled:false 对照 |
| bot-manager-runtime.test.ts | 「默认策略下预授权动作被拒」 | 夹具 | 显式 `{ policy: { autoDispatchApprovedTasks: false } }`；标题同步；断言不动 |
| bot-manager-runtime.test.ts | 「关闭时保持既有四意图路径」 | 夹具 | 经典段之前显式 `enabled: false`；断言不动 |
| manager-settings.test.ts | 「新项目默认关闭、版本 0、策略全关…」 | 钉默认 | 默认断言改 true / `defaultManagerPolicy()`；逐项开关流程改「先关后开」；补显式关/开对照 |
| manager-settings.test.ts | 「每次写入只有一条带 before/after 与字段差异的审计」 | 结构 | patch 改为能产生真实差异（`enabled:false`、`autoRecoverFailedTasks:false + maxRecoveryAttempts:2`）；before/after/changes 按存值改；审计机制断言（一条写入、actor、eventType、changes 形状）不变 |
| manager-settings.test.ts | 「撤销授权（自动动作开关全关）也会让 revision 递增…」 | 结构 | 标题改「关闭对应自动动作开关」；全关 `toEqual` 改为按 patch 两键逐项断言（其余键按存值保留）；revision / 冲突断言不动 |
| manager-settings.test.ts | 「跨项目隔离…」 | 钉默认 | B 项目视图断言改 enabled true + `defaultManagerPolicy()`；其余不动 |
| manager-settings.test.ts | IPC GET/UPDATE 用例 | 钉默认 | 默认读取断言改 true + `defaultManagerPolicy()`；update 后 `maxAdditionalTasks` 0 → 20 |
| bot-manager-policy.test.ts | 「未配置时返回 DEFAULT_MANAGER_POLICY」 | 钉默认 | 改「合法项目不传 override 返回产品默认」+ 显式收紧对照；文件头注释同步 |
| bot-manager-policy.test.ts | 「auto 档位…默认全关策略下直接允许」 | 夹具 | 显式最小权限夹具；标题改「最小权限策略下」 |
| bot-manager-policy.test.ts | 「pre_authorized 档位在默认全关策略下全部拒绝」 | 夹具 | 同上 |
| v1.5-team-lifecycle-policy-switch.test.ts | B2 | 钉默认 | 默认 true、缺键读 true、补显式关闭对照 |
| v1.5-team-lifecycle-policy-switch.test.ts | B4 | 夹具 | 显式 `{ enabled: true, policy: { autoTeamMemberLifecycle: false } }`；断言不动 |
| v1.5-team-lifecycle-claim-guard.test.ts | setup() | 夹具 | `managerEnabled: false` 显式写存值；C8、C4、C5 经典段传 false；断言不动 |
| v1.5-team-lifecycle-claim-guard.test.ts | C6 逐字钉死 | 钉默认 | HOST_NOTE 新原文（规格 §2.4 同步） |
| r4-m4-scheduler-hooks.test.ts | 「Manager 未启用时保留 candidate 待办…」 | 夹具 | 显式 `enabled: false`；断言不动 |
| r4-m5-recheck-wiring.test.ts | 「Manager 未启用 → 无运行时绑定 → 未确认费用授权…」 | 夹具 | disabled 断言前显式 `enabled: false`；断言不动 |
| v16-manager-member-loop.test.ts | setup() 与「Manager 关闭时完成记录…」 | 夹具 | setup 显式关闭（经典路径用例），个别用例内再显式关闭；断言不动 |
| quote-reply-manager-control.test.ts | 「管家关闭时的项目聊天结果…」 | 夹具 | 显式 `enabled: false` |
| quote-reply-manager-control.test.ts | 「项目暂停时…启动仍受自动派发开关约束」 | 夹具 | rejects 断言前显式关闭派发开关 |
| bot-management-turn.test.ts | 「默认策略全关：预授权动作被拒…」 | 夹具 | 显式最小权限 policy 传入 `runManagerTurn`；标题同步 |
| v15-05d-d5-e03-team-lifecycle.test.ts | 「默认策略未授权自动组队/停用…」 | 夹具 | override `autoTeamMemberLifecycle: false`；标题改「组队开关关闭时…」 |
| v15-05d-d5-e03-team-lifecycle.test.ts | setup() | 夹具 | `managerEnabled: false` 显式写存值（T12 用） |
| bot-manager-events.test.ts | 「…产生真实事件记录（按开关）」 | 夹具 | 「关闭 Manager 时不产生事件」前显式关闭 |
| bot-manager-executor.test.ts | 「request_approval 与 propose_memory 只给 CEO 发待办消息…」 | 夹具 | 显式关闭；末尾 `enabled === false` 断言保持 |
| manager-event-recovery.test.ts | IPC 用例（RETRY 未启用被拒） | 夹具 | 显式关闭后验证 `ok: false`；后续开启步骤原样 |
| v15-05d-d5-b01-b05-manager-loop.test.ts | 「人工验收通过与 Workflow 任务最终签收…」与「Manager review_delivery 同意…去重」 | 夹具 | 两处「Manager 关闭时不投递管理事件」对照段前显式关闭 |
| v15-d5e-ucr-fix-01-03-04.test.ts | 「普通 interpret（默认实现）」「普通 interpret（sessions 会话路径）」「BOT_SEND 对账」 | 夹具 | 各自显式关闭（经典路径对照） |
| bot-runtime.test.ts | setupProject | 夹具 | 全文件对话用例走经典路径：setup 显式关闭 |
| bot-conversation.test.ts | setupProject | 夹具 | 同上 |
| chat-conversation-reader.test.ts | setup | 夹具 | 同上 |
| bot-remember.test.ts | setupProject | 夹具 | 同上 |
| v15-d5e-group-context-window.test.ts | setup | 夹具 | 同上 |
| v15-d5e-manager-quote-review.test.ts | setup | 夹具 | 同上 |
| v15-a1-audience-readers.test.ts | openStore | 夹具 | 同上 |
| v15-a1-orchestrator-session-config.test.ts | makeStore | 夹具 | setup 显式关闭；需要 Manager 的用例各自显式开启（原有） |
| v15-05d-d5-e-review-fixes.test.ts | #7 / #7b | 夹具 | 显式关闭（经典理解路径）；审计 P1-2 用例原已显式开启，不动 |
| v15-05d-d5-e01-project-team.test.ts | makeCountingBot + T02 旧库私聊 | 夹具 | store 内全部项目显式关闭；T02 legacy 显式关闭 |
| chat-send-idempotency.test.ts | BOT_SEND 四个用例 | 夹具 | 各自显式关闭 |
| bot-action-mode.test.ts | 两个 fixture | 夹具 | 动作模式是经典路径会话形态：fixture 显式关闭 |

未动（检索核对为显式夹具，不钉默认值）：

- `quote-reply-manager-control` 其余用例、`hardcode-r2-p0`、`v15-05d-d5-a1-*`、`a04-a05`、`n1`、`c03`、`plan-validation`、`plan-entry-points`、`bot-plan-patch`、`rel-10`、`cmo-phase1-manager-tools`、`v15-05d-d5-b01-b05` 的显式 policy 构造——都以 `DEFAULT_MANAGER_POLICY` 或显式开关值作夹具，翻转后语义不变。
- `manager-event-recovery`、`manager-cost-gate`、`bot-manager-events` 等既有显式 `enabled: true` 的写点——翻转后为幂等写，保留。
- renderer 三个夹具型用例文件（见 §2.2）。

## 5. 变异表（M1–M9，实测）

流程：脚本开跑前逐文件核对 md5 == HEAD；每次「备份 → 改 → 跑目标测试 → 从备份拷回 → md5 比对」；备份目录只在脚本退出时清理，还原函数不删备份。两遍执行：第一遍记录失败计数，第二遍记录失败用例名；两遍结果一致。每次还原后 md5 与备份一致，收尾 `git status` 对四个目标文件为空（实测）。失败列中括号外的为规格要求的用例，括号内为额外命中的同面用例（默认值互相依赖，属预期）。

| 编号 | 变异 | 应失败 | 实测失败用例 |
|---|---|---|---|
| M1 | `defaultSettings()` 的 enabled 改回 false | A1、D1 | A1、D1（另 A4、C4、C11、D2、D3、D4、D5；9 失败 / 21 过） |
| M2 | 缺失键回落 false | A5 | 仅 A5（1 / 29 过） |
| M3 | 损坏记录改回调用 defaultSettings() | B1 | 仅 B1（1 / 29 过） |
| M4 | 给 DEFAULT_MANAGER_POLICY 加 autoTeamMemberLifecycle: true | B4 | 仅 B4（1 / 29 过） |
| M5 | updateManagerSettings 写回丢掉 autoTeamMemberLifecycle | A4 | A4（另 A6；2 / 28 过） |
| M6 | 默认策略 autoDispatchApprovedTasks 置 false | A1、C5 | A1、C5（另 A4、A6、B5；5 失败 / 30 过，含执行器文件） |
| M7 | 界面 impact 文案还原 | E1 | E1（另 E3 的 impact 断言；2 / 4 过） |
| M8 | MEMBER_CLAIM_HOST_NOTE 还原旧文本 | E4 | 仅 E4（1 / 29 过） |
| M9 | 两个上限默认改回 0 | A1、C7、C9 | A1、C7、C9（另 A4、A6、B5、C8；6 / 24 过） |

## 6. 验证命令与结果

在冻结树上执行（PATH 按任务书导出）：

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 实测：exit 0（node + web 两段） |
| `pnpm test v1.5-manager-defaults v1.5-team-lifecycle manager-settings manager-policy bot-manager` | 实测：14 文件 / 139 用例全过 |
| `pnpm test src/renderer/src` | 实测：73 文件 / 647 用例全过 |
| `pnpm run build` | 实测：通过（renderer/main/preload 构建成功） |
| `git diff --check` | 实测：无输出 |

行为波及面额外定向批（全量前自查，实测全过）：

- r4-m4-scheduler-hooks、r4-m5-recheck-wiring、v16-manager-member-loop、quote-reply-manager-control、chat-send-idempotency、manager-event-recovery、manager-cost-gate（90 用例）
- bot-runtime、bot-conversation、bot-remember、chat-conversation-reader、v15-a1-audience-readers、v15-d5e-group-context-window、v15-d5e-manager-quote-review（112 用例）
- v15-a1-orchestrator-session-config、v15-05d-d5-e01/e03/e05、v15-05d-d5-e-review-fixes（63 用例）
- bot-action-mode（19）、v15-05d-d5-b01-b05（10）、v15-d5e-ucr-fix（11）
- v15-05d-d5-a1/a04-a05/b-review/c-review/n1、okr、hc-r2-longrun、r4-aa05、execution-contract、real-manager-orchestrator-acceptance、hardcode-r2-p0、plan-entry-points、plan-validation、cmo-phase1-manager-tools 等（140 用例）

## 7. 全量回归（一次，实测）

| 项 | 值 |
|---|---|
| 命令 | `pnpm test`（冻结树：提交 `de67052` 之上无任何未提交改动；启动前核对 1 分钟负载 6.29、磁盘可用 8.7Gi；运行期间未改任何文件） |
| 测试文件数 | 354 通过 / 4 跳过（共 358） |
| 用例数 | 3291 通过 / 8 跳过（共 3299） |
| 失败 | 0 |
| 跳过 | 4 个文件为真机 / 真实运行时验收（real-d5e-runtime-acceptance、real-machine-adapter-probe、real-machine-dsh02-ade-mcp、real-manager-orchestrator-acceptance），另有 executor-and-versioning、dsh-headless-acceptance、process-tree-async 各 1 条环境条件跳过——均为既有环境门控，与本包无关 |
| 备注 | 全程约 21 分钟（1268 秒），exit 0 |

## 8. 未验证范围

- 真实模型调用（真实 Agent 在全部解锁项目上的表现、是否主动派发 / 重排 / 验收、质量如何）：本包全部模型交互走桩，未调用任何付费服务（实测口径：所有 cliRunner 均为测试桩）。
- 真机（打包后）：规格 §5.6 的四条真机验收（设置页默认值、小目标观察、费用拦截可见性、手动关闭后如实转述）未执行。
- 其他运行时（cli_claude / cli_agy / cli_dsh 等）的真实 CLI 行为：未验证。

## 9. 解读与待确认

1. **「项目不存在」改为显式回落**：`getManagerSettings` 原来对不存在的项目走「无记录 → 默认值」路径，翻转前默认值恰为最小权限；翻转后为保持该现状行为（A7），新增显式 `store.getProject` 检查并直接返回 `minimalPermissionSettings()`。行为等价，代价是每次读取多一次项目查询（实测无感知）。
2. **`resolveManagerPolicy` 的基底换成了产品默认**（规格 B5 要求合法项目不传 override 返回解锁策略）。它不读写数据库，生产里只是 `runManagerTurn` 在调用方未传 policy 时的兜底；`DEFAULT_MANAGER_POLICY` 保持全关仅作最小权限基底。若有第三方调用方依赖「不传 override 即全关」的旧行为，需要逐个确认（仓库内调用点已核对，见 §2.1）。
3. **`mergePolicy` 现在总输出 `autoTeamMemberLifecycle` 键**（旧实现仅 override 携带时输出）。对 `=== true` 的授权判定语义不变；若下游有对策略对象做严格形状比较的代码，需要注意（仓库内 `toEqual(DEFAULT_MANAGER_POLICY)` 类断言已在 §4 处置清单里逐一核对）。
4. **审计用例的 patch 调整**：默认项目上 `enabled` 已是 true，原「`{ enabled: true }` 产生字段差异」不再成立，改为写 false 产生差异；字段差异的 before/after 按存值断言（`autoRecoverFailedTasks` true→false、`maxRecoveryAttempts` 3→2）。审计「一次写入一条、含字段差异」的机制断言未降。
5. **A2 / E4 的落点**：A2 的三个函数是 renderer 侧 helper，用例放在界面文件；E4 常量在 utility 侧，界面用例不 import（tsconfig.web 不含 src/utility），逐字断言落在 utility 用例 + 组队包 C6 双处。若希望 E4 也有界面文件内的断言，需要引入跨层 import，本包选择不做。
6. **B2 容器非法时 enabled 仍按存值**：规格 §3 B2 明确要求（「enabled 仍按存值」），与「整个策略按最小权限」并存——策略最小、enabled 照读。
7. **既有 IPC 写点 `PROJECT_MANAGER_ENABLED_SET { enabled: true }` 在默认项目上是幂等写**（revision +1、无字段变化审计）：既有用例如此使用，本包未改该入口语义。

## 10. 集成方复核（在 `0745119` 上）

| 项 | 怎么做的 | 结果 |
|---|---|---|
| 提交面 | 读 `5cf63fe..0745119` 的全部非测试改动；对新增行扫描本机路径与真实项目 id | 生产代码 8 个文件加两份文档，方向与规格 §2 一致：产品默认与最小权限基底分开，解锁值没有写进 `DEFAULT_MANAGER_POLICY`，受保护操作的约定原样；扫描无命中 |
| 既有用例处置 | 读策略类用例的改动（默认全关 → 最小权限夹具、组队开关默认 → 显式关闭夹具） | 验证「被拒时行为」的用例改成了显式关闭的夹具，断言未放宽 |
| 定向自跑 | `pnpm test v1.5-manager-defaults v1.5-team-lifecycle manager-settings manager-policy bot-manager manager-defaults-ui` | 15 个文件、145 条用例全部通过（实测） |
| 变异抽查 | 三处，脚本先核对目标文件与 HEAD 一致，改后跑用例，`finally` 里从备份拷回并再次比对 HEAD | 见下表；三处都被对应用例抓到，跑完工作树干净（实测） |
| 全量回归 | 没有重跑 | §7 是工人在这棵树上的一次全量；合并进 dev 时还要在合并后的树上再跑一次 |

| 变异 | 抓到它的用例 |
|---|---|
| `DEFAULT_MANAGER_ENABLED` 改回 `false` | A1、A4、C4、C11、D1–D5（9 条失败） |
| 旧记录缺 `autoTeamMemberLifecycle` 键时读作 `false` | A5 |
| 核对说明原文被改 | E4 |

没有产生修正提交。合并前待办：在合并后的树上跑全量；组队包与交接压缩包证据文档里「未合并」的状态行随那次合并更新。
