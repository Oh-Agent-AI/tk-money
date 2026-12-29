# AIE-03.1（`cli_dsh`）对照验证与 PR-04 验收卡

对应 [AIE 迁移与旧驱动退役规格 V1.0](TK_MONEY_V1.5_AIE_MIGRATION_AND_LEGACY_RETIREMENT_SPEC_V1.0.md) AIE-03.1 与 PR-04（§8.3）。本工作包属于「协议接入与对照验证」层，**不切 `cli_dsh` 生产默认路由**（默认切换属 PR-05）。

关联记录：
- 发布与宿主安装：[AIE01_RELEASE_AND_HOST_INSTALL_VERIFICATION.md](AIE01_RELEASE_AND_HOST_INSTALL_VERIFICATION.md)
- `CliResumeSession` 删除：[AIE02_CLI_RESUME_SESSION_RETIREMENT.md](AIE02_CLI_RESUME_SESSION_RETIREMENT.md)
- 其余三种 ACP 预研与引擎侧 E-1～E-9 问题清单：[AIE03_2_TO_03_4_ACP_PREMIGRATION_GAP_REVIEW.md](AIE03_2_TO_03_4_ACP_PREMIGRATION_GAP_REVIEW.md)
- ZCode 04.1 协议调研：[AIE04_1_ZCODE_PROTOCOL_RESEARCH.md](AIE04_1_ZCODE_PROTOCOL_RESEARCH.md)
- 一次性与模型清单 05.1：[AIE05_1_ONE_SHOT_AND_MODEL_DISCOVERY_INVENTORY.md](AIE05_1_ONE_SHOT_AND_MODEL_DISCOVERY_INVENTORY.md)

## 1. 本工作包在 `cli_dsh` 上落地的改动

| 提交 | 内容 |
|---|---|
| `d4f1bdc`（AIE-03.1 PR-04 前置修正） | ① `backend-selector.ts` 导出 `defaultSessionBackendForRuntime` 与 `resolveSessionBackendChoice`，`AgentSessionService.resolveSessionBackendForRuntime` / `sessionAdapterFingerprint` / `buildSessionDriver` 与 `BackendSelector` 共用同一解析入口（`projectBackends` 在显式传 `projectId` 时也一致）；`cli_codex` 生产固定 AIE，其余 runtime 默认 legacy；AIE 支持 runtime 集合明确为 `cli_codex/cli_dsh/cli_kimi/cli_mcode/cli_agy`（`cli_zcode` 未迁移，策略路由回落 legacy 且不借 AIE 指纹，显式 `requestedBackend` 报错）。② 新增 `src/utility/agent-interaction/acp-launch.ts`：按 legacy `DshAcpSession.start()` 同源解析 `cli_dsh`（`resolveCliDshRuntime` 内置候选失败不回退外部版本）与通用 ACP（`resolveCliCommand` + `toSpawnableCommand`），保留 `env`（`DSH_HOME` / `DSH_AGENTS_HOME`）与 `envPolicy` 写入 `AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON`，调用方显式 launch 仍优先。③ `AgentInteractionSessionDriver` 支持 `resolveDshCredentials`（仅 `cli_dsh` 生效），在 `session/open` 与 `session/recover` 传入协议 `dshCredentials`（白名单 `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL`），由宿主安全配置实时读取，不写入 sidecar 全局环境 JSON。④ `getAgentInteractionHost` 改为 Promise 去重的异步初始化，关闭（`closeAll` / `closeAllAndWait`）同时回收进行中的初始化句柄。 |
| `2ae59e5` | `db-migration-v42.test.ts` 备份迁移用例默认 5s 在高负载下超时，补显式 `20_000` 超时（断言不变；单跑实测约 1.3s）。 |
| `67b10a0`（宿主 H5 / SPEC §4.3 收紧） | ① AIE 回执 `process_exited` 在宿主 `mapReceiptToStopResult` 改为 `confirmed: false`、`descendants: 'not_verified'`（`processExited: true` 保留根退出事实，`classifyAgentRunStop` 判 `unconfirmed`、`mustHoldResourcesForRunStop` 为 true，不再因后代未核实的根退出释放资源）。② 非 durable `engine.exited` 经 `handleLiveEvent` 到达时也走与 durable 相同的退出处理（置 `engineExited` / `closedFlag`、清审批上下文、唤醒退出等待者、未结算回合作 `result_unknown` 失败结算，杜绝 AIE 0.6.5 空闲崩溃通知被 live 分支丢弃）。③ 非 Codex ACP 在显式 `sessionPersistence: 'ephemeral'` 下即使带 `resumeSessionId` 也不再调用 `session/recover`（对齐 legacy `DshAcpSession` 的 persistent-only 续接；未显式传 `sessionPersistence` 的直连调用保持原兼容）。④ AIE ACP 护照修正：`usage.turn` 声明 `unsupported`（AIE 0.6.5 ACP 代码不上报回合 usage 事件，费用按未知 `null` 记，不能声明为可验证用量），`cancel.turn` `scope: 'root_turn'`，`mcp.http` 按协议通道能力标 `unverified`（未挂 MCP 由运行态 `hostMcpStatus=null` 表达）。 |

