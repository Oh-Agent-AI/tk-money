# 宿主策略默认解锁 规格 V0.1

状态：规格定稿并已开发（代码 `83770e7`，用例修正 `a98aacd`；复核与 D-03 追加见证据文档）。2026-12-25 用户确认 D-03 放开，§0、§2.1、§2.6、§3、§6 已同步更新。开发基线：dev `dd05cf0` 之上的规格提交 `807a369`。本文行号以 dev `dd05cf0` 为参照。

## 0. 一页看懂

**依据**（用户，2026-12-25）：测试阶段用「能力解锁版本」，Agent 能力默认开，其他地方也是类似，不要担心成本和风险。

**现状（读代码）**：有四个宿主开关默认关着，关着的原因是评审要求功能「先落地、默认不启用」，不是观察到了具体问题：

| 开关 | 读取位置 | 关着时的效果 |
|---|---|---|
| `ADE_WORKFLOW_KIT_PLANNING` | `src/utility/coordinator/workflow-kit-policy.ts:32` | 计划里不能出现工作流 Kit 任务 |
| `ADE_WORKFLOW_KIT_START` | 同上 `:33` | 已确认的工作流任务不启动，只发一张说明卡 |
| `ADE_WORKFLOW_KIT_TOOLS` | 同上 `:34` | 管家对话里没有四个工作流工具（状态 / 取消 / 决定 / 重试） |
| `ADE_NATIVE_SESSION_HOST_SELECTION` | `src/utility/coordinator/host-native-session-policy.ts:20` | 需要宿主原生会话的任务被拒；不做会话适配器验证 |

另外，管家一个回合的额度是 4 次模型调用 / 6 个工具动作 / 120 秒（`src/shared/manager-contracts.ts:537-542`）。

**本规格做什么**：

1. 四个开关默认打开；显式设置 `0`（或选择策略设 `off`）仍然可以关掉。
2. 工具开关会改变会话适配器指纹，升级后已验证的运行时要按新指纹重新握手。**重新握手自动完成**：规划预检、执行前、打开聊天会话前，发现验证不是当前有效的就自动做一次，不需要用户去运行时设置里手动点「验证」。
3. 回合额度调大到 8 次模型调用 / 12 个工具动作 / 240 秒；长跑总额随之变成 3 倍。事件租约从 5 分钟调到 10 分钟，保持「单回合用不满租约」的余量。
4. 附带修正一处署名：管家建的工单，提交这一步记在管家名下（现在记在 CEO 名下）。

**不动的，以及为什么**：

- **`ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION`**（D-03）：用户 2026-12-25 确认放开，随本包一起默认打开；显式 `0` 可以关掉。它不绕过任何费用门禁。见 §2.1。
- **成员工具白名单**（`team_member_invite.tools` 只接受四个只读 id）：不动。它只是邀请记录里的元数据，成员回合和会话装配都不读它，放宽不会给成员任何真实权限，只会让界面显示一些其实没授予的工具。真正的边界是执行授权（`src/shared/execution-authorization.ts`）和工作区授权（`src/shared/workspace-task-authorization.ts`），本包不碰。
- **浏览器来源批准**：AGENTS.md 写明要 CEO 批准，不动。
- **能力护照 fail-closed**、**工作流启动要求的项目授权清单与审批点**、**委派费用门禁**：不动，用例钉住。
- **`maxCostUsd: 0`**：不动。它的含义是「回合不设费用上限」，花钱仍然只由项目费用授权管。

**随之默认可达的已知缺口（06A，未修）**：宿主崩溃重启后，结果不明的调用会被重新执行——免费、订阅、以及内容不可解析的按量付费都会另起运行并再次调用 Agent。带不可逆外部效果的自动重跑本来就关着，所以后果是重复调用 Agent（多花时间和额度），不是重复对外动作。依据：`docs/TK_MONEY_V1.5_MANAGER_WORKFLOW_INTEGRATION_SPEC_V1.0.md` §（WF-17 归入 06A）。

## 1. 目标与非目标

目标：

- 新装和没有显式设置这些环境变量的项目，工作流 Kit 与原生会话选择默认可用。
- 升级后已验证的运行时自动按新指纹重新握手，用户不需要手动操作。
- 显式关闭的行为与改动前逐字一致（仍有办法关掉）。
- 回合额度更大，续跑、检查点、租约围栏这些既有机制原样工作。

