# 管家自主运营 包 B 证据文档：能力结论、引擎身份、自动重握手、交付实测、绑定门与去重

分支：`feat/v1.5-mao-b-verify`；基线：`27acb00`（`dev` `25666e8` + 规格提交）。
规格唯一依据：`docs/TK_MONEY_V1.5_MANAGER_AUTONOMOUS_OPERATIONS_SPEC_V0.1.md`（全程未修改）。

## 1. 改动清单

### 1.1 能力结论四档（§5.2）

- `src/utility/runtime/runtime-capability-profile.ts`
  - `RuntimeCapabilityVerdict` 加 `'stale'`（`ready | stale | degraded | unavailable`）。
  - `RuntimeCapabilityVerdictRuleInput` 加 `protocolRecordExpired`、`liveTestRecordExpired`；`evaluateRuntimeCapabilityVerdict` 保持纯函数：
    - `unavailable`：非推理引擎 / 未检测到可执行程序 / 缺少登录授权；
    - `degraded`：本进程未探测、需要握手而无有效记录、握手 failed、交付实测 failed、交付实测 `not_run`（仅引擎本身已探测、已安装、已登录的推理引擎）、连续 3 次运行失败；
    - `stale`：没有不可用 / 降级原因，只是曾有有效协议握手或通过的交付实测，因引擎身份变化或交付契约版本变化而失效（原因「记录过期」）；
    - 优先级 `unavailable > degraded > stale > ready`，原因按命中顺序列出（`记录过期` 去重一次）。
  - `buildRuntimeCapabilityProfile` 计算当前 `engineIdentityKey`、`protocolRecordExpired`、`liveTestRecordExpired`；档案仍绝对被动只读（不探测、不写库）。
  - `formatRuntimeCapabilityVerdictSuffix` 标签加 `stale: '记录过期'`；绑定行（`management-context.ts`）与任何使用该后缀的地方自动呈现「记录过期」。
- `src/utility/db/team-member-lifecycle.ts`：`defaultRuntimeAvailability` 把 `stale` 与 `degraded` 一样返回 `available: true` + `notes`；`unavailable` 仍不可用。
- `src/utility/bot/management-tools.ts`：`GET_RUNTIME_CAPABILITIES_NOTE` 文案补「记录过期」（`get_runtime_capabilities` 工具描述行未动，留给包 A）。
- 设置页 `RuntimeSetupPanel` 无需新标签：协议过期时 `protocol.detail` 显示「引擎身份已变化，记录过期，需要重新握手验证。」；`liveTest` 过期按 `not_run` 显示「未执行」。

### 1.2 引擎身份（§5.2）

- 新增 `src/utility/runtime/runtime-engine-identity.ts`
  - 内置引擎（`cli_dsh` + `source === 'bundled'`）：`bundled:dsh:<version>:<contentHash>`，不含应用包路径；
  - 外部 CLI：`external:<runtimeId>:<resolvedPath>@<version>`；
  - 没有缓存项 / 无法解析路径：`unresolved:<runtimeId>`（fail-closed）；
  - `currentEngineIdentityForRuntime(runtimeId)` 只读探测缓存，不触发探测。
- `src/utility/runtime/dsh-runtime.ts`：新增 `bundledDshContentHash`（manifest.json + 入口文件内容 sha256，不含绝对路径）。
- `src/utility/runtime/cli-detector.ts`：`probeDshRuntime` 对 bundled 来源写入 `RuntimeInfo.engineContentHash`。
- `src/shared/contracts.ts`：`RuntimeInfo` 加可选 `engineContentHash`。
- `src/shared/runtime-setup-contracts.ts`：`RuntimeSetupProtocolState` / `RuntimeSetupLiveTestState` 加 `engineIdentityKey`、`contractVersion` 可选字段；`RuntimeSetupBinaryState` 加 `engineIdentityKey`。
- `src/utility/db/runtime-setup.ts`：协议 / 实测观测 schema 接收 `engineIdentityKey`、`contractVersion`。
- `src/utility/runtime/runtime-protocol-state.ts`：`runtimeBinaryIdentityChanged` 替换为 `runtimeEngineIdentityChanged`（按 `engineIdentityKey` 判过期；旧记录无该字段、当前身份缺失均按过期，fail-closed）；过期详情含「记录过期」。
- `src/utility/runtime/runtime-setup-service.ts`：`binaryState` 计算 `engineIdentityKey`；`verify` 各分支、`runRealProbe` 写记录时带 `engineIdentityKey`；`runRealProbe` 同时写 `contractVersion = MEMBER_DELIVERY_CONTRACT_VERSION`；`liveTestState` 按身份 + 契约版本判过期。
- `src/shared/execution-contract.ts`：新增 `MEMBER_DELIVERY_CONTRACT_VERSION = 1`。

