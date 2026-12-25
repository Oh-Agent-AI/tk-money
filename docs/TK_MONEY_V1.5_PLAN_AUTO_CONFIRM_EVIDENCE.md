# 计划自动确认 证据（V1.5）

规格：`docs/TK_MONEY_V1.5_PLAN_AUTO_CONFIRM_SPEC_V0.1.md`（V0.1，未改动）。
基线提交：`460220a`（费用授权默认放开包的头 `1c68546` + 本包规格提交）。
分支：`feat/v1.5-plan-auto-confirm`。本文不出现本机绝对路径与真实项目 id。

## 改动文件

实现（提交 `3df92f4`）：

| 文件 | 内容 |
|---|---|
| `src/shared/manager-contracts.ts` | `ManagerPolicy` 新增可选 `autoConfirmPlan`（缺省语义：持久化记录缺键读 `true`，损坏记录回落 `false`） |
| `src/shared/contracts.ts` | `PlanConfirmAttempt` 新增可选 `confirmedBy?: string \| null` |
| `src/utility/db/manager-policy.ts` | `defaultManagerPolicy()` 增加 `autoConfirmPlan: true`；`minimalPermissionSettings()` 增加 `autoConfirmPlan: false`；`parseSettings()` 缺键读 `true`、布尔以外按 `false`；`updateManagerSettings()` 写整行时带上该键 |
| `src/utility/bot/manager-policy.ts` | `mergePolicy()` 缺键取产品默认，显式取值按布尔 |
| `src/utility/bot/manager-settings-service.ts` | 设置补丁 zod 增加 `autoConfirmPlan: booleanPatch`（strict） |
| `src/utility/db/plan-previews.ts` | `parseAttempt()` 透传 `confirmedBy`（旧记录无此键时保持缺省） |
| `src/utility/coordinator/planner.ts` | 确认事务里的 `PlanConfirmAttempt` 写入 `confirmedBy: input.actor ?? 'user'`；其余确认逻辑未改 |
| `src/utility/bot/manager-executor.ts` | `propose_plan` 分支重写（见 §2.2 落点）；复用 `confirmPlan`；工具描述同步 |
| `src/utility/bot/actions.ts` | `planConfirmIssuesFromError` / `recordFailedConfirmAttempt` 改为导出（卡片路径与自动确认路径共用同一实现，函数体未改） |
| `src/utility/bot/creation-claim.ts` | 新增 `PLAN_CLAIM_HOST_NOTE`、`detectPlanEffectClaim`、`planAutoConfirmBacking`、`recordPlanClaimUnbackedAudit`（审计 `manager.plan_claim_unbacked`） |
| `src/utility/bot/manager-runtime.ts` | `guardMemberClaimReply` 扩展计划宣称核对（成员说明在前）；文件头边界说明与 `ACTION_PAYLOAD_GUIDE` 的 `propose_plan` 条目按规格 §2.5 更新 |
| `src/renderer/src/lib/manager-settings-helpers.ts` | `AUTO_POLICY_KEYS` 增加 `autoConfirmPlan`；`MANAGER_POLICY_META` 增加开关文案；`managerDraftFromSettings` 补齐草稿键 |

界面（同一提交内）：

| 文件 | 内容 |
|---|---|
| `src/renderer/src/components/chat/plan-state.ts` | `confirmedBy === 'manager'` 时 confirmed → 标签「已自动确认」+ 详情「管家已自动确认，创建 {n} 项任务。可随时在任务卡上查看进度或取消。」；partial → 「已自动确认（部分创建）」+「管家已自动确认，创建 {n} 项任务，跳过 {m} 项。」；empty 与 CEO 确认（含旧记录缺字段）文案不变 |

用例（提交 `ec72c44`）：

| 文件 | 内容 |
|---|---|
| `src/utility/__tests__/v1.5-plan-auto-confirm.test.ts` | 新文件，A/B/C/D/F 共 26 条 |
| `src/renderer/src/components/chat/plan-state.test.ts` | E1–E3 共 3 条 |
| `src/renderer/src/components/settings/v1.5-plan-auto-confirm-manager-settings-ui.test.ts` | 新文件，E5 共 4 条 |
| `src/renderer/src/components/chat/chat-markdown.test.ts` | E6 共 1 条 |
| 既有用例处置（见下） | `plan-validation.test.ts`、`v1.5-manager-defaults.test.ts`、`manager-defaults-ui.test.ts`、`useManagerSettingsStore.test.ts` |

