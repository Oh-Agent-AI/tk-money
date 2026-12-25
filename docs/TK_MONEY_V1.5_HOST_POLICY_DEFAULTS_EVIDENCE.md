# 宿主策略默认解锁 · 证据文档

对应规格：`docs/TK_MONEY_V1.5_HOST_POLICY_DEFAULTS_SPEC_V0.1.md`（V0.1，定稿）。
本文只记录实际做过的事：「实测」= 本包里真实运行过的命令与真实得到的结果；「读代码得出」= 只读了代码没有运行；「推断」= 由既有事实推定，未单独验证。

## 1. 基线与范围

- 开发基线：worktree `feat/v1.5-host-policy-defaults`（分支 `feat/v1.5-host-policy-defaults`），起点提交 `807a369`（= dev `dd05cf0` + 规格提交）。未合并其他分支。
- 本包不改规格文档，不碰管家设置（`manager-policy.ts`）与设置界面，不动护照 fail-closed、付费车道门、启动授权清单、审批点、委派费用门禁、`ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION`。
- 提交说明（2026-12-26，推送前）：证据里两处本机临时路径的清理原本是最后一笔提交，现提前到引入它们的那一笔（`141765c`），其后的提交依次重放，哈希随之变化（用例修正 `a23315e`、D-03 `3849a70`、复核与全量 `efa5bed`）。重放后的文件树与改写前的头逐字节一致（树 `40d0db35`），本文记录的全量结果不受影响。

## 2. 改动文件（源码）

| 文件 | 改动 |
|---|---|
| `src/utility/coordinator/workflow-kit-policy.ts` | §2.1：三个开关未设置/空串按打开，`'1'` 打开，其余取值（含 `'0'`、未知值）一律关闭；头注释改写为「V1.5 宿主策略默认解锁」口径，写明产品默认与显式关闭方法。 |
| `src/utility/coordinator/host-native-session-policy.ts` | §2.1：选择策略未设置/空串按 `when_verified`，显式 `off` 与未知值按 off；`allowPaidAutomation` 不变（仅 `'1'` 为真）；头注释同步改写。 |
| `src/shared/manager-contracts.ts` | §2.4：`DEFAULT_MANAGER_TURN_BUDGET` 4/6/120_000/0 → 8/12/240_000/0（`maxCostUsd: 0` 不动）。 |
| `src/utility/bot/manager-longrun.ts` | §2.4：`DEFAULT_MANAGER_LONG_RUN_TOTAL_BUDGET` 数字不写死（仍是单回合 ×3，随之 24/36/720_000/0）；注释同步。 |
| `src/utility/db/manager-events.ts` | §2.4：`DEFAULT_MANAGER_EVENT_LEASE_MS` 5 分钟 → 10 分钟；注释写明「墙钟上限在两步之间检查，回合实际最长约 墙钟 + 单次超时」的算术。 |
| `src/utility/bot/manager-runtime.ts` | §2.4：导出 `MANAGER_TIMEOUT_MS`（原模块内常量），供「墙钟 + 单次超时 < 租约」围栏用例核对（D2）。 |
| `src/utility/agent-session/service.ts` | §2.2：`ensureSession` 里计算持久化模式之前，对「长期交互线程 + 项目开了工作记忆 + 运行时支持会话」的会话先 `await ensureSessionAdapterVerified({ service: this, store, runtimeId })`；落库等宿主错误不挡开会话（console.error，随后按「没有当前验证记录」退临时会话）。`workflowToolsRegistered` 选项的注释同步默认值口径。 |
| `src/utility/bot/operating-tools.ts` | §2.5：`proposeWorkOrder` 调 `createWorkOrderAction` 时传 `actor: 'manager'`，提交转换如实记在管家名下；确认仍只能由 CEO 做。 |

规划预检（`planner.ts`）与执行前（`task-executor.ts`）的既有 `ensureSessionAdapterVerified` 调用点代码不改：选择策略默认打开后它们开始真正握手（实测见 §5）。

## 3. 文档同步（规格 §5 末列）

