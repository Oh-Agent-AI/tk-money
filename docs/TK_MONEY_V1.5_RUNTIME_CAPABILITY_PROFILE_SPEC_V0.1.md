# 运行时能力档案 规格 V0.1（管家先查「能派给谁」）

状态：规格定稿，待开发。开发基线：`dev b113a98`。本文行号以 `b113a98` 为参照，动手前以实际代码为准。

## 0. 一页看懂

**依据**（用户，2026-12-26）：管家创建 Agent 时应该知道怎么配置。真机上管家建的成员被绑到一个有输出契约缺口的引擎，0 秒失败；管家在规划期放行、执行期才发现。

**现状（读代码）**：宿主已经分别掌握每个引擎的三样健康信息，但没有汇到一处，管家一样都看不到。

- 安装、版本、登录态：`getCachedRuntimeDetection()`（`src/utility/runtime/cli-detector.ts:1478`，只读缓存，10 分钟 TTL）。缓存只在内存里，探测出错的一轮不写。
- 协议握手验证：`listRuntimeProtocolObservations(store)`（`src/utility/db/runtime-setup.ts:165`），按「二进制路径 + 版本」判失效（`src/utility/runtime/runtime-setup-service.ts:459-463`）。
- 能力护照：`nativeSessionRuntimeCapability(runtimeId, options)` 的 `capabilityPassport`（`src/shared/execution.ts:288-310`），只用于任务执行的准入。
- 「实测一次」（`runtime-setup-service.ts:878` 的 `runRealProbe`）真的跑一次最小推理，**结果不落库**，只在 `cli-runner` 的内存记录里，重启即失。设置页的「真实实测：未执行」是写死的文案（`src/renderer/src/components/settings/RuntimeSetupPanel.tsx:193`）。

管家能看到的只有项目状态里「角色 → 引擎」的绑定行（`src/utility/bot/management-context.ts:1276-1284`）。建成员的可用性判定只看二进制与登录态（`src/utility/db/team-member-lifecycle.ts:445-460`）。

**本包做三件事**：

1. **能力档案**：一个纯函数把上面几样汇成每个引擎一份档案，并按固定规则给出「能不能当管家、能不能当成员」的结论。结论由宿主算，不交给模型推断。
2. **管家两条路都能看到**：项目状态的绑定行后面跟上结论（每回合都预取）；新增只读工具 `get_runtime_capabilities` 看全貌。
3. **真实实测落库**：`runRealProbe` 的结果存起来，引擎换版本后旧结果作废；设置页如实显示。

**不做的**：不改建成员的缺省引擎与可用性判定（下一个包）；不改规划校验；不做备选引擎链；不改执行契约；不升 `SCHEMA_VERSION`。

## 1. 目标与非目标

目标：

- 管家每次被叫醒都能看到自己项目绑定的引擎现在能不能用；需要细节时能查到每个引擎的安装、登录、握手、实测与最近成败。
- 「实测过」成为一个可依赖的事实：落库、随引擎版本失效、界面上如实显示。
- 档案与结论是确定性的、只读的、被动的：不拉起 CLI、不写库。

非目标：

- 不改 `defaultRuntimeForRole`（成员省略引擎时的缺省）与 `evaluateTeamMemberRuntimeAvailability`。
- 不改 `executionRuntimeGapReason` 与任务契约。
- 不新增 MCP 工具，不改会话适配器指纹。
- 不让任何结论扩大权限：档案是信息，不是授权。

## 2. 设计

### 2.1 能力档案

新增 `src/utility/runtime/runtime-capability-profile.ts`，导出：

