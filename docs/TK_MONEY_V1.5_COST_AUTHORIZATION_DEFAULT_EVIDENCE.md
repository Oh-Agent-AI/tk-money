# 费用授权默认放开 · 证据文档（V1.5）

规格：`docs/TK_MONEY_V1.5_COST_AUTHORIZATION_DEFAULT_SPEC_V0.1.md`（未改动）。
基线提交：`2c824dd`（分支 `feat/v1.5-cost-authorization-default`，= 默认值包复核后的头 `2f98635` + 本包规格提交）。
本文档区分「实测」（实际运行过的命令与真实输出）、「读代码得出」（静态阅读结论）与「推断」。

## 1. 改动文件

代码（7 个）：

| 文件 | 改动 |
|---|---|
| `src/shared/cost-authorization.ts` | `COST_AUTHORIZATION_ORIGINS` 新增 `default`（只在读取时出现，不落库）；新增 `defaultCostAuthorization`、`COST_RUNTIME_WILDCARD`（`'*'`）与 `isRuntimeAllowedByList`；`decideAutomationCost` 的运行时判断改用通配函数；文件头第一条不变量按规格 §0 改写 |
| `src/utility/db/cost-authorization.ts` | `getCostAuthorization`：无行或行状态为 `unconfirmed`（不论 origin）→ 返回默认授权；`active`/`revoked` 按存值。`revokeCostAuthorization`：插入分支条件从 `origin === 'none'` 扩为 `origin === 'none' || origin === 'default'`（默认状态下撤销落 `revoked:<projectId>` 行）；已有记录的 UPDATE 分支不变。不改表结构，不升 `SCHEMA_VERSION` |
| `src/utility/db/team-memory-jobs.ts` | 运行时名单判断（原 945 行附近）改用 `isRuntimeAllowedByList`；`evaluateQuota` 对 `origin === 'default'` 的订阅语义不设次数限额，不再以「配额未知」跳过（CEO 明确确认的订阅不设日限额时行为不变，见 §7 解读 1） |
| `src/utility/db/team-work-context.ts` | 预算约束块改为调用 `getCostAuthorization`，删除自行读表与「无行回退 unconfirmed」的默认值 |
| `src/utility/bot/manager-executor.ts` | `projectAuthorizedCapabilityIds`：通配名单下授权的运行时按绑定推导（不把 `'*'` 当能力 ID），工作区能力按同一通配口径放行 |
| `src/renderer/src/lib/manager-settings-helpers.ts` | 新增 `costAuthorizationStatusLabel`（默认授权显示「默认授权」，不用「已生效」）；`costAuthorizationStatusDetail` 默认分支为规格 §2.5 原文；`managerBudgetImpactText` 默认分支按规格文案并删除「未确认计费方式时不会发出」的事实陈述；`costAuthorizationSummary` 默认授权加「授权性质：默认授权，费用保持未知」 |
| `src/renderer/src/components/settings/CostAuthorizationSection.tsx` | 徽标与冲突面板标题改用 `costAuthorizationStatusLabel`；保存按钮在默认授权下显示「确认计费方式并替换默认授权」（`saveLabel`） |

`src/renderer/src/store/useManagerSettingsStore.ts` 读代码后未改：保存成功提示的「已生效」只出现在 CEO 确认之后（confirm 产生 `origin: 'ceo'`），默认授权下草稿不脏即不保存的短路（`status === 'active' && !isCostDraftDirty`）已覆盖默认授权。

测试（15 个改动 + 1 个新增）：

- 新增 `src/utility/__tests__/v1.5-cost-default.test.ts`（22 条）。
- 改动：`cost-authorization.test.ts`、`manager-cost-gate.test.ts`、`manager-settings.test.ts`、`r4-m4-scheduler-hooks.test.ts`、`r4-m5-recheck-wiring.test.ts`、`v1.5-manager-defaults.test.ts`、`v15-05a-delegation-port.test.ts`、`v15-05d-d5-e03-team-lifecycle.test.ts`、`v15-05d-d5-e-review-fixes.test.ts`、`v15-d5e-ucr-fix-01-03-04.test.ts`、`cost-authorization-section.test.ts`、`manager-settings-helpers.test.ts`、`useManagerSettingsStore.test.ts`、`project-settings-sections.test.ts`、`v1.5-team-lifecycle-manager-settings-ui.test.ts`（逐条见 §5）。