| 文档 | 改动 |
|---|---|
| `docs/TK_MONEY_HOST_ENV_SWITCHES.md` | 总表三行工作流 Kit 开关与原生会话选择的默认值改为打开；新增「原生会话选择（默认打开）」与「工作流 Kit（默认打开）」两节，写明默认值、显式关闭方法、指纹重握手的行为。 |
| `docs/TK_MONEY_V1.4_R4_AA05_LONGRUN_IMPLEMENTATION.md` | 第 44 行与第 87 行按新额度/租约改写，保留落地当时的历史数字并注明 V1.5 变化。 |
| `docs/V1.5-dev-review.md:90` | **未改**：该文件不在本包基线内（主检出里的未跟踪文件，不属于任何提交），从本 worktree 无法也不应修改。见 §8 待确认。 |
| 两个策略文件头注释、`manager-longrun.ts` 注释 | 已随源码改动同步（见 §2）。 |
| `docs/TK_MONEY_V1.5_05D_D*_EVIDENCE.md` 的「关闭开关」记录 | 未改（历史记录）；默认值已变一事由本文档说明。 |

## 4. 新用例（`src/utility/__tests__/v1.5-host-policy-defaults.test.ts`，24 条）

全部实测通过（命令见 §6）。环境变量用例自带设置与还原（模块级保存原值，`afterEach` 统一还原）；探测一律走桩驱动，零真实运行时调用、零真实支出。

| 编号 | 用例 | 断言要点 |
|---|---|---|
| A1 | `workflowKitPolicy` 读取规则 | 未设置/空串开；`0` 关；`1` 开；未知值关；三开关彼此独立、同一套规则；进程环境默认三项全开。 |
| A2 | `hostNativeSessionPolicy` 读取规则 | 未设置/空串 `when_verified`；`off` 与未知值 off；`allowPaidAutomation` 仅 `'1'` 为真（D-03 不动）。 |
| A3 | 默认额度与租约 | 回合 8/12/240_000/0；长跑总额 24/36/720_000/0；租约 600_000；事件重试次数仍 3。 |
| B1 | 默认指纹含四个工作流工具 | 默认（未设置）`configDigest` = 名单含四个 Workflow 工具的摘要；显式 `0` 时与改动前口径逐字相同（Runtime/适配器版本/OS/摘要）。 |
| B2 | 旧摘要记录不算当前 | 旧 `configDigest` 的 verified 记录在新指纹下 `freshSessionAdapterVerification` 为 null；记录保留。 |
| B3 | 规划预检自动握手 | `previewPlanWithRuntime`（真实入口）：旧摘要记录 + 新指纹 → 探测驱动 +1、记录替换为新指纹 verified；此前委派候选报 `SESSION_ADAPTER_NOT_VERIFIED`，握手后同一请求拿到交付。 |
| B4 | 执行前自动握手 | `runTaskExecutor`：旧摘要记录 + 新指纹 → 握手替换记录，任务不再因缺验证被拒，执行走到桩驱动 prompt。 |
| B5 | 打开交互会话前握手 | 项目开工作记忆 + 旧摘要记录 → `service.open` 触发一次探测；通过后会话驱动收到 `persistent`。 |
| B6 | 握手失败退临时会话 | 护照适配器版本不一致 → 验证记录 failed 带原因；会话 ephemeral；5 分钟内再开会话 blocked、不再探测。 |
| B7 | 并发只握手一次 | 同指纹并发开两个会话：探测驱动 1 个、记录 1 条。 |
| B8 | 显式 off 三入口都不探测 | `ensureSessionAdapterVerified` 直接 `skipped_policy_off`；执行前复核跳过（无记录时按改动前口径拒、`needs_you`）；交互会话不探测、持久化按改动前规则判 ephemeral。 |
| C1 | 规划默认开 | 手工创建入口默认通过校验建任务；显式 `0` 时同一提案报 `WORKFLOW_KIT_DISABLED`、文案带开关名与「不会改写」句；拒绝零副作用。 |
| C2 | 启动默认开 | 默认：`startWorkflowTask` 认领、登记运行、后台跑完（batch status succeeded、有真实 prompt）；显式 `0`：拒绝 `WORKFLOW_START_DISABLED`、零运行，项目循环只发一张说明卡。 |
| C3 | 工具默认开 | 默认：四个工具在管家对话 tools/list、调用得到真实工具输出（查无运行按作用域如实回答）；显式 `0`：不在工具面、调用 `authorization_denied` 且写 blocked 审计。MCP 工具开关按生产装配现读环境变量。 |
| C4 | 授权清单门不变 | 默认开 + 宿主装配点无项目授权清单：运行在第一个 agent 步骤被拒（`CAPABILITY_MISSING` 上失败卡）、零提示词。 |
| D1 | 12 个动作耗尽 | 默认额度下 6 次模型调用 × 2 读后 `tool_actions` 停止，`stopDetail`/continuation 口径正确，回执 12 条。 |
| D2 | 租约余量不变量 | `maxWallClockMs + MANAGER_TIMEOUT_MS < DEFAULT_MANAGER_EVENT_LEASE_MS`（240+60=300 < 600），余量 ≥ 5 分钟。 |
| D3 | 旧检查点续跑 | 旧总额（12/18/360_000）下用量 4/4/120_000 的检查点，按新总额（24/36/720_000）评估 allowed，剩余 20/32/600_000；尝试预算 = min(新单回合, 剩余) = 8/12/240_000。 |
| D4 | maxCostUsd 语义 | 0 不按费用限制（继续到动作耗尽）；正数是上限（预占达到即 `cost` 停止）。与既有 `manager-cost-gate` 用例同口径，双保险。 |
| E1 | 付费车道门 | 选择策略默认开 + 已验证记录：预估费用 2.5 的任务仍被拦，拒因含「付费任务不自动选择 native_session」，运行方式不被盖章。 |
| E2 | 护照 fail-closed | 无验证记录 / 记录 failed：规划报 `RUNTIME_UNAVAILABLE` 且原因上浮 `native_session`。 |
| E3 | 委派费用门禁 | 费用授权撤销后委派 `COST_AUTHORIZATION_REVOKED`，零驱动、零 Agent Run。 |
| E4 | 显式契约不改写 | `runtimeMode: 'native_session'` 的显式契约 + 无验证记录：`executionRuntimeGapReason` 上浮、`automaticRunAllowed` false、契约字段原样保留。 |
| F1 | 工单署名 | 管家 `proposeWorkOrder` 的提交转换 actor = `manager`；CEO 手工 `createWorkOrderAction` 仍是 `team.user.id`；两单都停在待确认。 |

