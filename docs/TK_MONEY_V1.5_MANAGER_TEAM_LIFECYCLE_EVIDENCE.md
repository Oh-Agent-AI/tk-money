# 管家组队能力可见化与防欺骗 证据文档（V1.5）

规格依据：`docs/TK_MONEY_V1.5_MANAGER_TEAM_LIFECYCLE_SPEC_V0.1.md`（未改动）。
本包不新增任何创建成员的动作、审批种类或工具；唯一成员创建入口仍是 `team_member_invite`。

## 1. 基线与分支

- worktree：`.worktrees/feat-manager-member-create`
- 分支：`feat/v1.5-manager-member-create`
- 基线提交：`9c9c4dc`（= dev `d732fc4` + 规格提交）。未合并任何其他分支，未 push。
- 后续状态（2026-12-26 补记）：本包已随 `dd05cf0` 合并进 dev 并推送到 origin；「自动组队」开关的默认值已由后续的 Manager 默认值包（`docs/TK_MONEY_V1.5_MANAGER_DEFAULTS_SPEC_V0.1.md`）改成默认开启。

## 2. 改动文件（12 改 + 6 新，均在提交中按路径 add）

新增：

| 文件 | 内容 |
|---|---|
| `src/utility/bot/creation-claim.ts` | `detectMemberLifecycleClaim` / `memberLifecycleBacking` / `memberClaimUnbacked` / `recordMemberClaimUnbackedAudit` / 逐字常量 `MEMBER_CLAIM_HOST_NOTE`、`MEMBER_CLAIM_RULE_TEXT` |
| `src/utility/__tests__/v1.5-team-lifecycle-prompt.test.ts` | A1、A2、A3、C7（4 条） |
| `src/utility/__tests__/v1.5-team-lifecycle-policy-switch.test.ts` | B1、B2、B3、B4、B5（三合一）、B7（2 条）（7 条） |
| `src/utility/__tests__/v1.5-team-lifecycle-claim-guard.test.ts` | C1–C6 + 关键词/回执支撑单元断言（7 条） |
| `src/renderer/src/components/settings/v1.5-team-lifecycle-manager-settings-ui.test.ts` | B6（4 条） |
| `docs/TK_MONEY_V1.5_MANAGER_TEAM_LIFECYCLE_EVIDENCE.md` | 本文档 |

修改：

| 文件 | 内容 |
|---|---|
| `src/utility/bot/manager-runtime.ts` | §2.1：OUTPUT_CONTRACT kind 清单补两个动作；ACTION_PAYLOAD_GUIDE 加两行 payload 说明与硬规则一句。§2.4：`guardMemberClaimReply` 接在 `renderTurnMessage` 之后、落库之前（核对剥掉回执段后的可见回复，命中追加说明 + 审计，审计写失败不挡消息） |
| `src/utility/bot/conversation.ts` | §2.4：`buildActionPrompt`「回复要求」与 `buildConversationPrompt`「输出约定」各加一句 `MEMBER_CLAIM_RULE_TEXT`（同一常量） |
| `src/utility/bot/runtime.ts` | §2.4：经典路径 chat 意图回复在 `handleInterpreted` 落库前做核对（动作模式早退分支之后），命中则在原文后空一行追加说明并记同款审计 |
| `src/utility/db/manager-policy.ts` | §2.3：读取（`parseSettings`）与默认设置显式补 `autoTeamMemberLifecycle: false`；`updateManagerSettings` 写回 `mergedPolicy.autoTeamMemberLifecycle === true` |
| `src/utility/bot/manager-settings-service.ts` | §2.3：`managerSettingsPolicyPatchSchema` 加 `autoTeamMemberLifecycle: booleanPatch`，仍 `.strict()` |
| `src/renderer/src/lib/manager-settings-helpers.ts` | §2.3：`AUTO_POLICY_KEYS`、`MANAGER_POLICY_META` 加键（label / impact 用规格原文）；草稿与差异比较对旧快照缺省键按布尔比较（缺省视为 false） |
| `src/renderer/src/components/settings/ManagerSettingsSection.tsx` | 开关随 `AUTO_POLICY_KEYS` 自动出现；「四个开关」文案改为「全部自动动作开关」（撤销现在关五个键） |
| `src/renderer/src/store/useManagerSettingsStore.ts` | 撤销提示文案同步改为「全部自动动作开关已关闭」 |
| `src/utility/__tests__/bot-manager-runtime.test.ts` | 既有断言调整（见 §6） |
| `src/utility/__tests__/manager-settings.test.ts` | 既有断言调整（见 §6） |
| `src/renderer/src/store/useManagerSettingsStore.test.ts` | 既有断言调整（见 §6） |
| `src/renderer/src/components/settings/project-settings-sections.test.ts` | 既有断言调整（见 §6） |

