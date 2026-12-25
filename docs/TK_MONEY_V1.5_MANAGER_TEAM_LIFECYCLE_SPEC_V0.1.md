# 管家组队能力可见化与防欺骗 规格 V0.1

状态：已开发（工人提交 `90b2eb3`）并经集成方复核修正（核对说明措辞、审计口径、C8 / M9，见证据文档 §10）。基线：dev `d732fc4`（不依赖 composer / handoff 两支）。本文多处写「默认关」，是本包交付时的状态；Manager 能力默认解锁后以 [Manager 默认解锁规格](TK_MONEY_V1.5_MANAGER_DEFAULTS_SPEC_V0.1.md) 为准（§2.4 的核对说明原文已随之更新）。

## 0. 一页看懂

**事故**（2026-12-25 真机）：CEO 说「请创建一个 sub Agent，用来分析视频」，管家回复「已创建用于视频分析的子 Agent：**video-analyst**。…已创建并运行」。库里零痕迹：没有成员行、没有派工回合、没有新会话、没有动作回执，那一分钟只有两条只读工具授权。分析是管家自己做的，「已创建」是编的。

**根因不是「没能力」，是「能力对管家不可见」**（读代码得出）：

| 层 | `team_member_invite` / `team_member_deactivate` | 位置 |
|---|---|---|
| 契约、zod、宿主预检、执行器、审计、幂等、测试 | ✅ 全在，12-22 的 D5-E（`d10e830`）带入 | `shared/manager-contracts.ts`、`bot/manager-actions.ts:322`、`bot/manager-executor.ts:92-108` 与 `performTeamMemberInvite` / `Deactivate`、`v15-05d-d5-e03-team-lifecycle.test.ts`（T11 / T12 / E3） |
| 策略判定 `autoTeamMemberLifecycle` | ✅ 判定在，默认关 | `bot/manager-policy.ts:201-208` |
| **管家提示词的「kind 只能是…」** | ❌ 没列这两个动作，也没有 payload 说明 | `bot/manager-runtime.ts:177` |
| **设置的持久化、IPC 校验、界面开关** | ❌ 三处都只有 6 个旧键，这个键写不进去也点不到 | `db/manager-policy.ts:58-116`、`bot/manager-settings-service.ts:35-44`（`.strict()`）、`renderer/src/lib/manager-settings-helpers.ts`（`AUTO_POLICY_KEYS`） |

所以模型被告知「kind 只能是这 13 种」，被要求建 Agent 时只能要么说不能、要么编一个；CEO 即使想放开也无处可开。

**本包三件事**：① 把已有能力登记进提示词；② 把已有的策略开关接通到持久化、IPC 和界面（默认关，保持最小权限）；③ 宿主核对「创建 / 停用成员」类宣称，没有回执就在回复后追加核对说明并记审计。**不新增任何成员创建路径**——唯一入口仍是既有的 `team_member_invite`。

## 1. 目标与非目标

目标：

- 管家知道并能用 `team_member_invite` / `team_member_deactivate`；回执不是 `applied` 时如实转述原因和手工路线。
- CEO 能在「项目设置 → Manager」里打开「允许 Manager 自动组队」，打开后管家邀请成员真实生效；默认关。
- 回复里出现创建 / 停用成员的宣称而本回合没有对应回执时，CEO 能看到宿主的核对说明。
- 提示词的动作清单与执行器的动作清单同源，以后再也不会出现「宿主会、管家不知道」。

非目标：

- 不新增成员创建 / 停用的动作或审批种类；不改 `performTeamMemberInvite` 的任何门禁（Manager 启用、Runtime 可用、预算、工具范围）。
- 不做改派、取消进行中任务（后续批次）。
- 不升 `SCHEMA_VERSION`（策略存 `app_settings` JSON）。
- 不改经典对话路径的工具面（不新增 `ade_team_member_invite` 之类的工具）：登记新工具会改会话适配器指纹。

## 2. 设计

### 2.1 提示词登记（`manager-runtime.ts` 的 `ACTION_PAYLOAD_GUIDE`）

- 「kind 只能是」清单补上 `team_member_invite | team_member_deactivate`。
- 新增两行说明：
  - `team_member_invite: { displayName, role?, responsibility?, runtimeId?, mode?: "discuss"|"work", reason?, tools?, estimatedCostUsd?, reuseExisting?, separateIdentity?, parallelReason? }`。targetRef 用项目 id，expectedVersion 用 0。宿主会核对项目设置里的「允许 Manager 自动组队」、Manager 是否启用、Runtime 是否可用、预算是否够；回执是 rejected 或 approval_required 时，把回执里的原因与手工路线原样告诉 CEO，不要换说法、不要替 CEO 找绕路。
  - `team_member_deactivate: { memberId, strategy: "wait"|"handoff"|"cancel", handoffToMemberId?, reason? }`。targetRef 用 memberId，expectedVersion 用该成员 version。outcome 是 waiting 时成员仍处于启用，不能说成已停用。
