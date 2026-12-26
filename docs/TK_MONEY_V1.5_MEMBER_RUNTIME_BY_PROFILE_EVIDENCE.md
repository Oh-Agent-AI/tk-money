# 按档案给成员选引擎 证据文档

规格：`docs/TK_MONEY_V1.5_MEMBER_RUNTIME_BY_PROFILE_SPEC_V0.1.md`（未修改）。

## 基线与提交

- 开发基线：`9ac0c88`（= 集成分支头 `84b0970` + 本包规格提交），分支 `feat/v1.5-member-runtime-by-profile`。
- 提交（自底向上，全部只按路径 add 本包文件）：
  1. `8d34ff1` feat(v1.5): pick member runtime by capability profile when invite omits runtimeId
  2. `ae11b84` feat(v1.5): read member runtime availability from capability profile with unchanged pass rules
  3. `c83ff2c` feat(v1.5): carry runtime pick source and notes into team member invite receipts
  4. `21a070b` feat(v1.5): document profile-based member runtime selection in the manager prompt
  5. `e0bf68f` test(v1.5): pin member runtime invariants for schema, digest inputs and deactivation fallback

## 改动文件（`git diff 9ac0c88 --stat`）

```
 src/shared/manager-contracts.ts                    |  18 +
 src/utility/__tests__/v1.5-member-runtime-by-profile.test.ts | 700 ++++++++++++++
 src/utility/__tests__/v1.5-runtime-capability-profile.test.ts |  11 +-
 src/utility/__tests__/v1.5-team-lifecycle-prompt.test.ts   |   3 +
 src/utility/bot/manager-executor.ts                |  18 +-
 src/utility/bot/manager-runtime.ts                 |   3 +-
 src/utility/db/team-member-lifecycle.ts            | 140 ++++-
 src/utility/index.ts                               |   2 +-
 8 files changed, 859 insertions(+), 36 deletions(-)
```

E1 不变量：`git diff 9ac0c88 --stat -- src/utility/coordinator/plan-validation.ts src/shared/execution.ts src/utility/executor/task-executor.ts` 输出为空（三个文件一行未改）。

## 规格 §2 各条落点

| 条目 | 落点 |
|---|---|
| §2.1 `TeamMemberRuntimePickSource` | `src/shared/manager-contracts.ts`（`TeamMemberInviteResult` 所在的共享层；规格原文写在 lifecycle 模块，因共享层不能依赖 utility 层，类型放在 shared、lifecycle 引用，见「解读与待确认」1） |
| §2.1 `TeamMemberRuntimePick` / `pickTeamMemberRuntime` | `src/utility/db/team-member-lifecycle.ts`（`defaultRuntimeForRole` 之后新增；候选排序 `compareRuntimeCandidates` 同文件） |
| §2.1 调用点 1 | `inviteTeamMember`：`runtimePick = pickTeamMemberRuntime(...)` 在事务内、requestId 重放分支之前计算，`requestedRuntime = runtimePick.runtimeId`；复用匹配照旧按选出来的比 |
| §2.1 调用点 2 | 管家执行器 `performTeamMemberInvite` 改调 `pickTeamMemberRuntime`（规格写的是换 `resolveTeamMemberInviteRuntimeId` 的内部实现；执行器要拿完整的来源与说明，所以直接调新函数。`resolveTeamMemberInviteRuntimeId` 因此没有调用方，复核时已删除，见「复核记录」） |
| §2.1 不动的 | `memberRuntimeId` 与停用成员两处兜底（wait 分支与正式停用分支）仍走 `memberRuntimeId → defaultRuntimeForRole`，E4 有用例钉住 |
| §2.2 `TeamMemberRuntimeAvailability` | 加可选 `notes?: string[]` |
| §2.2 `defaultRuntimeAvailability` | 改为读 `buildRuntimeCapabilityProfile(store, runtimeId).verdict`：unavailable → `{available:false, reason: reasons.join('；'), notes:[]}`；degraded → `{available:true, reason:null, notes: reasons}`；ready → `{available:true, reason:null, notes:[]}` |
| §2.2 两个求值入口 | `evaluateRuntimeAvailability`（私有）与 `evaluateTeamMemberRuntimeAvailability`（导出，签名加 `store` 首参）都走同一份；`ports.runtimeAvailability` 仍然优先 |
| §2.2 三个调用点 | 同文件 `buildInviteResult`、`manager-executor.ts`、`utility/index.ts`（TeamDeliveryEngine 的 runtimeCheck）都改为传 `store` |
| §2.3 回执字段 | `TeamMemberInviteResult` 加可选 `runtimeSource?` / `runtimeNotes?`；`buildInviteResult` 把选引擎 notes 与可用性 notes 并进 `notices` 并填两个字段；`readiness` 判定不变（降级不算 `pending_runtime`） |
| §2.3 管家路径 | `performTeamMemberInvite`：改调 `pickTeamMemberRuntime` 取完整选择结果，`readinessData` 加 `runtimeSource` / `runtimeNotes`；`inviteResultSummaryText` 在 `profile_pick` 时追加「（引擎按能力档案选择）」 |
| §2.4 提示词 | `manager-runtime.ts` 的 `ACTION_PAYLOAD_GUIDE` 邀请行末尾逐字追加规格两句；停用行与两条硬规则句逐字未动 |