## 2. 规格 §2 各条落点

| 条目 | 落点 |
|---|---|
| §2.1 默认授权 | `defaultCostAuthorization`：status `active`、billingMode `subscription`、`allowedRuntimeIds: ['*']`、cap 0、USD、perCallCap null、subscription `{ source: '默认授权：跟随运行时自带的账号额度', dailyCallLimit: null }`、`authorizationId: default:<projectId>`、`origin: 'default'`、`decidedAt`/`updatedAt` 空串、不落库 |
| §2.1 读取规则 | `getCostAuthorization` 三分支（无行 / unconfirmed 行 / active·revoked） |
| §2.2 运行时通配 | `isRuntimeAllowedByList` 被 `decideAutomationCost`、`team-memory-jobs`、`team-work-context`（改走 `getCostAuthorization`）、`manager-executor` 四处共用 |
| §2.3 记账 | 代码不改（订阅分支既有语义）；A1/B1/B4/D1–D3 用例钉住：凭证金额空、`cost_source=subscription`、`authorization_id=default:<projectId>`、无预占、不算待对账、未扣费删除凭证回退当日次数 |
| §2.4 撤销与重新确认 | 插入分支条件扩为 `none || default`；撤销记录 `authorization_id=revoked:<projectId>`、`origin: 'ceo'`；已有记录走原 UPDATE；重复撤销不重复写审计；重新确认生成新 `costauth_` ID |
| §2.5 界面 | 见 §1 代码清单后三行；状态详情、影响说明的原文断言在 F1/F4 用例 |
| §2.6 其它读取点 | `manager-settings-service`、`plan-previews`、`planner`（只拦已撤销）、`team-member-lifecycle`（`COST_BILLING_UNCONFIRMED` 分支与文案保留但默认项目不可达）、调度门禁、工作流委派、成员投递：均经 `getCostAuthorization`/`decideAutomationCost`，代码不改；能力自动复用在 `manager-executor` 按通配推导（B7 钉住） |
| §2.7 不变量 | 已撤销即拒（A4/C1）、CEO 确认优先（A3/C5）、其余拒绝分支原样（既有 cost-authorization.test.ts 规则组 + E1/E2/E3/E5 确认仍在）、护栏不读费用授权（E4a–E4c）、订阅记账（D1–D3）、按量流程不变（既有用例） |

## 3. §3 用例对照（新增 `v1.5-cost-default.test.ts` 22 条 + renderer 5 条）

