# 按档案给成员选引擎 规格 V0.1（收窄版）

状态：规格定稿，待开发。开发基线：集成分支 `84b0970`（第一批五个包合并后的头；含运行时能力档案）。本文行号以该基线为准，动手前以实际代码为准。

## 0. 一页看懂

**依据**（用户，2026-12-26）：管家创建 Agent 时应该知道怎么配置。真机上管家建的成员被绑到一个有输出契约缺口的引擎，0 秒失败。

**现状（读代码）**：

- 邀请成员时不给引擎，缺省就是**角色绑定**的引擎（管家自己那个角色绑什么，成员就绑什么）——`defaultRuntimeForRole`（`src/utility/db/team-member-lifecycle.ts:317-322`），调用点是 `inviteTeamMember`（`:686`）与 `resolveTeamMemberInviteRuntimeId`（`:926`）。
- 可用性判定只看二进制探测与登录态（`defaultRuntimeAvailability`，`:450-462`）；探测缓存里没有这一项时放行。
- 回执只说可用或不可用，不说降级，也不说引擎是哪来的。

**本包做三件事**（能力档案已经在第一个包里落地，这里只是消费它）：

1. **省略引擎时按档案选**：角色绑定的引擎对成员「可用」就用它；否则在「成员结论为可用」的引擎里选证据最强的一个；一个都没有才退回角色绑定，并说明原因。
2. **可用性判定读档案**：放行口径不变（不可用才挡），但降级的原因进回执。
3. **提示词写明规则**：建成员前先查引擎；任务按**角色绑定的引擎**执行，那个引擎对成员不可用时计划会被拒，先请 CEO 改绑定。

**范围说明（重要）**：任务契约钉的是角色绑定的引擎，成员的引擎偏好排在契约之后（`src/utility/executor/task-executor.ts:795-812`）。所以本包对**管家规划出来的任务**（契约里写了引擎）不起换引擎的作用，只对契约里没写引擎的任务生效。真正让管家绕开坏引擎，需要先定「管家能不能自己给任务或角色换引擎」，不在本包。本包不假装解决了那次 0 秒失败——当时那个引擎在宿主看来各项健康，要等连续失败或实测失败后档案才会把它判成降级。

**不做的**：不改规划校验与 `executionRuntimeGapReason`；不改角色绑定；不改成员偏好参与执行解析的顺序；不做 `team_member_update`（另包）；不升 `SCHEMA_VERSION`。

## 1. 目标与非目标

目标：

- 管家或 CEO 邀请成员、没指定引擎时，不再无条件继承角色绑定的引擎。
- 回执说清引擎是哪来的、有没有降级。
- 管家在提示词里知道契约与绑定的关系。

非目标：

- 不做负载均衡；候选排序只看证据强弱，不看负载。
- 不改 `defaultRuntimeForRole` 在停用成员兜底路径上的用法。
- 不改手动路径「引擎不可用仍建成员、标 `pending_runtime`」的既有行为。

## 2. 设计

### 2.1 选引擎

`src/utility/db/team-member-lifecycle.ts` 新增导出：

```ts
export type TeamMemberRuntimePickSource =
  /** 调用方给了引擎 */
  | 'explicit'
  /** 角色绑定的引擎对成员可用 */
  | 'role_binding'
  /** 角色绑定的引擎不可用或降级，按档案另选了一个成员结论为可用的 */
  | 'profile_pick'
  /** 角色绑定的引擎不可用或降级，且没有别的可用引擎 */
  | 'role_binding_fallback'

export interface TeamMemberRuntimePick {
  runtimeId: string
  source: TeamMemberRuntimePickSource
  /** 角色绑定的引擎；管家提示 CEO 改绑定时用 */
  roleBindingRuntimeId: string
  /** 给回执的说明：另选的原因、退回的原因 */
  notes: string[]
}
export function pickTeamMemberRuntime(
  store: AdeStore,
  projectId: string,
  role: string,
  explicitRuntimeId?: string | null
): TeamMemberRuntimePick
```

步骤：