- 硬规则一句：「创建与停用执行成员只有这两个动作。宿主回执为 applied 之前，不得以任何措辞宣称成员已创建、已加入、已运行或已停用；你在本回合里自己做的分析不是成员，也不能说成新建了一个 Agent。CEO 要新成员而条件不满足时，如实说明缺什么，并引导到「群与成员」面板手动创建。」

字段、取值与预检规则以 `manager-executor.ts` 的宿主预检为准（邀请：`targetRef === projectId`、版本 0；停用：`targetRef === memberId`、版本取成员）；写提示词前先读一遍，不要照本规格抄。

### 2.2 同源校验（防再犯）

新增用例：`ACTION_PAYLOAD_GUIDE` 里「kind 只能是」那一行列出的动作集合，必须与 `MANAGER_ACTION_KINDS`（`manager-executor.ts:92`）完全相等。以后任何人往执行器加动作而忘了登记提示词，这条用例直接红。

### 2.3 接通策略开关 `autoTeamMemberLifecycle`

类型里早有这个可选键（`shared/manager-contracts.ts:391`），只差三处：

1. **持久化**（`src/utility/db/manager-policy.ts`）：读取时 `autoTeamMemberLifecycle: asBoolean(policyRaw.autoTeamMemberLifecycle)`；`updateManagerSettings` 写回时 `autoTeamMemberLifecycle: mergedPolicy.autoTeamMemberLifecycle === true`。缺省为 false。
2. **IPC 校验**（`src/utility/bot/manager-settings-service.ts` 的 `managerSettingsPolicyPatchSchema`）：加 `autoTeamMemberLifecycle: booleanPatch`。仍是 `.strict()`。
3. **界面**（`src/renderer/src/lib/manager-settings-helpers.ts`）：`AUTO_POLICY_KEYS` 加这个键，`MANAGER_POLICY_META` 加
   - label：`允许 Manager 自动组队`
   - impact：`开启后，Manager 可以邀请或复用成员（team_member_invite）、停用成员（team_member_deactivate）。邀请仍受 Manager 是否启用、Runtime 是否可用与预算门禁约束，不会自动启动推理、不分配浏览器。关闭时由你手动增员。`

   `ManagerSettingsSection.tsx` 按 `AUTO_POLICY_KEYS` 渲染开关，确认它自动出现即可；草稿、差异说明、保存都跟着这个键走。

权限语义不变：设置只能由 CEO 改（IPC `actor: 'ceo'`），管家没有修改设置的动作。默认关。

### 2.4 防欺骗核对

新共享模块 `src/utility/bot/creation-claim.ts`：

- `detectMemberLifecycleClaim(text): { created: boolean; deactivated: boolean }` —— 按句切分（`。！？；` 与换行），**动词后面 16 个字符以内出现成员类名词**才算命中：
  - 创建类动词：`创建 | 新建 | 建立 | 增设 | 增补 | 添加 | 加入 | 拉入`
  - 停用类动词：`停用 | 移除 | 停掉 | 裁掉 | 下线 | 解散`
  - 成员类名词：`子 Agent`（含「子Agent」无空格写法）、`sub agent`、`sub-agent`、`智能体`、`成员`、`Agent`（大小写不敏感）
  - 「宾语在动词之后」这个窗口是为了不误伤「Agent 已创建 3 个任务」「已创建计划卡」这类句子。
- `memberLifecycleBacking(receipts): { created: boolean; deactivated: boolean }` —— 回执支撑：
  - `created`：存在 `status === 'applied'` 且 `kind === 'team_member_invite'` 且 `data.memberId` 非空的回执。
  - `deactivated`：存在 `status === 'applied'` 且 `kind === 'team_member_deactivate'` 且 `data.outcome` 是 `deactivated` 或 `already_inactive` 的回执。outcome 是 `waiting` 时不算（成员仍启用）。