| 用例 | 内容与关键断言 | 位置 |
|---|---|---|
| A1 | 无记录项目逐字段等于 §2.1 表（`toEqual` 全对象）；对名单外运行时 `cli_agy` 放行、mode subscription、`reserveUsd 0`、`default:<projectId>`；库里 0 行 | v1.5-cost-default.test.ts「读取规则」第 1 条 |
| A2 | 直插 `status='unconfirmed'`、`origin='migration'` 行 → 读取为默认授权；库中行原样保留 | 同上第 2 条 |
| A3 | 确认免费读到 free；确认按量（带单次上限与依据）读到按量与上限；名单外运行时仍 `RUNTIME_NOT_AUTHORIZED` | 同上第 3 条 |
| A4 | 确认后撤销读到 revoked 且调用被 `AUTHORIZATION_REVOKED` 拒；直插撤销行同样按存值读出 | 同上第 4 条 |
| B1 | `authorizeManagerModelCall` 放行；凭证金额空、`cost_source=subscription`、`authorization_id=default:<projectId>`；无预占行；审计 `cost.manager_call_allowed` 一条 | 「门禁各链放行」第 1 条 |
| B2 | `authorizeTeamDeliveryCall` 两个不同运行时都放行；未扣费后凭证被删 | 同上第 2 条 |
| B3 | 调度 tick `enqueued=1`，无 `SCHEDULER_COST_NOT_AUTHORIZED` 等待 | 同上第 3 条 |
| B4 | 真实委派端口（AgentSessionService + 假驱动）默认项目执行成功；凭证按订阅语义（金额空、default 授权 ID）、无预占 | 「工作流委派与记忆抽取」第 1 条 |
| B5 | `inviteTeamMember` 的 `budgetStatus === 'ok'`、`reasonCode === null` | 「门禁各链放行」第 4 条 |
| B6 | 记忆抽取（真实 chat 流水与设置，`cli_agy` 通配放行）连续两批都 committed，不因授权、名单或配额跳过 | 「工作流委派与记忆抽取」第 2 条 |
| B7 | 默认项目 + 已验证工作区指纹：`add_task`（requiredCapabilities 在授权集内）直接 applied，不要求人工确认 | 「门禁各链放行」第 5 条 |
| C1 | 从默认状态撤销：库里有 `revoked:<projectId>` 行（`revoked_at` 非空）、读取 revoked、Manager 调用被拒（错误码 `AUTHORIZATION_REVOKED`）、审计 `cost.authorization_revoke` 一条 | 「撤销与重新确认」第 1 条 |
| C2 | 从迁移待确认行撤销同样落行生效 | 同上第 2 条 |
| C3 | 默认状态下重复撤销：审计仍一条、状态 revoked | 同上第 3 条 |
| C4 | 撤销后重新确认：active、新 `costauth_` ID、调用恢复并记账 | 同上第 4 条 |
| C5 | 明确确认（订阅）记录的撤销保留存值、重新确认换新 ID，与改动前一致 | 同上第 5 条 |
| D1 | 连续 3 次调用：`subscriptionCallsToday` 递增、`committedUsd` 恒 0、始终无预占、凭证金额空 | 「记账不变量」第 1 条 |
| D2 | 默认授权凭证不触发 `hasUnreconciledProductionCost` | 同上第 2 条 |
| D3 | Manager 调用未扣费：凭证保持金额未知不记 0；投递未扣费：凭证删除且当日次数回退 | 同上第 3 条 |
| E4a/E4b/E4c | 默认项目上 `first_spend` 审批、`ads_spend_execute` 无条件拒、`publish_confirm`、生产预算未授权的付费预占被拒、预算 100% 触发 `budget_override`（本地工具桩 GuardrailEngine） | 「护栏引擎不读费用授权」3 条 |
| F1/F3/F5 | renderer 组件：默认授权徽标与详情原文、保存按钮「确认计费方式并替换默认授权」、不出现「待确认」「已生效」；已撤销/已确认文案与改动前一致 | cost-authorization-section.test.ts 新增 2 条 |
| F1/F2/F4/F5 | renderer 辅助函数：状态标签、§2.5 详情原文、影响说明、摘要（授权 ID `default:p1`、授权性质）、草稿（订阅、默认来源、空日限）与不脏、撤销/确认对照 | manager-settings-helpers.test.ts 新增 3 条 |
| E1/E2/E3/E5 | 无新用例：既有 `cost-authorization.test.ts` 规则组已逐条覆盖（CAP_ZERO、NEEDS_RECONCILIATION、CAP_UNTRUSTED、CAP_EXCEEDED、RUNTIME_NOT_AUTHORIZED、SUBSCRIPTION_QUOTA_EXHAUSTED、billingMode 为空拒绝），本轮全部原样通过（实测见 §6） |

新用例共 27 条（22 + 组件 2 + 辅助函数 3，其中组件/辅助的 F5 为对照断言）。

## 4. 最关键一处（规格 §2.4）的红→绿记录

按任务书要求，先写 C1/C2/C3 再修撤销。修复前实测（`pnpm test v1.5-cost-default`，未提交状态下运行）：

- C1 失败：`revokeCostAuthorization` 走 `UPDATE … WHERE status <> 'revoked'` 影响 0 行，返回修改前的读取对象（默认授权，`status: 'active'`、`origin: 'default'`）；库中无行、读取仍 active、审计 0 条——与规格预告的「界面显示已撤销，调用照发」一致。
- C2 失败：同上（迁移待确认行原样保留，读取仍回落默认授权）。
- C3 失败：审计 0 条（两次撤销都没有写记录）。
- 同一轮里 A4、E4a、E4c 各有一个用例自身夹具缺陷（A4 直插行主键冲突；E4a 工具桩带了未授权的 `requiredCapability`；E4c `createProject` 返回值漏取 `.id`），先修正夹具再修撤销逻辑，红→绿演示以 C1/C2/C3 为准。
- 修复（插入分支条件 `none || default`）后 22 条全绿。