### 1.3 自动重握手与真实成功刷新（§5.2）

- 新增 `src/utility/runtime/protocol-reverify.ts`
  - `reverifyStaleProtocolsOnStartup({ store, runtimeSetup, env? })`：目标 = 被角色绑定（`runtime_bindings` / `project_runtime_bindings`）或被 active 成员使用（`team_member_runtime_prefs` / `team_members.runtime_binding_ref`）的引擎中，`protocolRequired` 且协议状态为 `unverified`（过期或未验证，跳过 `failed` / `not_applicable`）的；
  - 依次 `runtimeSetup.verify(runtimeId, 'protocol')`；按 `runtimeSetup` 实例维护 `inFlight`（单飞）与 `attempted` 集合（每进程每引擎最多一次）；写 `runtime.protocol_reverified` / `runtime.protocol_reverify_failed` 审计；
  - `listRuntimesInUse(store)` 导出供测试与复用；
  - 环境变量：`ADE_DISABLE_PROTOCOL_REVERIFY=1` 关闭；`ADE_ENABLE_PROTOCOL_REVERIFY=1` 在非 Electron 环境强制开启；`shouldAutoReverifyProtocolsOnStartup()` 在 Electron 或非 test 环境默认开，单测/Node 测试环境（`NODE_ENV=test` / `VITEST`）默认跳过启动钩子，避免真实拉起探测。
- `src/utility/index.ts`：`runtimeSetup` 就绪后以 `void` 触发启动自动重验（不阻塞启动）。
- 新增 `src/utility/runtime/protocol-refresh.ts`
  - `refreshRuntimeProtocolRecordAfterSuccessfulTurn({ store, runtimeId, now? })`：需要协议、当前身份可解析（探测缓存已命中）、且记录不是「已 verified 且身份一致」时，写 `status: verified`、`detail: '真实会话成功自动刷新'`、当前 `binaryPath / version / engineIdentityKey`，并写 `runtime.protocol_refreshed_after_success` 审计；
- `src/utility/agent-session/service.ts`：`runTurn` 中 `session.prompt` 返回 `stopReason === 'end_turn'` 后调用上述刷新（旁路，异常不影响回合结果）；`cancelled / timeout / unknown / 抛错` 不刷新。
- 未实现规格中可选的「成功交付同时把该引擎交付实测刷为 passed」：交付解析出口在生产链路里未区分「任务交付」，保守不做；B3 只覆盖协议刷新。

### 1.4 交付实测（§5.3）

- `src/utility/executor/generic-agent.ts`
  - 抽出并导出 `genericSingleDeliveryPromptInstruction(outputs)`，真实推理提示词与交付实测共用同一句 `summary / body` 协议；
  - 导出 `parseMemberDeliveryLiveTestPayload(data, runWorkDir)`：与真实交付同一套 `GenericDeliverySchema` + 指定 `pathInsideRoot` 规则，失败原因可按字段定位（如「交付缺 summary」）；原有 `parseGenericDeliveryPayload` 文案未改（既有断言「没有必需的正文输出」保持）。
