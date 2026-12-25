# Manager 能力默认解锁 规格 V0.1

状态：规格定稿，待开发。开发基线：组队包（`docs/TK_MONEY_V1.5_MANAGER_TEAM_LIFECYCLE_SPEC_V0.1.md`）复核落地后的分支头。本文行号以 dev `d732fc4` 为参照，组队包新增处单独注明。

## 0. 一页看懂

**决定**（用户，2026-12-25）：

- 「启用 Manager」与「允许 Manager 自动组队」默认应该开启。
- 「我们应当先充分论证 Agent 协作的能力，然后再根据具体情况做限制，我期望测试过程中是能力解锁版本，而不是限制版本，其他地方也是类似，不要担心成本和风险。」

所以本包把 Manager 的**全部自动动作**翻成默认开启：启用 Manager、自动派发、自动重排、自动复审、自动恢复、自动组队，两个上限取正数（恢复 3 次、累计新增任务 20 个）。

**现状（读代码）**：默认值只有一处出处——`src/utility/db/manager-policy.ts` 的 `defaultSettings()`。项目没有设置记录时返回 `enabled: false` 与 `DEFAULT_MANAGER_POLICY`（四个自动执行开关全关、两个上限为 0）。项目创建不写设置记录，所以「从没保存过 Manager 设置的项目」全部走这个默认。界面没有自己的默认值（`managerDraftFromSettings` 直接取 `settings.enabled`）。

**上限为 0 的实际含义**（读代码）：`resolve_blocker` 在 `used >= maxRecoveryAttempts` 时拒绝，0 即一次也不能恢复；`qualityReworkLimitReason` 在 `retryCount >= maxRecoveryAttempts` 时停止自动返工，0 即必需质检的验收退回一次就直接进人工处理；计划补丁的 `add_task` 在 `used + addCount > maxAdditionalTasks` 时拒绝，0 即不能新增任务。

**真机库核对**（2026-12-25，只读查询 `ade.sqlite`）：唯一项目没有 `manager_settings:` 记录，零条 `manager.settings_updated` 审计，零条 `member_work_turns`，零条 `manager_events`，`project_cost_authorizations` 为空，零个进行中的经营目标。翻转后该项目直接是全部解锁的状态：没有历史积压会被补跑，也不会触发空闲唤醒。

**不动的部分**：费用门禁、四类受保护操作（发布 / 扣费 / 改预算 / 改目标）、既有确定性护栏。理由见 §5。

本规格取代 Manager 规格 V1.1 §5 里「默认 enabled=false、策略全关」的表述。

## 1. 目标与非目标

目标：

- 新项目与从未保存过 Manager 设置的项目：启用 Manager，六个自动动作开关全开，两个上限为 3 与 20。
- 显式关闭过的不受影响（存值优先）。
- 费用门禁与四类受保护操作不变：默认解锁不等于可以花钱或对外发布。
- 界面文案与新默认一致。

非目标：

- 不改任何门禁逻辑（费用、Runtime、预算、工具范围），不改受保护操作的授权规则。
- 不改既有确定性护栏（`MAX_NEEDS_HUMAN_PER_RUN`、连续失败上限等）。
- 不迁移存量数据，不升 `SCHEMA_VERSION`。
- 不删经典对话路径：Manager 关闭时的行为原样保留，仍是可选项。

## 2. 设计

### 2.1 读取规则（`src/utility/db/manager-policy.ts`）

`getManagerSettings` 按记录状态分三种情况：

| 记录状态 | `enabled` | 六个自动动作开关 | 两个上限 |
|---|---|---|---|
| 没有记录 | **true** | **全 true** | **3 / 20** |
| 有记录，且是合法 JSON 对象 | 存值 | 存值是布尔则用存值；`autoTeamMemberLifecycle` **键缺失则 true**；其余五个与两个上限严格按存值 | 存值；缺失或非法取最严格（0） |
| 记录损坏（空白、非 JSON、非对象、数组） | false | 全 false | 0（最小权限） |