## 5. 既有用例逐条处置清单（规格 §5）

原则：验证「被拒时行为」的改成显式撤销夹具、断言不放宽；钉默认值的改成新默认并保留对照。

| 文件 / 用例 | 处置 |
|---|---|
| `cost-authorization.test.ts` 规则组（原 59–71、123–140） | 不改：用例直接构造 `status:'unconfirmed'` 等显式对象，`decideAutomationCost` 对显式待确认对象仍拒绝（防御性保留），原样通过 |
| `cost-authorization.test.ts`「新项目没有授权记录…」（原 159–197） | 改为断言读取得到默认授权（逐字段）+ 库中 0 行；确认免费后按确认值生效与审计的断言原样保留 |
| `cost-authorization.test.ts`「按量付费必须带可信的单次上限…」（原 199–227） | 「校验失败后仍待确认」改为「校验失败不落库，读取仍是默认授权」；其余校验断言不动 |
| `cost-authorization.test.ts` 迁移 v28（原 313–422） | 迁移行保留的断言改查库表（`status='unconfirmed'`、`origin='migration'`、note 原文），读取层断言改为回落默认授权；升级后新建项目同样；已确认项目重跑不覆盖的断言原样 |
| `manager-cost-gate.test.ts`「Manager 回合在调用模型之前被拦下…」（原 118–138） | 夹具加显式撤销；错误文案断言改为「费用授权已撤销」「重新确认计费方式与上限」，审计码断言 `AUTHORIZATION_REVOKED`；账上无记录的断言原样 |
| `manager-cost-gate.test.ts`「后台事件与 CEO 请求被拒后都直接转人工…」（原 140–197） | 夹具加显式撤销；「计费方式待确认」文案断言改为「费用授权已撤销」；转人工、待办卡片、确认后可恢复的断言原样 |
| `manager-cost-gate.test.ts` 授权 RPC（原 516–529） | get 无记录的期望从 `{status:'unconfirmed', origin:'none'}` 改为默认授权（active、subscription、`default:<projectId>`）；confirm/revoke 段原样 |
| `v1.5-manager-defaults.test.ts` C1（原 467–486） | 夹具改显式撤销；拒绝原因断言 `COST_AUTHORIZATION_REVOKED`、文案「费用授权已撤销」；不产生模型调用与账目为空的断言原样 |
| `v1.5-manager-defaults.test.ts` C4（原 528–547） | 夹具改显式撤销；`SCHEDULER_COST_NOT_AUTHORIZED` + 「费用门禁拒绝」断言原样（新增撤销原因包含断言） |
| `v15-05a-delegation-port.test.ts` 费用闸门（原 506–520） | 「无记录 → COST_BILLING_UNCONFIRMED」段改为「显式撤销 → COST_AUTHORIZATION_REVOKED」；Runtime 未授权、上限为零、订阅日额度用尽三段原样 |
| `v15-05d-d5-e03-team-lifecycle.test.ts` T12 末段（原 808–821） | 夹具改显式撤销；`budgetStatus === 'unconfirmed'`、讨论路线断言原样，`reasonCode` 改 `COST_AUTHORIZATION_REVOKED` |
| `r4-m4-scheduler-hooks.test.ts`「费用授权未确认时等待不派工…」（原 529–548） | 夹具在物化前显式撤销；`SCHEDULER_COST_NOT_AUTHORIZED`、候选保留、确认免费后可派发的断言原样，新增等待原因含 `COST_AUTHORIZATION_REVOKED` |
| `r4-m5-recheck-wiring.test.ts` 消费前门禁（原 328–368） | 重排：Manager 关闭段原样；「未确认 → 等待」改为「默认授权 + 默认绑定 → 放行」（钉住本包行为）→ 显式撤销 → `SCHEDULER_COST_NOT_AUTHORIZED`、pending、attemptCount 0（原断言保留）→ 确认免费后恢复放行 |
| `manager-settings.test.ts` 新项目读取（原 118–124） | `costAuthorization.status` 期望改为默认授权（active、subscription、`default:<projectId>`）；设置版本与策略断言原样 |
| `manager-settings.test.ts` 设置 RPC（原 581–588） | `costAuthorization` 期望改 `{status:'active', origin:'default', authorizationId:'default:<id>'}`；其余断言原样 |
| renderer `cost-authorization-section.test.ts` 第 1 条 | 改为 F1/F3 默认授权渲染断言（默认徽标、§2.5 原文、替换默认授权按钮、无「待确认」「已生效」）；原「待确认 + 免费分支」保留为防御态对照（显式构造对象，断言原样）；订阅/按量/错误/冲突四条原样通过 |
| renderer `manager-settings-helpers.test.ts` `view()` 夹具 | `unconfirmedCostAuthorization('p1')` → `defaultCostAuthorization('p1')`；显式使用待确认对象的两处（草稿恢复、摘要含「待确认」）保留，钉防御分支 |
| renderer `useManagerSettingsStore.test.ts`、`project-settings-sections.test.ts`、`v1.5-team-lifecycle-manager-settings-ui.test.ts` 夹具 | `view()` 构造里的默认快照换为 `defaultCostAuthorization('p1')`（无状态断言依赖，行为断言不变） |
| `allowFreeManagerRuntime` 夹具 | 不动（显式确认免费授权），相关用例全部原样通过 |
| `v15-05d-d5-e-review-fixes.test.ts` #2（规格 §5 清单外，全量回归暴露） | 「未确认费用授权被 budgetCheck 真实阻断」改为显式撤销夹具（seed 项目撤销后再启动 utility runtime）；blocked + reasonCode 断言原样，其余段不动 |
| `v15-d5e-ucr-fix-01-03-04.test.ts` UCR-FIX-01（规格 §5 清单外，全量回归暴露） | 「计费方式未确认 → 拒绝」改为显式撤销夹具；「未发起调用」、账本不为 uncertain、派发边界、确认后恢复与重放幂等断言全部原样 |

