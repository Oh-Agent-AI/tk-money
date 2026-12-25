# 费用授权默认放开 规格 V0.1

状态：规格定稿，待开发。开发基线：默认值包（`docs/TK_MONEY_V1.5_MANAGER_DEFAULTS_SPEC_V0.1.md`）落地后的分支头。本文行号以 dev `d732fc4` 为参照，组队包与默认值包会让部分文件偏移，动手前以实际代码为准。

## 0. 一页看懂

**决定**（用户，2026-12-25）：费用授权也默认放开。这是在我明确提示「放开意味着新项目一绑上运行时就能花钱」之后给出的。

**现状（读代码）**：项目没有费用授权记录时，`getCostAuthorization` 返回「待确认」，`decideAutomationCost` 第一条判断就以 `COST_BILLING_UNCONFIRMED` 拒绝。Manager 模型调用、成员投递、调度门禁、成员邀请的就绪评估、工作流委派都在这一关被挡。升级前就存在的项目，v28 迁移给每个项目打了一行「待确认」记录，效果相同。

**「默认放开」的含义**：没有 CEO 明确决定过的项目，读取时得到一份**默认授权**——状态已生效、按**订阅**语义记账、允许**所有**运行时、不按次数限制。

- 选「订阅」是因为宿主并不知道一个运行时是订阅制还是按 token 计费（读代码确认：运行时注册表与探测器里没有任何计费属性字段），而三种方式里只有订阅语义是诚实的：调用前不预占、实际费用保持「未知」而不是记成 0、不进入待对账。
- 「免费」不合适：它会把可能产生扣费的调用记成 0 费用。
- **代价**：对按 token 计费的运行时，默认授权下应用不设任何上限，也不追踪它的花费。CEO 可以在设置里改成按量付费并给出上限。

**CEO 的三种明确决定照旧优先**：确认过（任一种计费方式）→ 按确认的来；撤销 → 照旧拒绝；重新确认 → 恢复。

**不受影响**（读代码确认）：护栏引擎完全不读取费用授权。生产预算确认、预算熔断、广告投放禁用、首次付费审批、发布审批，这次都不动，并用用例钉住。

本规格取代 `src/shared/cost-authorization.ts` 文件头的第一条不变量（「没有人确认过计费方式的项目，不自动发起任何对外部运行时的调用」）。

## 1. 目标与非目标

目标：

- 没有明确决定过的项目（无记录，或记录是「待确认」）读取时得到默认授权，模型调用不再被费用门禁挡住。
- CEO 的明确决定优先：确认、撤销、重新确认的行为不变。
- 从默认状态撤销必须真的生效。
- 界面如实显示「当前是默认授权」，并能一键换成按量付费或撤销。
- 订阅语义的记账不变量保持：费用记未知、不预占、不算待对账、未扣费时回退当日次数。

非目标：

- 不改护栏引擎的任何判断（生产预算、预算熔断、广告投放、首次付费审批、发布审批）。
- 不改三种计费方式在明确确认下的记账规则。
- 不升 `SCHEMA_VERSION`，不写新迁移，不改表结构（默认授权在读取时计算，不落库；v28 迁移留下的「待确认」行原样保留）。
- 不让宿主去猜运行时的计费属性。

## 2. 设计

### 2.1 默认授权与读取规则

`src/shared/cost-authorization.ts` 新增：

```ts
export function defaultCostAuthorization(projectId: string): CostAuthorization
```

返回：

| 字段 | 取值 |
|---|---|
| `status` | `'active'` |
| `billingMode` | `'subscription'` |
| `allowedRuntimeIds` | `['*']`（通配，见 §2.2） |
| `extraSpendCapUsd` | `0` |
| `currency` | `'USD'` |
| `perCallCap` | `null` |
| `subscription` | `{ source: '默认授权：跟随运行时自带的账号额度', dailyCallLimit: null }` |
| `authorizationId` | `` `default:${projectId}` `` |
| `origin` | `'default'`（在 `COST_AUTHORIZATION_ORIGINS` 里新增这个值；它只在读取时出现，不落库） |
| `decidedAt` / `updatedAt` | `''` |

`src/utility/db/cost-authorization.ts` 的 `getCostAuthorization`：

| 记录状态 | 返回 |
|---|---|
| 没有行 | 默认授权 |
| 行的 `status` 是 `unconfirmed`（不论 origin 是 `migration` 还是别的） | 默认授权。这是「CEO 还没有做过决定」，不是「CEO 决定不授权」 |
| 行的 `status` 是 `active` 或 `revoked` | 按存值 |

`unconfirmedCostAuthorization` 保留：`decideAutomationCost` 对显式传入的「待确认」对象仍然拒绝（防御性，测试直接构造这种对象）。