说明：

- 「`autoTeamMemberLifecycle` 键缺失则 true」：这个键在组队包之前写不进记录，旧记录缺它只说明 CEO 当时没有机会表态。
- 旧记录里另外五个开关与两个上限一定有存值（`updateManagerSettings` 每次写整行），**按存值**。保存过设置的项目不随本次默认值变化。
- 记录损坏仍按最小权限回落，保持文件头「任何解析失败或非法字段都退回最严格取值，绝不放宽权限」的承诺。

实现要求：

- 新增导出常量与函数，`defaultSettings()` 用它们：

  ```ts
  export const DEFAULT_MANAGER_ENABLED = true
  export const DEFAULT_MAX_RECOVERY_ATTEMPTS = 3
  export const DEFAULT_MAX_ADDITIONAL_TASKS = 20
  export function defaultManagerPolicy(): ManagerPolicy // 六个开关全 true，两个上限取上面的常量
  ```

- **不要**把解锁后的值写进 `shared/manager-contracts.ts` 的 `DEFAULT_MANAGER_POLICY`。那个常量是 `resolveManagerPolicy` 的最小权限基底（`src/utility/bot/manager-policy.ts:53`、`:95`），「项目归属无效时固定返回默认最小权限」靠它成立。把它的注释从「未配置时默认全关」改成「最小权限：项目归属无效、记录损坏、策略缺省时的合并基底；产品默认见 `db/manager-policy.ts`」。
- 损坏记录单独走最小权限回落，不要调用 `defaultSettings()`。
- `policy` 容器非法（不是对象）时，整个策略按最小权限。
- `updateManagerSettings` 的写回不变。默认项目只改一个开关再保存，其余默认值被原样写进记录。

### 2.2 界面文案（`src/renderer/src/lib/manager-settings-helpers.ts`）

- `MANAGER_ENABLE_META.impact` 改为：`默认开启。开启后，本项目的对话与后台事件走 Manager 回合；自动动作（派发、重排、复审、恢复、组队）默认可用，可在下方逐项关闭。关闭后回到原有对话意图路径。启用本身不授权任何花费：模型调用以费用授权为准；对外发布、实际扣费、预算变更与主要目标变更永远不会自动执行。`
- `MANAGER_POLICY_META` 五个开关的 impact 都以「默认开启。」开头；把「开启后……」「关闭时……」这类暗示默认关的措辞改掉，门禁说明保留。
- `MANAGER_MODE_DETAIL.enabled`：「每项自动动作仍需单独开关」不再准确，改为「自动动作默认开启，可逐项关闭；对外发布、实际扣费、预算变更与主要目标变更永远不会自动执行」。
- `src/utility/bot/creation-claim.ts` 的 `MEMBER_CLAIM_HOST_NOTE`（组队包的宿主核对说明）写着「需要 CEO 在项目设置里开启 Manager 与「允许 Manager 自动组队」」。默认开启后这句不再准确，逐字改为：
  `【宿主核对】本回合没有生效的创建或停用执行成员的宿主回执；上文如出现"已创建 / 已加入 / 已停用成员或 Agent"的说法，以本条为准。管家创建或停用成员只有 team_member_invite、team_member_deactivate 两个动作，并且需要项目的 Manager 与「允许 Manager 自动组队」处于开启（两者默认开启，关闭后需 CEO 在项目设置里重新打开）；也可以在「群与成员」面板手动操作。`

  同步更新组队包规格 §2.4 里的原文，以及逐字钉死该常量的用例。`MEMBER_CLAIM_RULE_TEXT` 用在经典对话路径（Manager 处于关闭），不改。
- 全仓检索界面里关于 Manager 是否启用的引导文字（`Manager 未启用`、`请先启用 Manager`、`默认关闭`、`逐项授权` 等）：只在确实关闭时才显示的保持不动；把「默认关闭」「逐项授权」当事实陈述的改掉（`ManagerSettingsSection.tsx` 头部说明「启用后可以对话、查询与提出计划；自动动作逐项授权」就在其中）。逐条写进证据文档。