非目标：

- 不改工作流 Kit 本身的校验、启动授权、审批点、费用门禁。
- 不改会话适配器的探测方式、验证有效期（24 小时）、失败重试窗（5 分钟）、护照判定。
- 不修 06A。
- 不改管家设置（`manager-policy.ts`）与设置界面。

## 2. 设计

### 2.1 开关读取规则

`workflowKitPolicy()`（`workflow-kit-policy.ts:30-36`）：

| 环境变量取值 | 改动前 | 改动后 |
|---|---|---|
| 未设置或空串 | `false` | **`true`** |
| `'1'` | `true` | `true` |
| `'0'` | `false` | `false` |
| 其它值 | `false` | `false`（未知取值一律按关闭处理） |

`hostNativeSessionPolicy().selection`（`host-native-session-policy.ts:20`）：

| 环境变量取值 | 改动前 | 改动后 |
|---|---|---|
| 未设置或空串 | `off` | **`when_verified`** |
| `'when_verified'` | `when_verified` | `when_verified` |
| `'off'` | `off` | `off` |
| 其它值 | `off` | `off` |

`ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION`（D-03；用户 2026-12-25 确认放开，原先写的是「留给尚未拍板的 D-03、默认关」）：

| 环境变量取值 | 改动前 | 改动后 |
|---|---|---|
| 未设置或空串 | `false` | **`true`** |
| `'1'` | `true` | `true` |
| `'0'` | `false` | `false` |
| 其它值 | `false` | `false` |

它只放宽「预估费用大于 0 的任务不自动选原生会话车道」这一条车道选择检查，只对执行契约明确需要原生会话的任务生效（通用 Agent 的受限工具预算，或受控的浏览器研究；纯文本推理任务不经过这里）。纯函数 `selectHostExecutionRuntimeMode` 保持「调用方必须明确说可以」——没有传这个标志时照旧拦截；产品默认由 `hostNativeSessionPolicy` 读取后在 `plan-validation.ts` 传入。两处拒因文案同步改成如实的「已被显式关闭」，不再写「默认保守关闭」「D-03 未拍板」。

两个文件的头注释（「配置位，不改变产品默认值」）同步改写，说明现在的产品默认与显式关闭的方法。

### 2.2 指纹变化与自动重新握手

**事实（读代码）**：

- 工具开关打开后，会话适配器指纹的工具名单多四个工作流工具，`configDigest` 随之变化（`src/utility/agent-session/service.ts:3421-3441`、`session-adapter-verification.ts:128-143`）。
- 已验证记录存在 `runtime_adapter_observations`，只按指纹匹配。摘要对不上的旧记录保留，但不再算「当前」（`freshSessionAdapterVerification`，`session-adapter-verification.ts:167-178`）。
- 验证不是当前有效时：开了工作记忆的交互会话退回临时会话（`resolveSessionPersistence`，`service.ts:3302-3311`）；委派候选报 `SESSION_ADAPTER_NOT_VERIFIED`（`workflow-agent-delegation.ts:616-635`）。
- `ensureSessionAdapterVerified`（`session-adapter-verification.ts:293`）现在只有两个调用点：规划预检（`planner.ts:1586`）和执行前（`task-executor.ts:877`）。选择策略关闭时它直接跳过（`skipped_policy_off`）。它自带去重（同指纹并发只握手一次）、有效期与失败重试窗。

**要求**：

1. 选择策略默认打开后，规划预检与执行前的既有调用点开始真正握手，代码不改。
2. **打开交互会话之前也做一次**：在 `service.ts` 约 3177 行计算会话持久化模式之前，如果这个会话是长期交互线程、项目开了工作记忆、运行时支持会话，就先 `await ensureSessionAdapterVerified({ service, store, runtimeId })`，再计算持久化模式。结果是：
   - 握手通过 → 常驻会话；
   - 握手失败或进行中（受既有的探测超时约束）→ 临时会话，原因照既有口径留在验证记录里；
   - 选择策略显式关闭 → 不探测，行为与改动前一致。