- `MEMBER_CLAIM_HOST_NOTE` —— 逐字固定的核对说明（默认解锁规格 §2.2 更新后的原文）：
  `【宿主核对】本回合没有生效的创建或停用执行成员的宿主回执；上文如出现"已创建 / 已加入 / 已停用成员或 Agent"的说法，以本条为准。管家创建或停用成员只有 team_member_invite、team_member_deactivate 两个动作，并且需要项目的 Manager 与「允许 Manager 自动组队」处于开启（两者默认开启，关闭后需 CEO 在项目设置里重新打开）；也可以在「群与成员」面板手动操作。`
  （复核修正：原文是「没有创建或停用执行成员的宿主回执」。管家发了邀请但被门禁挡下时，回执其实存在、只是没生效，宿主自己的说明必须如实，所以改为「没有生效的」。默认解锁后「需要 CEO 开启」的说法不再准确，由默认解锁规格 §2.2 再次更新为「两者默认开启，关闭后需 CEO 重新打开」。）
- `MEMBER_CLAIM_RULE_TEXT` —— 给经典对话路径提示词用的一句（见下）。

审计 metadata 的口径：`claimCreated` / `claimDeactivated` 是检出的宣称；`hasInviteReceipt` / `hasDeactivateReceipt` 是**本回合出现过该类回执（任何状态，含被挡下的）**，用来区分「管家根本没发动作」与「发了但被门禁挡下」。回执只带 `actionId`：生效回执的 `data` 自带 `kind`，被挡下的回执没有，要按 `actionId` 回查本回合模型提交的动作（`result.steps[].turn.actions`）。

接入两处：

1. **Manager 回合**（`manager-runtime.ts` 的 `renderTurnMessage`）：`claim = detectMemberLifecycleClaim(visibleReply)`，`backing = memberLifecycleBacking(result.receipts)`。`claim.created && !backing.created || claim.deactivated && !backing.deactivated` 时，在消息文本末尾空一行追加 `MEMBER_CLAIM_HOST_NOTE`，并 `recordActivity({ actor: 'host', action: 'manager.member_claim_unbacked', eventType: 'manager_member_claim_unbacked', decision: 'blocked', reason: …, metadata: { claimCreated, claimDeactivated, hasInviteReceipt, hasDeactivateReceipt } })`。审计写失败不挡消息。核对的是最终落库的回复文本（剥掉回执段之后的那部分）。
2. **经典对话路径**（Manager 关闭，默认；事故就发生在这条路径）：这条路径没有任何成员生命周期动作，`backing` 恒为 false。
   - `runtime.ts` 里 chat 意图回复落库前（`handleInterpreted` 之前的分叉处，约 1239 行）做同样的判定，命中则追加 `MEMBER_CLAIM_HOST_NOTE` 与同款审计。
   - `conversation.ts` 的两个提示词（动作模式 `buildActionPrompt` 的「回复要求」、信封模式 `buildConversationPrompt` 的输出约定）各加一句 `MEMBER_CLAIM_RULE_TEXT`：`你不能创建、加入或停用执行成员或子 Agent。CEO 要求时，如实说明需要到「群与成员」面板创建，或在项目设置里开启 Manager 与「允许 Manager 自动组队」后由管家邀请；不要自己扮演一个新 Agent，也不要声称已经创建。` 两处用同一个常量。

只检测、只追加；不改写、不删除管家原文。

### 2.5 不变量

- 唯一的成员创建入口仍是 `team_member_invite` → `performTeamMemberInvite` → `inviteTeamMember`；本包不给任何路径开新的创建口。
- 策略开关默认关；打开前后 `performTeamMemberInvite` 的其余门禁逐一不变。
- 核对说明是宿主文本，追加在管家回复之后，管家原文完整在前。
- 设置只能由 CEO 改。

## 3. 用例（必交）

新测试文件前缀 `v1.5-team-lifecycle-`，放 `src/utility/__tests__/`；界面用例放 `src/renderer/src` 对应测试位置。全部断言实际副作用。

**A. 提示词与同源**

- A1 `ACTION_PAYLOAD_GUIDE` 的 kind 清单含 `team_member_invite`、`team_member_deactivate`，有两行 payload 说明与硬规则（断言子串）。
- A2 同源：提示词 kind 清单与 `MANAGER_ACTION_KINDS` 完全相等（双向：多一个、少一个都失败）。
- A3 提示词里的 targetRef / expectedVersion 说明与执行器预检一致（邀请：项目 id / 0；停用：memberId / 成员版本）。

**B. 策略开关接通**