### 2.3 代码注释

`src/utility/db/manager-policy.ts:5`、`:75`、`src/shared/manager-contracts.ts` 的 `DEFAULT_MANAGER_POLICY` 注释、`src/utility/bot/manager-policy.ts:5`、`src/utility/bot/runtime.ts:1123-1124` 等处写着「默认关闭」「默认全关」，改成与新默认一致。以检索结果为准，逐条列出。

### 2.4 不变量

1. **费用门禁不变**：默认开启的项目，在 CEO 确认费用授权之前，Manager 回合与调度器派发都不产生模型调用。`decideAutomationCost` 拒绝；调度门禁（`src/utility/scheduler/gate.ts`）与 Manager 模型调用共用同一套规则。
2. **四类受保护操作不变**：发布、扣费、预算变更、目标变更在任何策略下都不得自动授权。
3. **既有确定性护栏不变**。
4. 显式关闭的项目，行为与翻转前的「关闭」完全一致：经典对话路径、事件不投递、成员回报标 `unconfirmed_manager_off`。
5. 设置只能由 CEO 改；Manager 没有修改设置的动作。
6. 记录损坏、项目归属无效时一律最小权限。
7. 两个上限是防失控的护栏：默认取正数，CEO 调成 0 即关闭对应能力。

### 2.5 行为变化清单

对「从未保存过 Manager 设置」的项目，翻转前后（读代码）：

| 位置 | 翻转前 | 翻转后 |
|---|---|---|
| `bot/runtime.ts:1125`（`sendCoreInTurnQuoted`） | CEO 消息走经典四意图路径 | 走 Manager 有界回合 |
| `db/manager-event-emit.ts:16` | 管理类事件不入队 | 入队 |
| `bot/runtime.ts:600` `processManagerEventsForAllProjects`（启动约 30 秒后一次、之后每 10 分钟，`utility/index.ts:548`） | 跳过该项目 | 评估空闲事件并处理到期事件 |
| `bot/project-idle.ts:61` | `MANAGER_DISABLED`，不评估 | 评估；同一稳定状态只发一次；没有进行中目标时 `NO_ACTIVE_OBJECTIVE` |
| `okr/service.ts:170` | 指标录入不发管理事件 | 发 |
| `db/member-work-turns.ts:163`、`:186`、`:374` | 成员回报标 `unconfirmed_manager_off`，不发、不补事件 | 标 `pending_manager`，发并补事件 |
| `scheduler/gate.ts:117`、`:201` | `MANAGER_DISABLED` 拦下 | 继续走后面的门禁（运行时绑定、费用授权等） |
| `db/team-member-lifecycle.ts:809` | 提示「Manager 自动执行已关闭」 | 不提示 |
| `utility/index.ts:692` `PROJECT_MANAGER_ENABLED_GET` | false | true |
| `bot/manager-policy.ts:153-199` 授权判定 | 派发、验收、恢复、计划补丁四个动作都因策略被拒 | 默认放行。其余校验原样：任务须在已确认计划内、依赖满足、版本一致、Runtime 与费用门禁 |
| `db/member-execution-control.ts:304` 成员派发 | 抛「未授权自动派发」 | 通过 |
| `bot/manager-executor.ts:894` 与 `db/task-quality.ts:650` 必需质检的自动返工 | 上限 0：验收退回一次就进「需要你处理」 | 最多自动返工 3 次，之后仍进「需要你处理」 |
| 自动恢复（`resolve_blocker`） | 0 次 | 累计最多 3 次 |
| 计划补丁新增任务 | 0 个 | 累计最多 20 个 |