- 新增 `src/utility/runtime/member-delivery-live-test.ts`
  - `runMemberDeliveryLiveTest(store, runtimeId, options?)`：可注入 `cliRunnerOverride / resolveOverride / identity / now`；默认路径先调用 `detectInstalledRuntimes()` 确认当前引擎身份，再用 `runStructuredCli`（`GENERIC_DELIVERY_JSON_SCHEMA`，原始解析交给本地同源解析）跑一次最小成员式交付；通过记 `passed`，失败记 `failed` + 截断原因（≤300 字）；
  - 记录写入 `runtime_live_test_observations_v1`，带 `engineIdentityKey` 与 `contractVersion`；`local_builtin` / `cli_mmx` 直接判失败，不假装通过；
  - 导出 `recordMemberDeliveryLiveTestResult`、`memberDeliveryIdentityFor`、`MEMBER_DELIVERY_LIVE_TEST_PROMPT`。
- `src/utility/runtime/runtime-setup-service.ts`：默认 `realProbeRunner` 从 `testRuntimeConnectivity` 改为 `runMemberDeliveryLiveTest`；`testRuntimeConnectivity` 保留原样（不再作为成员绑定实测）。
- 管家侧自动实测接在 `performTeamMemberInvite` 前置阶段（见 1.5）。

### 1.5 绑定门、去重与存量成员判定（§5.3、§5.8）

- `src/utility/db/team-member-lifecycle.ts`
  - 导出 `evaluateMemberEngineDeliveryVerification(store, runtimeId)`：按能力档案 `liveTest.status === 'passed'`（已含引擎身份与契约版本判定）给出 `verified / verdict / liveTestStatus / reason / resolution`；
  - 导出 `assertMemberEngineDeliveryVerified`；`inviteTeamMember` 在所有显式来源入口（`options.origin === 'manual' | 'manager_action'`）的新建 / 复用路径前调用绑定门，失败抛 `TeamMemberLifecycleError('MEMBER_RUNTIME_NOT_VERIFIED')`；
  - 包 C 可复用接口（签名）：
    ```ts
    export interface MemberEngineWorkReadiness {
      ready: boolean
      memberId: string
      runtimeId: string | null
      verdict: RuntimeCapabilityVerdict | 'unknown'
      liveTestStatus: 'passed' | 'failed' | 'not_run'
      code: 'MEMBER_RUNTIME_NOT_VERIFIED' | 'MEMBER_RUNTIME_UNAVAILABLE' | null
      reason: string | null
      resolution: string | null
    }
    export function memberEngineWorkReadiness(
      store: AdeStore,
      projectId: string,
      memberId: string
    ): MemberEngineWorkReadiness
    ```
    错误码常量：`MEMBER_RUNTIME_NOT_VERIFIED_CODE = 'MEMBER_RUNTIME_NOT_VERIFIED'`、`MEMBER_RUNTIME_UNAVAILABLE_CODE = 'MEMBER_RUNTIME_UNAVAILABLE'`。成员不存在/停用/非 agent 返回 `ready: false, code: null` 与原因；引擎不可用返回 `MEMBER_RUNTIME_UNAVAILABLE`；无当前身份 + 契约版本的 passed 交付实测返回 `MEMBER_RUNTIME_NOT_VERIFIED`，带原因与修复建议（重新实测 / 换引擎 / 换成员）。