### 2.2 运行时通配

`decideAutomationCost` 里 `allowedRuntimeIds.includes(runtimeId)` 的判断改为：含 `'*'` 即放行任一运行时，否则按名单。把这个判断做成一个导出的纯函数，另外两处绕过 `decideAutomationCost` 直接读名单的地方也改用它：

- `src/utility/db/team-memory-jobs.ts` 约 945 行（运行时不在名单里就跳过）。
- `src/utility/db/team-work-context.ts` 约 484–501 行（直接读表、无行时自行回退成 `authorizationStatus: 'unconfirmed'`）。改为调用 `getCostAuthorization`，不再自己写默认值。

通配只表示「不按运行时限制名单」；调用仍然只会发生在已绑定的运行时上。

### 2.3 记账

默认授权走的是既有的订阅分支，记账代码不改：

- 调用前写一条 `cost_entries` 凭证，金额为空（未知），`authorization_id` 是 `default:<projectId>`，`cost_source` 是 `subscription`。
- 不写 `production_cost_reservations`。
- 订阅凭证不计入待对账（`hasUnreconciledProductionCost` 已排除）。
- 成员投递未扣费时删除本次凭证，当日次数随之回退。
- `subscriptionCallsToday` 按 UTC 日期键计数；默认授权没有日限额，所以不会触发 `SUBSCRIPTION_QUOTA_EXHAUSTED`。

每一笔默认授权下的调用都带着 `default:<projectId>`，事后可以查清哪些调用是在 CEO 没有单独设过上限时发出的。

### 2.4 撤销与重新确认

现状：`revokeCostAuthorization` 只在 `before.origin === 'none'`（从来没有记录）时插入第一份撤销记录；否则执行 `UPDATE … WHERE status <> 'revoked'`，影响 0 行就直接返回修改前的对象。

默认放开后，没有记录的项目读出来是「已生效 + origin default」。如果这个条件不同步修改，**撤销会影响 0 行并静默失败**——界面显示已撤销，实际调用照发。

要求：默认状态下撤销必须插入 `revoked:<projectId>` 的撤销记录（与原「无记录」分支同样处理），之后读取为已撤销、调用被 `AUTHORIZATION_REVOKED` 拒绝。已有记录时行为不变。重新确认照旧生成新的 `costauth_` 授权 ID 并恢复。

### 2.5 界面（`src/renderer/src/lib/manager-settings-helpers.ts`、`CostAuthorizationSection.tsx`、`useManagerSettingsStore.ts`）

- 默认授权的显示：状态徽标文案「默认授权」，不用「已生效」（那是 CEO 明确确认过的状态）。`COST_AUTHORIZATION_STATUS_LABEL` 不够用时，在辅助函数里按 `origin === 'default'` 区分。
- 状态详情：`当前使用默认授权：所有已绑定的运行时都可以发起调用，按订阅方式记账（实际费用保持未知，不按次数限制，不设金额上限）。要改成按量付费并设上限，在下方确认；要停用，点撤销。`
- `managerBudgetImpactText`：默认授权时写「当前费用授权：默认授权（不设金额上限）。每次调用仍逐次经过费用门禁」。
- 草稿：`costDraftFromAuthorization` 对默认授权构造出订阅方式、额度来源为默认值、每日上限为空；此时草稿没有改动，不强制保存。
- 保存按钮文案：默认授权下是「确认计费方式并替换默认授权」。
- 摘要：`costAuthorizationSummary` 里「授权 ID」显示 `default:<projectId>`，并写明「默认授权，费用保持未知」。
- 改写所有把「必须先确认计费方式，否则不会发起调用」当事实陈述的文案（状态详情、影响说明、组件头部说明、免费确认句的上下文）。只在确实「已撤销」时才成立的表述保留。

### 2.6 其它读取点

- `src/utility/bot/manager-executor.ts` 约 196–227 行：能力自动复用要求费用授权是 active。默认授权是 active，所以默认项目会自动复用已授权的运行时、工作区与浏览器能力。这是预期行为，用例钉住。
- `src/utility/db/team-member-lifecycle.ts` 约 492–553 行与 849–857 行：`COST_BILLING_UNCONFIRMED` 分支与「计费方式待确认」文案在默认项目上不再可达，代码保留。
- `src/utility/db/plan-previews.ts` 约 209–217 行：计划预览的授权修订快照里会出现 `{ authorizationId: 'default:<projectId>', status: 'active' }`。`planner.ts` 约 1867 行确认计划时只拦已撤销，不受影响。
- 调度门禁、工作流委派、成员投递：都经 `decideAutomationCost`，默认项目直接通过，代码不改。