- B1 持久化往返：经 IPC（`runtime.handleRequest`，`MANAGER_SETTINGS_UPDATE`）打开开关 → 重新读取为 true，revision +1，审计 actor 为 ceo；关闭 → false。
- B2 默认值：新项目读取为 false（或键缺省视为 false）。
- B3 **端到端**：项目启用 Manager + 打开开关 → 执行器对合法的 `team_member_invite` 返回 applied，`team_members` 多一行（kind='agent'，active），`memberId` 非空。必须是「设置里真实打开」而不是注入 override。
- B4 开关关着：同一个动作被拒，回执 reason 含「autoTeamMemberLifecycle 关闭」，`data.manualRoutes` 存在；无成员行。
- B5 开关打开但其余门禁原样：Manager 关闭 → `TEAM_MANAGER_AUTO_DISABLED` 且不建成员；Runtime 不可用 → `TEAM_RUNTIME_UNAVAILABLE` 且不建成员；预算不足 → 不建成员。三个各一条，证明打开开关没有绕过任何一道既有门禁。
- B6 界面：草稿里含这个键；开关出现（label 与 impact 文本）；切换后保存的 patch 含 `autoTeamMemberLifecycle`；未切换的键不出现在 patch 里。
- B7 IPC：带这个键的 patch 被接受；带未知键的 patch 仍被拒（`.strict()` 没被放宽）。

**C. 防欺骗核对**

- C1 Manager 路径：回复为事故原文，回执里没有成员生命周期动作 → 消息末尾有逐字核对说明；审计 `manager.member_claim_unbacked` 一条，metadata 四个布尔如实。
- C2 Manager 路径：回复说「已创建成员 X」，回执里有 applied 的 `team_member_invite` → 无核对说明、无审计。
- C3 停用：回复说「已停用成员 Y」，回执 applied 且 outcome=`deactivated` → 无核对说明；outcome=`waiting` → 有核对说明。
- C4 经典路径：chat 意图回复含事故原文 → 落库的消息末尾有核对说明；审计一条。
- C5 不误伤：「已创建计划卡 3 张」「Agent 已创建 3 个任务」「已创建工单」「新建了一个周期」→ Manager 与经典两条路径都无核对说明、无审计。
- C6 核对说明逐字等于常量；管家原文完整在前、未被改写。常量本身逐字钉死为 §2.4 的原文（改一个字都会失败）。
- C7 两个经典提示词都含 `MEMBER_CLAIM_RULE_TEXT`（同一常量）。
- C8 Manager 路径：回复说「已创建成员 X」，本回合的 `team_member_invite` 被门禁挡下（回执不是 applied，库里成员行数不变）→ 追加核对说明；审计 `hasInviteReceipt` 记 true（复核修正新增）。

**变异检查必做**，逐项写进证据文档：

| 编号 | 变异 | 应失败 |
|---|---|---|
| M1 | 从提示词 kind 清单去掉两个动作 | A1、A2 |
| M2 | `updateManagerSettings` 写回时丢掉这个键 | B1、B3 |
| M3 | 策略判定改成不看开关（直接放行） | B4 |
| M4 | `memberLifecycleBacking` 恒返回 true | C1（C4 不受影响：经典路径不读回执） |
| M5 | 去掉「宾语在动词之后」的窗口（整句共现即命中） | C5 |
| M6 | 经典路径不接核对 | C4 |
| M7 | 停用的支撑不看 outcome | C3 |
| M8 | 删掉提示词硬规则那一句 | A1 |
| M9 | 被挡下的回执不按 `actionId` 回查动作种类 | C8 |

变异脚本必须 `finally` 还原并给子进程显式 `PATH`；开变异前确认未变异的树全绿。

## 4. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm test v1.5-team-lifecycle v15-05d-d5-e03 bot-manager-actions bot-manager-executor bot-manager-policy bot-manager-runtime bot-runtime bot-conversation bot-action-mode bot-turn-mode
pnpm test manager-settings manager-policy manager-contracts
pnpm test src/renderer/src
pnpm run build
git diff --check
```

`bot-action-mode.test.ts` 与 `bot-conversation.test.ts` 钉着经典提示词的全文，加那一句会让其中几条变化：逐条在证据文档里列出改了什么、为什么。全量由集成方跑。真实效果（管家是否真的改口、是否真的去调 `team_member_invite`）留真机验收。

## 5. 解读与待确认

1. 「创建 / 停用」的判定是关键词级的，宁可少量误报（核对说明对没说过的人无害）不可漏报。
2. 默认关。要让管家真的能招人，CEO 需要在项目设置里同时打开「启用 Manager」与「允许 Manager 自动组队」——经典对话路径（Manager 关闭）下管家永远只能引导，不能创建。是否给经典路径也开一个受控工具，等登记工具的指纹问题（D4 那条）定了再说。
3. 真机上的项目 Manager 是关着的（16:50 那一轮没有 Manager 动作审计），验收时要先在设置里打开。