未改动 `cli_dsh` 生产默认 backend：`resolveSessionBackendChoice` 对 `cli_dsh` 默认仍为 `'legacy'`，只有显式策略 `runtimeBackends.cli_dsh = 'agent-interaction-ts'`（或环境变量 `TK_MONEY_AGENT_INTERACTION_RUNTIMES=cli_dsh`，仅限隔离验证）才走 AIE。

## 2. 能力与配置对照结论（SPEC 03.1 步骤 1）

相同 CLI：TK-Money 内置 DSH `0.3.0-rc.3`（`resources/dsh-runtime`，`nodeSource: shared`、Node `24.22.3`、入口 `lib/bin.js`、参数 `--profile acp`）。

| 维度 | legacy `DshAcpSession` | AIE `0.6.5`（经本次宿主修正后） | 结论 |
|---|---|---|---|
| 二进制/参数/Node | 内置 DSH manifest 固定入口与共享 Node 24 可执行文件，`--profile acp` | `buildAieAcpRuntimeLaunch('cli_dsh')` 与 legacy 同一解析入口和 `toSpawnableCommand`，参数同为 `[entry, '--profile', 'acp']` | 一致（实测子进程正常启动） |
| `DSH_HOME` / `DSH_AGENTS_HOME` | `resolved.env` + `buildBundledDshEnv` 白名单隔离 env | 修正前丢失 `resolved.env` 且 `envPolicy` 写死 inherit；修正后写 `env: { DSH_HOME, DSH_AGENTS_HOME }`，AIE `buildLaunchEnv` 的 isolated 白名单键集与宿主 `buildBundledDshEnv` 一致（已逐键核对 `dsh-runtime.ts` 与 `acp-session-adapter.ts:187-200`） | 一致（AIE 0.6.5 `buildAcpLaunch` 强制 isolated，对内置 DSH 恰好同源） |
| DSH 凭据（安全配置） | `resolveDshProvisionedCredentials()` 经主进程安全配置 RPC 合并进子进程 env | `resolveDshCredentials` → `session/open` 与 `session/recover` 的 `dshCredentials` → AIE `requireAcpLaunch` 合并 `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL`（其他 runtime 传 `dshCredentials` 会被拒 `invalid_params`） | 一致（含 sidecar 重启后 recover 凭据重传） |
| 模型与强度 | 默认兜底 `defaultAgentModelId('cli_dsh')` = `deepseek-official/deepseek-flash`；`session/set_config_option` tuple 值；`effort` 在 `reasoning_effort`/`thought_level` 宣告值内下发 | `DSH_DEFAULT_FALLBACK_MODEL` 同为 `deepseek-official/deepseek-flash`；`applyModelAndEffort` DSH 分支同规则；新建时下发 `effort` | 新建一致；**`session/recover` 的 effort 在 AIE 0.6.5 schema/服务端丢失**（E-6，AIE 0.6.6 待修；未指定模型/强度恢复用例不受影响） |
| 启动超时预算 | 内置 DSH 按 `resolveDshStartTimeoutPolicy` 冷/热启动策略，覆盖整个 start 的总 timer | AIE 0.6.5 `DEFAULT_STARTUP_TIMEOUT_MS = 30_000` 按 initialize / session RPC 单步计时，且 `startupTimeoutMs` 未透传（E-2） | 已知差异（E-2 留 AIE 0.6.6；本机实测 AIE DSH 握手 3.8–4.5s，远低于 30s 单步上限） |
| 外部 DSH `envPolicy` | 外部 DSH 为 `inherit` | AIE 0.6.5 `buildAcpLaunch` 硬编码 `envPolicy: 'isolated'`（E-1） | **限制**：当前仅对照内置 DSH；外部 `dsh` 走 `inherit` 环境非白名单变量会丢（E-1 未修前不切外部 DSH） |
| MCP HTTP 挂载 | `session` 通道带 `mcpServers`；握手证据需 `initializeSeen && toolsListSeen`（默认宽限 4s）；带 MCP open 失败去 MCP 重试退信封 | 宿主 `mcpServers` 转协议 `hostMcpServers`（HTTP Bearer），AIE 经 `host/mcp/handshake` 桥查 `adeMcp.readClientHandshake`；MCP ready 后 `hostMcpStatus='ready'`（实测约 3.8s 就绪）。差异：AIE 无「去 MCP 重试」，握手证据未核对 `expectedTools`（E-5），宿主业务会话 `requireHostMcpReady` 默认 false（管家对话按 §8.4 退信封模式） | 握手通道实测可用；`expectedTools` 子集门禁未闭环（AC12 工具清单缺项阻断标未通过） |
| 用量与费用 | `session/prompt` 解析 `usage` 为 `turnUsageOf`（`usage.turn: unverified`） | AIE 0.6.5 ACP 不上报 `turn.completed.usage`（E-7）；宿主护照已将 `usage.turn` 标为 `unsupported`，未知费用记 `null` 不记 0 | AIE 当前丢失可得的回合用量，记为已知能力缺失（E-7 留 0.6.6） |
| 取消与停止 | `session/cancel` 只停根（`cancel.descendants: unsupported`）；close 需原生确认 + PPID 树快照退出 | `cancelSession` 返回 `turn_ended`/`requested`/`unknown`（不报 `tree_cleared`）；close 返回 `tree_cleared`/`process_exited`/`unknown`；`process_exited` 宿主已收紧为保留资源。AIE 0.6.5 `tree_cleared` 只按 POSIX pgid 判清空，漏 `setsid` 换组后代（E-4，已核实 `process-tree-termination.ts:98-123`） | 取消路径红线达标；**close 的 `tree_cleared` 口径在 AIE 0.6.5 有换组漏检风险（E-4），AC13 整树逃逸用例未验证通过** |