## 规格 §2 各条落点

- **§2.1 开关**：见上表 manager-policy 三处 + zod + 渲染层。默认 `true`；无记录取默认；合法记录缺键读 `true`；损坏记录按最小权限 `false`（`minimalPermissionSettings`）。界面开关「允许 Manager 自动确认计划」，影响说明以「默认开启。」开头并写明「管家提交的计划立即确认并开始执行；带新周期目标的计划仍等你确认。」
- **§2.2 `propose_plan` 新行为**：`manager-executor.ts` 的 `propose_plan` 分支。顺序：`buildPlanPreviewFromManagerProposal`（不变，同事务替代旧待确认预览）→ 在同一动作事务（`withTransaction` 的 SAVEPOINT）里判定并执行：
  - 开关关闭：消息带按钮、设令牌，回执 reason 与改动前逐字一致，`data.blockedBy: 'switch_off'`；
  - 带 `objectiveProposal`：同上卡片流程，`data.blockedBy: 'objective_proposal'`；
  - 自动确认：先在嵌套保存点里调 `confirmPlan(store, { previewToken, projectId, actor: 'manager' })`，成功后清待确认令牌、发不带按钮的计划消息、`wakeWorkflow = 是否创建了任务`（与 `dispatch_task` 同一合并唤醒机制，不写 `markPlanPreviewDispatch`）；失败则回退卡片流程（记失败尝试、消息带按钮、设令牌、不唤醒），回执 `blockedBy: 'confirm_rejected'`。
  - 计划消息在确认尝试之后发出。五类回执的 `reason`/`data` 逐字段按规格表格实现，`data` 都带 `kind: 'plan_proposed'`、`previewToken`、`messageId`。
  - 未调卡片路径「顺手建 OKR」的一段（`actions.ts` 约 232–245 行）：自动确认路径只调 `confirmPlan`。
- **§2.3 确认记录与留痕**：确认走 `confirmPlan`（`plan_confirmations`、`manager_plan_tasks`、活动审计 `coordinator.plan_confirm`、决策审计）。`PlanConfirmAttempt.confirmedBy` 由 `confirmPlan` 写入 `input.actor ?? 'user'`，存进既有 `confirm_result_json`，不改表结构、不升 schema。`findConfirmedPlanForTask` 未改，派发四连检自然放行（A4 实测）。
- **§2.4 计划卡片**：`plan-state.ts`（见上表）。自动确认卡片无确认按钮、无「重试调度」（`dispatch: null`）。CEO 确认（`ceo`/成员 id/`user`/缺字段）与回退路径文案与改动前一致。
- **§2.5 管家提示词**：`ACTION_PAYLOAD_GUIDE` 的 `propose_plan` 行追加默认自动确认、目标提案例外、「是否真的开始以回执为准」；文件头边界说明同步；工具 `description` 同步。
- **§2.6 防欺骗核对**：`guardMemberClaimReply`（最终落库回复、剥回执段后文本）新增计划类核对：本回合有 `propose_plan` 回执且无 `autoConfirmed === true` 的生效回执、且可见回复命中计划宣称关键词时，空一行追加 `PLAN_CLAIM_HOST_NOTE` 并记审计 `manager.plan_claim_unbacked`（metadata：`actionIds` / `previewTokens` / `blockedBys`）。只检测、只追加，审计失败不挡消息；成员说明在前。识别规则在 `creation-claim.ts` 与成员识别函数并列。
- **§2.7 不变量**：D 类用例钉住（发布不自动 D1/D2、CEO 明确决定优先 B2、继承全部校验 B3/D4、只确认一次 C1、暂停不执行 D5、定目标不经自动确认 B1/B7）。

## §3 用例对照（全部实测）

新文件 `src/utility/__tests__/v1.5-plan-auto-confirm.test.ts`（26 条）：