未动：`shared/manager-contracts.ts`（`autoTeamMemberLifecycle` 保持可选键，`DEFAULT_MANAGER_POLICY` 不变）、`bot/manager-executor.ts`（执行器与全部门禁零改动）、`bot/manager-policy.ts`（策略判定零改动）、`SCHEMA_VERSION`（无迁移，策略仍在 `app_settings` JSON）、经典路径工具面（未新增任何工具）。

## 3. 规格 §2 各条落点与核对方式

### §2.1 提示词登记（实测：A1 断言 + 人工比对执行器预检）

写提示词前先读了 `manager-executor.ts` 的宿主预检：邀请 `resolveTargetProjectId` 要求 `targetRef === projectId`、`resolveCurrentVersion` 返回 0；停用要求 `targetRef === payload.memberId`、版本取 `teamMemberVersion(member)`。提示词两行说明与之一致（A3 断言子串）。kind 清单补 `team_member_invite | team_member_deactivate`（插在 `propose_memory` 之后，与 `MANAGER_ACTION_KINDS` 同序）。硬规则一句按规格原文写入。

### §2.2 同源校验（实测：A2）

`v1.5-team-lifecycle-prompt.test.ts` 的 A2 从装配后的提示词里解析「kind 只能是：」那一行，去重排序后与 `MANAGER_ACTION_KINDS` 双向比较，并断言无重复项。

### §2.3 策略开关接通（实测：B1–B5、B7）

- 持久化：读取 `autoTeamMemberLifecycle: asBoolean(policyRaw.autoTeamMemberLifecycle)`，缺省 false；写回 `=== true`。旧 JSON 缺键读取为 false（B2 断言，含手工插入的旧版设置 JSON）。
- IPC：schema 加键仍 `.strict()`；带未知键的 patch 被拒（B7，含 `ManagerSettingsRevisionConflictError` 行为不变）。
- 界面：开关随 `AUTO_POLICY_KEYS` 渲染（B6 断言 testid、label、impact）；草稿、保存前影响预览差异行、保存 patch 都跟着键走；未切换的键不出现在 patch 里。设置只能由 CEO 改（IPC `actor: 'ceo'` 固定，B1 断言审计 actor）。
- B3 用「设置里真实打开」（`updateManagerSettings` 后取 `getManagerSettings().policy`），不用 `resolveManagerPolicy` override 注入；执行器对合法邀请返回 applied、`team_members` 多一行 kind='agent' 且 active、`memberId` 非空。
- B4：开关关着被拒，reason 含「autoTeamMemberLifecycle 关闭」，`data.manualRoutes` 存在（执行器既有 `authDeniedReceipt` 行为），无成员行。
- B5：开关打开后 Manager 关闭 → `TEAM_MANAGER_AUTO_DISABLED`；Runtime 不可用 → `TEAM_RUNTIME_UNAVAILABLE`（注入不可用端口模拟宿主观测，与 v15-05d 做法一致）；预算不足 → `COST_CAP_ZERO`（真实费用授权：按量付费上限 0）。三者都不建成员——没有绕过任何既有门禁。

### §2.4 防欺骗核对（实测：C1–C6）