## 3. PR-04 验收卡（SPEC §8.2）

| 字段 | 内容 |
|---|---|
| 工作包与责任 | AIE-03.1 / PR-04（`cli_dsh` 对照验证，不含默认切换）。执行：本会话与 3 个只读预研子代理；复核人：待负责人审查。目标平台：macOS x64（darwin），使用方式：常驻 ACP 会话（宿主 `AgentSessionService` 隔离 `verifyAdapter` 与 `AgentInteractionRuntimeHost` 驱动路径）。 |
| 版本 | TK-Money：PR-04 代码基线 `d4f1bdc`，含 H5/4.3 收紧提交 `67b10a0`（最终全量验证冻结提交为 `6e6d37c`（详见第 5 节））。AIE：`v0.6.5` 正式发布 Release（非草稿，tag `41692557a2d0e84937b41cb3b3ff66cf4ef4db1c`），发布 CI run `52198560478` 通过；锁 `packaging/agent-interaction-lock.json`，入口 `agent-interaction-ts-0.6.5.cjs` SHA-256 `a52f5199416443c651d6d3ed9f9d3b9b2ddc54055ec008d08941d6009ce84f1f`；握手实测 `coreVersion/adapterVersion = 0.6.5`（进程内驱动指纹 `aie-ts-session/0.6.5` vs legacy `dsh-acp-session/v3`）。CLI：内置 DSH `0.3.0-rc.3`。模型：未调用真实模型（未指定模型探测时按兜底模型规则下发会话配置，未发模型回合）。 |
| 对照 | 旧路径 `DshAcpSession` 与新路径 `AgentInteractionSessionDriver` + AIE sidecar 在相同内置 DSH、相同 `dataDir`、相同 MCP 开关下对照：详见第 2 节表。样本：4 组零提示词 `verifyAdapter`（2 模式 × 2 MCP 开关）+ 1 组 AIE 持久原生会话关闭后 `session/recover` + 既有 H5 / ACP sidecar 集成夹具套件。已知限制：E-1（非 DSH inherit 被强制 isolated）、E-2（startupTimeoutMs）、E-4（tree_cleared pgid-only）、E-5（expectedTools）、E-6（recover effort）、E-7（ACP usage 丢失）。 |
| 验证（AC 与证据级别） | 证据级别按 SPEC §6 标注：**L1 单测/护照与路由纯函数**、**L2 真 sidecar + 假 CLI**、**L3 真 sidecar + 真 CLI（不发模型 prompt）**、**L4 真模型**、**L5 真实业务**。本批最高证据级别为 **L3**（`cli_dsh` 真实握手/恢复），L4/L5 **未执行**（未获模型费用授权、未做隔离业务试点）。详见第 4 节矩阵。 |
| 故障与费用 | 本批零模型回合调用，模型费用为 0（未发生推理）。故障分类仅观测到预期的启动/能力/取消协议行为与 AIE 模型未列出时的 `model_unavailable` 设计分支（L1 夹具）；真实缺 Key/模型不可用真机回合属 L4 未执行。既有缺口：AIE ACP 路径 `usage` 不上报，后续切灰度前凡有用量的任务成本必须保持 `unknown / null`。 |
| 上线结论（三项分别） | **允许业务灰度：否**（只允许隔离项目通过显式 `runtimeBackends.cli_dsh='agent-interaction-ts'` 或 `TK_MONEY_AGENT_INTERACTION_RUNTIMES=cli_dsh` 做非模型/受控对照验证）。**默认切换：否**（`cli_dsh` 生产默认保持 `legacy`，不改变现有项目与成员指纹的既有 backend）。**物理删除旧代码：否**（SPEC 03.1 出口与 AIE-06 明确共享 `DshAcpSession` 在 AIE-05 完成前保留）。 |
| 回退 | 回退目标：现行 legacy `DshAcpSession`（同一宿主、同一锁 `0.6.5` 即可切回，无需回退引擎工件，因为 Codex 才强绑定 0.6.5，DSH legacy 也在当前宿主内）。操作步骤：①隔离项目把策略 `agentInteraction.runtimeBackends.cli_dsh` 改回 `'legacy'` 或移除 `TK_MONEY_AGENT_INTERACTION_RUNTIMES` 中的 `cli_dsh` 并重启宿主进程；②在途已绑定 AIE 的会话按 backend 绑定规则不切换、不重放，等待结束或显式关闭后，新会话按 legacy 启动；③若回退本批宿主提交，用 `git revert` 逆序回退 `67b10a0` 与 `d4f1bdc`（`d4f1bdc` 回退会恢复 launch env 丢失的旧实现，不推荐；优先用策略切回 legacy）。回滚验证：L1 路由回切单测已覆盖（策略 `runtimeBackends` 切回 legacy 后 `sessionAdapterFingerprint` 恢复 `dsh-acp-session/v3`）；**真实业务回滚演练未执行**（因默认未切换，无生产在途 AIE 会话需要回滚）。剩余风险：跨 backend 原生 `sessionId` 续接未在真机模型下验证。 |
| 删除证明 | 本工作包删除文件：**无**（`cli-resume-session.ts` 删除属 AIE-02 `c294a56`，不在 PR-04）。`dsh-acp-client.ts`、`model-list.ts`、`runDshAcp` 引用图保留且受既有测试覆盖；`check:legacy-boundary` 与 `check-parallel-test-split` 通过。 |