## 6. 验证命令与结果（全部实测）

环境：Node v24.22.3、pnpm 10.34.10（按任务书给定的 PATH 前缀运行，前缀本身不入库）。worktree 的 `node_modules` 缺失，按基线约定重建软链指向主检出（未 `pnpm install`）。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node + web 两个 tsconfig 无错误） |
| `pnpm test v1.5-cost-default cost-authorization manager-cost-gate manager-cost v15-05a-delegation-port v15-05d-d5-e03` | 7 文件 / 106 用例全过 |
| `pnpm test r4-m4-scheduler-hooks r4-m5-recheck-wiring manager-settings v1.5-manager-defaults` | 6 文件 / 90 用例全过 |
| `pnpm test e07-memory team-work-context store-and-guardrails` | 3 文件 / 29 用例全过（记忆任务、工作上下文、护栏既有回归） |
| `pnpm test src/renderer/src` | 73 文件 / 652 用例全过 |
| `pnpm run build` | 通过（main / preload / renderer 三段构建成功） |
| `git diff --check` | 无输出（无空白错误） |
| 全量后修复夹具的复核：`pnpm test v15-d5e-ucr-fix-01-03-04 v15-05d-d5-e-review-fixes` | 2 文件 / 26 用例全过 |
| `pnpm test runtime-cli-lifecycle`（单文件复核上表第三项） | 1 文件 / 15 用例全过 |

## 7. 变异检查（M1–M8，全部实测）

方法：脚本对目标文件先备份并核对 md5 等于 HEAD 版本，逐一注入变异（锚点唯一性由脚本核对），跑目标测试文件记录失败用例，从备份拷回并比对 md5；备份只在脚本最后退出时清理。开变异前树已提交且预检全绿（3 文件 43 用例），结束时 `git status` 确认全部还原。