- 新模块 `creation-claim.ts`：按句切分（。！？；与换行），创建/停用动词后 16 字符内出现成员类名词（含「子Agent」无空格、拉丁词大小写不敏感）才命中；`memberLifecycleBacking` 看 applied 回执的 `data.kind`/`data.memberId`/`data.outcome`（waiting 不算支撑）；两个常量逐字取自规格 §2.4（note 内的引号保持原文的 ASCII 直引号）。
- Manager 路径：`createManagerTurnRunner.run` 里在 `appendBotMessage` 落库前核对最终可见回复（`stripMachineReceiptText` 之后那部分）；命中则在整条消息末尾空一行追加 `MEMBER_CLAIM_HOST_NOTE` 并 `recordActivity({ actor: 'host', action: 'manager.member_claim_unbacked', eventType: 'manager_member_claim_unbacked', decision: 'blocked', metadata: { claimCreated, claimDeactivated, hasInviteReceipt, hasDeactivateReceipt } })`；审计写失败不挡消息（try/catch）。
- 经典路径：`runtime.ts` chat 意图在 `handleInterpreted` 落库前核对 `interpreted.reply`（此路径无成员动作，支撑恒空），命中追加同款说明与同款审计（回执数组传空）。动作模式（无回复文字、有工具调用）早退分支不受影响；goal / status_question / control 是宿主确定性文本，不核对。
- 只检测、只追加，不改写原文（C6 断言整串相等：`原文 + '\n\n' + MEMBER_CLAIM_HOST_NOTE`）。
- C3 的 waiting 场景走真实执行链路：成员带在途工作（订单任务 + running run + scope + held 租约，夹具与 v15-05d T11 同构），wait 策略回执 outcome=waiting → 无支撑有说明；另一成员 cancel → outcome=deactivated → 有支撑无说明、审计不新增。

### §2.5 不变量

- 唯一创建入口未变：执行器、策略判定、门禁代码零改动（M3 变异证明判定仍可被测试观测）。
- 策略开关默认关（B2）；打开前后其余门禁逐一不变（B5）。
- 核对说明是宿主文本追加在管家原文之后（C1/C4/C6）。
- 设置只能由 CEO 改（IPC 处理器固定 `actor: 'ceo'`，管家没有修改设置的动作——读代码确认，IPC 分支在 `src/utility/index.ts` MANAGER_SETTINGS_UPDATE）。

## 4. §3 用例 → 实现（22 条，全部实测通过）

| 用例 | 文件 | 断言要点 |
|---|---|---|
| A1 | v1.5-team-lifecycle-prompt | kind 清单含两动作；两行 payload 说明；硬规则四段子串 |
| A2 | 同上 | 提示词 kind 清单 ≡ `MANAGER_ACTION_KINDS`（排序去重双向 + 数量 + 无重复） |
| A3 | 同上 | `targetRef 用项目 id，expectedVersion 用 0`；`targetRef 用 memberId，expectedVersion 用该成员 version`；waiting 提醒一句 |
| B1 | v1.5-team-lifecycle-policy-switch | IPC 打开 → 读回 true、revision 1→2、审计 actor=ceo；关闭 → false |
| B2 | 同上 | 新项目 false；旧 JSON 缺键 → false 且其余键照常 |
| B3 | 同上 | 设置真实打开 → applied、成员行 +1（kind='agent'、active）、memberId 非空 |
| B4 | 同上 | 开关关 → rejected、reason 含「autoTeamMemberLifecycle 关闭」、manualRoutes 有 manual_invite、无成员行 |
| B5 | 同上 | Manager 关 / Runtime 不可用 / 预算不足三场景各自 approval_required + 对应 reasonCode + 零成员行 |
| B6 | renderer v1.5-team-lifecycle-manager-settings-ui | 草稿含键（缺省 false）；开关 testid/label/impact 渲染；切换后 patch 只含该键；改别键时 patch 不含它；影响预览差异行 |
| B7 | v1.5-team-lifecycle-policy-switch | 新键 patch 被接受（revision +1）；未知键 patch 被 strict 拒且不写入 |
| C1 | v1.5-team-lifecycle-claim-guard | 事故原文 Manager 回合 → 消息整串 `原文\n\nNOTE`；审计 1 条、actor=host、decision=blocked、metadata 四布尔如实 |
| C2 | 同上 | 有 applied 邀请回执 → 无说明、无审计 |
| C3 | 同上 | waiting → 有说明 + 审计（hasDeactivateReceipt=true）；deactivated → 无说明、审计不新增 |
| C4 | 同上 | 经典路径事故原文 → 落库消息末尾有说明、审计 1 条 |
| C5 | 同上 | 四反例在 Manager 与经典两路都无说明、无审计（含单元断言） |
| C6 | 同上 | 说明逐字等于常量；原文完整在前未被改写（C1/C4 整串相等断言） |
| C7 | v1.5-team-lifecycle-prompt | 两个经典提示词都含同一 `MEMBER_CLAIM_RULE_TEXT` 常量 |