## 4. PR-04 验收矩阵明细（AC03～AC15、AC18）

| AC | 实测/检查结果 | 证据级别 | 结论 |
|---|---|---|---|
| AC03 预检/派工/恢复 backend、模型、配置一致 | `AgentSessionService.sessionAdapterFingerprint`（含 `projectId`）与 `resolveSessionBackendChoice` / `BackendSelector` 6 组策略组合完全一致；`verifyAdapter` 内部 `buildSessionDriver` 用同一 `resolveSessionBackendForRuntime` 和 `sessionAdapterFingerprint`；backend 改变时 `adapterVersion`（`aie-ts-session/0.6.5` vs `dsh-acp-session/v3`）和 `configDigest` 变化，legacy verified 不借用 | L1（`aie-acp-launch-and-dsh-routing.test.ts`、`agent-interaction-backend-recovery.test.ts`）+ L3（`verifyAdapter` 指纹落库） | 通过（backend 与指纹一致性）；模型覆盖指纹在模型变更用例已有测试 |
| AC04 同成员两任务反序打开，查看零新增模型请求 | 本批未改查看路径；AIE `verifyAdapter` 实测 `probe.steps` 严格为 `['passport','start','close','process_exit']`，不发 prompt | L3（4 组 `verifyAdapter` 无 prompt 步骤）+ 既有全量 `v15-05d` 测试绿 | 部分覆盖（查看入口业务剧本归 AC04 业务验收，未单独跑 UI） |
| AC05 群聊引用与私聊隔离 | 本批未改受众逻辑；既有群聊/私聊权限测试在全量套件通过 | L1（全量既有套件） | 本批范围内无新增回归；完整跨 backend AC05 剧本未单独执行 |
| AC06 三轮指代与重启续接/重建区分 | AIE `cli_dsh` 持久原生会话关闭后重开（`resumeSessionId` + `sessionPersistence: 'persistent'`）实测 `session/recover` 返回原 nativeSessionId（`second.sessionId === nativeId`）且 `resumedNativeSession === true`；`recover` 重建路径有 `resumedNativeSession=false` 单测。真实模型指代（三轮语义）未测 | L3（原生 id 与恢复证明） | 原生续接证明通过；L4 三轮语义指代未执行（需模型授权） |
| AC07 send 前取消、ACK 等待关闭、晚到旧终态 | 宿主 `AgentInteractionSessionDriver` 既有取消/关闭/迟到回执测试与 H5-1/H5-2 全绿；ACP 显式 ephemeral 不触发 recover 有新增单测 | L1 / L2（`agent-interaction-session-driver.test.ts`、`agent-interaction-h5-conformance.test.ts`） | 通过（L1/L2） |
| AC08 sidecar 被终止后下一条消息恢复、重签 MCP、不盲重发 | 既有 `agent-interaction-service-integration.test.ts`「sidecar SIGKILL transport loss: old handle closes, next business send restarts sidecar and recovers same native session, receipts persisted」全绿（Codex sidecar 路径）；本次补 `dshCredentials` 在 recover 重传单测。AIE ACP 子进程（非 sidecar 整体）崩溃后 close 幂等在 AIE 0.6.5 仍有 `session_not_found` 问题（E-3 引擎侧未修） | L2（真 sidecar SIGKILL 测试） | sidecar 整体重启恢复通过；ACP 子进程级崩溃 close 幂等列为 AIE 0.6.6 阻塞项（E-3） |
| AC09 事件重复/乱序/同 ID 改内容/事务回滚 | `agent-interaction-bridges.test.ts`（含 reopen SQLite 后重放原 ACK、拒绝冲突）与 `agent-interaction-receipts` 相关套件在全量回归通过（本批未改回执逻辑） | L1 | 通过 |
| AC10 登记回执后、更新任务前宿主终止 | 本批未改宿主投影/签收逻辑；既有 H5 / REL-10 / 回执测试全绿。AIE ACP 崩溃终态 `result_unknown` 不触发签收 | L1（既有回归） | 未单独新增注入用例，既有停止与回执测试覆盖通过 |
| AC11 审批超时/改资源/伪造令牌/跨项目 | `approval-bridge` fail-closed 既有测试全绿。已知 ACP 桥局限：AIE `toolName` 取 title 致 binding 常缺失（保守拒绝方向），且 `optionId`/`allow_session` 被压平为 boolean 后重挑 allow 选项（见 03.2–03.4 预研报告第 5 行） | L1 / L2 | 未授权动作不放行（fail-closed 达标）；选项保真度列为 AIE 0.6.6 待修项 |
| AC12 MCP 握手失败或工具清单缺项阻断派发 | 真内置 DSH 在 MCP 开启时经 AIE 桥达到 `hostMcpStatus: 'ready'`、`mcpAttached: true`；AIE 侧 `requireHostMcpReady: true` 在 `acp-session-adapter.test.ts` / `t1-protocol-integration-e2e.test.ts` 假引擎下验证 pending 阻断 0 prompt。**但宿主生产 `createDriver` 未传 `requireHostMcpReady`（默认 false）且 AIE 0.6.5 `expectedTools` 未实现**，所以缺工具清单时的端到端阻断**未闭环** | L3（MCP ready 正向）+ L2（AIE 侧门禁夹具） | 正向握手 ready 通过；缺必需工具的阻断（AC12 后半句）**未通过/未实现**，列为默认切换前阻塞项（E-5） |
| AC13 忽略温和终止的后代进程，取消 vs 停止 | 宿主 H5-9 与 `p5-driver-stop-verdict`（含 AIE `process_exited` 保留资源新断言）全绿；`cancel` 不报 `tree_cleared`。但 AIE 0.6.5 ACP `closeSession` 只按 pgid 判 `tree_cleared`，换组（`setsid`）逃逸后代不在核验内（源码核实 `process-tree-termination.ts:98-123`） | L1 / L2 | 取消口径通过；**`setsid` 逃逸后代的 AIE close `tree_cleared` 红线未通过（E-4）**，属 AIE 0.6.6 必修阻塞项 |
| AC14 额度耗尽/认证失效/模型不存在/未知费用 | 宿主将 AIE ACP `usage.turn` 标为 `unsupported` 后未知费用保持 `null` 不记 0；AIE 模型未列出时 `model_unavailable` 有 AIE 适配器测试，额度/认证错误分类沿用 `classifyCodexError`。真机额度耗尽、认证失效与未知费用对账回合未跑（需模型/账号授权） | L1 / AIE 侧夹具 | 声明与未知费用规则一致；L4 真机故障分类未执行 |
| AC15 正文混结构化结果与非法结构有界修复 | ACP `structuredOutput` 为 false，不发原生 `outputSchema`，由宿主拼提示词契约并 Zod 校验（既有 `appendOutputContractPrompt` / 修复测试在全量套件绿） | L1 | 通过（宿主契约路径未变） |
| AC18 探测模型后切账号/服务地址，旧列表不冒充当前 | **未通过（现状缺口已查实）**：当前 `model-list.ts` 缓存键仅 `runtimeId`（成功 10m、失败 30s），不含账号、base URL、CLI 版本或配置指纹；`runtime/models` 在 AIE 0.6.5 固定返回 `capability_unsupported`。本批未改模型发现（归 AIE-05.4） | L1（代码核查，调用清单文档表 2） | 未执行切换实测；按代码事实确认 AC18 在现状缓存下不成立，归 AIE-05.4 必须整改项 |