- `src/utility/members/member-profile-repository.ts`：`saveRuntimePreference` 对 agent 与 manager 成员改绑非空 runtime 都要求有效交付实测，失败抛 `MemberProfileError('MEMBER_RUNTIME_NOT_VERIFIED')`（重新校验顺序在版本冲突之后，不改变既有冲突语义；清空 runtime `null` 不受门禁）。
- `src/utility/bot/manager-executor.ts`
  - 新增 `ManagerActionToolOptions.memberDeliveryLiveTestRunner`（测试注入，默认走真实 `runMemberDeliveryLiveTest`）；
  - 拆分 `prepareTeamMemberInviteReadiness`（同步只读预检：工具 / Manager 开关 / Runtime 可用性 / 预算 / 去重）和 `prepareTeamMemberInviteExecution`（事务外异步自动实测），在 `execute` 的 `team_member_invite` 分支先完成实测再进入原写事务；`performTeamMemberInvite` 写事务内再校验已验证；
  - 去重（`findDuplicateMemberCandidates`）：同项目 active agent 中 `displayName`（忽略大小写与首尾空白）或 `role`（未给按 `general`）相同即命中；未显式 `reuseExisting: true` 且未同时给 `separateIdentity: true` + 非空 `parallelReason` 时返回 `rejected`（`TEAM_MEMBER_DUPLICATE`），`data.candidates` 列出 `memberId / shortId / displayName / role / runtimeId / status / openTasks`，`data.suggestion: 'reuseExisting'`；`reuseExisting` 走既有复用路径，`separateIdentity + parallelReason` 允许新建；
  - 自动实测批准规则（§12 第 1 项）：引擎未通过有效实测时，先 `authorizeManagerModelCall(store, { projectId, runtimeId, turnId: 'member_delivery_live_test:<actionId>', iteration: 1 })` 在既有费用授权与预算内记账；被费用门禁拒绝（`ManagerCostDeniedError` / `ManagerTurnCostBudgetError`）→ `approval_required` 回执（`TEAM_DELIVERY_TEST_APPROVAL_REQUIRED`）+ `appendNeedsYou` 待办卡，不实测、不建成员；调用后 `recordManagerModelCallResult` 登记结果；实测失败或仍无法确认身份一致 → `rejected`（`MEMBER_RUNTIME_NOT_VERIFIED`），回执带失败原因（如「交付缺 summary」），不建成员；通过 → 正常事务创建 / 绑定，回执 `data.deliveryTest` 带 `{ runtimeId, status, verified, attempted }`；
  - `get_team` 输出（`ManagementMemberSummary & { engineLiveTest }`）：
    ```ts
    engineLiveTest: { runtimeId, status: 'passed'|'failed'|'not_run', verified, at, detail, verdict }
    ```
    列表与单成员分支都带；只改 `get_team` 输出区域，未改 `get_runtime_capabilities` 描述。
- `src/utility/bot/management-tools.ts`：`GetTeamResult.members` / `GetTeamMemberResult.member` 带 `GetTeamEngineLiveTest` 字段 `engineLiveTest`。

### 1.6 绑定入口清单（grep 列全）

真实把引擎绑给成员的入口及处理：
1. 管家 `team_member_invite` → `performTeamMemberInvite`：自动实测 / 拒绝 / 批准分支 + `inviteTeamMember(origin: 'manager_action')` 绑定门（C2、C4）。
2. 手工成员邀请 IPC `TEAM_MEMBER_INVITE` → `inviteTeamMember(origin: 'manual')`：绑定门（C5b）。
3. 成员设置改绑 IPC `MEMBER_RUNTIME_SAVE` → `saveRuntimePreference`：agent 与 manager 成员的绑定门（C5a）。
4. 停机/停用写回 profile（`deactivateTeamMember` 的 `writeProfile`）：沿用已有 runtime，不换绑；未加门禁（不构成新的绑定）。
5. `writeStoredMemberProfile`（导出给旧数据/测试的重写函数）：不作为用户入口；不直接加门禁。
6. 角色 / 项目 runtime 绑定（`setRuntimeBinding` / `project_runtime_bindings` / `updateOrchestratorConfig` 直接调用）：绑定角色而非具体成员，不在成员绑定门范围；Manager 设置页入口经 `saveRuntimePreference` 已受门。
7. 重启恢复 / 迁移 / demo seed：不换绑。

存量成员：`get_team` 每个成员带 `engineLiveTest`；`memberEngineWorkReadiness(store, projectId, memberId)` 供包 C 在 `delegate_member_work` 预检调用（`MEMBER_RUNTIME_NOT_VERIFIED` / `MEMBER_RUNTIME_UNAVAILABLE` + 原因与修复建议）。

## 2. 用例