## 5. 既有用例与文档逐条处置

原则（规格 §5）：钉默认值的改成新默认；验证「关闭时行为」的用例改成显式 `0` / `off` 夹具，断言不放宽。以下每条都实测过（对应套件在 §6 命令里）。

| 文件:位置 | 处置 | 说明 |
|---|---|---|
| `v15-05d-d4-fingerprint.test.ts:89-119` | 不改断言，仅头注释 | 两个用例经构造参数注入 `workflowTools`（不读环境变量），「开/关逐字一致」的口径仍然成立；注释改写「显式 0 / 注入 false，默认已改为打开」。实测通过。 |
| `v15-05d-d4-tool-registration.test.ts:340,368` | 用例名与头注释 | 两用例经 `workflowBotTools: () => flag` 注入，不读环境变量；「开关关闭（默认）」改为「开关显式关闭（0）」。实测通过。 |
| `v15-05d-d4-switch-off-readonly.test.ts:445` | 注释 | 裁决入口传的是显式 `workflowToolsRegistered: false`，行为不变；注释改为「需显式 0」。实测通过。 |
| `rel-06-session-adapter-verification.test.ts`（`usePolicy`） | 夹具 | `usePolicy('off')` 由「delete 环境变量」改为显式设 `'off'`（未设置已是打开）；相关用例名同步注明。实测通过。 |
| `rel-06-native-session-admission.test.ts:93` | 夹具+用例名 | 「keeps the default off」改为显式 `'off'` 夹具，断言不放宽；新默认的行为（未设置=when_verified）由本包 A2/E 覆盖。实测通过。 |
| `rel-06-capability-admission.test.ts`（shared） | 不改 | 纯函数用例：`selectHostExecutionRuntimeMode` 的 `policy` 是显式参数，默认值变化不触及。实测通过。 |
| `hc-r2-longrun.test.ts:273,332,379` | 钉默认值 → 新默认 | `toEqual` 钉 4/6/120_000 改为 8/12/240_000；三条用例的调用计数 4/8/12 → 8/16/24（模型调用、只读回执、费用凭证）。断言结构不放宽。实测通过。 |
| `bot-management-turn.test.ts:380-393` | 不改 | 该用例全部经 `makeBudget({...})` 显式传预算（100ms 墙钟、显式上限），不依赖产品默认值；默认值变化不触及。实测通过。 |
| `r4-aa05-longrun-checkpoint.test.ts` | 夹具 | 本文件验证长跑机制（保存/重载/累计/转人工），drain 次数结构按「每回合 4 次、总额 8 次」搭建：harness 的 `attemptBudget` 从引用 `DEFAULT_MANAGER_TURN_BUDGET` 改为显式 `ATTEMPT_BUDGET_FOR_HARNESS`（4/6/120_000/0，注释写明原因），各用例断言不变。默认值本身由 hc-r2 与本包 A3 钉住。实测通过。 |
| `manager-cost-gate.test.ts:449-517` | 不改 | 费用门用例显式 `{ ...DEFAULT_MANAGER_TURN_BUDGET, maxCostUsd: 5 }` 与 `maxCostUsd` 0/3 对照，只依赖「0 不限费、正数是上限」；模型/动作上限变化不触及（不限费分支按「模型不再提交动作」结束）。实测通过（D4 另有双保险）。 |
| `cmo-phase1-manager-tools.test.ts:147-155` | 不改 | `proposeWorkOrder` 用例断言 applied 与 `pending_confirmation`、拒绝 `confirm: true`，不读提交 actor；F1 的署名由本包新用例覆盖。实测通过。 |
| `v15-05d-plan-entry-points.test.ts` | 夹具+1 条用例 | 六处 `delete process.env[WORKFLOW_KIT_PLANNING_ENV]` 关闭夹具改为显式 `'0'`（afterEach 还原的 delete 保留）；「试算就绪度」用例依赖启动开关关闭排序，改为显式 `WORKFLOW_KIT_START_ENV='0'` 并改名。断言不放宽。实测通过。 |
| `v15-05d-d1-01-unexecuted-acceptance.test.ts:279` | 夹具 | `['1', undefined]` 对照改为 `['1', '0']`（显式关）。实测通过。 |
| `v15-05d-d2-workflow-start.test.ts` | 夹具 | 五处「开关关闭」夹具 `delete` → 显式 `'0'`，用例名注明「显式 0（产品默认已改为打开）」；afterEach 与 restore helper 的 delete 是还原，保留。实测通过（73 条）。 |
| `v15-review-reject-and-receipt.test.ts:448` | 夹具 | 复审路径的「开关关」夹具 `delete` → `'0'`。实测通过。 |
| `v15-05d-d5-c-review-fixes.test.ts:245` | 夹具 | D5-C-05 验证交付报告链路（桩驱动无探测协议）：测试内显式设 `ADE_NATIVE_SESSION_HOST_SELECTION='off'`（afterEach 还原），验证记录沿用手工种下的夹具行，断言不放宽。实测通过。 |
| `native-session-executor.test.ts`、`rel-10-stop-resource-boundary.test.ts`、`rel-10-stop-gate-followup.test.ts`、`rel-07-usage-budget.test.ts`、`generic-agent-delivery-parity.test.ts` | 夹具 | 同类：原生车道上的交付/停止/账本机制用例，桩驱动无探测协议，文件头统一显式 `'off'`（带注释），恢复改动前路径。实测通过。 |
| `bot-tools.test.ts:313,866` | 钉默认值 → 新默认 | tools/list 期望清单加四个 Workflow 工具（tools/list 按名字排序）；指纹口径 `after` 名单加四个工具，`before`（05D 之前）不同仍成立；显式 0 的对照由 05D D4 两个套件保留。实测通过。 |
| `planner-v02-fixes.test.ts`「workspace 预算字段 schema 透传」 | 夹具（全量后补） | 测试内显式 `ADE_NATIVE_SESSION_HOST_SELECTION='off'`（finally 还原）；验证点不变。见 §6 的失败与处置表。实测通过。 |
| `dsh-acp-antigravity.test.ts`「agy 与 mcode 共享摘要」 | 钉默认值 → 新默认（全量后补） | 期望摘要加四个 Workflow 工具名；同用例内补「显式 0 → 改动前摘要」对照。见 §6 的失败与处置表。实测通过。 |
| 其余 `manager*`（24 个文件）、`work-order*`（5 个文件）、`v15-05d*`/`v15-review*`（47 个文件）、`rel-04/05/06/07/10`、`native-session-executor`、`bot-tools` 等定向批 | 不改 | 见 §6 批量命令，全部通过（文件清单太长不逐条列出，口径同上两类）。 |