```ts
export type RuntimeCapabilityVerdict = 'ready' | 'degraded' | 'unavailable'

export interface RuntimeCapabilityProfile {
  runtimeId: string
  displayName: string
  install: { status: 'installed' | 'missing' | 'unknown'; version: string | null; path: string | null }
  auth: { status: 'ready' | 'missing_auth' | 'unknown'; detail: string | null }
  protocol: {
    status: 'verified' | 'unverified' | 'failed' | 'not_applicable' | 'unknown'
    verifiedAt: string | null
    detail: string | null
  }
  liveTest: { status: 'passed' | 'failed' | 'not_run'; at: string | null; detail: string | null }
  /** 宿主验证记录里已验证的能力键；取不到验证记录时是空对象 */
  passport: Partial<Record<AgentCapabilityKey, AgentCapabilityState>>
  memberModes: { oneShot: boolean; nativeSession: boolean; workspace: boolean }
  toolChannel: RuntimeToolChannel
  recent: { lastSuccessAt: string | null; consecutiveFailures: number; lastError: string | null }
  verdict: {
    manager: RuntimeCapabilityVerdict
    member: RuntimeCapabilityVerdict
    /** 不是「可用」时，给人和模型看的原因，按命中顺序 */
    reasons: string[]
  }
}

export function buildRuntimeCapabilityProfile(store: AdeStore, runtimeId: string): RuntimeCapabilityProfile
export function listRuntimeCapabilityProfiles(store: AdeStore): RuntimeCapabilityProfile[]
```

- `listRuntimeCapabilityProfiles` 按 `RUNTIME_PROVIDER_IDS` 的顺序，每个引擎一份；`buildRuntimeCapabilityProfile` 对不在 `RUNTIME_PROVIDER_IDS` 里的 id 也返回一份档案（结论是不可用），不抛错。
- **数据来源只有三处，全部只读**：`getCachedRuntimeDetection()`（绝不触发探测）、`listRuntimeProtocolObservations(store)` 与当前二进制比对（复用 `RuntimeSetupService.protocolState` 的同一判法，抽成可共用的纯函数，不要抄第二份）、`hostRuntimeAdapterCapabilityOptions(store, runtimeId)` 加 `nativeSessionRuntimeCapability` / `workspaceRuntimeCapability`。
- `displayName` 取运行时的显示名（与设置页一致）。
- `install`：缓存里有且 `available` 为真是 `installed`；有且为假是 `missing`；缓存为空或没有这一项是 `unknown`。`version`、`path` 取缓存里的值。
- `auth`：取缓存里的 `authStatus`；缓存里没有这一项是 `unknown`。`detail` 取 `note`。
- `protocol`：`RuntimeSetupProtocolState.status` 原样取；存过的观测与当前二进制路径或版本对不上时按 `unverified` 处理，`detail` 写「Runtime 路径或版本已变化，需要重新握手验证」；这个引擎的驱动不需要握手时是 `not_applicable`；没有记录是 `unverified`。
- `liveTest`：读 §2.4 的落库记录；记录里的二进制路径或版本与当前对不上，按 `not_run` 处理。
- `passport`：`nativeSessionRuntimeCapability(...).capabilityPassport.claims` 里状态为 `verified` 的键；没有护照时是空对象。
- `memberModes`：`oneShot` 恒为真（任何推理引擎都能跑一次性推理）；`nativeSession` 是护照里 `native_session` 已验证；`workspace` 是护照里 `tools.workspace` 已验证。
- `recent`：读 `agent_runs` 里这个引擎最近 20 条运行（按 `started_at` 从新到旧）。`lastSuccessAt` 是其中最新一条 `succeeded` 的 `finished_at`；`consecutiveFailures` 是从最新一条往回数、连续 `failed` 的条数（遇到别的状态就停）；`lastError` 是最新一条失败的 `error_message`，截到 200 字。

**结论规则**（宿主确定性计算，写成一个纯函数并单独测；下面每条都有对应用例）：