新增 `src/utility/__tests__/v1.5-mao-b-verify.test.ts`（24 条，全部通过）：
- B1 四档：协议身份变化 → stale +「记录过期」；无记录 / 握手 failed / 交付实测 failed → degraded；缺登录 → unavailable；正常 → ready；优先级 `unavailable > degraded > stale > ready`（B1a–c）。
- B2 启动自动重验：只重验被角色绑定或 active 成员使用、协议过期 / 未验证的引擎；未被使用、failed 的引擎不跑；写当前身份与 `runtime.protocol_reverified` 审计；并发单飞、同进程二次调用不重复；环境变量关闭（B2、B2b）。
- B3 真实成功刷新：`end_turn` 回合刷新协议记录（verified + 当前身份 + 详情）；已 verified 且身份一致不重写；`error` 回合不写（B3a、B3b）。
- B4 引擎身份：内置引擎重打包（路径变、版本 / 内容哈希不变）不使记录过期；版本 / 内容哈希变化 → stale；`MEMBER_DELIVERY_CONTRACT_VERSION` 变化 → 过期；外部 CLI 路径变化 → 过期（B4a–c）。
- B5 `defaultRuntimeAvailability`：stale 可用且 notes 含原因；unavailable 仍不可用。
- C1 交付实测：合法 `{summary, body}` → passed；缺 summary → failed 原因「交付缺 summary」；空 body → failed；记录带 `engineIdentityKey` 与 `contractVersion`；非推理引擎 / 缺少可执行入口不假装通过（C1a–d）。
- C2 邀请自动实测：预算内自动实测通过 → 创建并绑定 + 费用凭证；失败 → 拒绝、不建成员、回执带原因；需批准而未获批 → `approval_required` + needs_you 待办消息、不实测、不建成员（C2a–c）。
- C3 存量成员：`get_team` 列表与单成员分支显示 `engineLiveTest` 未实测；`memberEngineWorkReadiness` 返回 `MEMBER_RUNTIME_NOT_VERIFIED` + 原因 / 建议；实测通过后 `get_team` 与 readiness 都通过。
- C4 去重：同名（含首尾空白）/ 同角色 active 成员存在且未声明理由 → 拒绝并列出候选（id、名字、角色、引擎、状态、在办任务数）+ 建议 `reuseExisting`；`reuseExisting: true` 复用；`separateIdentity + parallelReason` 允许新建（C4a、C4b）。
- C5 其它绑定入口：成员设置改绑未实测引擎 → `MEMBER_RUNTIME_NOT_VERIFIED` 且原偏好不变，实测通过后保存成功；手工邀请（manual 入口）未实测被拒、实测通过后可创建（C5a、C5b）。

既有用例更新（更新夹具 / 期望，未删断言）：
- `v1.5-runtime-capability-profile.test.ts`、`v1.5-member-runtime-by-profile.test.ts`：协议 / 实测记录补 `engineIdentityKey`、`contractVersion`；对「可用」的期望补种 passed 交付实测；D3 旧实测作废后按新四档断言 `stale`；A4 改为 stale + 记录过期；A1/A5 等正常档补实测通过。
- 既有组队 / 成员偏好 / 邀请用例补种测试夹具 `src/utility/__tests__/helpers/member-delivery-fixtures.ts` 的 `seedPassedMemberDeliveryTest(store, runtimeId)`（在未探测缓存下写入与 `unresolved:<runtimeId>` 身份一致的 passed 记录）；涉及 `v15-05d-d5-e03-team-lifecycle`、`v1.5-manager-defaults`、`v1.5-team-lifecycle-claim-guard`、`v1.5-team-lifecycle-policy-switch`、`v15-a1-audience-readers`、`v15-d5e-group-context-window`、`v15-d5e-b2-member-profile`、`v15-d5e-b2-runtime-and-routing`、`v15-d5e-b4a-u15-member-revision`、`v15-d5e-b5-authority-and-runtime`、`v15-d5e-final-review-fixes`、`v15-session-stages-bcd`、`v15-d-session-integration`、`v15-a1-orchestrator-session-config`。
- `v15-05d-d5-e03-team-lifecycle.test.ts` T12 Runtime 缺失重试用例：按新去重规则显式传 `reuseExisting: true`（原意是复用先前手工创建的 active 同名成员）。
- `v15-d5e-b5-authority-and-runtime.test.ts` 一处把成员偏好改成 `local_builtin` 的用例：改为直接写 `team_member_runtime_prefs` 行模拟历史已绑数据（绑定门会拒绝绑定无法交付实测的 `local_builtin`；后续执行阻断断言原样保留）。