3. 不新增探测方式，不改探测发出的内容。注意一个实际代价（读代码注释）：常驻驱动（ACP 等）的握手是零提示词的协议握手；可续接的命令行运行时（`cli_zcode`）的探测会发两条只读提示词、消耗该运行时的少量额度，同一指纹 24 小时内只做一次。
4. 升级后的用户可见结果：第一次打开聊天或第一次规划 / 执行时自动重新握手一次；握手通过后委派与常驻会话恢复。不需要用户去运行时设置里点「验证」（那个入口保留）。

### 2.3 规划与启动开关

默认打开后：计划里可以出现工作流 Kit 任务项，校验（目录核对与静态试算，`plan-validation.ts:372-374`）不变；已确认的工作流任务可以启动，启动要求的项目授权清单（`workflowAuthorityFor`，`src/utility/index.ts:368-373`）与审批点不变。显式 `0` 时，拒绝文案与说明卡文案沿用现有的（`src/shared/execution.ts:776`）。

### 2.4 回合额度与事件租约

| 常量 | 位置 | 改动前 | 改动后 |
|---|---|---|---|
| `DEFAULT_MANAGER_TURN_BUDGET.maxModelCalls` | `manager-contracts.ts:538` | 4 | **8** |
| `…maxToolActions` | `:539` | 6 | **12** |
| `…maxWallClockMs` | `:540` | 120_000 | **240_000** |
| `…maxCostUsd` | `:541` | 0 | 0（不变） |
| `DEFAULT_MANAGER_LONG_RUN_TOTAL_BUDGET` | `manager-longrun.ts:36-41` | 12 / 18 / 360_000 | **24 / 36 / 720_000**（仍是单回合的 3 倍） |
| `DEFAULT_MANAGER_EVENT_LEASE_MS` | `src/utility/db/manager-events.ts:27` | 5 分钟 | **10 分钟** |

- 长跑总额是按单回合额度算出来的，不用单独改数字；`manager-longrun.ts:31-35` 的注释同步。
- **租约为什么要调**：单次模型调用上限 60 秒（`MANAGER_TIMEOUT_MS`，`manager-runtime.ts:122`）。墙钟上限是在两步之间检查的，最后一次调用可以在第 239 秒开始再跑 60 秒，一个回合实际最长约 300 秒——正好等于现在的 5 分钟租约，一点余量都没有。改动前是 180 秒对 300 秒。调到 10 分钟恢复余量。用例钉住「单回合墙钟上限 + 单次调用超时 < 事件租约」。
- 额度不是策略指纹或配置指纹的一部分（`manager-longrun.ts:82-95`），已有的长跑检查点不会被拒绝，按新的总额续算。
- 管理工具的预取预算跟随 `maxToolActions`（`manager-runtime.ts:305-307`、`management-tools.ts:60`），随之变成 12。
- 事件重试次数（3）、事件窗口（10 分钟）、回合串行门不变。

### 2.5 附带修正：工单提交的署名

管家建单（`src/utility/bot/operating-tools.ts:149` `proposeWorkOrder` → `createWorkOrderAction`，`src/utility/db/work-order-actions.ts:102-148`）在同一事务里建提案并提交，提交一步的 actor 缺省是 CEO（`team.user.id`，`work-order-actions.ts:143`）。改成：管家路径传 `actor: 'manager'`，转换记录如实记在管家名下。CEO 手工建单不变。工单的确认仍由 CEO 做（确认是接受基线、让里面的授权承诺生效），不动。

### 2.6 不变量

1. **显式关闭即原样**：三个工作流开关设 `0`、选择策略设 `off` 时，指纹、拒绝文案、探测跳过，以及工作流任务项与启动的处理，都与改动前一致。
2. **护照 fail-closed**：没有宿主验证记录或护照未验证，原生会话任务照旧被拒（`src/shared/execution.ts:326`）。
3. **付费车道门只在显式关闭时拦**：`ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION=0` 时，预估费用大于 0 的任务照旧被拦（`src/shared/execution-routing.ts:84-92`）。默认放开后这类任务可以被选上原生会话车道，但能力护照没有验证 native_session 时照样被拒；费用门禁与预算授权照常生效。
4. **工作流启动的授权与审批不变**：没有项目授权清单不启动；审批点照旧停靠。
5. **委派费用门禁不变**：费用授权已撤销时工作流委派被拒。
6. **不静默降级**：需要原生会话的任务在验证不过时上浮拒因，不改写成别的执行方式。
7. **额度只是上限**：`MANAGER_BUDGET_EXHAUSTED` 时的交代（未执行动作记下来、续跑沿用原授权）不变；`maxCostUsd` 为 0 仍表示不按费用限制，正数仍是上限。