## 5. 实际运行命令与结果（区分冻结提交）

- 在 `7d470f2`（基线、锁 `0.6.5` 无 env override）全量 `pnpm test`：**全绿**（主套件 417 过 6 跳过 / 4252 测试过；串行 13 文件 120 过 1 跳过）。
- 在 `d4f1bdc`（AIE-02 + PR-04 前置修正 + v42 超时余量）执行 `pnpm run check:legacy-boundary`、`check-parallel-test-split`、`verify:agent-interaction`、`typecheck`、`build`、无参数 `pnpm test`：**exit 0 全过**；主套件 417 过 6 跳过（4256 测试过、11 跳过，474.7s），串行组 13 文件全过（120 过 1 跳过，91.8s），总测试墙钟 568.8s。期间曾因并行插入 AIE-03 定向测试使机器 load 冲高导致 `db-migration-v42` 5s 超时一次，单独复跑 1.96s 通过后加 `20_000` 超时，本次全量一次零失败通过。
- 在 `67b10a0`（含 H5/4.3 宿主收紧）开发时定向验证：`typecheck:node` 通过，5 个相关测试文件（`agent-interaction-session-driver`、`p5-driver-stop-verdict`、`aie-acp-launch-and-dsh-routing`、`agent-session-capability-passport`、`agent-interaction-backend-recovery`）36 测试全过。
- 首次候选冻结提交 `f8b67c8`（含 `67b10a0`）完整 `typecheck`/`build` 通过，主套件 `4258` 过 / `1` 失败：AIE-02 新增 Stop Run 进程树测试的 PID 文件夹具先建文件后写内容，`existsSync` 轮询撞上写入间隙读到空串报 `Unexpected end of JSON input`（测试夹具竞态，非驱动回归）。
- 夹具改为写临时文件后原子 `renameSync` 并等待非空再读，单文件连跑 3 次（每次 23/23）通过，形成冻结提交 **`6e6d37c50d84d5f5eff8be9d45217670fbd5c872`**。在 `6e6d37c` 上单独占用 CPU 执行完整 `check:legacy-boundary`、`check-parallel-test-split`、`verify:agent-interaction`、`typecheck`、`build`、无参数 `pnpm test`：**exit 0 全过、一次零失败**。主套件 417 过 6 跳过（文件）、**4259 测试过 / 11 跳过**（4270），384.7s；串行媒体组 13 文件全过、**120 测试过 / 1 跳过**（121），82.8s；合计 **430 文件过 / 6 跳过、4379 测试过 / 12 跳过、0 失败**，测试总墙钟 469.4s。跳过项均为仓库既有的 opt-in 真机/环境门控用例（与基线 `7d470f2` 的跳过原因一致），未新增跳过。