## 5. 验证命令与真实结果

环境：`export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"`

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node + web 两个 tsconfig，无错误） |
| `pnpm test v1.5-team-lifecycle v15-05d-d5-e03 bot-manager-actions bot-manager-executor bot-manager-policy bot-manager-runtime bot-runtime bot-conversation bot-action-mode bot-turn-mode` | 13 files / 189 tests 全过 |
| `pnpm test manager-settings manager-policy manager-contracts` | 修复两处既有断言后 4 files / 36 tests 全过（`manager-contracts` 前缀没有独立测试文件，vitest 按前缀匹配到 manager-settings / manager-policy / helpers / 新界面用例） |
| `pnpm test src/renderer/src` | 72 files / 641 tests 全过 |
| `pnpm run build` | 通过（2103 modules，renderer/main/preload 构建成功） |
| `git diff --check` | 干净 |

磁盘检查：动手前 `df -h /System/Volumes/Data` 可用 11Gi（> 2Gi），全程未出现 ENOSPC。

## 6. 改了的既有用例（逐条）

持久化读取按 §2.3 显式补 `autoTeamMemberLifecycle: false`，四处以 `toEqual(DEFAULT_MANAGER_POLICY)` 精确比较策略对象的既有断言随之调整（语义不变：默认仍全关）：

1. `src/utility/__tests__/bot-manager-runtime.test.ts`「未配置时默认关闭且策略全关」：`expect(settings.policy).toEqual({ ...DEFAULT_MANAGER_POLICY, autoTeamMemberLifecycle: false })`。
2. `src/utility/__tests__/manager-settings.test.ts`「新项目默认关闭…」：同上。
3. `src/utility/__tests__/manager-settings.test.ts`「撤销授权（自动动作开关全关）…」（原标题「四个开关全关」）：同上；标题措辞随五个开关更新。
4. `src/utility/__tests__/manager-settings.test.ts`「跨项目隔离…」：B 项目断言同上。

界面撤销授权现在会关闭五个键，两个既有断言随之更新：

5. `src/renderer/src/store/useManagerSettingsStore.test.ts`「撤销自动管理权限走同一版本检查…」（标题「把四个开关全部关闭」→「把全部自动动作开关（含自动组队）关闭」）：patch 断言增加 `autoTeamMemberLifecycle: false`。
6. `src/renderer/src/components/settings/project-settings-sections.test.ts`「展示启用开关、全部自动动作…」（原标题「四个自动动作」）：开关 testid 循环加入 `autoTeamMemberLifecycle`。

**钉住经典提示词全文的用例（bot-action-mode.test.ts、bot-conversation.test.ts）没有一条需要改**：逐条核对过，它们的断言都是 `toContain` / `not.toContain` / 定位子串风格，对追加的一句规则免疫（第一组 189 条全过为实测证据）。规格 §4 预期「其中几条会变」，实际为零条——这是实测结果，不是跳过。

界面源文案同步改了三处「四个」（`ManagerSettingsSection.tsx` 头部说明、撤销确认按钮、撤销说明；`useManagerSettingsStore.ts` 撤销成功提示）：撤销语义从四个开关变为五个，文案如实。grep 确认没有测试钉住这些字符串，改后相关测试全绿。

## 7. 变异检查 M1–M8（全部实测，脚本 `/tmp/v15-team-mutations/run-mutations.sh`）

前置：未变异树 `pnpm test v1.5-team-lifecycle` 全绿（pre-green PASS）。每项：备份目标文件 → `node mutate.js <ID> apply` 精确替换（找不到原文立即报错不跑测试）→ 子进程显式 PATH 跑定向测试 → finally（trap + 显式恢复）还原 → `md5 -q` 与开跑前逐一核对（全部 md5-ok）→ 结束后 `git status` 确认工作区只剩本次交付的改动。