## 3. 实际运行的命令与结果

环境：`export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"`（所有命令均在 worktree `/Users/em/project/tk-money/.worktrees/mao-b` 中运行）。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（`typecheck:node`、`typecheck:web` 均无报错） |
| `pnpm test v1.5-runtime-capability-profile runtime-setup-ipc v1.5-host-policy-defaults v1.5-member-runtime-by-profile agent-session-service bot-manager-executor bot-management-tools v1.5-mao-b-verify` | 8 files / 145 tests passed |
| 既有受影响用例批次：`pnpm test v1.5-manager-defaults v1.5-manager-receipt-facts v1.5-team-lifecycle-claim-guard v1.5-team-lifecycle-policy-switch v1.5-team-lifecycle-prompt v15-d5e-b2-member-profile v15-d5e-b2-runtime-and-routing v15-d5e-b5-authority-and-runtime v15-d5e-final-review-fixes v15-session-stages-bcd v15-a1-audience-readers v15-d5e-group-context-window v15-a1-orchestrator-session-config` | 13 files / 139 tests passed |
| `pnpm test v15-05d-d5-e03-team-lifecycle` | 11 tests passed |
| `pnpm test v15-05d-d5-e03-team-lifecycle`（补去重用例后复跑） | 11 tests passed |
| `pnpm test v15-d5e-b4a-u15-member-revision v1.5-cost-default v15-05d-d5-e-review-fixes v15-05d-d5-e01-project-team v15-05d-d5-e04-deliveries v15-d5e-b4b-conversation-ipc` | 6 files / 73 tests passed |
| `pnpm test v15-d-session-integration` | 4 tests passed |
| 最终受影响回归批次：`pnpm test v1.5-manager-defaults v1.5-manager-receipt-facts v1.5-team-lifecycle-claim-guard v1.5-team-lifecycle-policy-switch v1.5-team-lifecycle-prompt v15-d5e-b2-member-profile v15-d5e-b2-runtime-and-routing v15-d5e-b5-authority-and-runtime v15-d5e-final-review-fixes v15-session-stages-bcd v15-a1-audience-readers v15-d5e-group-context-window v15-a1-orchestrator-session-config v15-05d-d5-e03-team-lifecycle v15-d-session-integration v15-d5e-b4a-u15-member-revision` | 16 files / 155 tests passed |
| 最终复跑：`pnpm run typecheck` 与 8 个必交定向文件 | typecheck 通过；8 files / 145 tests passed |
| `pnpm run build`（最终树复跑） | 通过（main / preload / renderer 构建成功；仅既有动态导入提示） |
| `git diff --check` | 通过（无输出） |
| 变异前确认 | 工作树 `git status --short` 仅 `?? resources`（软链，未 add）；上述用例全绿 |

未运行 / 跳过（按任务书）：
- 未运行全量 `pnpm test`（任务书明确禁止；合入定稿树时由集成方跑全量）。
- 未做真机验收（§10）：未在 Electron 真机验证自动重握手耗时 / DSH 初始化竞争、真实模型交付实测的花费与时长、真实群聊 / 看板渲染。
- 未做真实 CLI 推理的交付实测（所有实测用例注入替身 runner；`runRealProbe` 默认 runner 已换为交付实测，但本环境未真跑模型）。
- 未实现可选的「成功交付同时刷新交付实测记录」（见 1.3）。
- 未修改包 A/C/D 归属文件（`manager-runtime.ts`、`manager-actions.ts`、`manager-policy.ts`、`shared/manager-contracts.ts`、`bot/runtime.ts`、`bot/manager-events.ts`、`skills/management/*`、`schema.ts`）；`manager-executor.ts` 只改 `performTeamMemberInvite`、其调用分支与 `ManagerActionToolOptions`；`management-tools.ts` 只改 get_team 输出与 note 常量。

## 4. 变异检查（M5–M12）

脚本方式：Node 内联脚本读原文件 → 文本替换 → `spawnSync('pnpm', ['test', 'v1.5-mao-b-verify'], { env })`（显式继承已带工具目录的 PATH）→ `finally` 写回原文；每项后确认 `git status` 干净（仅 `?? resources`）。未变异树在变异前全绿。