## 6. 验证命令与结果

环境：macOS（darwin 24.6.0 x64），Node `node-v24.22.3`（任务书指定的 PATH），pnpm。

「实测」= 均在本 worktree 实跑：

```
pnpm run typecheck            # 通过（node + web 两个 tsconfig，无错误）
pnpm test v1.5-host-policy-defaults v15-05d-d4-fingerprint v15-05d-d4-tool-registration
                              # 3 个文件 31 条通过
pnpm test rel-06-session-adapter-verification rel-06-native-session-admission rel-06-capability-admission
                              # 3 个文件 37 条通过
pnpm test hc-r2-longrun bot-management-turn r4-aa05-longrun-checkpoint manager-cost-gate bot-manager-events
                              # 5 个文件 58 条通过
pnpm test cmo-phase1-manager-tools r4-m5-workorder-core
                              # 2 个文件 12 条通过
pnpm test v15-05d v15-review  # 47 个文件 628 条通过（含上面列过的 05d/review 修订套件）
pnpm test manager             # 25 个文件（1 个按环境跳过）228 条通过、1 跳过
pnpm test work-order          # 5 个文件 48 条通过
pnpm test native-session-executor rel-05-native-resources rel-07-usage-budget agent-session-cancel generic-agent-delivery-parity rel-10-stop-gate-followup rel-10-stop-resource-boundary v15-05d-d5-e02-identity-context
                              # 8 个文件 75 条通过
pnpm test rel-04-ade-mcp bot-tools.test quote-reply-manager-control bot-action-mode d5-e-bot-closed-reopen v15-a1-orchestrator-session-config agent-session-run-ownership v15-05a-delegation-port v15-05d-d4-manager-controls
                              # 9 个文件 147 条通过（修掉 bot-tools 2 条默认值钉子后）
pnpm run build                # 通过（主进程 / preload / renderer 全部构建成功）
git diff --check              # 干净（无空白错误）
pnpm test（全量，一次）        # 359 个文件：353 通过、2 失败、4 跳过；用例 3299 通过、2 失败、8 跳过（失败原因与处置见下）
```