管家在回合里会不会真的使用这些动作由模型决定；这里只保证宿主不再因策略默认值拒绝。「没有可用 Agent」的体验两条路径相同：`runtime.ts:1107` 的 `resolveManagerRuntimeBinding` 在分流之前，没有可用运行时直接回复原因，不调用模型。

### 2.6 既有测试的处置原则

翻转后，依赖「默认关闭」的既有用例会失败。每一条按下列原则处置，逐条写进证据文档：

- 用例验证的是 **Manager 关闭或某个开关关闭时的行为**：在夹具里显式关闭（`updateManagerSettings(store, projectId, { enabled: false })` 或 `{ policy: { autoDispatchApprovedTasks: false } }` 等），断言不动。
- 用例断言的是 **默认值本身**：改成新默认，并保留「显式关闭」的对照断言。
- 界面用例里显式夹具不是在钉默认值，不必动；但要补默认开启的正例。
- 不放宽断言，不用 `it.skip`，不为让用例通过而给任何路径加旁路。

直接钉默认值的已知位置（检索 dev `d732fc4`）：`bot-manager-runtime.test.ts:86`、`:113`；`bot-manager-executor.test.ts:396`；`r4-m4-scheduler-hooks.test.ts:243`；`manager-settings.test.ts:113`、`:200`、`:317`、`:570`、`:599`、`:642`；组队包的 B2 / B4。另有大量用例以 `DEFAULT_MANAGER_POLICY`、`autoDispatchApprovedTasks: false`、`maxRecoveryAttempts: 0` 为夹具——以 `toEqual(DEFAULT_MANAGER_POLICY)` 比较默认值的用例要逐个判断是在钉默认还是在构造「全关」夹具。其余隐式依赖只能靠全量回归发现，所以本包允许工人跑一次全量（见 §4）。

## 3. 用例（必交）

新测试文件 `src/utility/__tests__/v1.5-manager-defaults.test.ts`；界面用例放 `src/renderer/src/lib/__tests__/`。全部断言实际副作用。凡是「默认项目」，用例里不得出现任何启用 Manager 或打开策略开关的步骤。

**A. 默认值与读取规则**

- A1 新项目（无记录）：`enabled === true`；六个开关全 true；`maxRecoveryAttempts === 3`、`maxAdditionalTasks === 20`；`revision 0`、`updatedAt ''`。经 IPC（`PROJECT_MANAGER_ENABLED_GET`）读到 true。
- A2 草稿不产生写入：`managerDraftFromSettings` 后 `enabled` 为 true；`buildManagerSettingsPatch` 返回 `{}`；`isManagerDraftDirty` 为 false。
- A3 显式关闭：`updateManagerSettings({ enabled: false })` 后读回 false、`revision 1`、审计 actor 为 ceo；再打开后读回 true、`revision 2`。
- A4 只改一个开关不动其余：默认项目 `updateManagerSettings({ policy: { autoReviewInternalDeliveries: false } })` 后，该键 false，其余五个开关仍 true、两个上限仍 3 / 20、`enabled` 仍 true。
- A5 旧记录：手写记录 `{ enabled: true, revision: 3, policy: { 四个旧开关、两个上限 } }`，没有 `autoTeamMemberLifecycle`。读到 `autoTeamMemberLifecycle true`、`revision 3`；四个旧开关与两个上限按存值。
- A6 显式关闭组队或派发：读回 false，其余保持默认。
- A7 项目不存在或 projectId 为空：返回最小权限。这是现状行为，钉住它。

**B. 最小权限回落**

- B1 损坏记录（空白串、非 JSON、JSON 数组、JSON 字符串）各一条：`enabled false`，策略全关，上限 0。
- B2 `policy` 容器非法（数组、字符串）：策略全关，上限 0，`enabled` 仍按存值。
- B3 `enabled` 非法取值（`"yes"`、`1`、`null`）：false。
- B4 `DEFAULT_MANAGER_POLICY` 仍是全关与 0；`resolveManagerPolicy` 对不存在的项目返回最小权限。
- B5 `resolveManagerPolicy` 对合法项目、不传 override 时返回解锁后的默认策略。