## 3. 用例（必交）

新测试文件 `src/utility/__tests__/v1.5-host-policy-defaults.test.ts`。全部断言实际副作用。环境变量相关的用例必须自己设置并在结束后还原，不依赖进程的实际环境。

**A. 默认值**

- A1 `workflowKitPolicy()`：未设置时三项为真；`'0'` 为假；`'1'` 为真；其它值为假。
- A2 `hostNativeSessionPolicy()`：未设置时选择策略为 `when_verified`；`'off'` 为 `off`；未知值为 `off`；付费自动化未设置或空串为真、`'1'` 为真、`'0'` 与未知值为假。
- A3 回合额度默认 8 / 12 / 240_000 / 0；长跑总额 24 / 36 / 720_000 / 0；事件租约 600_000。

**B. 指纹与重新握手**

- B1 默认（工具开关打开）时指纹含四个工作流工具名，`configDigest` 与关闭时不同；显式 `0` 时与改动前的口径逐字相同。
- B2 旧摘要的已验证记录在新指纹下不算当前（既有用例保留）。
- B3 规划预检：旧摘要记录 + 新指纹 → 自动握手、记录被替换、之后委派候选不再报 `SESSION_ADAPTER_NOT_VERIFIED`。
- B4 执行前复核：同上。
- B5 **打开交互会话前**：项目开了工作记忆、验证不是当前有效 → 握手被触发一次；通过后会话是常驻的。
- B6 握手失败 → 临时会话，验证记录里有失败原因；5 分钟内再开会话不重复探测。
- B7 同指纹并发打开两个会话只握手一次。
- B8 选择策略显式 `off`：三个入口都不探测（`skipped_policy_off`），交互会话按改动前的方式决定模式。

**C. 工作流 Kit**

- C1 规划默认开：含工作流任务项的提案通过校验；显式 `0` 时被拒，文案正确。
- C2 启动默认开：已确认的工作流任务可以启动；显式 `0` 时不启动、只发说明卡。
- C3 工具默认开：四个工具在工具面，调用可用；显式 `0` 时不在工具面，调用被拒并写审计。
- C4 默认开时没有项目授权清单仍不启动。

**D. 额度与租约**

- D1 默认额度数字；12 个工具动作耗尽时的停止原因归类正确。
- D2 不变量：单回合墙钟上限 + 单次调用超时 < 事件租约。
- D3 旧检查点在额度变化后仍可续跑，按新总额计算剩余。
- D4 `maxCostUsd` 为 0 不按费用限制、正数是上限（既有用例保留，确认仍通过）。

**E. 护栏不变**

- E1 付费任务默认可以被选上原生会话车道（护照已验证）；护照未验证时照样被拒；显式 `ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION=0` 时被拦。
- E2 没有验证记录或护照未验证时原生会话任务被拒，拒因上浮。
- E3 费用授权已撤销时工作流委派被拒。
- E4 显式契约要求原生会话而不可用时，不改写成别的执行方式。

**F. 工单署名**

- F1 管家建单的提交转换记录 actor 为 `manager`；CEO 手工建单仍是 CEO。

**变异检查必做**。脚本每次从备份拷回并比对 md5，备份只在最后退出时清理；开变异前先确认未变异的树全绿。

| 编号 | 变异 | 应失败 |
|---|---|---|
| M1 | 工作流三个开关改回默认关 | A1、C1 |
| M2 | 选择策略改回默认关 | A2、B3 |
| M3 | 打开会话前不触发握手 | B5 |
| M4 | 握手失败时仍给常驻会话 | B6 |
| M5 | 选择策略 `off` 时仍然探测 | B8 |
| M6 | 回合额度改回 4 / 6 / 120 秒 | A3、D1 |
| M7 | 租约改回 5 分钟 | A3、D2 |
| M8 | 管家建单仍记在 CEO 名下 | F1 |
| M9 | 付费自动化改回默认关 | A2、E1 |