## §3 用例

新测试文件 `src/utility/__tests__/v1.5-member-runtime-by-profile.test.ts`，23 条全部通过。引擎状态全部种数据（替身探测快照 + 观测记录 + agent_runs），不拉起真实 CLI。

| 用例 | 内容与结果 |
|---|---|
| A1 | 给了引擎（含首尾空白）→ `explicit`，就是给的那个，`notes` 空；角色绑定健康时也不替换。通过 |
| A2 | 角色绑定档案结论可用（已探测、握手已验证）→ `role_binding`，`notes` 空。通过 |
| A3 | 角色绑定降级（真实实测失败），另有成员结论可用的引擎 → `profile_pick`，`notes` 含「最近一次真实实测失败」与「按能力档案改选」。通过 |
| A4 | 排序五个子案：实测通过的赢；都通过时实测时间新的赢；都没实测时握手验证时间新的赢；structured_cli 不需握手时最近成功运行新的赢；证据全同时按 `RUNTIME_PROVIDER_IDS` 顺序。通过 |
| A5 | 无任何可用引擎（缺登录 + 缺可执行）→ `role_binding_fallback`，引擎是角色绑定，`notes` 含「没有其它对成员可用的引擎」。通过 |
| A6 | 探测缓存为空（全部「尚未探测」降级）→ `role_binding_fallback`，引擎与 `getRuntimeBinding` 一致（改动前缺省相同），且未触发探测。通过 |
| A7 | 同库同缓存连续两次 `pickTeamMemberRuntime` JSON 逐字相同。通过 |
| B1 | 三种不可用（不是推理引擎 / 未检测到可执行程序 / 缺登录）→ `available:false`，`reason` 含档案原因，多条原因用「；」连接。通过 |
| B2 | 降级（握手未验证）→ `available:true`，`reason:null`，`notes:['协议握手未验证或已失效']`。通过 |
| B3 | 可用 → `available:true`，`notes:[]`。通过 |
| B4 | 探测缓存里没有这一项（单项缺失与整个缓存为空都试了）→ `available:true`、`reason:null`（放行与改动前一致），原因进 `notes`。通过 |
| B5 | 注入的 `ports.runtimeAvailability` 仍然优先：档案可用注入不可用 → 挡；档案不可用注入可用 → 放。通过 |
| C1 | 管家路径没给引擎、角色绑定降级 → 成员建在选出的引擎上（`team_members.runtime_binding_ref` 可查），回执 `runtimeSource:'profile_pick'`、`runtimeNotes` 含原因、`notices` 里有同一句。通过 |
| C2 | 给了引擎且不可用 → 用给的不替换，`approval_required` + `TEAM_RUNTIME_UNAVAILABLE`，`runtimeSource:'explicit'`，不建成员。通过 |
| C3 | 手动路径与管家路径选到同一引擎。通过 |
| C4 | 复用匹配：已有成员绑在选出的引擎上 → `reused`，成员不重复。通过 |
| C5 | 角色绑定可用 → `runtimeSource:'role_binding'`、`runtimeNotes:[]`、`notices:[]`、`readinessReason` 为改动前默认句「成员与 Runtime、费用授权均可用（…）」，管家摘要不带档案后缀。通过 |
| C6 | 回执摘要 `profile_pick` 时带「（引擎按能力档案选择）」，`explicit` 时不带。通过 |
| C7 | 既有 `v15-05d-d5-e03-team-lifecycle.test.ts` 的 Runtime 缺失、预算不足两组仍通过（实测：该文件 11 条全绿，见下「验证命令与结果」）。 |
| D1 | 邀请行含「能力档案」「get_runtime_capabilities」「角色绑定的引擎」，规格两句逐字在行内。通过 |
| D2 | 停用行与硬规则句逐字不变，停用行末尾未被追加新句。通过 |
| E2 | `sessionAdapterConfigDigest` 输入名单不变（同输入同摘要、`cliResume` 参与不变）。通过 |
| E3 | `SCHEMA_VERSION` 仍是 59。通过 |
| E4 | 停用成员兜底仍按角色绑定：无画像成员停用后，目录摘要的 `runtimeId` 是角色绑定引擎而非档案改选引擎。通过 |