| 编号 | 条件 | 结论 | 原因文案 |
|---|---|---|---|
| V1 | 不在 `RUNTIME_PROVIDER_IDS` 里，或是 `local_builtin`、`cli_mmx` | 管家与成员都不可用 | 不是可用的推理引擎 |
| V2 | 缓存里这一项 `available` 为假 | 都不可用 | 未检测到可执行程序（带缓存的 `note`） |
| V3 | 缓存里这一项 `authStatus` 是 `missing_auth` | 都不可用 | 缺少登录授权（带缓存的 `note`） |
| V4 | 缓存为空或没有这一项 | 都降级 | 本进程尚未探测这个引擎 |
| V5 | 这个引擎的驱动需要握手，而协议状态不是 `verified` | 都降级 | 协议握手未验证或已失效 |
| V6 | 真实实测的记录是失败 | 都降级 | 最近一次真实实测失败 |
| V7 | `consecutiveFailures` 达到 3 | 都降级 | 最近连续 3 次运行失败 |
| — | 以上都不命中 | 都可用 | 无 |

- 不可用的优先级高于降级；`reasons` 按命中的顺序列全（例如同时缺登录与握手未验证，两条都在）。
- 「需要握手」的判法与 `protocolRequired(descriptor.driverKind)` 同源（`runtime-setup-service.ts` 已在用）。

### 2.2 项目状态的绑定行

`renderManagementContextAsText` 的「运行时绑定：」每行（`src/utility/bot/management-context.ts:1279`）末尾追加：

```
；结论：管家{可用|降级|不可用}、成员{可用|降级|不可用}{（原因；原因）}
```

- 原因只在结论不是「可用」时写，每条截到 80 字。
- 结论取自 §2.1 的档案（按这一行的 `runtimeId`）。同一个引擎被多个角色绑定就出现多次，不去重。
- 没有绑定行时这一段与改动前逐字一致。

### 2.3 新增只读工具 `get_runtime_capabilities`

- 入参：`{ runtimeId?: string }`（strict）。省略时返回全部引擎；给了只返回这一个。
- 出参：`{ generatedAt, runtimes: RuntimeCapabilityProfile[], note }`。`note` 固定一句：「结论由宿主按规则算出；降级与不可用的原因见 reasons。真实实测未做时 liveTest 为 not_run。」
- `runtimeId` 不是已知引擎：返回新错误码 `MANAGEMENT_RUNTIME_NOT_FOUND`，文案「未知的运行时」，不出数据。已知但不可用的引擎（例如 `local_builtin`）照常返回档案。
- 只读：调用前后库不变，不触发探测。
- 登记在既有只读工具出现的地方（动手前 grep `get_task_briefs` 再找全）：
  1. `MANAGER_READ_TOOL_IDS`（`src/shared/manager-contracts.ts:362`）
  2. `MANAGEMENT_TOOL_IDS`（`src/utility/bot/management-tools.ts:30`）、zod schema、工具定义与 `MANAGEMENT_TOOLS`、`MANAGEMENT_TOOL_MAP`（`GET_TASK_BRIEFS_TOOL`，约 `:885`，可当模板）
  3. `src/utility/bot/manager-runtime.ts` 三处：回合输出 JSON Schema 的 `tool` 枚举（`:153`）、`OUTPUT_CONTRACT` 的「tool 只能是 …」（`:194`）、`READ_TOOL_GUIDE`（`:251`）
  4. `src/utility/bot/manager-read-tools.ts` 按 `MANAGER_READ_TOOL_IDS` 自动生效，核对即可
- 它是按需调用的工具，不进每回合的预取（预取仍然只有三个）。
- 工具说明与 `READ_TOOL_GUIDE` 那一行写明：为成员选引擎、判断某个引擎能不能用之前先查；结论是降级或不可用的引擎不要派给它新工作；真实实测没做过（`not_run`）时，这个引擎的输出能不能过交付契约还没有验证过。

### 2.4 真实实测落库

`src/utility/db/runtime-setup.ts` 加一对函数，与协议观测同一写法（存 `app_settings` 的一个 JSON 键）：

```ts
export interface RuntimeLiveTestObservation {
  status: 'passed' | 'failed'
  at: string
  detail: string | null
  binaryPath: string | null
  version: string | null
}
export function listRuntimeLiveTestObservations(store: AdeStore): Partial<Record<RuntimeCliId, RuntimeLiveTestObservation>>
export function saveRuntimeLiveTestObservation(store: AdeStore, runtimeId: RuntimeCliId, observation: RuntimeLiveTestObservation): void
```