| 编号 | 变异 | 应失败 | 实测失败（目标用例加粗，其余为连带） |
|---|---|---|---|
| M1 | `getCostAuthorization` 无行时返回 `{...default, status:'unconfirmed'}` | A1、B1 | **A1、B1**，另有 B2/B3/B5/B7/B4/B6/D1/D2/D3 |
| M2 | 「待确认」行直接按存值返回 | A2 | **A2**，另有 C2 |
| M3 | `isRuntimeAllowedByList` 去掉通配分支 | A1、B6 | **A1、B6**，另有其余门禁/记账用例（与 M1 同集） |
| M4 | 撤销条件还原为 `origin === 'none'` | C1、C2 | **C1、C2**，另有 C3 |
| M5 | 读取层把 revoked 行也回落默认授权（`!== 'active'`） | A4、C1 | **A4、C1**，另有 C2/C3/C5 |
| M6 | 默认计费方式改成 `free` | A1、D1 | **A1、D1**（凭证金额不再为 null），另有 A2/B1/B2/B3/D3/B4 |
| M7 | 界面状态标签去掉默认授权分支（显示「已生效」） | F1 | **F1**（组件与辅助函数两条） |
| M8 | 默认授权加日限额 `dailyCallLimit: 1` | B1 或 D1 | **D1**（第二次调用被拒），另有 A1/B2/D3 |

8/8 变异均被用例抓住；每次变异后从备份拷回并核对 md5，最终工作树干净。

## 8. 全量回归（一次，实测）

启动条件（三条同时满足，启动器快照）：2026-12-25T14:18:53Z；磁盘可用 5Gi（> 3Gi）；1 分钟负载 3.40（< 12）；启动前确认无任何 `node (vitest)` 进程在跑（另一包工人的运行已结束）。工作树冻结在 `76beb84`（含代码、用例、证据文档），运行期间未改任何文件。日志与退出码落在 worktree 之外。

结果：**359 个测试文件：352 通过 / 3 失败 / 4 跳过（设计上跳过的真机验收 5 个用例 + 3 个既有 skip，均与本包无关）；3326 个用例：3315 通过 / 3 失败 / 8 跳过**。耗时 938 秒。

3 个失败的逐条处置：

| 失败用例 | 定性 | 处置 |
|---|---|---|
| `v15-05d-d5-e-review-fixes.test.ts` #2（TEAM_SEND 自动 pump 期待 blocked） | 规格 §5 清单漏列的「默认被拒」钉子：夹具无授权记录，默认放开后不再阻断 | 按 §5 原则改为显式撤销夹具；`blocked` + `reasonCode` 断言原样。修复后该文件 14 条全过（实测） |
| `v15-d5e-ucr-fix-01-03-04.test.ts` UCR-FIX-01（费用门禁拒绝时不越过派发边界） | 同上：「计费方式未确认 → 拒绝」的默认被拒前提失效 | 按 §5 原则改为显式撤销夹具；「未发起调用」、账本非 uncertain、确认后恢复、重放幂等断言全部原样。修复后该文件 12 条全过（实测） |
| `runtime-cli-lifecycle.test.ts`「imports a login-shell PATH with a bounded command」 | 与本包无关：该文件与其实现（`runtime/cli-detector.ts`）本包未改动；用例内 fake shell 的 `execFile` 超时仅 1 秒，失败形态（refresh 返回 true 但 PATH 未合入）与负载下超时一致 | 单文件复跑 15 条全过（实测）；全量负载下的顺序/超时敏感，非本包引入，未改动 |

修复两个夹具后，按 §4 分组命令复核相关组（含这两个文件）全部通过；全量只跑了这一次，未重跑。

## 9. 未验证范围与解读待确认

未验证（读代码得出 / 推断，未实测）：

- 真实运行时在默认授权下的调用与凭证（真实 CLI 扣费、真实订阅额度）只能真机验收，对应规格 §6.5 的四条真机步骤；截图按规格放 `artifacts/`，不入库。
- Electron 主进程端到端（IPC 界面交互）未手工操作；界面行为以 SSR 分支渲染与纯函数用例为准。
- `manager-settings-service`、`plan-previews`、`planner` 三个读取点的行为变化由既有用例组（manager-settings、v15-05* 计划相关）间接覆盖，未为默认授权单独立用例（读代码确认它们只透传 `getCostAuthorization` 结果，planner 只拦已撤销）。