「读代码得出」：规划预检与执行前的 `ensureSessionAdapterVerified` 调用点本身零代码改动（`planner.ts:1586`、`task-executor.ts:877`），默认打开后经 B3/B4 用例实测生效。

**全量回归的两条失败与处置（实测）**：全量跑完后定位到两个不在 §4 名单里、此前定向批次也没跑过、隐式依赖「未设置=关闭」的用例，均为默认值钉子，按规格 §5 同一原则处置后单文件复跑通过：

| 文件:用例 | 失败原因（实测输出） | 处置 | 处置后 |
|---|---|---|---|
| `planner-v02-fixes.test.ts`「accepts optional workspace turn/action budget fields」 | 草稿带 `maxToolTurns` → 契约需要原生会话；默认开 + 无验证记录 → 规划预检如实报 `RUNTIME_UNAVAILABLE` | 用例验证的是 schema 透传不是准入：测试内显式设 `ADE_NATIVE_SESSION_HOST_SELECTION='off'`（finally 还原），断言不放宽 | 单文件复跑通过（该文件 17 条全过） |
| `dsh-acp-antigravity.test.ts`「shares the mcode config digest …」 | 钉默认指纹=不含四个 Workflow 工具的摘要；默认开后工具面多了四个名字 | 钉默认值改新默认：期望摘要加 `ADE_BOT_WORKFLOW_TOOL_NAMES`，同用例内补一条「显式 0 → 改动前摘要逐字一致」对照（agy 与 mcode 仍共享） | 单文件复跑通过（该文件 8 条全过） |

这两条修好后未再消耗第二次全量（任务书只允许一次）：同批复跑 `planner-v02-fixes + dsh-acp-antigravity` 25 条全过、新套件 24 条全过、typecheck 无错误。其余 353 个文件在冻结树上的全量结果如实记录在本节。

## 7. 变异检查（M1–M8）

脚本（放在仓库外的临时目录，不入库）按任务书要求执行：

1. 开跑前核对七个目标文件（两个策略文件、service.ts、session-adapter-verification.ts、manager-contracts.ts、manager-events.ts、operating-tools.ts）的 md5 与 HEAD（`83770e7`）一致，然后备份到仓库外的临时目录；
2. 每个变异：从备份拷出后用文本替换写入单点变异 → 跑 `npx vitest run src/utility/__tests__/v1.5-host-policy-defaults.test.ts`（应失败的用例落在期望名单）→ 从备份拷回；
3. 还原函数只拷贝不删除；脚本最后核对全部目标文件 md5 与备份一致、`git status` 目标文件干净，然后才删除备份目录（实测输出：「还原完成：全部目标文件 md5 与备份一致」「git 目标文件状态干净」「备份已清理」）；
4. 每轮跑完目标套件后（脚本整体结束、树还原为 HEAD）重跑一次未变异树的目标套件确认全绿：24 条全过。