| 编号 | 变异 | 变异的文件 / 内容 | 结果（应失败用例确实失败） |
|---|---|---|---|
| M5 | stale 仍按 degraded | `runtime-capability-profile.ts`：`? 'stale'` → `? 'degraded'` | exit 1；B1a、B4b、B4c 失败（3 failed / 21 passed） |
| M6 | 启动不自动重验 | `protocol-reverify.ts`：`const inUse = listRuntimesInUse(input.store)` → `const inUse: RuntimeProviderId[] = []` | exit 1；B2 失败（1 failed / 23 passed） |
| M7 | 真实成功不刷新 | `protocol-refresh.ts`：`if (!identity.resolved) return false` → `if (identity) return false` | exit 1；B3a 失败（1 failed / 23 passed） |
| M8a | 身份仍用应用包路径 | `runtime-engine-identity.ts`：关闭 bundled 分支（`if (false && ...)`），退回外部路径身份 | exit 1；B4a、B4b 失败（2 failed / 22 passed） |
| M8b | 忽略契约版本 | `runtime-capability-profile.ts`：`storedLiveTest.contractVersion !== MEMBER_DELIVERY_CONTRACT_VERSION` → `false` | exit 1；B4c 失败（1 failed / 23 passed） |
| M9 | 交付实测只看 JSON 能否解析、不看 summary/body | `member-delivery-live-test.ts`：`parseMemberDeliveryLiveTestPayload(...)` → 固定 `{ summary: 'ok', body: 'ok' }` | exit 1；C1b、C1c、C2b 失败（3 failed / 21 passed） |
| M10 | 绑定成员不要求实测 | `team-member-lifecycle.ts`：`const verified = liveTestStatus === 'passed'` → `const verified = true` | exit 1；C2a、C2b、C2c、C3、C5a、C5b 失败（6 failed / 18 passed） |
| M11 | 存量成员委派不查实测（readiness 用例覆盖） | `team-member-lifecycle.ts`：`if (!verification.verified) {`（`memberEngineWorkReadiness` 内）→ `if (false && !verification.verified) {` | exit 1；C3 失败（1 failed / 23 passed） |
| M12 | 去重不返回 / 不拒绝 | `manager-executor.ts`：去重条件前加 `false &&` | exit 1；C4a 失败（1 failed / 23 passed） |

## 5. 解读与待确认