### 2.7 不变量

1. **已撤销即拒绝**：`status === 'revoked'` 时任何运行时、任何模式都不发。
2. **CEO 的明确确认优先**：确认过就按确认的计费方式与上限来，默认授权不再出现。
3. **其余拒绝分支原样**：`billingMode` 为空、运行时不在明确名单里、订阅日限额用完、币种不支持、上限为零、须先对账、单次上限不可信、上限不足——这些与「默认放开」正交，逐条有用例。
4. **护栏引擎不读费用授权**：生产预算确认、预算熔断、广告投放禁用、首次付费审批、发布审批在默认授权下行为不变。
5. **订阅记账**：金额保持未知、不预占、不算待对账、未扣费回退。
6. **按量付费的既有流程不变**：预占、结算、对账。

## 3. 用例（必交）

新测试文件 `src/utility/__tests__/v1.5-cost-default.test.ts`；界面用例放 `src/renderer/src` 对应位置。全部断言实际副作用。

**A. 读取规则**

- A1 新项目（无记录）：`getCostAuthorization` 返回默认授权，逐字段等于 §2.1 的表；`decideAutomationCost` 对任意运行时返回 allowed、mode `subscription`、`reserveUsd 0`、`authorizationId` 是 `default:<projectId>`。
- A2 v28 迁移留下的「待确认」行（直接插入一行 `status='unconfirmed'`、`origin='migration'`）：读取为默认授权。
- A3 明确确认的记录按存值：确认免费 → 读到 free；确认按量（带单次上限与依据）→ 读到按量与上限；此时不再出现默认授权。
- A4 已撤销的记录：读到 revoked，调用被 `AUTHORIZATION_REVOKED` 拒绝。

**B. 门禁在各条链上默认放行**

- B1 Manager 模型调用：默认项目（不确认任何费用授权）→ `authorizeManagerModelCall` 放行；写了凭证行（金额空、`cost_source` `subscription`、`authorization_id` `default:<projectId>`）；没有预占行。
- B2 成员投递：默认项目 → 放行；未扣费时凭证行被删除。
- B3 调度门禁：默认项目 → 不再以 `SCHEDULER_COST_NOT_AUTHORIZED` 等待。
- B4 工作流委派：默认项目 → `costGate` 通过。
- B5 成员邀请：默认项目 → `budgetStatus` 不是 `unconfirmed`。
- B6 记忆抽取任务：默认项目 → 不因授权状态或运行时名单被跳过，且不受配额限制。
- B7 能力自动复用：默认项目 → `projectAuthorizedCapabilityIds` 返回已授权的能力。

**C. 撤销与重新确认**

- C1 **从默认状态撤销**（没有记录的项目）：撤销后库里有一行 `revoked:<projectId>`；读取为 revoked；Manager 调用被拒；审计 `cost.authorization_revoke` 一条。这是本包最关键的一条。
- C2 从「迁移留下的待确认行」撤销：同样生效。
- C3 默认状态下重复撤销：第二次不重复写审计，状态仍是 revoked（沿用既有语义）。
- C4 撤销后重新确认：读到 active、新的 `costauth_` ID；调用恢复。
- C5 已有明确确认记录的项目：撤销与重新确认的行为与改动前一致（对照既有用例）。

**D. 记账**

- D1 默认授权下连续多次调用：`subscriptionCallsToday` 递增；`committedUsd` 不变；没有预占。
- D2 默认授权下的凭证不触发 `hasUnreconciledProductionCost`。
- D3 Manager 调用返回「未扣费」时，默认授权下的凭证按既有订阅语义处理，不留下错误金额。

**E. 不受影响的门禁**

- E1 明确按量付费的项目：上限为零 → `CAP_ZERO`；未对账 → `NEEDS_RECONCILIATION`；单次上限不可信 → `CAP_UNTRUSTED`；超上限 → `CAP_EXCEEDED`。各一条（多数已有用例，确认仍在即可，缺失的补）。
- E2 明确确认且名单不含某运行时 → `RUNTIME_NOT_AUTHORIZED`。
- E3 明确订阅且设了日限额，用完后 → `SUBSCRIPTION_QUOTA_EXHAUSTED`。
- E4 默认项目上，花钱类工具仍被护栏拦住：`productionBudgetConfirmed` 为 0 时被拒；`riskLevel === 'spend'` 的工具仍要求 `first_spend` 审批；`ads_spend_execute` 仍无条件拒绝；`riskLevel === 'publish'` 仍要求 `publish_confirm`；预算达 100% 仍要求 `budget_override`。
- E5 `billingMode` 为空的 active 记录仍被拒绝。

**F. 界面**