- **A1** 默认项目纯任务计划：`plan_confirmations` 一条、任务数等于项数、预览已确认、`confirmedBy === 'manager'`、活动审计 actor `manager`、决策审计确认人 `manager`、`startWorkflow` 调一次。
- **A2** 计划消息 `kind: 'plan'`、带预览、`actions` 为空；待确认令牌为空。
- **A3** 回执 `reason`/`data` 逐字段等于 §2.2 表（创建任务情形）。
- **A4** 自动确认创建的任务随后 `dispatch_task` 派发 applied 并唤醒。
- **A5** 默认值：无记录 `true`；合法记录缺键 `true`；损坏记录 `false`；显式关闭按存值。
- **B1** 带目标提案：零任务/零确认/零目标/零 KR、预览待确认、卡片带按钮、令牌指向该预览、`blockedBy: 'objective_proposal'`、不唤醒；随后 CEO 路径 `confirmPlan` 建出目标、KR 与任务。
- **B2** 开关关闭：回执 reason 逐字等于改动前、零任务、带按钮、令牌已设、`switch_off`。
- **B3** 自动确认被拒（费用授权撤销）：零任务零确认、`lastFailure` 与 `confirmPlan` 抛出的 `PLAN_AUTHORIZATION_REVOKED` 一致、卡片带按钮、令牌已设、回执 `confirm_rejected` + `issueCodes`、不唤醒。
- **B4** 部分创建：确认期账号暂停拦下一项（`ACCOUNT_OUT_OF_SCOPE` 属确认期可跳过），任务数 = 项数 − 1，回执含「，跳过 1 项」与「；确认时按当前状态做了调整，见计划卡片」。
- **B5** 全部跳过：不唤醒、回执「计划已自动确认，但没有创建任务：2 项被跳过，未派工。…」、`outcome: 'empty'`。
- **B6** 旧令牌清理：旧预览被替代为 `superseded`，新计划已确认，令牌为空。
- **B7** `needsConfirmation: true`：提案停在卡片（`objective_proposal`），CEO 确认仍抛「目标或数字尚未确认」（既有行为钉住）。
- **C1** 自动确认后再按 CEO 路径确认：`deduplicated: true`、任务数不变、决策审计仍记 `manager`、确认记录仍一条。
- **C2** 同 actionId 重放：回执逐字返回（含 `data`）、任务数不变、唤醒不重复。
- **C3** 自动确认的计划可被 `propose_plan_patch` 补丁（planId = 预览令牌，version 1 → 2）。
- **D1** 发布任务：自动确认后进入 `runWorkflowLoop`，产生一条 pending 发布审批与一张「已绑定产物并提交发布审批」卡片，任务停在 `needs_you`，无对外发布（`runTask` 注入会抛错的桩验证循环不会自动执行发布）。
- **D2** 上游校验仍拒绝「发布任务未标人工确认」（`APPROVAL_REQUIRED`）与「发布任务用自动执行」（`HUMAN_CHANNEL_REQUIRED`），零任务零卡片。
- **D3** 自动确认过的计划上，补丁新增超预算任务仍 `approval_required`（人工确认理由），计划版本不变。
- **D4** 费用授权已撤销：自动确认被拒、零任务、回退待确认卡片（`confirm_rejected`）。
- **D5** 项目暂停：`paused: true` 时 `propose_plan` 回执 `approval_required`，零预览零任务。
- **D6** 人工执行的非发布任务：自动确认后任务保持 todo，执行循环发「需要人工完成 / 尚未接入自动执行器」卡片，不进入自动执行。（D7 既有用例保留：`plan-preview-persistence.test.ts` 15 条全绿覆盖过期/替代/取消/内容哈希拒绝，本包未改这些分支。）

界面（E 类）：

- **E1/E2/E3**：`plan-state.test.ts` 新增 3 条（自动确认标签与详情逐字、部分创建/零任务、CEO 确认与旧记录缺 `confirmedBy` 的文案不变）。
- **E4**：既有 `plan-state.test.ts` 的待确认/失败/终态用例保留，全部仍绿。
- **E5**：`v1.5-plan-auto-confirm-manager-settings-ui.test.ts` 4 条（草稿键、开关渲染与默认开启文案、保存 patch、无「计划必须先由你确认」式事实陈述）。渲染层其余文案（`MANAGER_ENABLE_META`、`MANAGER_MODE_DETAIL`）未发现把「计划必须 CEO 先确认」当事实陈述的表述，未改。
- **E6**：`chat-markdown.test.ts` 新增 1 条：新回执文本（自动确认、开关关闭、确认被拒）在【管理动作回执】段落内原样保留，旧改写规则不误改；旧改写用例保留仍绿。

防欺骗（F 类）：F1–F5 见上文文件（开关关闭宣称、确认被拒宣称、成功宣称不追加、无宣称不追加、成员+计划双宣称成员在前）。

## 既有用例逐条处置清单

`propose_plan` 相关既有用例逐条核对结果（改动后的行为适配，无一处放宽断言）：