1. **`liveTest not_run` 计入 degraded 的适用范围**：规格 §5.2 把「交付实测 failed / not_run」列为降级原因。实现里只对「已探测、已安装、已登录的推理引擎」追加 `交付实测未通过或尚未完成`，避免给不可用（缺登录 / 未安装 / 非推理）引擎叠加噪声原因；`failed` 仍对所有引擎产出原因（保留原行为）。如要求所有引擎无条件列出，请告知。
2. **`stale` 的判定**：协议记录为 `verified` 且身份不一致、或交付实测记录为 `passed` 且身份 / 契约版本不一致，才计为「记录过期」；`failed` 记录失效后按 `not_run`（degraded）处理，不视为「曾有有效记录」。旧记录（无 `engineIdentityKey`）按身份不一致 → 过期（`stale`，可自愈）。
3. **身份格式与内容哈希**：内置 DSH 用 `manifest.json + 入口文件` 的内容 sha256 + 版本；未包进整个 DSH 目录（避免每次扫描 ~780MB / 43k 文件）；若要求覆盖 node 二进制或其它打包文件，需扩展 `bundledDshContentHash`。外部 CLI 身份含解析路径 + 版本（按规格）。
4. **手工邀请（IPC `TEAM_MEMBER_INVITE`）的绑定门**：`inviteTeamMember` 只在显式 `origin: 'manual' | 'manager_action'` 时加门（所有真实 IPC / 管家入口都传）；直接调用 `inviteTeamMember` 且不传 `origin` 的内部 / 测试夹具路径不拦，既有「Runtime 缺失仍可手工建讨论成员」路线（T12）保持原样。若要求函数级默认强制，需要再改一批内部调用与 T12 语义，属待确认。
5. **Manager（`kind = 'manager'`）改绑也受绑定门**：`saveRuntimePreference` 对 Manager 改绑非空 runtime 同样要求交付实测（实测通过才放行）；项目角色 / 全局 runtime 绑定（`setRuntimeBinding` / `project_runtime_bindings` 直接入口）不在成员绑定门范围。若希望 Manager 豁免，请告知。
6. **自动交付实测的预算与批准**：接入既有 `authorizeManagerModelCall` + `recordManagerModelCallResult`（`turnId = member_delivery_live_test:<actionId>`，同一 actionId 重放复用已有凭证、不重复预占）；费用门禁拒绝 → `approval_required` 回执（`TEAM_DELIVERY_TEST_APPROVAL_REQUIRED`）+ `appendNeedsYou` 待办消息（不是 UI 审批按钮卡片，沿用管家 needs_you 消息机制）；既有前置预算 / 授权 / Runtime 可用性检查仍在自动实测之前，原回执码与手工路线不变。注意：自动实测是一次真实模型调用，计入订阅日调用次数 / 按量预占；实测失败也按 `returned` 登记（保留预占待对账，符合「未知费用保持未知」保守口径）；未接入专门的模型用量回填（CLI 不返回可靠费用）。
7. **自动重验默认开关与测试环境**：生产 Electron 默认开；`ADE_DISABLE_PROTOCOL_REVERIFY=1` 关闭；`ADE_ENABLE_PROTOCOL_REVERIFY=1` 在非 Electron 强制开；`NODE_ENV=test` / `VITEST` 下 `createUtilityRuntime` 默认不触发启动钩子，避免 90+ 现有 `createUtilityRuntime` 单测拉起真实探测；直接调用 `reverifyStaleProtocolsOnStartup` 的用例不受影响。
8. **启动重验的候选口径**：`unverified` 覆盖「过期」与「从未验证」；`failed` / `not_applicable` 跳过；未安装（binary 不就绪）时会尝试并捕获失败，写 `runtime.protocol_reverify_failed` 审计。没有对「过期」和「未验证」分别统计。
9. **真实成功刷新的身份来源**：只读当前探测缓存（不探测、不同步执行 CLI 版探测）；缓存未命中（`unresolved`）时不写记录，避免写无法核对的伪身份；因此打开会话前未探测过该引擎的极端场景不会刷新。
10. **去重口径**：`role` 未填按 `general` 比较；候选含同名或同角色任一命中；`reuseExisting: true` 仍走原精确匹配（同名 + 同角色 + 同职责 + 同引擎），无匹配时仍按原语义新建；`separateIdentity: true` 但 `parallelReason` 为空白不算已说明理由。候选的「在办任务数」按 `todo / running / needs_you / review` 口径（与团队名册一致）。
11. **测试夹具身份**：未 mock 探测缓存的既有单测里，当前引擎身份是 `unresolved:<runtimeId>`；夹具辅助 `seedPassedMemberDeliveryTest` 写入同身份记录以通过绑定门。真实链路的记录身份来自探测缓存的真实路径 / 版本或内置内容哈希，不会写 `unresolved` 通过记录（`runMemberDeliveryLiveTest` 默认路径会先探测；`refreshRuntimeProtocolRecordAfterSuccessfulTurn` 未解析身份直接跳过）。
12. **包 C 集成**：`delegate_member_work` 预检请调用 `memberEngineWorkReadiness(store, projectId, memberId)`，拒绝时使用其 `code`（`MEMBER_RUNTIME_NOT_VERIFIED` / `MEMBER_RUNTIME_UNAVAILABLE`）、`reason`、`resolution`；任务型 / 问询型共用同一判定。
13. **未验证 / 留给后续**：交付实测真实调用在各引擎上的通过率（尤其 agy 已知缺 summary）、自动重握手与 DSH 首次初始化时序、真实群聊 / 设置页视觉呈现、UI 上审批待办卡的实际点击流转；这些需要 §10 真机验收。