- F1 默认授权显示「默认授权」，状态详情是 §2.5 的原文；不出现「待确认」。
- F2 草稿：订阅方式、来源为默认值、每日上限为空；`isCostDraftDirty` 为 false。
- F3 保存按钮文案是「确认计费方式并替换默认授权」。
- F4 `managerBudgetImpactText` 与 `costAuthorizationSummary` 在默认授权下的文案。
- F5 已撤销、已明确确认两种状态的文案与改动前一致。

**变异检查必做**。脚本每次从备份拷回并比对 md5，备份只在最后退出时清理；开变异前先确认未变异的树全绿。

| 编号 | 变异 | 应失败 |
|---|---|---|
| M1 | `getCostAuthorization` 无行时仍返回待确认 | A1、B1 |
| M2 | 「待确认」行不再回落默认授权 | A2 |
| M3 | 运行时通配失效 | A1、B6 |
| M4 | 默认状态撤销不插入撤销记录（还原旧的 `origin === 'none'` 条件） | C1、C2 |
| M5 | 把已撤销也当成默认放行 | A4、C1 |
| M6 | 默认计费方式改成 `free` | A1、D1（凭证金额应为空） |
| M7 | 界面把默认授权显示成「已生效」 | F1 |
| M8 | 默认授权加一个日限额 | B1 或 D1（连续调用应一直放行） |

## 4. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm test v1.5-cost-default cost-authorization manager-cost-gate manager-cost v15-05a-delegation-port v15-05d-d5-e03
pnpm test r4-m4-scheduler-hooks r4-m5-recheck-wiring manager-settings v1.5-manager-defaults team-memory
pnpm test src/renderer/src
pnpm run build
git diff --check
```

允许跑一次全量 `pnpm test`（冻结工作树后；磁盘可用低于 3Gi 先停下；ENOSPC 判为环境问题）。

## 5. 既有测试的处置

下列用例钉的是「新项目默认被拒」，按本规格要改。原则不变：验证「被拒时行为」的改成显式撤销的夹具，断言不放宽；钉默认值的改成新默认并保留「已撤销被拒」的对照。逐条写进证据文档。

- `cost-authorization.test.ts`：约 59–71、123–140、159–197、313–422 行各处。
- `manager-cost-gate.test.ts`：约 118–138（回合在调用模型之前被拦下）、518–529（RPC 返回待确认）。
- `v15-05a-delegation-port.test.ts` 约 506–520。
- `v15-05d-d5-e03-team-lifecycle.test.ts` 约 804–817。
- `r4-m4-scheduler-hooks.test.ts` 约 527–546。
- `r4-m5-recheck-wiring.test.ts` 约 344–364。
- `manager-settings.test.ts` 约 118、571。
- 默认值包的 `v1.5-manager-defaults.test.ts`：C1–C4（默认项目未确认费用被拒）改成「显式撤销后被拒」；默认值包规格 §2.4 第 1 条不变量由本规格取代。
- renderer：`cost-authorization-section.test.ts`、`manager-settings-helpers.test.ts`、`useManagerSettingsStore.test.ts`、`project-settings-sections.test.ts` 里的默认快照夹具。

`allowFreeManagerRuntime` 这类测试夹具继续可用（它们显式确认免费授权），不需要动。

## 6. 解读与待确认

1. **统一按订阅语义**：宿主不知道运行时怎么计费，所以默认只能是一种方式。订阅是三者里唯一诚实的。按 token 计费的运行时在默认授权下没有上限——这是用户知情后选的。
2. **读取时回落，不动存量数据**：v28 迁移留下的「待确认」行原样保留，读取时视为「没有做过决定」。想恢复「先确认才能用」的老行为，撤销一次即可。
3. **没有做的**：没有给默认授权设任何金额或次数上限；没有让宿主识别运行时的计费属性；没有改护栏引擎。
4. **未验证范围**：真实运行时在默认授权下的调用与凭证，只能真机看。
5. **真机验收**（打包后）：
   1. 真机项目不确认任何费用授权，直接跟管家对话 → 管家正常回复（之前会被「计费方式待确认」挡住）。
   2. 设置页费用授权区显示「默认授权」及详情。
   3. 点撤销 → 管家调用被拒且原因可见；重新确认 → 恢复。
   4. 生产费用预占里能看到带 `default:` 前缀授权 ID 的凭证，金额为未知。

   截图与记录放 `artifacts/`，不入库。

## 7. 与默认值包的关系

默认值包把 Manager 的自动动作翻成默认开，并保留了「未确认费用授权时不产生模型调用」的用例。本包在其之后落地，把这道门默认打开，并把那几条用例改成显式撤销的对照。两包改同一批文件（`manager-settings-helpers.ts`、若干测试），不并行。