1. 给了引擎（去首尾空白后非空）→ `explicit`，`notes` 为空。
2. `roleBinding = defaultRuntimeForRole(store, projectId, role)`。
3. `buildRuntimeCapabilityProfile(store, roleBinding).verdict.member` 是 `ready` → `role_binding`。
4. 否则在 `listRuntimeCapabilityProfiles(store)` 里取 `verdict.member === 'ready'` 的，按下面的顺序选第一个 → `profile_pick`：
   1. 真实实测通过的排在前面，通过的里面按实测时间从新到旧；
   2. 协议握手验证时间从新到旧（没验证过的排后面）；
   3. 最近一次成功运行从新到旧（没有的排后面）；
   4. 仍相同按 `RUNTIME_PROVIDER_IDS` 的顺序。
   `notes`：`角色绑定的引擎 {roleBinding} 对成员不可用或降级（{原因；原因}），按能力档案改选 {runtimeId}`。
5. 一个都没有 → `role_binding_fallback`，`runtimeId` 是 `roleBinding`；`notes`：`角色绑定的引擎 {roleBinding} 对成员不可用或降级（{原因；原因}），没有其它对成员可用的引擎`。

调用点（两处都换，保证管家路径与手动路径选到同一个引擎）：

- `resolveTeamMemberInviteRuntimeId`（`:926`）：返回 `pickTeamMemberRuntime(...).runtimeId`，签名不变。
- `inviteTeamMember` 里的 `requestedRuntime`（`:686`）：`normalized.runtimeId` 为空时用选出来的。复用匹配（`candidateRuntime === requestedRuntime`）照旧按选出来的比。

不动的地方：`memberRuntimeId`（`:325`）与停用成员的两处兜底（`:1232`、`:1346`）仍用 `defaultRuntimeForRole`。

### 2.2 可用性判定读档案

`defaultRuntimeAvailability(runtimeId)`（`:450-462`）换成读档案的实现（需要 `store`，三个调用点 `:811`、`manager-executor.ts:631`、`utility/index.ts:431` 手里都有）：

| 档案结论 | 返回 |
|---|---|
| `unavailable` | `{ available: false, reason: 原因用「；」连接, notes: [] }` |
| `degraded` | `{ available: true, reason: null, notes: 原因 }` |
| `ready` | `{ available: true, reason: null, notes: [] }` |

- `TeamMemberRuntimeAvailability` 加可选的 `notes?: string[]`。
- **放行口径不变**：现在「探测缓存里没有这一项」是放行的，档案把这种情况判为降级（不是不可用），仍然放行；现在挡的三种（不是推理引擎、没检测到可执行程序、缺登录）对应档案的 V1–V3，仍然挡。
- `ports.runtimeAvailability` 注入仍然优先（既有测试靠它）。
- `evaluateRuntimeAvailability`（`:913`）与 `evaluateTeamMemberRuntimeAvailability`（`:934`）走同一份。

### 2.3 回执带说明

- `TeamMemberInviteResult`（`src/shared/manager-contracts.ts`）加两个可选字段：`runtimeSource?: TeamMemberRuntimePickSource`、`runtimeNotes?: string[]`。
- `buildInviteResult`（`:788-906`）：把选引擎的 `notes` 与可用性的 `notes` 并进 `notices`，并填这两个字段。`readiness` 的判定不变（降级不算 `pending_runtime`）。
- 管家路径的 `readinessData`（`manager-executor.ts:633-644`）加 `runtimeSource` 与 `runtimeNotes`；回执摘要（`inviteResultSummaryText`，`:588-595`）在 `source` 是 `profile_pick` 时追加「（引擎按能力档案选择）」。

### 2.4 提示词

`src/utility/bot/manager-runtime.ts` 的 `ACTION_PAYLOAD_GUIDE` 里 `team_member_invite` 那一行补两句：