## 6. 进入 PR-05（DSH 受控切换）前的放行条件清单

> 进度更新（2026-12-28）：下文第 1 条中的 E-1～E-8 引擎侧修复已在 AIE 本地分支 `feat/0.6.6-engine-hardening`（`aa5fb1d`）实现并通过 AIE 全量（265 测试）与宿主双轮全量（0.6.6 候选锁与正式 0.6.5 锁各一次全绿），详见 [AIE 0.6.6 本地候选验证与正式发布门禁记录](AIE066_CANDIDATE_VERIFICATION_AND_RELEASE_GATES.md)。**`0.6.6` 现已正式发布 GitHub Release**（tag `v0.6.6` → `aa5fb1d`，详见 [发布记录](AIE066_CANDIDATE_VERIFICATION_AND_RELEASE_GATES.md) 第 0 节），但宿主分支提交的正式锁仍为 `0.6.5`（升锁提交未推送）；且业务任务级 `expectedTools` 入口接线、真实模型 L4/业务 L5 与回滚演练仍未完成，因此本节默认切换门禁继续全部维持关闭。

按 SPEC 03.1 步骤 5、PR-05 要求与第 7 节指标，以下未完成前**不得默认切换 `cli_dsh`**：

1. **AIE 引擎下一版本（`0.6.6+`）修复并发布**（已发布版本不可原地替换）：
   - E-4（AC13 红线）：`tree_cleared` 按 PPID 链全树快照确认（覆盖 `setsid` 换组后代），快照不全不报 `tree_cleared`；`session/close` 未确认与进程树隔离回执区分清楚；`process/stop`/`close` 幂等。
   - E-1：`buildAcpLaunch` 尊重受信 launch `envPolicy`（或明确 inherit 继承源语义）；外部 DSH 如需 inherit 时透传对应 env。
   - E-5：`expectedTools` 贯通到 open/recover 与 `doProbeHostMcpStatusOnce`，ready 判定要求 `lastToolNames` 为数组且包含必需工具；宿主 `service.ts` 对要求工具的任务显式下发 `requireHostMcpReady` 与 `expectedTools`（保留普通聊天的信封模式回退设计需与任务门禁区分）。
   - E-3（引擎侧）：ACP 子进程异常退出可靠送达 `engine.exited`（含活跃回合）且对已退出会话的 `close`/`processStop` 幂等返回真实退出回执而非 `session_not_found`。
   - E-2 / E-6 / E-7：`startupTimeoutMs` 透传与宿主写入 `profile.startTimeoutMs`；`session/recover` 接受并透传 `effort`（additive schema + `v1.schema.json` 同步）；ACP `promptResult.usage` 上报到 `turn.completed`（或 `usage` 事件）并在宿主接通消费（若短期不接，切灰度必须显式禁用 AIE 路径 token 计费指标并按 unknown 处理）。
2. **真实模型与真实业务授权验证（L4 / L5）**：在隔离项目用已授权 DeepSeek/DSH 模型完成 03.1 步骤 3–4（新旧路径相同只读匿名样本对照、项目群/私聊/Manager/Worker 调用路径 backend 记录、模型不可用与恢复、错误分类 AC14）；按 05 节剧本准备 AC16/AC17/AC19/AC21 替身与切换验收；未授权前所有真实模型项维持未验证。
3. **真实回滚演练**：显式切到 AIE 的隔离会话与新建 legacy 会话各跑一次任务、恢复、拒绝审批与费用对账，验证切回 `runtimeBackends.cli_dsh='legacy'` 后新会话确实走 legacy 且指纹更新。