## 改动的既有用例（逐条）

只改了两个既有测试文件，没有 `it.skip`、没有放宽断言：

1. `src/utility/__tests__/v1.5-runtime-capability-profile.test.ts` E3「defaultRuntimeForRole / evaluateTeamMemberRuntimeAvailability / executionRuntimeGapReason 行为不变」：
   - `evaluateTeamMemberRuntimeAvailability` 两处调用加 `store` 首参（导出签名按规格 §2.2 变化，调用点同步是本包范围）。
   - 缓存为空时 `cli_codex` 的期望从 `{available:true, reason:null}` 改为 `{available:true, reason:null, notes:['本进程尚未探测这个引擎','协议握手未验证或已失效']}`：放行口径不变，多出的是降级 `notes`；`cli_codex` 是 codex_app_server 驱动需要握手，缓存为空时档案的 V4+V5 两条原因都命中。
   - `local_builtin` 期望 `available` 为假保持不变（只加 `store` 参数）。
   - 同一条里 `executionRuntimeGapReason` 的断言未动。
2. `src/utility/__tests__/v1.5-team-lifecycle-prompt.test.ts` A1「kind 清单含两个动作、有两行 payload 说明与硬规则」：
   - 原有 6 条断言逐字保留（邀请行字段清单是前缀包含，行尾追加不影响）。
   - 新增 2 条断言钉 §2.4 追加的两句原文，防止提示词回退。

既有用例里有断言可用性原因原文的：没有（`v15-05d-d5-e03-team-lifecycle.test.ts` 走 `ports` 注入自己的原因文本，未改）。

## 可用性判定改动前后对照

输入 → 改动前（`defaultRuntimeAvailability(runtimeId)`，只看探测缓存与登录态）/ 改动后（读能力档案）：

| 输入 | 改动前 | 改动后 |
|---|---|---|
| 未知 id 或 `local_builtin` / `cli_mmx`（不是推理引擎） | 挡，reason「Runtime X 未配置可用的推理 Agent（…）」 | 挡（V1），reason 改为档案原因（如「不是可用的推理引擎；本进程尚未探测这个引擎」） |
| 探测缓存里这一项 `available:false` | 挡，reason「Runtime X 当前不可用：note 或 未检测到已安装可执行程序」 | 挡（V2），reason「未检测到可执行程序（note）」 |
| 探测缓存里这一项 `authStatus:'missing_auth'` | 挡，reason「…缺少登录授权」 | 挡（V3），reason「缺少登录授权（note）」 |
| 探测缓存里没有这一项（含整个缓存为空） | 放行 `{available:true, reason:null}` | 放行 `{available:true, reason:null, notes:[本进程尚未探测这个引擎(；协议握手未验证或已失效)]}`——口径不变，只多降级说明 |
| 探测正常但协议握手未验证/失效（需要握手的驱动） | 放行（改动前不看协议） | 放行 + `notes:['协议握手未验证或已失效']` |
| 真实实测失败 / 最近连续 3 次运行失败 | 放行（改动前不看） | 放行 + 对应降级 `notes` |
| 探测正常、无其他问题 | 放行 `{available:true, reason:null}` | 放行 `{available:true, reason:null, notes:[]}` |