> 省略 runtimeId 时宿主按能力档案选引擎：角色绑定的引擎对成员可用就用它，否则选一个成员结论为可用的引擎，回执里写明。建成员之前先用 get_runtime_capabilities 看结论。任务执行用的是角色绑定的引擎；角色绑定的引擎对成员不可用时，规划出来的任务会被拒——先请 CEO 改角色绑定，或改派给绑定了可用引擎的角色。

其余行不动。`team_member_deactivate` 那一行与硬规则句逐字不变。

### 2.5 不变量

1. **只消费档案**：不改档案的规则与数据来源；不改 `defaultRuntimeForRole` 的定义。
2. **放行口径不变**：今天挡的仍然挡、今天放的仍然放；只多了降级说明。
3. **确定性**：同样的库与缓存，两次选择相同。
4. **显式引擎优先**：给了引擎就按给的，不做替换。
5. **不动规划与执行**：`plan-validation.ts`、`executionRuntimeGapReason`、`task-executor.ts` 的解析顺序一行不改。
6. **指纹与 schema 不变**。

## 3. 用例（必交）

新测试文件 `src/utility/__tests__/v1.5-member-runtime-by-profile.test.ts`。种引擎状态照 `v1.5-runtime-capability-profile.test.ts` 的写法（探测缓存、协议观测、实测记录）；成员与邀请照 `v15-05d-d5-e03-team-lifecycle.test.ts`。

**A. 选引擎**

- A1 给了引擎 → `explicit`，就是给的那个。
- A2 角色绑定的引擎可用 → `role_binding`，`notes` 为空。
- A3 角色绑定的引擎降级（最近一次真实实测失败），另有一个成员结论为可用的引擎 → `profile_pick` 选它，`notes` 写明原因与改选。
- A4 候选排序：三个可用引擎，实测通过的赢；都通过时实测时间新的赢；都没实测时握手验证时间新的赢；都没有时最近成功运行新的赢；仍相同按 `RUNTIME_PROVIDER_IDS` 顺序。
- A5 没有任何可用引擎 → `role_binding_fallback`，引擎是角色绑定，`notes` 写明没有其它可用。
- A6 探测缓存为空（所有引擎都是「尚未探测」的降级）→ `role_binding_fallback`，与改动前的缺省相同。
- A7 连续两次选择结果逐字相同。

**B. 可用性判定**

- B1 不可用的三种（不是推理引擎、没检测到可执行程序、缺登录）→ `available: false`，`reason` 含档案的原因。
- B2 降级（握手未验证）→ `available: true`，`notes` 含原因，`reason` 为 null。
- B3 可用 → `available: true`，`notes` 为空。
- B4 探测缓存里没有这一项 → `available: true`（与改动前一致）。
- B5 注入的 `ports.runtimeAvailability` 仍然优先。

**C. 邀请流程**

- C1 管家路径、没给引擎、角色绑定的引擎降级 → 成员建在选出来的引擎上；回执 `data.runtimeSource` 是 `profile_pick`，`data.runtimeNotes` 含原因，`notices` 里有同一句。
- C2 给了引擎且它不可用 → 用给的那个（不替换），走既有的 `approval_required` + `TEAM_RUNTIME_UNAVAILABLE`。
- C3 手动路径（直接调 `inviteTeamMember`）与管家路径选到同一个引擎。
- C4 复用匹配：已有成员绑在选出来的引擎上 → `reused`。
- C5 角色绑定的引擎可用时，回执 `runtimeSource` 是 `role_binding`，行为与改动前逐字一致。
- C6 回执摘要在 `profile_pick` 时带「（引擎按能力档案选择）」，其它时候不带。
- C7 既有 `v15-05d-d5-e03-team-lifecycle.test.ts` 的 Runtime 缺失、预算不足两组仍通过。

**D. 提示词**

- D1 `ACTION_PAYLOAD_GUIDE` 的邀请行含「能力档案」「get_runtime_capabilities」「角色绑定的引擎」。
- D2 停用行与硬规则句逐字不变（`v1.5-team-lifecycle-prompt.test.ts` 里钉邀请行原文的那条按新原文改，逐条写进证据文档）。

**E. 不变量**

