# AC-13（H5 九项）跨 backend 一致性与 Sidecar 会话驱动验证记录

> 日期：2026-12-27  
> TK-Money worktree：`/Users/em/project/tk-money/.worktrees/engine-v0.2-phase2`，分支 `feat/engine-interaction-v0.2-phase2`  
> 引擎仓库：`https://github.com/Oh-Agent-AI/agent-interaction-engine`，本轮锁定 `0.2.3`（commit `07308e51b0a8e7b64d2883f2e4f49bc2f45c6b4b`）  
> 线协议：`agent-interaction/v1`（协议主版本未变，仅向后兼容可选字段与安全/隔离修复）

## 1. 引擎仓增量发布链（均已 push `origin main` 且远程 CI `success`）

| 版本 | 提交 | CI run | 核心变更 |
|---|---|---|---|
| `0.2.0` | `d284be9` | `52087404753` | OI-2 Codex 会话桥接 + `agent-interaction/v1` 会话生命周期、H1～H4 子集、假引擎 E2E |
| `0.2.1` | `a110cda` | `52089034530` | MCP 就绪补强：`expectedTools` 真实工具名核对、`hostMcpSettleTimeoutMs` 轮询预算 + `mcpServer/startupStatus/updated` 通知唤醒竞争、`session/send` 可选 `requireHostMcpReady`（未就绪在 `turn/start` 前拒绝，`turn/start` 零派发）；`protocolFeatures.mcpReadinessGate: true` |
| `0.2.2` | `5b7f780` | `52089704716` | 脱敏补 `Cookie`/`Set-Cookie`/`auth.json` token 字段/非 Bearer `Authorization`；持续排空引擎 `stderr` 防止管道缓冲写满 |
| `0.2.3` | `07308e5` | `52090000967` | H5 回合隔离：修复旧 turn 的 `item/completed`（会污染 `completedTexts`）、`thought.delta` 与非当前 `turn/started` 未按 `turnId` 过滤的缺口；fixture 加入旧 `item/completed` 毒文本回归断言 |

TK-Money 侧 `packaging/agent-interaction-lock.json` 固定 `0.2.3` 与来源提交，`agent-interaction-ts-0.2.3.cjs` SHA-256 为 `683123725c15edf6ae2e5334b8b3c0fe75fe501fc3b89698b993d4dfdb4928e1`（大小 `924162` 字节）；`src/shared/agent-interaction-contracts.ts` 的 `AGENT_INTERACTION_PROTOCOL_SOURCE` 同步记录 commit 与 schema 哈希。

## 2. 本轮 TK-Money 侧新增与修改

- `src/utility/agent-interaction/session-driver.ts`（新增）：
  - `AgentInteractionSessionHub`：挂在共享 `AgentInteractionClient` 上，把 `host/event/append` 和 `host/approval` 按 `sessionId` 分发到对应驱动，并复用 `AgentInteractionEventBridge`（generation 核对、去重、串行 `journalAck`）与 `AgentInteractionApprovalBridge`。
  - `AgentInteractionSessionDriver implements AgentSessionHandle`：
    - `capabilities = { streams: true, structuredOutput: false }`（v1 `session/send` 暂不透传 `outputSchema`，如实声明 false，由宿主服务把 JSON Schema 转成 prompt 契约，不伪造能力）；
    - `supportsTurnCancel = true`；`prompt` 预取消直接拒绝零派发；正常回合靠 `turn.completed` durable 事件结算，匹配 `attemptId`/`turnId` 隔离旧事件；
    - 续接走 `session/recover`，仅当 `outcome='resumed'` 且 `resumeProof.method !== 'none'` 才设 `resumedNativeSession = true`；新建/重建为 `false`；
    - `closeSession` / `stopOwnedProcess` 映射 sidecar 停止五级状态到 `AgentStopResult`，仅 `tree_cleared` 标 `confirmed:true` + `descendants:'released'` + `processExited:true`；暴露 `lastStopReceiptState` 供展示门控使用。