每个变异只注入一处；除规格点名的用例外，其余失败的用例都是依赖同一默认值的连带用例（列在括号里），不属于放宽断言。

| 编号 | 变异 | 实测失败用例（规格要求加粗） | 结论 |
|---|---|---|---|
| M1 | 三个工作流开关改回默认关（`enabledByDefault` 未设置返回 false） | **A1**、**C1**（连带 B1、C2、C3、C4） | 6 failed / 18 passed，应失败项都在 |
| M2 | 选择策略改回默认关（未设置返回 `'off'`） | **A2**、**B3**（连带 B4–B7、E1、E2） | 8 failed / 16 passed，应失败项都在 |
| M3 | 打开会话前不触发握手（`ensureSession` 的触发条件恒假） | **B5**（连带 B6、B7） | 3 failed / 21 passed |
| M4 | 握手失败仍给常驻会话（`resolveSessionPersistence` 无条件 `persistent`） | **B6**（连带 B8） | 2 failed / 22 passed |
| M5 | 选择策略 off 时仍然探测（`skipped_policy_off` 分支恒假） | **B8** | 1 failed / 23 passed |
| M6 | 回合额度改回 4 / 6 / 120 秒 | **A3**、**D1**（连带 D3） | 3 failed / 21 passed |
| M7 | 租约改回 5 分钟 | **A3**、**D2** | 2 failed / 22 passed |
| M8 | 管家建单仍记在 CEO 名下（`proposeWorkOrder` 不传 `actor: 'manager'`） | **F1** | 1 failed / 23 passed |

M1–M8 全部满足「应失败」。

## 8. 未验证范围与解读待确认

**未验证（真实运行时/真机，本包全部用桩）**：

- 真实 Runtime 升级后的自动重新握手（含可续接命令行运行时消耗两条只读提示词的实测耗时与额度），只能真机看（规格 §6.5/§6.6）。
- 工作流 Kit 在默认开的项目上的端到端真机运行、真机验收五条（规格 §6.6），截图按规格放 `artifacts/`，不入库。

**解读与待确认**：

1. **`selectHostExecutionRuntimeMode` 的拒因文案未改**（`src/shared/execution-routing.ts:81`）："宿主原生会话选择开关未启用（默认保守关闭；需显式设置 …）" 里的「默认保守关闭」在默认改为打开后字面上过时了。规格 §2.6 不变量 1 要求显式关闭时「拒绝文案与改动前一致」，因此保留原文，只在此记录。若要改文案应另做小改并同步既有断言。
2. **`docs/V1.5-dev-review.md:90` 未同步**：规格 §5 列了它，但该文件不在本包基线内（主检出 `docs/` 下的未跟踪文件，不在 dev/本分支任何提交里）。按「只在本 worktree 读写」的约束不改主检出文件；需要另行处理。
3. **`rel-06-capability-admission.test.ts`** 在 `src/shared/__tests__/`（规格 §5 写成与 rel-06 另两个文件同目录的相对名）。纯函数用例、policy 是显式参数，无需处置；`pnpm test rel-06-capability-admission` 过滤器按文件名能命中。
4. **aa05 harness 的预算夹具**：选择把该文件 harness 的 attempt 预算钉在显式 4/6/120_000（见 §5 表），理由是那些用例的 drain 次数结构按旧比例搭建、验证的是机制不是默认值。若评审希望这些用例改用新默认并重排计数，是纯机械改动，可另行处理。
5. **C4 的「没有项目授权清单不启动」落点**：授权清单在运行第一个 agent 步骤的委派前核对（`workflow/run.ts` 的 `invokeAgent` → `grant.allowsCapability`），启动登记本身（认领、落启动记录）不放授权核对；本用例断言零提示词 + 失败卡带 `CAPABILITY_MISSING`。与规格不变量 4「没有项目授权清单不启动」按此口径对应。
6. **B8 入口二改用独立夹具**：显式 off + 无验证记录时执行器按改动前口径拒绝（`needs_you`），比「off + 旧摘要记录」更能体现护栏；off + 旧记录时准入按改动前行为放行（准入读库里的记录，不比对当前指纹——读代码得出，改动前后一致）。
7. **本机路径**：证据与代码注释不含本机绝对路径、真实项目 id。

