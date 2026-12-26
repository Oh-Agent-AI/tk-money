# 运行时能力档案 证据文档（V1.5）

规格依据：`docs/TK_MONEY_V1.5_RUNTIME_CAPABILITY_PROFILE_SPEC_V0.1.md`。

## 1. 基线与分支

- 开发基线：`720a328`（= `dev b113a98` + 本包规格提交）。
- 分支：`feat/v1.5-runtime-capability-profile`（worktree，未合并、未 push）。
- 本包提交（英文提交信息，均按路径显式 `git add`）：
  1. `a04b0bb` feat(v1.5): persist runtime live-test results and add the capability profile core
  2. `8048f07` feat(v1.5): runtime capability profiles and verdict-carrying runtime binding lines
  3. `b03680f` feat(v1.5): read-only get_runtime_capabilities tool for the manager
- `SCHEMA_VERSION` 保持 59（`src/utility/db/schema.ts`），无新增迁移；实测记录存 `app_settings` 的 `runtime_live_test_observations_v1` 键。

## 2. 改动文件（`git diff --stat 720a328..HEAD`）

```
 src/renderer/src/components/settings/RuntimeSetupPanel.tsx   |  20 +-
 src/renderer/src/components/settings/runtime-setup-ui.test.ts|  18 +
 src/shared/manager-contracts.ts                              |   3 +-
 src/shared/runtime-setup-contracts.ts                        |  12 +
 src/utility/__tests__/bot-manager-read-tools.test.ts         |   2 +-
 src/utility/__tests__/v1.5-runtime-capability-profile.test.ts| 899 +++++++
 src/utility/bot/management-context.ts                        |  41 +-
 src/utility/bot/management-tools.ts                          |  54 ++
 src/utility/bot/manager-runtime.ts                           |   5 +-
 src/utility/db/runtime-setup.ts                              |  47 ++
 src/utility/runtime/cli-detector.ts                          |   2 +-
 src/utility/runtime/runtime-capability-profile.ts            | 291 +++++++
 src/utility/runtime/runtime-protocol-state.ts                |  57 ++
 src/utility/runtime/runtime-setup-service.ts                 |  80 +-
 14 files changed, 1490 insertions(+), 41 deletions(-)
```

不变量 E3（读 git diff 得出）：`src/utility/db/team-member-lifecycle.ts` 与 `src/shared/execution.ts`
在本分支与基线之间 diff 为空（上面 stat 中没有这两个文件），即
`defaultRuntimeForRole`、`evaluateTeamMemberRuntimeAvailability`、`executionRuntimeGapReason` 未被改动；
`src/utility/runtime/cli-detector.ts` 的唯一改动是把 `buildLocalBuiltinRuntimeInfo` 从私有改为导出
（档案取 `local_builtin` 显示名用，函数体未动）。

## 3. 规格 §2 各条落点

| 条目 | 落点 |
|---|---|
| §2.1 能力档案 | 新文件 `src/utility/runtime/runtime-capability-profile.ts`：`RuntimeCapabilityProfile` / `buildRuntimeCapabilityProfile` / `listRuntimeCapabilityProfiles` / `evaluateRuntimeCapabilityVerdict`（V1–V7 纯函数）/ `formatRuntimeCapabilityVerdictSuffix`（§2.2 渲染用，含 80 字截断） |
| §2.1 共用判法抽取 | 新文件 `src/utility/runtime/runtime-protocol-state.ts`：`protocolRequired`（从服务里原样移出）、`runtimeBinaryIdentityChanged`、`resolveRuntimeProtocolState`；`RuntimeSetupService.protocolState` 与档案都调它，没有抄第二份 |
| §2.2 绑定行 | `src/utility/bot/management-context.ts`：`ResourceLayer.runtimeBindings` 每项加 `capability`（verdict 快照，构建失败为 null），渲染行尾经 `formatRuntimeCapabilityVerdictSuffix` 追加「；结论：管家…、成员…（原因；原因）」；无绑定行的分支逐字未动 |
| §2.3 新工具 | `src/utility/bot/management-tools.ts`：`GET_RUNTIME_CAPABILITIES_SCHEMA`（strict，`runtimeId?`）、`GetRuntimeCapabilitiesResult`、`GET_RUNTIME_CAPABILITIES_TOOL`（risk read，新错误码 `RUNTIME_NOT_FOUND: 'MANAGEMENT_RUNTIME_NOT_FOUND'`）。登记四处：`src/shared/manager-contracts.ts` 的 `MANAGER_READ_TOOL_IDS`；`MANAGEMENT_TOOL_IDS` + `MANAGEMENT_TOOLS`/`MANAGEMENT_TOOL_MAP`（Map 自动带出）；`src/utility/bot/manager-runtime.ts` 三处（JSON Schema 枚举、OUTPUT_CONTRACT 句子、READ_TOOL_GUIDE 行）；`src/utility/bot/manager-read-tools.ts` 按 `MANAGER_READ_TOOL_IDS` 自动生效（读代码核对，无改动）。预取仍只有三个（B5） |
| §2.4 实测落库 | `src/utility/db/runtime-setup.ts`：`RuntimeLiveTestObservation` + `listRuntimeLiveTestObservations` / `saveRuntimeLiveTestObservation`（存 `app_settings`，与协议观测同一写法）；`src/shared/runtime-setup-contracts.ts`：`RuntimeSetupLiveTestState` + `RuntimeSetupView.liveTest`；`runtime-setup-service.ts`：`runRealProbe` 结束后写记录（`detail` 截 300 字，`binaryPath`/`version` 取实测当时 `getState` 的 binary），未获批准 / 未知 Runtime 抛错不写；`toView` 的 `liveTestState` 与当前二进制对不上按 `not_run` 返回；设置页 `RuntimeSetupPanel.tsx` 按 `liveTest` 显示（`not_run` 仍是「未执行」，`passed` 是「通过（时间）」，`failed` 是「失败：原因」；既有 `realRun` 的「实测：」行文案未动）。测试注入走新增的构造参数 `realProbeRunner`（与既有 `installRunner`/`verifyProtocol` 同型），真实路径缺省仍调 `testRuntimeConnectivity` |
| §2.5 不变量 | E1–E4 用例（见下）；档案全部只读（A13 断言不触发探测、库逐项不变、缓存仍为空）；A14 断言两次调用逐字相同 |