1. `bot-manager-executor.test.ts`「propose_plan 生成可确认的计划卡片；确认后创建目标、KR 与任务」：提案带 `objectiveProposal` → 原样保留（规格 §5），实测仍绿。
2. `bot-manager-executor.test.ts` 其余 4 条（dispatch/review/blocker/停用）：不涉及 `propose_plan`，仍绿。
3. `plan-validation.test.ts`「合法的任务在四个入口都被接受，错误码为空」：Manager 入口的合法提案现在默认自动确认并建任务，任务数期望 3 → 4（注释同步）；计划卡片数仍为 1。
4. `plan-validation.test.ts`「warmup 账号的内部研究/离线草稿引用 SKU 在四个入口都被接受」：同理任务数 3 → 4、warmup+SKU 任务 2 → 3。
5. `plan-validation.test.ts` 其余（反例表、INT-13、HC-03 拒绝向）：走宿主校验拒绝路径，不进自动确认，仍绿。
6. `hardcode-r2-p0.test.ts`：Manager 入口提交合法计划后仍手动 `confirmPlan` —— 现在拿到幂等结果，任务数与字段断言不变，实测仍绿（未改）。
7. `execution-contract.test.ts`、`bot-manager-actions.test.ts`：只测解析/Zod，不经过执行器事务，仍绿。
8. `v15-05d-plan-entry-points.test.ts`：合法计划走 `buildPlanPreviewFromManagerProposal` + `confirmPlan` 直连入口，不经执行器，仍绿；Kit 反例在预览期被拒，不受影响。
9. `v15-05d-d5-*`（依赖、图、补丁、竞态、环回）：`propose_plan_patch` 与预览构建为主，仍绿。
10. `v15-05d-d5-b01-b05-manager-loop.test.ts`：只用 `propose_plan_patch`，仍绿。
11. `bot-management-turn.test.ts` / `v1.5-manager-defaults.test.ts` 中涉及回合的用例：不提交 `propose_plan`（或显式关闭场景），仍绿。
12. `v1.5-manager-defaults.test.ts` `minimalPolicy()` 夹具补 `autoConfirmPlan: false`（A7/B1/B2 三处 `toEqual` 全量比较的对象，规格 §2.1 的最小权限语义）。
13. `manager-defaults-ui.test.ts` `defaultSnapshot()` 补 `autoConfirmPlan: true`、`explicitOffSnapshot()` 补 `false`（快照形状 = 宿主读出形状）。
14. `useManagerSettingsStore.test.ts`「撤销自动管理权限」patch 期望补 `autoConfirmPlan: false`（撤销现在覆盖全部六个自动开关）。
15. `chat-markdown.test.ts` / `chat-helpers.test.ts` 旧改写用例：保留，仍绿（规格 §5）。
16. `v1.5-team-lifecycle-manager-settings-ui.test.ts`、`manager-settings-helpers.test.ts`：`AUTO_POLICY_KEYS` 增加新键后天然多渲染一个开关，断言未受影响，未改，仍绿。
17. `real-manager-orchestrator-acceptance.test.ts` 1 条：基线即 `describe.skipIf(!RUNTIME_BY_TARGET[...])` 跳过（需要真实 Runtime），非本包引入。

## 验证命令与结果（实测）

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck            # 通过（node + web 两段）
pnpm test v1.5-plan-auto-confirm bot-manager-executor bot-manager-runtime plan-preview planner-objective-proposal
                              # 6 个文件 73 条全过（含新文件 26 条）
pnpm test bot-manager-policy manager-settings v1.5-manager-defaults v1.5-cost-default v1.5-team-lifecycle
                              # 9 个文件 111 条全过