- `RuntimeSetupService.runRealProbe`（`runtime-setup-service.ts:878`）在实测结束后写记录：成功写 `passed`，失败写 `failed`，`detail` 是失败原因（截到 300 字）；`binaryPath`、`version` 取实测当时的值。实测没跑起来（比如被拒绝授权、进程没启动）不写记录。
- `RuntimeSetupView`（`src/shared/runtime-setup-contracts.ts:47-70`）加 `liveTest: { status: 'passed' | 'failed' | 'not_run'; at: string | null; detail: string | null }`。记录与当前二进制路径或版本对不上时返回 `not_run`（旧结果作废）。
- 设置页「真实实测：」那一行改为按 `liveTest` 显示：`not_run` 仍是「未执行」，`passed` 是「通过（时间）」，`failed` 是「失败：原因」。其它文案不动。
- IPC 不新增通道（仍是 `ade:runtimes:setup:realProbe` 与状态查询），但返回形状多一个字段，沿 `src/shared/ipc.ts`、`src/preload/index.ts`、`src/main/index.ts`、`src/utility/index.ts` 四处核对一遍，确认没有对返回形状做整体校验或全等比较的地方。

### 2.5 不变量

1. **被动**：建档案不拉起 CLI、不触发探测、不写库。缓存为空时如实返回「未知」与降级，不去补探测。
2. **确定性**：同样的库与缓存，两次调用的结果相同；结论只由 §2.1 的规则表得出。
3. **不扩大权限**：档案与结论不进任何授权判定；本包不改 `defaultRuntimeForRole`、`evaluateTeamMemberRuntimeAvailability`、`executionRuntimeGapReason`。
4. **指纹不变**：新工具只进信封，不进 MCP 工具名单，会话适配器的 `configDigest` 与改动前一致（指纹只吃 `ADE_MCP_TOOL_DEFINITIONS`、`ADE_BOT_TOOL_NAMES` 与 Workflow 工具名三个名单，`src/utility/agent-session/service.ts:3450-3461`）。
5. **实测记录随版本作废**：引擎换了二进制路径或版本，旧的实测结果不再显示为通过。
6. **不升 schema**：记录存 `app_settings`，`SCHEMA_VERSION` 仍是 59。

## 3. 用例（必交）

新测试文件 `src/utility/__tests__/v1.5-runtime-capability-profile.test.ts`；界面用例加在既有的 `src/renderer/src/components/settings/runtime-setup-ui.test.ts`。全部断言实际结果。造数据照既有测试的写法：探测缓存用 `cli-detection-cache.test.ts` 里的办法种，协议观测用 `saveRuntimeProtocolObservation`，适配器验证记录用 `seedVerifiedSessionObservation` 一类的既有助手（先 grep，11 个测试文件在用）。

**A. 能力档案**

- A1 已安装、登录正常、握手已验证、没有失败运行 → 管家与成员都可用，`reasons` 为空，`recent.consecutiveFailures` 为 0。
- A2 缓存里 `available` 为假 → 都不可用，原因含「未检测到可执行程序」与缓存的 `note`。
- A3 缓存里 `authStatus` 是 `missing_auth` → 都不可用，原因含「缺少登录授权」。
- A4 协议状态是 `unverified` → 都降级，原因含「协议握手未验证或已失效」；把观测里的 `binaryPath` 改成与缓存里的路径不同，结论同样是降级（路径或版本变了按未验证处理）。
- A5 驱动不需要握手的引擎（`structured_cli`）→ 不因协议降级，`protocol.status` 是 `not_applicable`。
- A6 真实实测记录是 `failed` → 都降级，原因含「最近一次真实实测失败」。
- A7 缓存为空 → 都降级，原因含「本进程尚未探测」，`install.status` 是 `unknown`。
- A8 `agent_runs` 里这个引擎最新 3 条是 `failed` → 都降级，原因含「最近连续 3 次运行失败」，`consecutiveFailures` 是 3；最新 3 条里夹一条 `succeeded` → 不降级，`consecutiveFailures` 是 0，`lastSuccessAt` 是那条的时间。
- A9 `local_builtin`、`cli_mmx` 与不在 `RUNTIME_PROVIDER_IDS` 里的 id → 都不可用，原因含「不是可用的推理引擎」，不抛错。
- A10 同时缺登录与握手未验证 → 两条原因都在，不可用在前。
- A11 有已验证的原生会话记录 → `passport.native_session` 是 `verified`，`memberModes.nativeSession` 为真；没有记录 → `passport` 是空对象，`memberModes` 里只有 `oneShot` 为真。
- A12 `listRuntimeCapabilityProfiles` 的条数与顺序等于 `RUNTIME_PROVIDER_IDS`。
- A13 **被动与只读**：缓存为空时建档案后缓存仍为空（没有触发探测）；建档案与调用工具前后，库里的表与设置键不变。
- A14 **确定性**：同一份库与缓存，连续两次结果逐字相同。