## 9. 追加：D-03 放开（用户 2026-12-25 确认，提交 `3849a70`）

用户在读完「D-03 不绕过任何费用门禁、只放宽一条路由检查」之后回复「付费任务自动走原生会话车道放开」。规格 §0、§2.1、§2.6、§3、§6 已同步，环境变量说明 `docs/TK_MONEY_HOST_ENV_SWITCHES.md` 同步。

| 项 | 改动 |
|---|---|
| 读取规则 | `ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION`：未设置或空串按打开；`'1'` 打开；`'0'` 与未知取值按关闭。与三个工作流开关共用 `enabledByDefault`（从 `workflow-kit-policy.ts` 导出） |
| 纯函数保持显式 | `selectHostExecutionRuntimeMode` 在调用方没有明确传「可以」时仍然拦截付费任务；产品默认由 `hostNativeSessionPolicy` 读取后在 `plan-validation.ts` 传入 |
| 拒因文案 | 两处改成如实的「已被显式关闭」——§8 第 1 条记录的「默认保守关闭」不再成立；D-03 那条也不再写「预算范围未拍板」 |
| 用例 | `v1.5-host-policy-defaults.test.ts`：A2 改为新默认并补空串与未知取值；E1 改成三段（护照已验证时付费任务默认可选、护照未验证时照样被拒、显式 `0` 时仍被拦）。`rel-06-native-session-admission.test.ts`：「D-03 未决」用例改成显式 `0` 的夹具、断言不放宽，另加一条默认可选。`src/shared/__tests__/rel-06-capability-admission.test.ts`：纯函数「调用方未明确说可以」与「显式说不行」两种都拦 |
| 不变的 | 能力护照 fail-closed、费用门禁与预算授权（规格 §2.6 不变量 2、5） |

集成方在 `3849a70` 上的验证（实测）：`pnpm test v1.5-host-policy-defaults rel-06-session-adapter-verification rel-06-native-session-admission rel-06-capability-admission v15-05d-d4-fingerprint v15-05d-d4-tool-registration planner-v02-fixes dsh-acp-antigravity` → 8 个文件 94 条全过；`pnpm run typecheck` 无错误；`pnpm run build` 通过；`git diff --check` 无输出。

变异抽查（实测；脚本先核对目标文件与 HEAD 一致，改后跑 `v1.5-host-policy-defaults`，`finally` 里从备份拷回并再次比对 HEAD，跑完 `git status` 干净）：

| 编号 | 变异 | 实测失败用例 |
|---|---|---|
| M9 | 付费自动化改回默认关 | A2、E1 |
| M3（复核） | 打开会话前不触发握手 | B5、B6、B7 |
| M7（复核） | 租约改回 5 分钟 | A3、D2 |

## 10. 集成方复核与最终树的全量回归

- **提交面**（读 `807a369..a23315e` 的全部源码改动）：开关读取规则、回合额度与租约、交互会话前自动握手、管家建单的署名，方向与规格 §2 一致；新增行里没有本机路径与真实项目 id。
- **§8 第 2 条（`docs/V1.5-dev-review.md` 未同步）处理正确**：它是主检出里的未跟踪文件，不属于本分支，不该在工人的工作树里改。
- **§8 第 4 条（aa05 夹具钉在旧额度）接受**：那些用例验证的是续跑机制，默认值由 A3、D1 单独钉住。

**最终树的全量回归**（§6 那次全量之后又有 `a23315e` 的两条用例修正与 `3849a70` 的 D-03，所以在最终树上重跑一次；实测）：

| 项 | 值 |
|---|---|
| 提交 | `3849a70`（跑之前与跑之后工作树都没有未提交改动） |
| 结果 | 359 个文件：355 通过、4 跳过、0 失败；3310 条用例：3302 通过、8 跳过、0 失败 |
| 耗时 | 878 秒；磁盘可用 6.7Gi，守护脚本没有触发，没有 ENOSPC |
| 跳过 | 与 §6 相同的 4 个真机 / 真实运行时验收文件与 8 条环境条件跳过 |

真机验收（规格 §6 第 6 条的五条）仍未执行，需要打包后做。