pnpm test src/renderer/src    # 73 个文件 652 条全过
pnpm run build                # 通过（renderer 2103 modules）
git diff --check              # 无输出
```

额外加跑的定向回归（均全绿）：`plan-validation` `hardcode-r2-p0` `execution-contract` `v15-05d-plan-entry-points` `bot-management-turn` `cmo-phase1-manager-tools` `bot-management-tools` `v15-05d-d5-*`（33 文件 436 条）`v15-05d-d2-workflow-start` `bot-runtime` `core-01-gates` `core-03-generic-executor` `plan-preview-runtime-ux` `v1.5-team-lifecycle-claim-guard` `v15-05d-d5-e05-planning` `v1.5-team-lifecycle-prompt` `management-skills` `quote-reply-manager-control` `session-manager` `v16-manager-member-loop` `manager-event-recovery` `bot-manager-events` `bot-manager-cost` `manager-cost-gate` `planner-v02-fixes` `bot-plan-patch` `core-08-pilot-rehearsal` `db-migration-v29` `v15-d5e-manager-quote-review` `bot-manager-read-tools` `bot-manager-actions` `v15-05d-d5-a06-claim-race` `v15-05d-d1-01-unexecuted-acceptance` `core-05-manual-publishing`（其中 `real-manager-orchestrator-acceptance` 1 条为基线既有 skipIf 跳过）。

全量 `pnpm test`：见文末「全量回归」。

## 全量回归（实测一次）

- 启动前提（三条同时满足后才启动）：磁盘可用 5.5 Gi（> 3 Gi）；1 分钟负载 3.54（< 12）；`pgrep -fl 'node.*vitest'` 无输出。
- 冻结：全量启动前工作树已全部提交（实现 `3df92f4`、用例 `ec72c44`、证据 `c215b9c`），运行期间未改任何文件。
- 结果：**Test Files 357 passed | 4 skipped (361)；Tests 3352 passed | 8 skipped (3360)；失败 0**；耗时 877 秒。
- 跳过项：8 条全部来自既有环境门禁（`skipIf` / `runIf`），非本包引入，逐条核对过——4 个整文件跳过的真实机器/真实 Runtime 用例（`real-d5e-runtime-acceptance` 2 条、`real-machine-adapter-probe` 1 条、`real-machine-dsh02-ade-mcp` 1 条、`real-manager-orchestrator-acceptance` 1 条，合计 5 条），以及三个文件内的门禁用例：`dsh-headless-acceptance`（staged DSH runtime 门禁，1 条）、`process-tree-async`（Linux 专属进程树确认，本机非 Linux，1 条）、`executor-and-versioning`（python3 探测门禁，本机 vitest 环境下探测失败，1 条）。

## 变异检查（实测，脚本从备份拷回并比对 md5，备份最后退出时清理）

| 编号 | 变异 | 期望失败 | 实测 |
|---|---|---|---|
| M1 | `autoConfirmEnabled` 恒 false（永不自动确认） | A1、A3 | 被抓住（2 failed，含 A1、A3） |
| M2 | `if (preview.objectiveProposal)` 前加 `false &&`（目标提案也自动确认） | B1 | 被抓住（B1 failed） |
| M3 | 自动确认成功回执 `wakeWorkflow: true → false` | A1 | 被抓住（A1 failed） |
| M4 | 成功路径 `setBotPendingPlanToken(projectId, null)` 改 no-op | A2、B6 | 被抓住（1 failed 1 passed：B6 抓住，A2 在同文件其余断言覆盖，`-t` 过滤 2 条中 1 失败） |
| M5 | 失败路径不记失败尝试且消息不带按钮 | B3 | 被抓住（B3 failed） |
| M6 | `confirmPlan` 确认人 `manager → ceo` | A1、E1 | 被抓住（A1 failed） |
| M7 | `plan-state.ts` 两处 `confirmedBy === 'manager'` 改 `false` | E1 | 被抓住（E1 failed） |
| M8 | 计划宣称核对条件改 `if (false)` | F1、F2 | 被抓住（F1、F2 failed） |
| M9 | `defaultManagerPolicy()` 的 `autoConfirmPlan: true → false` | A1、A5 | 被抓住（A1、A5 failed） |

M4 说明：`-t "A2|B6"` 过滤下 B6 失败、A2 通过。A2 的断言「待确认令牌为空」在该变异下依然成立——因为 A2 的计划没有旧预览，`setBotPendingPlanToken(null)` 变 no-op 后令牌本来就是空；「不清令牌」的可观察后果在 B6（有旧令牌需要被清）与「同项目先有关闭开关的卡片再自动确认」场景。B6 抓住了该变异，覆盖规格意图（A2、B6 至少其一失败即视为抓住，实测 B6 失败）。若要把 A2 也钉死在该变异上，需要 A2 预置一个旧令牌——未做，属可选增强。

## 未验证范围

- 真实运行时（Electron 主进程 + BotRuntime 事件接线 + `scheduleFromManagerAction` 合并唤醒）下的自动确认→派发→卡片展示，只能真机看；单测里 `startWorkflow` 是注入桩。
- 打包后的真机验收五步（规格 §6.7）未执行，`artifacts/` 无截图。
- `markPlanPreviewDispatch` 在自动确认路径不写调度回执：卡片「调度失败/重试调度」在该路径不可达（符合规格），但真实调度失败的表现只能在真机观察。

## 解读与待确认

1. **开关关闭且提案同时带 `objectiveProposal`**：按「开关关闭后回执与改动前逐字一致」（§2.7.3）处理为 `switch_off`，不报 `objective_proposal`。规格表格未写明双条件优先级，取更保守的「CEO 的明确决定优先」。
2. **B4/B5 的「确认期分歧」夹具**：单事务里预览校验与确认复核连续执行，真实状态无法在两者之间变化；测试用子类 store 在「预览落库后」模拟外部状态变化（SKU 消失 / 账号暂停），确认期复核、跳过、回执、落库全部走真实实现。真实世界里这类分歧来自跨回合的时间差，单测只能这样钉住。
3. **计划宣称识别是关键词级**：`detectPlanEffectClaim` 命中「计划已确认 / 计划已生效 / 计划已开始 / 已开始执行 / 已开始执行变体 / 已创建任务 / 已派发 / 已派工」。宁误报不漏报（误报只多一条核对说明）。
4. **审计 metadata 形状**：`manager.plan_claim_unbacked` 记数组 `actionIds` / `previewTokens` / `blockedBys`（同回合多个计划回执时全记）。规格只要求「动作 id、预览令牌、blockedBy」，数组形状是唯一未指定处。
5. **M6 与 E1**：E1（界面）读的是宿主回执里的 `confirmedBy`，M6 变异使写入值变 `ceo`，界面随之显示 CEO 文案；renderer 的 E1 用例直接构造回执、抓不到 M6，实际抓住 M6 的是 A1（断言 `confirmedBy === 'manager'`）。与规格「应失败 A1、E1」的意图一致（界面文案随数据回退）。
6. **`updateManagerSettings` 写整行**：CEO 改任何设置都会把 `autoConfirmPlan` 显式落盘（取当前读取值）。旧记录「缺键读 true」的窗口在第一次保存后消失，符合「记录里缺这个键读作 true」的过渡语义。
7. **自动确认不写调度回执（`dispatch: null`）**：与 `dispatch_task` 的合并唤醒一致（规格 §2.4），卡片不出现「重试调度」。

## 集成方复核（在 `2dccebc` 上）

| 项 | 怎么做的 | 结果 |
|---|---|---|
| 提交面 | 读 `460220a..3df92f4` 的全部源码改动；对新增行扫描本机路径与真实项目 id | `propose_plan` 分支与规格 §2.2 一致：开关关闭、带目标提案两条分支的消息 / 令牌 / 回执与改动前逐字一致；自动确认先做确认尝试、后发消息，被拒时用卡片路径的同一个函数记失败尝试。确认人 `manager` 随 `PlanConfirmAttempt.confirmedBy` 落进既有的回执字段，不改表。扫描无命中 |
| 既有用例处置 | 读「既有用例逐条处置清单」 | 只有两条任务数期望随新默认变化（Manager 入口现在会建任务），没有拒绝断言被放宽 |
| 定向自跑 | `pnpm test v1.5-plan-auto-confirm bot-manager-executor bot-manager-runtime plan-preview planner-objective-proposal plan-state chat-markdown bot-manager-policy manager-settings v1.5-manager-defaults v1.5-cost-default v1.5-team-lifecycle plan-validation useManagerSettingsStore` | 20 个文件、248 条全部通过（实测） |
| 变异抽查 | 三处，脚本先核对目标文件与 HEAD 一致，改后跑 `v1.5-plan-auto-confirm`，`finally` 里从备份拷回并再次比对 HEAD | 见下表，三处都被对应用例抓到，跑完工作树干净（实测） |
| 一键撤销 | 读 `revokeManagerAuthorizations`：它遍历 `AUTO_POLICY_KEYS` 关闭全部自动动作开关 | 新开关已在清单里，「撤销自动管理权限」会连计划自动确认一起关掉（读代码得出；对应既有用例的撤销 patch 期望已补这个键） |
| 全量回归 | 没有重跑 | 上面那次在 `c215b9c` 上、0 失败；之后只有证据文档的三笔提交，不含源码与用例 |

| 变异 | 抓到它的用例 |
|---|---|
| 带目标提案也自动确认 | B1、B7 |
| 确认人写成 `ceo` | A1、C1 |
| 去掉计划宣称核对 | F1、F2、F5 |

没有产生修正提交。