**C. 门禁与护栏**

- C1 **费用**：默认项目 + 未确认费用授权，Manager 回合不产生模型调用，拒绝原因含 `BILLING_UNCONFIRMED`。先读现有 `bot-manager-cost` 用例与 `manager-cost-gate`，以实际记录位置与措辞为准。
- C2 同一项目确认费用授权后，同样的回合产生且只产生一次模型调用。
- C3 撤销授权后再次被拒，不产生调用。
- C4 **调度器**：默认项目 + 未确认费用授权，调度门禁不放行，拒绝码是运行时 / 费用类而不是 `MANAGER_DISABLED`，无调用。
- C5 **自动派发默认可用，其余门禁原样**：默认项目 + 费用已确认，合法的 `dispatch_task` 不再因策略被拒；同时以下三种仍被拒——任务不在已确认计划内、上游未完成、版本不符。
- C6 **自动复审默认可用，边界原样**：内部交付的 `review_delivery` 不再因策略被拒；发布类任务仍被拒；需要 CEO 人工验收的交付仍被拒。
- C7 **自动恢复默认可用且受上限**：默认项目下 `resolve_blocker(retry)` 第 1 到 3 次放行，第 4 次被拒，理由含「已用 3 / 上限 3」。
- C8 **必需质检的自动返工**：默认上限下，退回 3 次以内不触发「达到返工上限」；达到后进「需要你处理」。
- C9 **新增任务默认可用且受上限**：计划补丁累计新增 20 个以内放行，第 21 个被拒。
- C10 **受保护操作不变**：默认项目下，发布、扣费、改预算、改目标的动作仍是 `approval_required`。照 `v15-05d-d5-a1-manager-patch-authorization` 一类的既有用例写，区别只在「不显式开启任何开关」。
- C11 **组队默认可用**：默认项目 + Runtime 可用 + 预算充足，合法的 `team_member_invite` 不因 Manager 未启用或策略开关被拒，`team_members` 多一行。预检与夹具参照组队包 B3。
- C12 **显式关闭的对照**：关掉派发后 `dispatch_task` 被拒；关掉复审后内部交付的 `review_delivery` 被拒；上限调成 0 后恢复与新增任务被拒。

**D. 行为变化**

- D1 默认项目：CEO 消息走 Manager 回合（出现 `ceo_request` 事件或 Manager 回合记录），不产生经典意图动作。
- D2 默认项目：`emitManagerDomainEvent` 返回 true，`manager_events` 多一行。
- D3 默认项目：成员回合结束后 `confirmation_status === 'pending_manager'`，团队系统事件文本里不带「尚未经 Manager 确认」。
- D4 补确认：在默认项目里直接插入一条 `confirmation_status = 'unconfirmed_manager_off'` 的成员回合行（模拟升级前留下的数据），调用 `replayUnconfirmedMemberWorkTurns` 后返回 1，该行变为 `pending_manager`。
- D5 默认项目被纳入 `processManagerEventsForAllProjects`；项目暂停时不处理。
- D6 **显式关闭不变**：显式关闭的项目上，D1–D3、D5 全部是翻转前的行为（经典路径、事件不入队、`unconfirmed_manager_off`、空闲评估返回 `MANAGER_DISABLED`）。

**E. 界面**

- E1 `MANAGER_ENABLE_META.impact` 与五个开关的 impact 含「默认开启」；不再含与新默认相反的表述。
- E2 `deriveManagerMode`：默认项目未改动的设置为 `'enabled'`。
- E3 设置视图：默认项目全部开关显示为开、两个上限显示 3 与 20；未改动时没有可保存的差异（按 `ManagerSettingsSection` 与 `useManagerSettingsStore` 的现有实现断言）。关掉「启用 Manager」后，差异说明里出现该字段「开启 → 关闭」及 impact 文本。
- E4 `MEMBER_CLAIM_HOST_NOTE` 逐字等于 §2.2 的新原文。