**B. `get_runtime_capabilities`**

- B1 省略 `runtimeId` → 返回全部引擎，每个都有 `verdict` 与 `liveTest`。
- B2 给了 `runtimeId` → 只返回这一个。
- B3 未知 id → `MANAGEMENT_RUNTIME_NOT_FOUND`，不出数据；多传一个键被拒（strict）。
- B4 同源登记，对 `MANAGER_READ_TOOL_IDS` 的每一项断言：`getManagementTool(id)` 存在且 `risk` 为 `read`；`buildManagerPrompt` 的文本里出现这个 id；回合输出 JSON Schema 的 `tool` 枚举包含它；`OUTPUT_CONTRACT` 里「tool 只能是 …」那句包含它；`READ_TOOL_GUIDE` 里有它。既有用例 `v1.5-work-brief-read.test.ts` 的 C5 已遍历这份清单，新工具只登记一部分时必有一条失败——跑它并确认。
- B5 不在预取里：`buildManagerPrompt` 返回的 `toolReceipts` 仍是三个。
- B6 调用计入 `toolActions` 预算（与其它只读工具一致）。
- B7 工具说明与 `READ_TOOL_GUIDE` 里有指引（钉关键词：选引擎、不要派给它新工作、`not_run`）。

**C. 项目状态的绑定行**

- C1 绑定了一个可用引擎 → 该行末尾有「结论：管家可用、成员可用」，没有括号原因。
- C2 绑定了握手未验证的引擎 → 有「降级」与原因，原因截到 80 字。
- C3 没有绑定行 → 「运行时绑定：」这一段与改动前逐字一致；其余各段不受影响。
- C4 同一个引擎绑了两个角色 → 两行都带结论。

**D. 真实实测落库**

- D1 `runRealProbe` 成功 → `listRuntimeLiveTestObservations` 里有 `passed`，`at` 是这次的时间，`binaryPath`、`version` 是当时的值。
- D2 失败 → 记录是 `failed`，`detail` 是失败原因。
- D3 记录存的是旧版本（改缓存里的版本）→ `getState` 返回的 `liveTest.status` 是 `not_run`；档案里同样是 `not_run`，不再降级。
- D4 没有记录 → `not_run`，界面显示「真实实测：未执行」（既有界面用例仍通过）。
- D5 界面：`passed` 显示「通过」与时间；`failed` 显示「失败」与原因。
- D6 IPC 返回形状：`runRealProbe` 与状态查询的返回里带 `liveTest`，既有 `runtime-setup-ipc.test.ts` 通过。

**E. 不变量**

- E1 指纹不变：`sessionAdapterConfigDigest` 在改动前后的输入名单相同（断言三个名单的并集与基线相同）。
- E2 `SCHEMA_VERSION` 仍是 59，没有新迁移。
- E3 本包没有改 `defaultRuntimeForRole`、`evaluateTeamMemberRuntimeAvailability`、`executionRuntimeGapReason`（对这三个函数所在文件，diff 里除 import 外没有改动；证据文档里贴 `git diff --stat`）。
- E4 既有的只读工具与管理上下文用例仍通过。