## 4. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm test v1.5-host-policy-defaults v15-05d-d4-fingerprint v15-05d-d4-tool-registration
pnpm test rel-06-session-adapter-verification rel-06-native-session-admission rel-06-capability-admission
pnpm test hc-r2-longrun bot-management-turn r4-aa05-longrun-checkpoint manager-cost-gate bot-manager-events
pnpm test cmo-phase1-manager-tools r4-m5-workorder-core
pnpm run build
git diff --check
```

允许跑一次全量 `pnpm test`（冻结工作树后；磁盘可用低于 3Gi 先停下；ENOSPC 判为环境问题）。

## 5. 既有测试与文档的处置

原则：钉默认值的改成新默认，并保留一条「显式关闭」的对照；验证「关闭时行为」的用例改成显式设置 `0` / `off` 的夹具，断言不放宽。逐条写进证据文档。

- `v15-05d-d4-fingerprint.test.ts:89-119`、`v15-05d-d4-tool-registration.test.ts:340,368`
- `rel-06-session-adapter-verification.test.ts:335,349`、`rel-06-native-session-admission.test.ts:93,105,128`、`rel-06-capability-admission.test.ts`
- `hc-r2-longrun.test.ts:273,332,379`、`bot-management-turn.test.ts:380-393`、`r4-aa05-longrun-checkpoint.test.ts`、`manager-cost-gate.test.ts:449-517`
- `cmo-phase1-manager-tools.test.ts:147-155`
- D1 / D2 / D4 证据文档里「关闭开关」的记录（`docs/TK_MONEY_V1.5_05D_D*_EVIDENCE.md`）是历史记录，不改；在新证据文档里说明默认值已变。
- 文档：`docs/TK_MONEY_HOST_ENV_SWITCHES.md`（默认值与关闭方法）、`docs/V1.5-dev-review.md:90`、`docs/TK_MONEY_V1.4_R4_AA05_LONGRUN_IMPLEMENTATION.md:44,87`（额度数字与租约余量）、两个策略文件的头注释、`manager-longrun.ts:31-35` 注释。

## 6. 解读与待确认

1. **D-03（付费自动化走原生会话车道）：用户 2026-12-25 确认放开，随本包一起默认打开。** 它原先在代码注释和 `docs/TK_MONEY_HOST_ENV_SWITCHES.md` 里写明留给尚未拍板的 D-03、默认关。读代码确认：它不绕过任何费用门禁（费用授权、预算、按量预占与对账照跑），只放宽「预估费用大于 0 的任务不自动选原生会话车道」这一条路由检查；能力护照没有验证时任务照样被拒。显式设 `0` 可以关掉。
2. **06A 缺口随工作流默认开而默认可达**（见 §0）。这是已知的未完成项，本包不修。
3. **升级后首次握手**：每个运行时一次；可续接的命令行运行时会消耗少量额度（两条只读提示词）。
4. **回合墙钟上限 240 秒**意味着一个回合最长可能让 CEO 等约 4 分钟才看到回复（改动前是 2 分钟）。额度是上限，实测的管家回复在 9 秒内。
5. **未验证范围**：真实运行时升级后的自动重新握手、工作流在默认开的项目上的端到端运行，只能真机看。
6. **真机验收**（打包后）：
   1. 升级后不点任何「验证」，直接跟管家对话 → 聊天正常；运行时设置里该运行时的会话适配器验证记录已按新指纹更新。
   2. 让管家规划一个含工作流任务的需求 → 计划预览通过校验；工作流任务可以启动。
   3. 管家对话里能查到工作流状态（四个工具可用）。
   4. 显式设置 `ADE_WORKFLOW_KIT_PLANNING=0` 后重启 → 含工作流任务的计划被拒并给出提示。
   5. 一个需要多次动作的回合不再在 6 个动作处停下。

   截图与记录放 `artifacts/`，不入库。

## 7. 与其它包的关系

本包不碰管家设置（`manager-policy.ts`）与设置界面，和「Manager 能力默认解锁 → 费用授权 → 计划自动确认 → 改派 + 取消」这条线文件面不重叠，可以并行开发。全量回归不要和别的包同时跑。「管家写记忆」不在本包：它推翻 `docs/spec-项目Bot.md` §7.1 / §10 与 `docs/spec-管家记忆与项目目录.md` §6.3 的明文决定，等用户明确确认后另行成文。