**变异检查必做**。脚本每次从备份拷回并比对 md5，备份只在最后退出时清理；开变异前先确认未变异的树全绿。

| 编号 | 变异 | 应失败 |
|---|---|---|
| M1 | `defaultSettings()` 的 `enabled` 改回 false | A1、D1 |
| M2 | `autoTeamMemberLifecycle` 缺失键回落 false | A5 |
| M3 | 损坏记录改回调用 `defaultSettings()` | B1 |
| M4 | 给 `DEFAULT_MANAGER_POLICY` 加 `autoTeamMemberLifecycle: true` | B4 |
| M5 | `updateManagerSettings` 写回时丢掉 `autoTeamMemberLifecycle` | A4 |
| M6 | 默认策略里把 `autoDispatchApprovedTasks` 置 false | A1、C5 |
| M7 | 界面 impact 文案还原 | E1 |
| M8 | `MEMBER_CLAIM_HOST_NOTE` 还原成组队包的旧文本 | E4 |
| M9 | 两个上限的默认改回 0 | A1、C7、C9 |

## 4. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm test v1.5-manager-defaults v1.5-team-lifecycle manager-settings manager-policy bot-manager
pnpm test src/renderer/src
pnpm run build
git diff --check
```

**本包例外，允许跑一次全量** `pnpm test`：默认值翻转的波及面只能靠全量发现。跑之前冻结工作树；`df -h /System/Volumes/Data` 可用低于 3Gi 先停下报告；出现 ENOSPC 判为环境问题。全量结果（文件数 / 用例数 / 失败 / 跳过）写进证据文档。

## 5. 解读与待确认

1. **范围**：用户说的是「其他地方也是类似」，我把 Manager 的六个自动动作开关与两个上限一起翻成默认开。上限取 3 与 20 是我的选择——它们是防失控的护栏（无限重试或无限加任务是功能问题，不只是成本），不是权限限制。
2. **没有动的三类**，要放开需要用户明确说：
   - 四类受保护操作（发布 / 扣费 / 改预算 / 改目标）。AGENTS.md 与既有规格都规定任何策略下不得自动授权。
   - 费用授权确认。那是 CEO 对真金白银计费方式的确认，不是能力开关。
   - 既有确定性护栏（`MAX_NEEDS_HUMAN_PER_RUN`、连续失败上限等）。
3. **保存过设置的项目保持存值**，哪怕当时的值只是「只改了别的开关」时顺手写下的。真机项目不属于这种情况。
4. **默认开启后的首次启动**：`replayUnconfirmedMemberWorkTurns` 会把遗留的未确认成员回合交给管家补确认；费用未确认时被挡在费用门禁。真机库当前零条。
5. **未验证范围**：管家在全部解锁的真实项目上表现如何（是否主动派发、重排、验收，质量如何）只能真机看。
6. **真机验收**（打包后）：
   1. 真机项目的设置页全部开关显示为开、上限显示 3 与 20，库里仍没有 `manager_settings` 记录。
   2. 确认费用授权后，让管家规划并执行一个小目标：观察它是否自行派发、验收、在失败时恢复。
   3. 未确认费用授权时，被挡的原因对 CEO 可见，且不产生模型调用。
   4. 手动关闭某个开关后对应动作被拒，管家如实转述。

   截图与记录放 `artifacts/`，不入库。

## 6. 与组队包的关系

- 组队包 SPEC 多处写「默认关」（§2.3、B2、B4、§2.5、§5.2），那是组队包交付时的状态。本包落地后以本规格为准。不回改组队包 SPEC 的规范性章节（§2.4 的核对说明原文除外），只在它的状态行加一句指向本规格。
- 两包改同一批文件（`db/manager-policy.ts`、`manager-settings-helpers.ts`），不并行。本包以组队包复核后的头为基线。