| 编号 | 变异 | 应失败（规格） | 实际失败 |
|---|---|---|---|
| M1 | 提示词 kind 清单去掉两个动作 | A1、A2 | A1、A2（2 failed / 4） |
| M2 | `updateManagerSettings` 写回丢掉该键 | B1、B3 | B1、B3，另有 B5、B7 连带失败（4 failed / 7） |
| M3 | 策略判定不看开关（invite 直接放行） | B4 | B4（1 failed / 7） |
| M4 | `memberLifecycleBacking` 恒返回 true | C1、C4 | backing 单元断言、C1、C3（3 failed / 7）；**C4 未失败**，见下 |
| M5 | 去掉宾语窗口（整句共现即命中） | C5 | C5 + 关键词单元断言（2 failed / 7） |
| M6 | 经典路径不接核对 | C4 | C4（1 failed / 7） |
| M7 | 停用支撑不看 outcome | C3 | C3 + backing 单元断言（2 failed / 7） |
| M8 | 删掉提示词硬规则一句 | A1 | A1（1 failed / 4） |

M4 说明：规格预期 C1、C4 应失败。实测 C4（经典路径）对该变异免疫——经典路径没有任何成员生命周期动作、根本不读回执，`memberLifecycleBacking` 恒 true 影响不到它（规格 §2.4 自己写明「经典路径 backing 恒为 false」）。变异本身已被 C1（及连带暴露的 C3 与 backing 单元断言）杀死，不构成逃逸。

## 8. 未验证范围

- 真实模型 / 真实 CLI：所有 Manager 与经典回合都用注入的 `cliRunnerOverride` / `interpretConversation`，未验证真实 Agent 是否因提示词变化而真的改口、真的去调 `team_member_invite`（规格已声明留真机验收）。
- 真机 / 桌面端：开关在真实 Electron 界面里的点击、保存与差异预览仅由 SSR 渲染与 store 逻辑测试覆盖，未做桌面交互记录。
- 全量 `pnpm test`：按任务书不跑（集成方执行）。

## 9. 解读与待确认

1. **`hasInviteReceipt` / `hasDeactivateReceipt` 口径**：规格只给了字段名。实现为「本回合是否出现过该类回执（不限状态）」，与 `backing` 的「applied 且生效」口径分开，便于事后核对为什么没有支撑。若期望「仅统计 applied」，改 `recordMemberClaimUnbackedAudit` 里两行即可。
2. **payload 说明的字段清单**：照规格 §2.1 原文（省略了 `scope?`、`discussOnly?`、`requestId?` 等可选字段）；A3 的 targetRef / expectedVersion 说明已与执行器预检逐条核对一致。
3. **核对说明追加位置**：Manager 路径追加在整条渲染消息（含【需要你确认】/【需要说明】等段）之后的末尾；管家原文在前、未被改写。
4. **经典路径核对范围**：只对 `intent === 'chat'` 且 reply 非空做核对；动作模式早退（无文字、有工具调用）与三类宿主确定性意图不核对。事故就发生在 chat 路径。
5. **`DEFAULT_MANAGER_POLICY` 未加该键**：契约保持可选（「缺省视为关闭」），由持久化层显式补 false。若未来想让 shared 默认对象也带显式 false，需要同步改 `mergePolicy` 与多个测试夹具，本包未做。
6. **窗口计数单位**：`slice(verbEnd, verbEnd + 16)` 按 UTF-16 code unit 数；「16 字符以内」按名词起点落在动词后前 16 个字符内判定。关键词级判定，宁可少量误报不可漏报（规格 §5.1）。
7. **撤销文案**：撤销授权会关全部五个自动动作键，原「四个」文案如保留会成为错误陈述，故改为「全部」；若产品希望撤销只关原四个键，需把撤销 patch 构造改回固定键列表（本包按 `AUTO_POLICY_KEYS` 统一处理，保持单一来源）。
8. **M2 连带失败 B5/B7、M4 连带失败 C3/单元断言**：超出规格预期清单的额外捕获，属测试灵敏度冗余，不是问题。

## 10. 集成方复核（2026-12-25，修正提交 `4e71524`）

复核方式：逐文件对照规格 §2；自跑类型检查与定向回归；变异抽查；在提交上跑全量。

### 10.1 工人提交原样（`90b2eb3`）