结论：今天挡的三种仍然挡（同样输入同样挡），今天放的仍然放；变化只有 reason 文本（档案原因）与降级 `notes`。挡/放的判定集合不变（B4、B5、C5 钉住）。

## 验证命令与结果

全部在开发 worktree 实跑（先按规格 §4 的验证环境导出 PATH，使 pnpm 与 Node 24 可用）：

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node 与 web 两个 tsconfig 无错误） |
| `pnpm test v1.5-member-runtime-by-profile` | 1 个文件、23 条全部通过 |
| `pnpm test v15-05d-d5-e03-team-lifecycle v15-d5e-b2-runtime-and-routing v15-d5e-b5-authority-and-runtime` | 3 个文件、30 条全部通过 |
| `pnpm test v1.5-team-lifecycle-prompt v1.5-team-lifecycle-claim-guard v15-d5e-b4a-u15-member-revision` | 3 个文件、14 条全部通过 |
| `pnpm test v1.5-runtime-capability-profile v1.5-manager-team-roster bot-management-turn bot-management-tools` | 4 个文件、88 条全部通过 |
| `pnpm test cli-detection-cache runtime-setup-ipc` | 2 个文件、9 条全部通过 |
| `pnpm run build` | 通过（主进程、preload、renderer 全部构建成功） |
| `git diff --check` | 无输出（无空白错误） |

全量未跑（按任务书由集成方统一补跑）。

## 变异表 M1–M7

脚本流程：开跑前核对两个目标文件的 md5 等于 `HEAD` 版本 → 备份 → 逐条变异（片段唯一性校验）→ 跑 `pnpm test v1.5-member-runtime-by-profile` → 从备份拷回 → 与 HEAD md5 比对；备份只在脚本退出时清理。每条变异还原后 md5 均与 HEAD 一致，脚本结束工作树干净、用例恢复全绿。

| 编号 | 变异内容 | 应失败 | 实测抓到的用例（exit=1） | 结果 |
|---|---|---|---|---|
| M1 | 只在角色绑定「不可用」时才另选（`=== 'ready'` → `!== 'unavailable'`，降级不另选） | A3 | A3（另波及 A6、A7、C1 等 profile_pick 路径） | CAUGHT |
| M2 | 候选排序反过来（`compareRuntimeCandidates(b, a)`，取证据最弱） | A4 | A4 | CAUGHT |
| M3 | 降级判成不可用（degraded 分支返回 `available:false`） | B2、B2 以外的降级路径 | B2、B4 | CAUGHT |
| M4 | 缓存里没有这一项判成不可用（档案 V4 `degraded = true` → `unavailable = true`） | B4 | B4 | CAUGHT |
| M5 | 说明不进回执（`runtimeNotes` 恒为 `[]`，不并入 notices） | C1 | C1 | CAUGHT |
| M6 | 给了引擎也被替换（显式分支短路改 `if (false)`） | A1、C2 | A1、C2（另波及 C6） | CAUGHT |
| M7 | 探测缓存为空时不退回角色绑定（fallback 返回第一个名单引擎） | A6 | A6（另波及 A5） | CAUGHT |

## 未验证范围

- 真实模型、真实引擎：全部用种数据（替身探测快照、观测记录、假运行记录），没有拉起任何真实 CLI 或发起真实推理调用。
- 真机：管家看到新提示词后是否真的先查 `get_runtime_capabilities`、遇到坏引擎时是否请 CEO 改绑定，只能打包后在真机按规格 §6.6 验收（未做，本包不发布）。
- 渲染层对 `runtimeSource` / `runtimeNotes` / 新 notices 的展示效果未验证（字段是可选新增，渲染层不改也能编译通过）。

## 解读与待确认