## 4. §3 用例清单（`src/utility/__tests__/v1.5-runtime-capability-profile.test.ts`，34 条全过）

- A1–A14：A1 可用结论 / A2 未安装 / A3 缺登录 / A4 握手未验证与路径变化 / A5 structured_cli 不适用握手 /
  A6 实测失败降级 / A7 缓存为空降级且 unknown / A8 连续失败计数与打断 / A9 非推理引擎与未知 id /
  A10 不可用优先、原因列全 / A11 护照与 memberModes / A12 顺序等于 `RUNTIME_PROVIDER_IDS` /
  A13 被动与只读（探测调用计数不变、表与设置键不变、缓存仍空）/ A14 确定性。
- B1–B7：B1 全量返回与不可用引擎照常返回 / B2 单个 runtimeId / B3 未知 id 报错且 strict 拒多余键 /
  B4 同源登记遍历（等价于既有 C5 的口径）/ B5 预取仍是三个 / B6 计入 toolActions 预算 / B7 指引关键词钉死。
- C1–C4：C1 可用引擎行尾结论无括号 / C2 降级与 80 字截断（用一个 note 超长的不可用引擎钉住截断，因为
  降级原因都是固定短句，只有不可用原因会带缓存 note）/ C3 无绑定行时该段逐字不变（渲染层分支，
  用手工清空 `runtimeBindings` 的上下文核对；`buildManagementContext` 对真实项目总会产出每角色的默认绑定行）/
  C4 同引擎两个角色都带结论。
- D1–D6：D1 成功落库 / D2 失败落库 / D3 版本变化后 `getState` 与档案都是 `not_run` 且不再降级 /
  D4 无记录 `not_run`、未获批准与未知 Runtime 不写 / D5 界面通过、失败文案（`runtime-setup-ui.test.ts` 新用例）/
  D6 返回形状带 `liveTest`；既有 `runtime-setup-ipc.test.ts` 未改动且通过。
- E1–E4：E1 三个指纹名单并集逐字等于基线 / E2 `SCHEMA_VERSION===59` 且无 live_test 表、记录走设置键 /
  E3 三个受保护函数行为钉住（成员可用性、执行缺口原因）/ E4 绑定行前缀逐字保留只追加结论 + 新工具走宿主只读通道。

探测缓存替身：本文件用 `vi.mock('../runtime/cli-detector')` 替换 `getCachedRuntimeDetection`（只读快照注入）
并给 `detectInstalledRuntimes` 包了一层计数 spy（A13 用来证明档案不触发探测）；`runRealProbe` 用例用注入的假
执行器，不跑模型推理；服务检测路径用 `configureRuntimeCliResolver` 指向本地假脚本 + 空 PATH，不拉起真实 CLI。

## 5. 改动的既有用例（逐条）