- 锁文件 `0.2.3` 同步，`client.ts` 增加 `setHandlers` 与新可选字段类型，`AgentInteractionSessionHub` 支持可选桥后观测 hooks。
- Legacy 最小安全/隔离修复（不改默认驱动选择，不删回退路径）：
  - `CodexAppServerSession.prompt` 开头补 `options.signal?.aborted` 预检：已取消信号直接拒绝，不发 `turn/start`（修复裸驱动直接传入已 aborted signal 仍会派发的缺口）。
  - `CodexAppServerSession.turnFor`：当 `active.turnId` 已知时，`turnId` 不匹配即拒收（原实现要求旧 `turnId` 已在 `endedTurnIds` 中才拒收，导致旧 turn 的 delta 先于旧 `turn/completed` 到达时漏进 `active.chunks` 并推给 `onEvent` 文本流）。
  - `codexSessionTurnError`：原始 detail 经 `redactEngineFailureText(..., 800)` 脱敏后再拼入 `原始错误`（原实现把未脱敏 detail 直接拼进 `err.message`）。
  - `src/utility/runtime/engine-failure-observer.ts` 的 `SECRET_PATTERNS`：`Authorization`/Cookie 字段正则不再跨 `;` 吞掉后续键；值的开引号组支持 JSON 字符串内嵌 `\"` 转义引号（原正则在 JSONL 日志里只吃掉 `\` 留下明文密钥值）。

## 3. AC-13 测试方法与结果

- 测试文件：`src/utility/__tests__/agent-interaction-h5-conformance.test.ts`（9 个 `it` × `describe.each(['legacy', 'agent-interaction-ts'])` + 1 个环境核验）。
- 共享假引擎：`src/utility/__tests__/helpers/shared-fake-codex-app-server.ts` 写出同一个可执行 `fake-codex.cjs`（支持直接 spawn 和 `node script` 两种调用），两侧都 spawn `<fake> app-server ...` 讲真实 Codex JSONL JSON-RPC；`state.json` 跨进程持久记录 thread 存在性（支撑跨重启 `thread/resume` 成败），`requests.jsonl` 机器可核地记录每条请求参数（核对 `turn/start` 次数、`turn/interrupt` 发送、MCP 令牌重签）与审批决策。
- Sidecar bundle 定位不带个人绝对路径：优先读 `TK_MONEY_AGENT_INTERACTION_TS_ENTRY`，否则从 `packaging/agent-interaction-lock.json` 所在目录向上查找 sibling checkout `agent-interaction-engine/ts/dist/<entryFile>`，**每次都必须通过 lock 的 SHA-256 + size 校验**才执行；找不到时 sidecar 分支显式 skip（不虚报通过）。
- 同一断言代码覆盖 H5 全部九项：
  1. 取消时机（预取消 0 `turn/start`；在途取消发出 `turn/interrupt`）；
  2. 回合隔离（旧 `turn/started` + 旧 delta + 旧 `item/completed` + 旧 `turn/completed` 均不污染新回合正文与 `onEvent` 流）；
  3. 会话恢复（`resumed` vs 重建 `recreated`、RPC 证明而非 ID 字符串、`thread/resume` 和重建 `thread/start` 的 MCP 令牌重签、令牌不进宿主日志与桥后事件）；
  4. MCP 握手就绪（空工具 + `starting` 通知竞争后真实 `ready`；永不 ready 时保持 `pending` 且工具依赖提示在派发前被门禁拦住，0 `turn/start`；legacy 门禁口径为 `service.ts` 使用的 `hostMcpStatus === 'ready'`，sidecar 另有线协议 `requireHostMcpReady` 复核）；
  5. 错误分类（`insufficient_quota` + stderr 噪音 → `quota_exhausted`；`model_not_found` RPC 错误 → `model_unavailable`，两边均用 `readAttachedEngineFailure` 核对）；
  6. 结果未知与权限边界（回合中途引擎 `exit(19)` 后不自动重发、唯一一次 `turn/start` 保持 `modelOverride` 指定模型、host 计划禁自动重发与换 backend；审批回调抛异常 fail-closed 拒绝，`accepted:false`）；
  7. 脱敏（`err.message`、attached failure JSON、宿主日志/桥后事件均无 Bearer/`sk-` token/Cookie/`refresh_token` 原文）；
  8. 预检与派工同源（真实 `AdeStore` + 成员偏好下 `resolveRuntimeForTaskLike`、`resolveTaskRuntime`、`resolveMemberRuntimeForMember` 解析一致且不受 backend 选择影响）；
  9. 停止判决（`interruptNeverAck` 时诊断 `confirmed:false`、`mustHoldResourcesForRunStop` 为 `true`、展示安全停止为 `false`；只有 `tree_cleared` 可展示安全停止）。

实际运行结果（Node `v24.22.3`，PATH 前缀 `/Users/em/tools/node-dist/node-v24.22.3-darwin-x64/bin`）：

- AC-13 单文件：`1 passed (19 tests)`——**legacy 9/9 通过、agent-interaction-ts 9/9 通过、环境核验 1/1 通过，0 跳过**。
- 薄接入层 4 文件 + 受影响的 legacy 回归 7 文件共 11 文件：`281 passed | 1 skipped`（该 1 跳过为未设 env 时显式跳过的可选真 sidecar 冒烟用例；单独指定 `0.2.3` bundle env 复跑该文件为 **8/8 通过**，含真实 Codex `open → close(tree_cleared)`）。
- `pnpm run typecheck`（node + web）：通过，0 错误。
- `pnpm run build`：通过（main / preload / renderer 全部构建成功）。
- 全量 `pnpm test`：首轮运行时 PATH 漏带了交接约定的 `/tmp/tk-test-bin`（其中软链指向 `/Users/em/tools/ffmpeg-evermeet/` 的 `ffmpeg`/`ffprobe`），导致 8 个涉及视频拼接/导出的测试文件报 `spawn ffmpeg ENOENT`（全量其余结果为 `4323 passed / 36 skipped`，与本轮改动相关的新增测试全过）。补上 `/tmp/tk-test-bin` 后单独复跑这 8 个文件：**8/8 文件通过、64 passed / 1 skipped（0 failed）**。使用交接标准 PATH 补回 `/tmp/tk-test-bin` 后重跑的干净全量回归已通过：**Test Files 424 passed / 4 skipped（共 428），Tests 4358 passed / 8 skipped（共 4366），0 failed，EXIT_CODE=0**，耗时 1162.02s（提交 `4a2834d` 代码状态，含 AC-13 九项双 backend 共 18 个场景全过）。

## 4. 明确未完成 / 未放宽的门禁

- **默认派发未切换**：`driver-factory.ts` 与 `AgentSessionService` 默认驱动创建逻辑未改，业务运行时仍全部走 `legacy`。`AgentInteractionSessionDriver` 尚未接入 `driver-factory` 或按隔离项目灰度派工。
- **能力护照未跨 backend 复用**：sidecar 驱动未伪造 `capabilityPassport` 的 `verified` 状态；M3/M4 接入派工链路时需为 `agent-interaction-ts` 重新做宿主适配器验证与指纹绑定。
- **假引擎协议级 AC-13 ≠ 真实 S9 / AC-14**：按规格要求，真实隔离项目 S9 九项自主替补、跨重启真实记忆、AC-14 H1 原生 shell 沙箱攻击实测（尝试读 `ade.sqlite` / 越界写）与 Electron 打包后运行仍未执行，不能据此宣称生产准入。