- E1 `plan-validation.ts`、`shared/execution.ts`、`task-executor.ts` 三个文件没有改动（证据文档贴 `git diff --stat`）。
- E2 `sessionAdapterConfigDigest` 的输入名单不变。
- E3 `SCHEMA_VERSION` 仍是 59。
- E4 停用成员的两处兜底仍按角色绑定（既有停用用例仍通过）。

**变异检查必做**。脚本每次从备份拷回并比对 md5，备份只在最后退出时清理；开变异前先确认未变异的树全绿。

| 编号 | 变异 | 应失败 |
|---|---|---|
| M1 | 只在角色绑定的引擎「不可用」时才另选（降级不另选） | A3 |
| M2 | 候选排序反过来（取证据最弱的） | A4 |
| M3 | 降级判成不可用 | B2、C5 以外的降级路径 |
| M4 | 缓存里没有这一项判成不可用 | B4 |
| M5 | 说明不进回执 | C1 |
| M6 | 给了引擎也被替换 | A1、C2 |
| M7 | 探测缓存为空时不退回角色绑定 | A6 |

## 4. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm test v1.5-member-runtime-by-profile
pnpm test v15-05d-d5-e03-team-lifecycle v15-d5e-b2-runtime-and-routing v15-d5e-b5-authority-and-runtime
pnpm test v1.5-team-lifecycle-prompt v1.5-team-lifecycle-claim-guard v15-d5e-b4a-u15-member-revision
pnpm test v1.5-runtime-capability-profile v1.5-manager-team-roster bot-management-turn bot-management-tools
pnpm test cli-detection-cache runtime-setup-ipc
pnpm run build
git diff --check
```

这个包不升 schema。全量由集成方统一补跑；工人不跑全量。

## 5. 既有测试与文档的处置

- `v1.5-team-lifecycle-prompt.test.ts` A1 逐字钉邀请行原文：按 §2.4 的新原文改，逐条写进证据文档；停用行与硬规则句不动。
- `v15-05d-d5-e03-team-lifecycle.test.ts` 用注入的 `ports.runtimeAvailability`：B5 之外的用例不受影响；若有用例断言可用性原因的原文，按档案的原因文本逐条改并记录。
- `v1.5-manager-team-roster.test.ts` 里成员的 `runtimeId` 来自名册摘要（`memberRuntimeId`），本包不改它。
- 文档：`docs/TK_MONEY_AGENT_CAPABILITY_GAP_AND_MCP_PLAN_V0.1.md`（未入库的方案草案）不动。

## 6. 解读与待确认

1. **收窄的理由**见 §0 的范围说明。本包保证的是：新建的成员不会被默认绑到一个已知降级或不可用的引擎上，且管家知道契约按角色绑定执行。
2. **降级也另选**。角色绑定的引擎只是「尚未探测」时，所有引擎通常都尚未探测，结果是退回角色绑定；只有别的引擎已有可用证据时才会另选。
3. **候选排序是我定的**：实测通过是最强的证据（输出能不能过交付契约验证过），其次是握手验证，再次是历史成功。
4. **显式给了引擎不替换**。管家明确指定时以它的为准；不可用就走既有的挡法与手工路线。
5. **未验证范围**：管家看到新的提示词后会不会先查档案、会不会去请 CEO 改绑定，只能真机看。
6. **真机验收**（打包后）：
   1. 把管家自己的引擎弄成降级（例如对它点「实测一次」并让它失败），再让管家邀请一个成员、不指定引擎 → 回执写「引擎按能力档案选择」，成员绑在另一个可用引擎上。
   2. 让管家指定那个降级的引擎 → 回执是 `approval_required`，带原因与手工路线。
   3. 问管家「任务会跑在哪个引擎上」→ 它说得清按角色绑定。

   截图与记录放 `artifacts/`，不入库。

## 7. 与其它包的关系

依赖运行时能力档案（`buildRuntimeCapabilityProfile`、`listRuntimeCapabilityProfiles`）。`team_member_update`（改成员配置）另包。「契约钉能力形态」与「管家的引擎选择权」排在其后。