1. `src/renderer/src/components/settings/runtime-setup-ui.test.ts`：`view()` fixture 增加
   `liveTest: { status: 'not_run', at: null, detail: null }`（`RuntimeSetupView` 新增必填字段的类型补齐）。
   第 92 行附近的「真实实测：未执行」断言未改（无记录时仍通过，符合规格 §5）；另新增一条 D5 用例。
2. `src/utility/__tests__/bot-manager-read-tools.test.ts`：标题「五个只读工具…」改为「六个只读工具…」
   （规格 §5 明确允许改数字）；对 `MANAGER_READ_TOOL_IDS` 的循环断言机制未动。
3. `src/utility/__tests__/bot-management-context.test.ts`、`src/utility/__tests__/v1.5-work-brief-read.test.ts`、
   `src/utility/__tests__/v15-05d-plan-entry-points.test.ts`：读代码核对，均没有对「运行时绑定」行的逐字相等断言
   （grep「运行时绑定」只命中渲染源码与渲染器组件），故未改动，全部原样通过。
4. `src/utility/__tests__/bot-management-tools.test.ts`：读代码核对，规格 §5 提到的「按 toolId 逐个喂空入参的
   穷举」在当前树上不存在（现有的「非法参数、未知工具」用例按 toolId 显式列举坏入参，不自动枚举清单），
   未改动，原样通过。
5. `docs/TK_MONEY_AGENT_CAPABILITY_GAP_AND_MCP_PLAN_V0.1.md`：未入库的方案草案，仓库中不存在，未动。

## 6. IPC 四处核对结论（读代码得出）

`ade:runtimes:setup:realProbe` 返回形状多一个 `liveTest` 字段，沿四处核对：

1. `src/shared/ipc.ts`：`:299` 通道常量；`:687` `runRealProbe(runtimeId): Promise<RuntimeSetupView>`——只声明类型，
   没有对返回形状的整体校验或全等比较；同类型的状态查询（`setupList`/`getSetup`/`refreshSetup`/`verify`）同样只写类型。
2. `src/preload/index.ts`：`:307-308` `ipcRenderer.invoke(...)` 原样透传，无形状校验。
3. `src/main/index.ts`：`:408` 只把通道名加进注册清单，无返回形状处理。
4. `src/utility/index.ts`：`:1631-1635` 校验入参后 `return await runtimeSetup.runRealProbe(...)` 原样返回，无形状校验。

渲染侧 `src/renderer/src/store/useRuntimeSetupStore.ts`（`:169`）拿到 view 后整体存入并重拉列表，也没有对 view 的
深度比较或字段全等判断；`RuntimeSetupPanel.tsx` 按字段渲染。结论：新增字段是纯加法，没有发现任何会对返回形状
做整体校验或全等比较的地方；新增 `liveTest` 后 typecheck、既有 IPC 用例与渲染器用例全部通过（实测）。