- 结构核对（实测）：规格文档未被改动（`git diff 9c9c4dc 90b2eb3 -- <规格>` 为空）；`node_modules` 软链未进提交；18 个文件。
- 自跑（实测）：类型检查通过；组一 13 文件 / 189 条、组二 4 文件 / 36 条全绿。
- 挂钩位置（读代码）：经典路径两种模式（信封 / 动作）的模型回复都经 `intent === 'chat'` 落库——`turns.ts` 的 `handleInterpreted` 对 goal / status_question / control 用的是宿主确定性文本——所以 chat 一处覆盖全；Manager 路径 `renderTurnMessage` 只有一个落库点。
- 回执种类（读代码）：`memberLifecycleBacking` 以 `data.kind` 判种类；生效回执的 `data` 是 `TeamMemberInviteResult` / `TeamMemberDeactivationResult`，`kind` 是契约里的必有字段，可靠。

### 10.2 两处修正（先写失败用例，再改）

1. **核对说明措辞**。原文「本回合没有创建或停用执行成员的宿主回执」在「管家发了邀请但被门禁挡下」时不准确：回执存在，只是没生效。宿主自己的说明必须如实，改为「没有**生效的**创建或停用执行成员的宿主回执」（规格 §2.4 同步）。新增用例把该常量与规则句逐字钉死（改一个字都会失败）。
2. **审计口径**。`hasInviteReceipt` 对被挡下的回执记成 false：回执只带 `actionId`，被挡下的回执 `data` 里没有 `kind`，而 §9.1 声明的口径是「本回合出现过该类回执（不限状态）」。修法：新增 `managerActionKindsByActionId(result.steps)`，`receiptLifecycleKind` 在 `data.kind` 缺失时按 `actionId` 回查本回合模型提交的动作。新增 C8。

红 → 绿（实测）：修正前 C6 逐字钉死、C8 均失败。C8 的失败点是：成员行数不变、核对说明已追加，但审计 metadata 的 `hasInviteReceipt` 为 false。修正后 4 文件 / 24 条全绿，类型检查通过。

### 10.3 变异抽查（实测，在提交 `4e71524` 上）

脚本：开跑前核对 5 个目标文件的 md5 等于 HEAD 版本；每次变异后从备份拷回并比对 md5；备份只在退出时清理；结束后 5 个文件逐一等于 HEAD。

| 编号 | 变异 | 实际失败 |
|---|---|---|
| M9（复核新增） | 被挡下的回执不按 `actionId` 回查动作种类 | C8（1 failed / 9） |
| M4 | `memberLifecycleBacking` 恒返回 true | backing 单元断言、C1、C8、C3（4 failed / 9）；C4 未失败（经典路径不读回执，与规格修正一致） |
| M5 | 去掉宾语窗口 | 关键词单元断言、C5（2 failed / 9） |
| M6 | 经典路径不接核对 | C4（1 failed / 9） |
| M1 | 提示词清单去掉两个动作 | A1、A2（2 failed / 4） |
| M3 | 策略判定不看开关 | B4（1 failed / 7） |
| M2 | 写回时丢掉该键 | B1、B3、B5、B7（4 failed / 7） |

过程记录：第一次抽查的脚本有缺陷（还原函数每次调用后删除备份目录），后四处变异没有还原。按原样逐处反向替换恢复（每处断言原文恰好出现一次），核对 `runtime.ts` 相对 `90b2eb3` 零差异、另两个文件只剩复核修正；随后先把修正提交，再用改好的脚本重跑得到上表。那一次的结果不作为证据。

### 10.4 全量回归（实测）

在提交 `4e71524` 上跑 `pnpm test`，带磁盘守护（可用低于 600MiB 停跑）。

| 项 | 结果 |
|---|---|
| 测试文件 | 352 通过，4 跳过（共 356） |
| 用例 | 3255 通过，8 跳过（共 3263） |
| 失败 | 0 |
| 耗时 | 881.83 秒（机器上有其它负载） |
| 工作树 | 开跑前与结束后均无未提交改动 |
| ENOSPC | 0 次，守护未触发 |

对照 dev `d732fc4` 基线（352 文件 / 3235 条 / 8 跳过）：多 4 个测试文件、28 条用例，失败与跳过数不变。

### 10.5 未验证范围（不变）

真实模型是否会因此改口、是否真的去调 `team_member_invite`；真实桌面界面的点击与保存；留真机验收。