1. **`TeamMemberRuntimePickSource` 放在 `src/shared/manager-contracts.ts`**，不是规格 §2.1 字面写的 lifecycle 模块：`TeamMemberInviteResult` 在共享层，共享层不能 import utility 层。lifecycle 里 `TeamMemberRuntimePick` 引用共享层类型，语义与规格一致。
2. **管家没给引擎时，执行器不再把解析结果当显式引擎传给 `inviteTeamMember`**（`payload.runtimeId` 缺省就不传该字段）：否则邀请回执里的来源会永远记成 `explicit`，C1 要求的 `profile_pick` 无从谈起。两条路径各自调 `pickTeamMemberRuntime`，同库同缓存确定性一致（C3 钉住）。代价是管家路径会算两次选择，无副作用（档案绝对只读）。
3. **重放（replayed）回执的 `runtimeSource` / `runtimeNotes` 按当前库与缓存重新计算**，可能与当初创建成员时的来源不同（例如缓存后来变了）。成员实际绑定的引擎仍以 `memberRuntimeId` 读到的存储值为准（回执 `runtimeId` 字段），来源字段只描述本次请求的选择依据。规格未写重放场景，选了最简单的确定性做法。
4. **`resolveTeamMemberInviteRuntimeId` 已在复核时删除**（`174cc01`）：工人版本按规格 §2.1「签名不变」保留了它的导出，但管家执行器改调 `pickTeamMemberRuntime` 取完整选择结果之后，它在仓库里已无任何调用方（见文末「复核记录」）。
5. **候选排序的解释**：实测通过 > 握手验证时间 > 最近成功运行 > 名单顺序，是规格 §2.1 步骤 4 的直译；「没验证过的排后面」用空串排在 ISO 时间之后实现（not_applicable 引擎同样排后）。
6. **降级也另选**：角色绑定只是「尚未探测」时通常所有引擎都尚未探测，结果退回角色绑定（A6）；只有别的引擎已有可用证据才另选。
7. **契约与绑定**：本包对管家规划出的任务（契约里写了引擎）不起换引擎作用，`plan-validation.ts`、`shared/execution.ts`、`task-executor.ts` 一行未改（E1 有 diff 证据）。

## 复核记录（集成方，2026-12-26）

在工人交付的头 `89dfe80` 上做的，都是实际运行：

- 重跑 `pnpm run typecheck`（通过）与任务书的五组定向用例：23/23、30/30、14/14、88/88、9/9，与工人所报一致。
- 逐条看了被改的 2 条既有用例，都没有放宽：`v1.5-runtime-capability-profile.test.ts` E3 只是加了 `store` 首参、把降级原因写进期望（仍断言放行、`reason` 为 null）；`v1.5-team-lifecycle-prompt.test.ts` A1 新增 2 条断言，原断言未动。
- 独立重做 3 个变异（备份 → 改 → 跑 → 从备份拷回 → 比对 md5；还原后 23 条恢复全绿）：M1 被 A3、A6、A7、C1、C3、C4、C6 抓到；M3 被 B2、B4 与 `v1.5-runtime-capability-profile.test.ts` E3 抓到；M5 被 C1 抓到。
- 扫描新增行里的本机路径与真实 id：无。
- 放行口径的核对（读代码）：改动前的判定是「不在 `RUNTIME_PROVIDER_IDS` 或 `isUsableAgentRuntime` 为假 → 不可用；缓存里 `available` 为假 → 不可用；`authStatus` 是 `missing_auth` → 不可用；其余放行」。`isUsableAgentRuntime` 的定义恰是「不是 `local_builtin` 且不是 `cli_mmx`」，与档案 V1 相同；V2、V3 与后两条逐条对应。所以今天挡的仍然挡、今天放的仍然放。

追加的修正：

- 删除 `resolveTeamMemberInviteRuntimeId`（`174cc01`）。规格 §2.1 写「签名不变」的前提是管家执行器继续经它解析引擎；执行器需要完整的来源与说明，工人改成直接调 `pickTeamMemberRuntime` 是对的，但留下了这个没有调用方的导出（`git grep` 全仓只有定义处）。

复核时查清、没有改的：

- 执行侧的运行时解析器 `src/utility/members/runtime-resolver.ts` 的 `defaultMemberRuntimeAvailability` 仍是改动前的口径（只看探测缓存，不读档案）；任务执行、成员上下文会话与投递门禁都走它。它与本包的判定在放行与拦截上相同，只在「降级」时没有说明。按规格「不动规划与执行」没有改，记为后续项。
- 重放回执的 `runtimeSource` / `runtimeNotes` 按当前库与缓存重算（解读 3）：接受。来源字段只说明本次请求的选择依据，成员实际绑定的引擎以回执 `runtimeId` 为准。
- 截至本次复核：全量回归没有在这一支上跑，本支也没有合入集成分支。