## 7. 验证命令与结果（2026-12-26 实测）

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck                 # 通过（node + web 两个 tsconfig，0 error）
pnpm test v1.5-runtime-capability-profile   # 34 passed (34)
pnpm test bot-management-tools bot-manager-read-tools structured-repair bot-manager-runtime bot-management-turn   # 5 files, 59 passed
pnpm test v1.5-work-brief-read v1.5-work-brief bot-management-context v15-05d-plan-entry-points   # 3 files, 92 passed
pnpm test runtime-setup-ipc cli-detection-cache cli-runtime   # 3 files, 47 passed
pnpm test src/renderer/src         # 78 files, 676 passed
pnpm run build                     # 成功（main/preload/renderer 均产出）
git diff --check                   # 无输出（干净）
```

按任务书要求未跑全量（并行期间由集成方统一补跑）。

## 8. 变异检查 M1–M10（全部被指定用例抓住）

方法：开变异前核对目标文件 md5 与 HEAD 一致、定向树全绿；每次「备份 → 改 → 跑
`pnpm test src/utility/__tests__/v1.5-runtime-capability-profile.test.ts` → 从备份拷回 → md5 与 HEAD 比对」；
备份只在脚本退出时清理，还原函数不删备份。跑完后 `git status` 干净、六份目标文件 md5 与 HEAD 一致（实测）。

| 编号 | 变异 | 变异文件 | 抓住它的用例 |
|---|---|---|---|
| M1 | 结论规则去掉「握手未验证降级」（删 V5 块） | runtime-capability-profile.ts | A4、C2（均失败） |
| M2 | 结论规则把「缓存为空」判成可用（删 V4 块） | runtime-capability-profile.ts | A7 |
| M3 | 连续失败从最新往回数时不停（遇非 failed 继续累加） | runtime-capability-profile.ts | A8 |
| M4a | 新工具漏登记：从 `MANAGER_READ_TOOL_IDS` 删除 | src/shared/manager-contracts.ts | B4 |
| M4b | 新工具漏登记：JSON Schema 的 tool 枚举删掉 | src/utility/bot/manager-runtime.ts | B4 |
| M4c | 新工具漏登记：READ_TOOL_GUIDE 整行删除 | src/utility/bot/manager-runtime.ts | B4 |
| M4d | 新工具漏登记：OUTPUT_CONTRACT「tool 只能是…」删掉 | src/utility/bot/manager-runtime.ts | B4 |
| M5 | 绑定行不渲染结论（去掉 `${capabilitySuffix}`） | src/utility/bot/management-context.ts | C1 |
| M6 | 实测记录不做版本比对（只判有无记录） | runtime-setup-service.ts | D3 |
| M7 | `runRealProbe` 不落库（删保存调用） | runtime-setup-service.ts | D1 |
| M8 | 档案把不在名单里的 id 判成可用（去掉名单判断） | runtime-capability-profile.ts | A9 |
| M9 | 工具对未知 id 照常返回而不报错（删未知 id 拒绝分支） | src/utility/bot/management-tools.ts | B3 |
| M10 | 去掉原因文案的 80 字截断 | runtime-capability-profile.ts | C2 |

M4 按规格要求至少三处各试一次，实际试了四处（M4a–M4d）。

## 9. 实测 / 读代码 / 推断的区分

- 实测：第 7 节全部命令与结果、第 8 节全部变异运行、各用例断言。
- 读代码：§3 落点、§6 IPC 核对、§5 第 3/4 条既有用例核对、E3 的 diff 为空、
  `manager-read-tools.ts` 按 `MANAGER_READ_TOOL_IDS` 自动生效。
- 推断：结论与真机上引擎实际能不能跑对得上（规格 §6.5 也承认只能在真机看）；真机验收三条未做。

## 10. 未验证范围与解读待确认

未验证（真机）：真实引擎（agy/codex/claude/gemini/mcode/zcode/kimi/dsh/mmx）的实际探测、握手、
登录与推理；`runRealProbe` 走 `testRuntimeConnectivity` 真跑一次推理的行为（用例只用假执行器）；
规格 §6.6 的三条真机验收（管家问答、实测落库可见、重启后仍在）。

解读与待确认：

1. **「实测没跑起来不写记录」的口径**：`runRealProbe` 里「没跑起来」对应两种抛错——未获批准、未知 Runtime；
   `testRuntimeConnectivity` 本身不抛错（失败也返回结果），所以「未安装」「推理失败」都按 `failed` 落库。
   若希望「未安装」也不写记录，需要给连接性测试加显式的「没启动」标记，规格没写，按最保守做法落库。
2. **`memberModes.workspace` 的来源**：`passport` 字段按规格只取 `nativeSessionRuntimeCapability` 的护照
   （native_session 相关）；`workspace` 取 `workspaceRuntimeCapability` 的护照里 `tools.workspace` 已验证
   （两者是不同指纹的验证记录）。若「护照」严格指同一个 native 会话护照，`workspace` 将恒为假，信息丢失，
   故按数据源条目（`nativeSessionRuntimeCapability` / `workspaceRuntimeCapability` 两者）实现。
3. **档案的「当前二进制」只取探测缓存**：规格 §2.1 限定数据来源三处，档案不重新解析文件系统；缓存为空时
   无法比对身份，实测记录若当时也是 null/null 则继续有效（如实反映当时的身份），否则按 not_run 作废。
4. **未知 id 的档案**：install/auth/protocol/liveTest 全部 unknown / not_run，原因按规则表列全
   （V1 加 V4 两条），结论不可用；displayName 回退到缓存 label，再回退到 id 本身。
5. **80 字截断是硬截断**：长 note 截断后可能不带收尾括号；规格只说「每条截到 80 字」，未规定省略号或补括号。
6. **设置页两行实测并存**：既有 `realRun`（探测器内存登记的最近真实调用）的「实测：」行文案未动；
   新增「真实实测：」行按落库记录显示——「实测随重启丢失」的旧问题只对新行生效（规格 §2.4 范围）。
7. **工具要求项目存在**：`get_runtime_capabilities` 沿用其他只读工具的 `requireProject` 前置（回执带 projectId），
   项目不存在时先报 `MANAGEMENT_PROJECT_NOT_FOUND`；档案本身不依赖项目。
8. **既有用例口径差异**：规格 §5 提到的 `bot-management-tools.test.ts` 空入参穷举在当前树上不存在（§5 第 4 条），
   若后续集成时发现的是别的分支形态，再按同口径补期望。