解读与待确认：

1. **记忆抽取的配额口径**（`team-memory-jobs.ts` `evaluateQuota`）：规格 §2.2 只要求运行时名单改通配，但 B6 要求默认项目「不受配额限制」。既有用例钉住「CEO 明确确认的订阅不设日限额 → QUOTA_UNKNOWN 跳过」（额度不可观测），为不放宽该拒绝分支，实现按 `auth.origin === 'default'` 放行：默认授权没有可执行的限额，不因「配额未知」跳过；显式确认的行为一字未动。若产品上希望默认授权同样按「配额未知」跳过记忆提炼，改这一处即可回退。
2. **能力复用的通配推导**：默认授权的名单 `['*']` 不落成能力 ID（`'*'` 不是运行时），授权的运行时按项目绑定推导——与规格 §2.2「调用仍只发生在已绑定的运行时上」一致；`manager-executor` 原先把名单逐项当能力 ID 的写法在通配下不可用，改为上述推导（B7 钉住）。
3. **撤销记录的字段**：从默认状态撤销插入的行沿用原「无记录」分支的字段形状（`origin: 'ceo'`、空计费方式、空名单），仅在条件上扩了 `default`；审计 `before.authorizationId` 记的是 `default:<projectId>`（读取值），库里的撤销行 ID 是 `revoked:<projectId>`。
4. **防御态文案**：正常读取不会再产生「待确认」快照；状态详情的待确认文案与组件的待确认渲染保留为防御分支（显式构造对象才可见），其文案改为不再断言「确认之前不会发起任何调用」的全局事实。
5. **`COST_AUTHORIZATION_ORIGINS` 加 `'default'` 但表 CHECK 不变**：库约束仍是 `ceo/migration/none`，`default` 只出现在读取对象里，不落库；未发现会把读取对象原样写回库里的路径（persist 只接受显式输入）。

## 10. 集成方复核（在 `1c68546` 上）

| 项 | 怎么做的 | 结果 |
|---|---|---|
| 提交面 | 读 `2c824dd..1c68546` 的源码改动（授权类型与默认授权、读取回落、撤销分支、两处直接读名单的地方、能力复用、记忆任务配额判断、界面）；对新增行扫描本机路径与真实项目 id | 方向与规格 §2 一致。撤销分支扩成「无记录或默认授权」；记忆任务的默认放行排在「已撤销即拒绝」之后，不绕过撤销；扫描无命中 |
| 既有用例处置 | 读策略类与两条全量后补的夹具修正 | 验证「被拒时行为」的都改成了显式撤销的夹具，断言未放宽；默认值包的 C1、C4 同样改成显式撤销的对照 |
| 定向自跑 | `pnpm test v1.5-cost-default cost-authorization manager-cost-gate manager-cost v15-05a-delegation-port v15-05d-d5-e03 r4-m4-scheduler-hooks r4-m5-recheck-wiring manager-settings v1.5-manager-defaults team-memory v15-d5e-ucr-fix-01-03-04 v15-05d-d5-e-review-fixes runtime-cli-lifecycle` | 16 个文件、237 条全部通过（实测）；`runtime-cli-lifecycle` 单独跑通过，§8 对它的定性成立 |
| 变异抽查 | 三处，脚本先核对目标文件与 HEAD 一致，改后跑 `v1.5-cost-default`，`finally` 里从备份拷回并再次比对 HEAD | 见下表，三处都被对应用例抓到，跑完工作树干净（实测） |
| 全量回归 | 没有重跑 | §8 那次在 `76beb84` 上；之后只有两条用例夹具的修正（各自单文件复跑通过）。最终树 `1c68546` 的全量由叠在它上面的下一个包（计划自动确认）的全量覆盖；合并进 dev 前还会在合并后的树上再跑一次 |

| 变异 | 抓到它的用例 |
|---|---|
| 默认状态撤销不插撤销行（还原成只认「无记录」） | C1、C2、C3 |
| 「待确认」行不再回落默认授权 | A2、C2 |
| 运行时通配失效 | A1、B1–B7、D1–D3（11 条） |

没有产生修正提交。