**变异检查必做**。脚本每次从备份拷回并比对 md5，备份只在最后退出时清理；开变异前先确认未变异的树全绿。

| 编号 | 变异 | 应失败 |
|---|---|---|
| M1 | 结论规则去掉「握手未验证降级」 | A4、C2 |
| M2 | 结论规则把「缓存为空」判成可用 | A7 |
| M3 | 连续失败从最新一条往回数时不停（遇到 `succeeded` 继续累加） | A8 |
| M4 | 新工具漏登记某一处（三处至少各试一次） | B4 |
| M5 | 绑定行不渲染结论 | C1 |
| M6 | 实测记录不做版本比对（旧版本仍算通过） | D3 |
| M7 | `runRealProbe` 不落库 | D1 |
| M8 | 档案把不在名单里的 id 判成可用 | A9 |
| M9 | 工具对未知 id 照常返回空档案而不报错 | B3 |
| M10 | 去掉原因文案的截断 | C2 |

## 4. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm test v1.5-runtime-capability-profile
pnpm test bot-management-tools bot-manager-read-tools structured-repair bot-manager-runtime bot-management-turn
pnpm test v1.5-work-brief-read v1.5-work-brief bot-management-context v15-05d-plan-entry-points
pnpm test runtime-setup-ipc cli-detection-cache cli-runtime
pnpm test src/renderer/src
pnpm run build
git diff --check
```

这个包不升 schema。全量由集成方统一补跑；工人不跑全量。

## 5. 既有测试与文档的处置

- `bot-manager-read-tools.test.ts` 第 27 行「四个只读工具都走既有工具注册表」：它遍历 `MANAGER_READ_TOOL_IDS`，数量随新增变化，断言机制不变；标题里的数字如果与实际不符就改掉。
- `bot-management-tools.test.ts` 里按 `toolId` 逐个喂空入参的穷举：新工具会被自动枚举到，按既有口径补期望（省略 `runtimeId` 是合法的，按合法入参处置）。
- `bot-management-context.test.ts` 与 `v1.5-work-brief-read.test.ts` 里对「运行时绑定」或任务行有逐字相等断言的：只有绑定行多了结论，按「形状随宿主读出形状变化」处置，逐条写进证据文档。
- `runtime-setup-ui.test.ts` 第 92 行断言「真实实测：未执行」：没有记录时仍应通过，不改。
- 文档：`docs/TK_MONEY_AGENT_CAPABILITY_GAP_AND_MCP_PLAN_V0.1.md`（未入库的方案草案）里 A1 一行，不动。

## 6. 解读与待确认

1. **`recent` 读 `agent_runs`，不分项目**。引擎稳不稳定是机器层面的事，跨项目看更准，也更便宜。
2. **连续失败门槛 3 次是我定的**。两次可能是偶然；真机上如果发现太钝或太灵，再调。
3. **缓存为空按降级、不按不可用**。管家自己可能正跑在这个引擎上，判成不可用会自相矛盾；降级加原因「尚未探测」是如实的。
4. **本包不改建成员的缺省引擎**。那是下一个包：缺省改成「成员结论为可用的引擎里最近验证通过的」，可用性判定接本档案。
5. **未验证范围**：结论与真机上引擎实际能不能跑对不对得上，只能真机看。本包保证的是信息齐、规则确定。
6. **真机验收**（打包后）：
   1. 让管家「看看现在有哪些引擎能用」→ 它调用 `get_runtime_capabilities`，如实转述每个引擎的结论与原因。
   2. 在设置里对一个引擎点「实测一次」→ 记录落库，再问管家，它说得出这个引擎实测通过或失败。
   3. 重启应用后再问 → 实测结论仍在（不再随重启丢失）。

   截图与记录放 `artifacts/`，不入库。

## 7. 与其它包的关系

是「按档案建成员与规划」的前置：那个包让 `defaultRuntimeForRole` 与 `evaluateTeamMemberRuntimeAvailability` 读本档案。本包不改这两个函数。「契约钉能力形态」与「管家备选引擎链」都排在那之后。
