# AIE-04.1 ZCode App Server 协议调研与 AIE-04.2 适配器方案预研

> 只读调研子代理报告入库（2026-12-28），核查基线：TK-Money worktree `d4f1bdc`、AIE `41692557`（`v0.6.5`）。对应 SPEC 04.1 协议调研（SPEC §5 允许 04.1 提前开展）；未新跑真实 ZCode 会话，文中已区分夹具与历史实测证据。

# AIE-04.1 / AIE-04.2 协议调研与适配器设计预研报告（ZCode App Server）

## 调研口径与边界（先说清楚证据性质）

- 本次严格只读：执行的唯一版本命令是 `/usr/local/bin/zcode --version`，输出 **`0.18.4`**。没有启动任何 `zcode app-server` 会话、没有发模型 prompt、没有读取任何 token/API Key 原文或 `~/.zcode` 下的配置/凭据文件、没有修改任何文件或运行测试。
- ZCode 协议字段与内部逻辑的精确核对来自对 `/usr/local/bin/zcode` 指向的程序包源码 **`/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs`**（0.18.4 明文 bundle）的**只读静态检索**（Zod schema 定义、方法分发表、`requestClient`/`notify` 实现）。下文在引用这些结论时标注“0.18.4 程序源码”，并附上压缩后的函数/变量名便于复核；这属于程序源码事实，不等同于真机报文实测。
- 路径前缀约定：
  - TK-Money 下文相对路径均相对 worktree `/Users/em/project/tk-money/.worktrees/engine-v0.2-phase2`（实测 HEAD `d4f1bdcc6781...`）。规格文档行号已核对该 worktree 与主仓一致（AIE-04 在 `docs/TK_MONEY_V1.5_AIE_MIGRATION_AND_LEGACY_RETIREMENT_SPEC_V1.0.md:164-172`）。
  - AIE 下文相对路径均相对 `/Users/em/project/agent-interaction-engine`。本地工作树在 `9fc2f6d`（`0.6.4`）；已用 `git diff 9fc2f6d 41692557` 核对：下文引用的文件（`runtime-plugin.ts`、`registry.ts`、`session-manager.ts`、`schema.ts`、`jsonl-channel.ts`、`plugin-registry.test.ts`、`protocol/v1.schema.json`）两提交间**完全无变化**，`acp-session-adapter.ts` 与 `server.ts` 仅 `'0.6.4'→'0.6.5'` 等长替换版本字符串，故下文行号同时适用于发布提交 `41692557`。

---

## 1. ZCode CLI 版本、启动方式、stdio 帧格式与 ACP 的本质差异

### 1.1 可执行文件与 argv/env

- `/usr/local/bin/zcode` 不是原生二进制，而是一个 393 字节 bash shim：
  ```bash
  exec "$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin/node" \
    "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs" "$@"
  ```
  本机系统 `node` 过老，shim 固定走 Node `v24.22.3`。AIE 侧 `executable` 可以直接指向该 shim（或 `/usr/local/bin/zcode` 软链目标），也可以指向 Node 24 二进制并把 `zcode.cjs` 放进 `args`（见 §5.2 对 `_ARGS_JSON` 的坑说明）。
- 子命令与参数：常驻进程只传 `app-server`，无 `--model` 等模型 CLI 参数。TK-Money 现行实现为：
  - `spawn(resolved.executable, [...resolved.prefixArgs, 'app-server'], ...)`（`src/utility/agent-session/zcode-app-server-session.ts:292`）。
  - `cwd` 设为 `workDir`，`shell:false`、`detached: process.platform !== 'win32'`（`:293-296`）。
  - `stdio: ['pipe','pipe','pipe']`，stdout 按行解析（`createInterface` `:312-313`），stderr 只 drain 不落原始日志（`:311`）。
  - 当前宿主 env 合并方式：`{ ...process.env, ...(resolved.env ?? {}), ...(providerEnv?.env ?? {}) }`（`:298`）——**直接全量继承父进程 env**，这与 AIE 的 `envPolicy:'isolated'` 差异很大（见 §5.5）。

### 1.2 与 ACP 的本质差异

| 维度 | ZCode App Server（`zcode app-server`） | ACP（`acp-session-adapter.ts`） |
|---|---|---|
| 协议身份/握手 | **没有客户端发起的 `initialize` 握手**。快照里声明 `{protocol:{name:"ZCode Protocol",version:1}}`（常量 `spt`/`apt`）。有原生方法 `runtime/capabilities`（不是握手，只是设置并返回特性位，见 §2） | 先发 RPC `initialize {protocolVersion:1, clientCapabilities, clientInfo}`，校验 `protocolVersion` 后才 `session/new`（`acp-session-adapter.ts:839-895`） |
| 会话建立 | `session/create`（必填 `workspace:{workspacePath, workspaceKey}`）或 `session/resume {sessionId, ...}` | `session/new {cwd, mcpServers}` 或 `session/resume {sessionId, cwd, mcpServers}`（`:858-884`） |
| 发送 prompt 与结算 | `session/send` **立即返回受理结果** `{accepted:true, sessionId, stateRevision}`，回合在后台跑，靠通知结算（`v5i`/`hsl`） | `session/prompt` RPC **回合结束才 resolve**，返回 `stopReason`；适配器异步等待该响应（`acp-session-adapter.ts:537-577`） |
| 取消根回合 | **RPC 请求** `session/stop {sessionId}`，返回 `{}`；服务端绕过串行队列优先处理 | **notification** `session/cancel`（无 ack），靠 `session/prompt` 后续 resolve 判 `turn_ended`（`:599-602, 1606`） |
| 权限反向请求 | `interaction/requestPermission`，回包 `{decision:"allow"|"deny"|...}`，且带 1s→10s 重发 | `session/request_permission`，回 ACP `outcome/optionId` 结构（`acp-session-adapter.ts:811-813`） |
| 服务端反向请求种类 | 多（偏好、官方 MCP 鉴权头、权限、用户问答、Provider 运行时头、凭据加解密共 6 类），且**偏好请求不回会超时抛错** | 核心主要是 `session/request_permission`（其余未实现的回 `-32601`，见 `acp-session-adapter.ts:815-819`） |

---

## 2. 方法 / 通知 / 反向请求清单（按 SPEC 04.1 八类整理）

### 2.0 stdio 帧格式与严格校验（04.2 传输层的头号陷阱）

0.18.4 程序源码中，服务端 `decodeLine` 用 `Sgn.safeParse` 校验所有客户端发来的帧。`Sgn` 是四个 `.strict()` 对象的 union（均**不含 `jsonrpc` 字段**）：

- 请求 `RFr`：`{id: string | int, method: string, params?: unknown, trace?: {traceId?,parentId?,spanId?,traceparent?}}`（`.strict()`）
- 通知 `PFr`：`{method, params?, trace?}`（`.strict()`）
- 成功响应 `OFr`：`{id, result}`（`.strict()`）
- 失败响应 `DFr`：`{id, error:{code:int, message, data?}.strict()}`（`.strict()`）

后果：
1. **任何带 `"jsonrpc":"2.0"` 的帧都会校验失败**。服务端回 `{id:"invalid-message", error:{code:-32600, message:"Invalid ZCode Protocol message", data:{issues}}}`（解析失败时回 `id:"parse-error"`, `-32700`）。因为响应 `id` 是 `"invalid-message"` 而非原请求 id，客户端的 pending map 匹配不上，**原请求只能干等超时**。
2. 对 AIE 的直接影响：AIE 的 `JsonlRpcChannel` 在请求（`ts/src/client-protocol/jsonl-channel.ts:162`）、通知（`:168`）、成功/失败响应（`:116,122,174,178`）上**全部硬编码写 `jsonrpc:'2.0'`**。直接把 ZCode 子进程的 stdout/stdin 交给默认 `JsonlRpcChannel`，`session/create` 就会得到 `-32600` 并挂起。04.2 必须给 `JsonlRpcChannel` 增加可选裸帧模式（见 §5.3）。
3. 反向（服务端→客户端）：响应是 `{id, result}` 或 `{id, error:{code,message,data?}}`（`ok/fail` 方法），反向请求是 `{id:"server-N", method, params, trace?}`（`requestClient` 里 `nextClientRequestId` 从 1 递增，`id` 为字符串 `"server-1"`…），通知不带 `id`。
4. 反向请求的 result 会在服务端经 `resultSchema.parse(result)` **Zod 严格二次校验**（`resolveClientRequest`），形状不符会被判 invalid response 并 reject 对应 Promise。
5. 服务端普通 RPC 在 `this.processing` 串行队列中处理，但 `session/stop`、`workspace/cancelGenerateText` 等在 `shouldBypassProcessingQueue` 白名单里，会**绕过队列立即处理**（所以回合运行中能及时 stop）。

### 2.1 八类正向方法清单

说明：ZCode RPC 参数 schema 普遍 `.strict()`，多传未定义字段（如把 Codex 的 `threadId` 或 ACP 的 `cwd` 直接塞进 `session/send`）会被 `-32602` 拒绝。

| 类别 | 方向 / method | 关键 params 与 result（0.18.4 程序源码 schema） | TK-Money 代码位置 | 现有 fixture / 证据位置 |
|---|---|---|---|---|
| 初始化 | C→S `runtime/capabilities`（可选，ZCode 原生方法，非 AIE 同名协议方法） | params `{hostCapabilities?:{sessionDirectorySource?, sessionWorkspaceRouting?}}`（`vgn`）。result `{sessionLifecycleWorkspace:true, sessionWorkspaceRouting:true, ...}` 一组布尔特性位。**副作用**：传 `sessionDirectorySource:true` 会把服务端 `sessionDirectorySourceEnabled` 置 true，开启更严的工作区目录血缘校验 | 未调用（直接 `session/create`） | 仅静态源码；建议 04.1 实测不开启 `sessionDirectorySource` 的默认行为 |
| 初始化（服务端反向） | S→C `session/requestRuntimePreferences` | params `{sessionId, scope:"runtime-materialization"\|"user-execution", directorySessionId?, workspace?}`；result `Wgn`（strict，**仅 `nativeSearchEnhancementsEnabled:boolean` 必填**，其余有 default：`toolSearchMode:"off"`, `modelContextBudgetStrategy:"preflight-v1"`, `memoryEnabled:false` 等）。**超时 15s（`Apt`）**，超时（`-32022`）服务端**抛错**；若客户端回 `-32601` 或 `-32020` 则服务端走默认偏好回退（注意回退默认 `nativeSearchEnhancementsEnabled:true`） | `zcode-app-server-session.ts:887-894` 回 `{nativeSearchEnhancementsEnabled:false}` | 假夹具主动发此请求（`zcode-app-server-session.test.ts:44`），但夹具不校验回包 Zod 形状；真实到达时机/scope 需实测 |
| 线程创建 | C→S `session/create` | params `Ept`：`{workspace:{workspacePath, workspaceKey, workspaceIdentity?}, sessionId?, model?:{providerId, modelId, options?:{reasoningLevel?}}, thoughtLevel?, persistence?:"immediate"\|"deferred", mode?:"plan"\|"build"\|"edit"\|"yolo"\|"guarded"\|"auto", additionalDirectories?, mcpServers?, toolAllowlist?, toolDenylist?, ...}`。result 为快照 `Wje`：`{protocol:{name:"ZCode Protocol",version:1}, session:{sessionId,...}, settings:{model:{current?,available:[]...}, thoughtLevel:{enabled,current?,defaultLevel?,available:[]}, mode:{current}}, messages:[...], ...}` | `:349-360` 调 create；`:408-413` params 只传 `{workspace, model}`；`:365-373` 读 `result.session.sessionId` 与 `settings.model.available` | 假夹具 `:49-53`（注意假夹具 `available` 项写的是 `{modelId:'GLM-5.4'}`，而真实 schema `s4r` 每项是 `{ref:{providerId,modelId,options?}, label, reasoning?:{levels:[{value,label}],defaultLevel?}, ...}`，形状不同！） |
| 线程创建后模型/档位补齐 | C→S `session/setModel`、`session/setThoughtLevel` | `setModel` params `Ygn`：`{sessionId, model:{providerId,modelId,options?}, expectedRevision?, persistAsWorkspaceLastUsed = true}`；`setThoughtLevel` params `Xgn`：`{sessionId, thoughtLevel?, expectedRevision?, persistAsWorkspaceLastUsed = true}`（`thoughtLevel` 为空抛 `-32602`）。内部触发 `state.updated`（reason `model_changed` / `thought_level_changed`） | `:376-387` create 后显式补发 | 假夹具 `:100-103`；`:476-493` 断言调用参数 |
| 恢复 | C→S `session/resume` | params `Mgn`：`{sessionId, workspace?, additionalDirectories?, thoughtLevel?, mcpServers?, toolAllowlist?, toolDenylist?, ...}`。result 同为快照 `Wje`（含 `session.sessionId`）。行为：若该进程内已打开同 id，直接返回内存记录；否则查持久化记录，不存在或 `time.deleted !== undefined` 抛 `V9.sessionUnavailable = -32004`；workspace 血缘不符抛 `project.session-lineage-invalid`（`SGe`/`i8i`/`UQn`） | `:334-337` persistent 模式才发 resume（ephemeral 忽略旧 id，`:324-329`）；**任何异常都自动回退 `session/create`**（`:342-355`） | 假夹具 `:55-65`（`FAKE_RESUME_FAIL` 或 `sess-missing` 报 `-32603` + `project.session-lineage-invalid`）；测试 `:194-202, 321-348` |
| 模型与 provider（进程级） | env（非 RPC）`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` + `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` | 两个 env 是**配置文件绝对/相对文件路径且必须成对出现**，不是纯模型值。Personal config 决定 `configuredDefaultModelSelection`（需带 `options.reasoningLevel` 且 provider/model 在 Registry 视图） | `src/utility/runtime/zcode-provider-runtime.ts`（全文），spawn env 组装在 `zcode-app-server-session.ts:288-298` | 单测 `src/utility/__tests__/zcode-provider-runtime.test.ts`；真实证据 `docs/TK_MONEY_ZCODE_CHANNEL_EVIDENCE.md` §1-3（见 §3 定性） |
| 模型与 provider（查询/其他） | `session/list`、`session/read`、`mcp/list`、`provider/refreshRegistry`、`provider/updateAccountConfig`、`session/usage` | `session/list` 参数 `Ngn` 可带 `sessionIds` 或 `workspace/limit`（会过滤 `time.deleted`）。`provider/updateAccountConfig` 属于写配置/账号操作，适配器首版**不要**暴露或调用 | 未调用（`model-list.ts:330` 对 `cli_zcode` 不探测模型，直接返回静态目录） | 静态源码确认存在；无 app-server 实测 |
| 输出（发送） | C→S `session/send` | params `Vgn`：`{sessionId, content:string, modelSelection?:$c（带 options.reasoningLevel，不丢档位）, inputId?, queryId?, attachments?, expectedRevision?, toolDenylist?, ...}`（strict）。**立即返回** `{accepted:true, sessionId, stateRevision}`，同时推 `state.updated {reason:"prompt_started", patch:{status:"running"}}`。并发已有回合时抛 `-32010 "A prompt is already running for this session"`；子代理会话只读也抛 `-32010` | `:483-488` 传 `{sessionId, content: trimmed}`（单次 RPC 超时 `min(timeoutMs,15000)`） | 假夹具 `:78-99` 返回 `{accepted:true, sessionId}` 并立即推通知（与真实时序相似但 method 名不同，见下行） |
| 输出（流式正文，真实主通道） | S→C 通知 `session/event` | **只有先调 `session/subscribe {sessionId, deliveryKind:"desktop-continuous"\|"web-remote-replayable", afterSeq?, includeSnapshot?}`（参数 `Dgn`）设置了 `deliveryKind` 后才会推**（事件回调里 `if (!t.deliveryKind) return`，随后才 `O5i` → `notify({method:"session/event", params})`）。params 是 `g4r` 扩展结构：`{eventId, sessionId, turnId?, seq, timestamp, deliveryKind?, type, payload}`。文本 delta 对应 `type:"model.streaming"`，`payload` 为 `h4r`：`{kind:"text_start"\|"text_delta"\|"text_end"\|"reasoning_delta"\|"tool_call"\|..., delta?, done?, partId?, assistantMessageId?, ...}`（delta 有 250ms/750ms 合并窗口与批次上限）。另有 `type:"turn.completed"` / `"turn.failed"` 等领域事件 | **未调用 `session/subscribe`**，且 `handleNotification` 找的是 `message.method === 'model.streaming'`（`:927`）——**真实线上不会出现这个方法名的顶层通知**，所以现行驱动从未从通知收到正文 chunks，一直靠回合后 `session/messages` 前缀对比兜底（`:477-478, 508-518`） | 假夹具直接发 `method:'model.streaming'`（`:95`）——**假夹具与真实协议不一致**，这是当前最大认知偏差 |
| 输出（无订阅也会直推的通知） | S→C 通知 `computer-use/operation-event` | 每个会话创建时通过 `subscribeEvents` 无条件挂接（`tsl` 内 `N=...subscribeEvents` → `Zil`）。params `{eventId, sequenceNumber, sessionId, timestamp, kind, turnId?}`，`kind` 枚举：`turn-started`, `turn-completed`, `turn-failed`（这三个都有 `turnId`）, `tool-scheduled`, `tool-started`, `session-closed`。**`turn-completed`/`turn-failed` 的 strict schema 不含 `errorMessage` 字段**（`H4s`/`G4s`） | `:941-949`：`turn-completed` 直接判 `completed`；`turn-failed` 只暂存 `errorMessage` 等遥测终态 | 假夹具 `:81-86, 96` 发了该通知（假夹具给 `turn-failed` 未发，用的是 telemetry failed） |
| 输出（终态与错误事实） | S→C 通知 `v4/telemetry/event` | 无条件经 `emitConversationTelemetryFact` 直推。`kind:"turn.terminal"` 时 params 含基础字段 `{version:1, eventId, eventSeq, occurredAt, sessionId, turnId?}`（来自 `X3t`）+ `{kind:"turn.terminal", status, resultType, durationMs?, tokenCount?, toolCallCount?, errorCode?, errorMessage?, errorRetryable?}`。**`status` 由 `Stl` 映射：`resultType==="success" → "success"`、`"cancelled" → "interrupted"`、其余 → `"failed"`**。取消时带 `errorCode:"USER_INTERRUPT", errorMessage:"User stopped generation"`。此外同方法还推 `kind:"usage.delta"`（含 `inputTokens, outputTokens, totalTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens, providerId?, modelId?` 等） | `:951-969` 处理 `turn.terminal`：`failed` reject；`completed`/`success` settle；只匹配 `cancelled/canceled/aborted` —— **漏掉了真实的 `"interrupted"`**（引擎侧自行取消会漏判，宿主取消靠 `session/stop` ack 分支结算所以没暴露） | 假夹具 `:74`（cancelled）与 `:93`（failed）发的 status 值与真实 `Stl` 不完全一致（假夹具 cancel 发 `'cancelled'`） |
| 输出（历史兜底与状态通知） | C→S `session/messages`；S→C `state.updated` | `session/messages` params `Ugn` `{sessionId, afterMessageId?, limit?, direction?}` → `{messages:[]}`（`g5i`）。`state.updated` params `{type:"state.updated", scope:"server"\|"workspace"\|"session", sessionId?, revision, reason?, patch?, workspace?}`（如 `prompt_failed` 时带 reason） | `session/messages` 在 `:477, 509`；`state.updated` `reason==='prompt_failed'` 在 `:971-973`（注意若它先于 `turn.terminal` failed 到达，会用兜底文案 `'ZCode 回合失败'` 提前 reject，丢真实 `errorMessage`） | 假夹具 `:104-107`；单测未覆盖 `prompt_failed` 与 telemetry failed 的竞态 |
| 错误 | C→S 响应 `error{code,message,data}` | 主要错误码：`-32602` 参数错/重复 `sessionId`/缺 `thoughtLevel`；`-32601` 方法不存在；`-32004` 会话不可用/不存在（`V9.sessionUnavailable`）；`-32010` 回合冲突或子代理只读；`-32031` `restoreWarning`/模型选择无效/Provider headers 未应用；反向请求桥错误 `Ete`：`-32020 noClientAttached`、`-32021 cancelled`、`-32022 timedOut`（也是 `requestRuntimePreferences` 超时抛出的码）；项目血缘错误串 `project.session-lineage-invalid` | `protocolError` 拼接 `error.message` 与 `error.data.message`（`:132-139`），未解析 `code` 做结构化分类 | 假夹具用 `-32603`（`:46,57,69`）测错误透传（`:230-236, 283-302`） |
| 取消 | C→S `session/stop` | params `Kgn` **strict 仅 `{sessionId}`**。服务端先 `await zil(e,o,{sessionId})` 再 `o.activeAbortController?.abort(...)`，返回 `{}`（`k5i`）。注意 ack 前有一小段异步 `zil` 收尾 | `:548-642` 发 `session/stop`，超时 3000ms（`:46, 602`）；用户取消 ack 后判 `confirmed:true` + AbortError，RPC 失败/超时记 `failed`/`unknown` 且 `confirmed:false`；回合超时也发 stop 但保持 TimeoutError（`:613-618`） | 假夹具 `:66-77`；测试 `:261-319`（全是夹具） |
| 关闭（原生会话） | C→S `session/close` | params `e0n` `{sessionId, expectedPersistence?: "immediate"\|"deferred"}`。服务端 `qil(persistence, expectedPersistence)` 不符则**直接返回 `{closed:false}` 不执行关闭**；相符才走 `z3t`/`bGe`（关闭 runtime、abort 活动执行、释放投影、`eventStore.deleteSession`）并返回 `{closed:true}`（`E5i`） | `closeSession()` 显式发并核对 `closed !== false`（`:691-712`）；本地 `close()` 仅 ephemeral 额外裸发一次 `session/close`（不校验结果，`:645-665`），persistent 不发以保护续接（注释记录实测 close 后 resume 报 `project.session-lineage-invalid`，`:225-227`） | 假夹具固定回 `{closed:true}`（`:108-111`），测试 `:350-364` |
| 进程停止 / 本地回收 | C→S 侧本地进程治理（AIE 侧为协议方法 `process/stop`） | ZCode 原生协议没有独立的“停止进程树但保留会话” RPC；宿主通过 stdin EOF / SIGTERM / 进程树回收实现。AIE 公共协议已有 `process/stop`（`ts/src/sidecar/server.ts:231-232`），返回 `StopReceipt`（五级 `state`） | `stopOwnedProcess`（`:756-808`）用 `SessionProcessSupervisor`（gracefulMs 1500）+ `killProcessTree`；`close()` 先 `captureProcessTree` 再杀树（`:666-687`） | 测试断言 `waitForExitConfirmed`（`zcode-app-server-session.test.ts:189-191`） |

### 2.2 服务端→客户端反向请求完整清单（适配器必须逐一有界应答）

ZCode 的 `requestClient` 会维护 `pendingClientRequests`，收到响应 `{id, result}` 时按 `resultSchema.parse` 校验后 resolve。**如果客户端不回，超时完全取决于该调用的 `opts.timeoutMs`**：

| method | params 关键字段 | 期望的 JSON-RPC `result`（Zod 校验） | 超时 / 重发与未应答后果 | TK-Money 现状 |
|---|---|---|---|---|
| `session/requestRuntimePreferences` | `{sessionId, scope, directorySessionId?, workspace?}` | `Wgn`（至少含 `nativeSearchEnhancementsEnabled:boolean`，其余字段靠 default 补齐，strict 别乱加键） | 15s 超时，超时抛 `-32022` 向上传播；回 `-32601` 触发服务端内建默认偏好（`nativeSearchEnhancementsEnabled:true`） | 已回 `{nativeSearchEnhancementsEnabled:false}`（`zcode-app-server-session.ts:887-894`） |
| `interaction/requestOfficialMcpAuthHeaders` | `{mcpKey, pluginId, requestId, targetOrigin, workspace...}` 或 command 变体 | `Dpt`（strict）：`{ok:true, headers:{...}}` 或 `{ok:false, reason:"official_auth_unavailable"}` | 调用处只传 `signal` 未传 `timeoutMs`（可能悬挂，但 ZCode 外层 port catch 后也会回退 `official_auth_unavailable`） | 已回 `{ok:false, reason:'official_auth_unavailable'}`（`:896-903`） |
| `interaction/requestPermission` | `{input, reason, requestId, riskLevel, sessionId, origin?, options, toolCallId, toolName, turnId}` | `Kj`（strict）：`{decision:"allow"\|"deny"\|"escalate"\|"modify", reason?, modifiedInput?, permissionUpdates?}`。建议只回 `allow`/`deny` | **重发间隔 1s 起步、指数翻倍、上限 10s（`gel=1000`, `Mcl=10000`）**，且**每次重发生成新的 `server-N` id**（旧 id 的迟到响应会被 `pendingClientRequests` 忽略）；`P3t` 默认不设 `timeoutMs` → **不应答会无限挂起权限** | **完全不应答**。`opts.onPermission` 只在 `ZCodeAppServerSessionOptions` 声明（`:69-71`），全文件无任何调用 |
| `interaction/requestUserInput`（AskUserQuestion、plan approval、MCP elicitation） | `{input, prompt, questions, requestId, schema?, sessionId, toolCallId, toolName, turnId?, origin?}` | `Vje`（strict）：`{action:"accept"\|"decline"\|"cancel", content?:Record<string,unknown>, reason?}` | 同 `P3t`：1s→10s 重发（新 id）、无默认 RPC 超时 → 未实现用户问答桥接时应回 `{action:'cancel'}` 或 `decline` 防挂死 | **完全不应答**（落进 `handleNotification` 后被忽略） |
| `interaction/requestProviderRuntimeHeaders` | `{requestId, sessionId, turnId?, workspace, modelSelection:{providerId,modelId}, providerId, accountAccess?, expectedAccountScope?, rejectedProjectTokenFingerprint?, reason}`（`Djs`） | `h0n`（strict discriminatedUnion）：`{headersApplied:true, requestAuth:{apiKey?, apiKeyId?, accountScope?, headers?}, errorMessage?}` 或 `{headersApplied:false, errorMessage?}` | 默认端口 `bzi` 挂在每个会话上（`z8t` 里 `providerRuntimeHeadersPort ?? bzi(e,t)`），`shouldRefreshBeforeModelRequest` 恒 true，超时 `Dol = 180_000`（180s）。非 abort/非取消错误会 throw 使模型请求失败；回 `headersApplied:false` 会抛 `-32031`。哪些 provider 请求路径实际装配了回调 `Gk` 需 04.1 实测 | **完全不应答**。这很可能是非 DeepSeek 类账号模型（如 `account:...`）在 `app-server` 模式下必须跨过的桥（待实测确认触发条件） |
| `interaction/requestCredentialCipher` | `{requestId: uuid, operation:"encrypt"\|"decrypt", value:string}`（`rbe`） | **双层 result 嵌套（极易写错）**：外层 JSON-RPC `result` 本身要等于 `{requestId: "<请求里的同一个 uuid>", result: {ok:true, value:"..."} \| {ok:false, error:{code, message}}}`（schema `OZ`，strict，内层 error 也是 strict） | 凭据桥 `N2n` 调 `requestClient(..., OZ, {})`：**无超时、无重发**。ZCode 每次 `load`/`decrypt` 凭据都会发起（见 §5.5），不应答则**永久挂死凭据读取** | **完全不应答**。`handleLine` 对所有不在 `pending` 里且非上述两个已知 method 的消息直接落入 `handleNotification` 丢弃（`:905-914`） |

补充传输细节：对未知反向请求，客户端应主动回 `{id:<原请求id>, error:{code:-32601, message:"Method not supported", ...}}`。`JsonlRpcChannel` 的 `toRpcErrorShape` 已能生成这种形状，只要 frame 模式不带 `jsonrpc` 字段即可被 `DFr` 接受。

---

## 3. 当前代码已覆盖 vs 仍需隔离账号实测补录（严格区分证据等级）

### 3.1 现有证据分类

**A. 假 app-server 夹具（模拟证据，非真实 ZCode 行为证明）**

- 主体是 `src/utility/__tests__/zcode-app-server-session.test.ts:22-125` 的 `writeFakeAppServer`（临时写一个 Node `.cjs` 脚本）。
- 夹具与真实 0.18.4 协议存在三处结构性偏差：
  1. 直接发送顶层 `method:'model.streaming'`（`:95`），而真实服务端只在 `session/subscribe` 后发 `method:'session/event'`、`params.type:'model.streaming'`。
  2. cancel 时发 `v4/telemetry/event status:'cancelled'`（`:74`），真实 `Stl` 发的是 `'interrupted'`。
  3. `session/create` 的 `settings.model.available` 项写平铺 `{modelId:'GLM-5.4'}`（`:51`），真实 `s4r` 是 `ref:{providerId,modelId,...}` 结构。
- 因此 `zcode-app-server-session.test.ts` 里的文本流式断言（`:182-192` 的 `'OK'` 实际来自假夹具的顶层 `model.streaming`）、取消确认/超时/closeSession 断言（`:261-364`）、provider env 注入断言（`:439-533`）**全部属于夹具证据**。其中 provider env 文件合并本身由 `zcode-provider-runtime.test.ts` 单测覆盖（属纯函数/文件单测，非 ZCode 读取验证）。

**B. 有真实 ZCode 实测记录支撑的部分（及各自范围）**

1. `docs/TK_MONEY_ZCODE_CHANNEL_EVIDENCE.md`（2026-12-19，ZCode 桌面 4.2.1 / `zcode.cjs` 0.18.4）：
   - **真实证据覆盖**：反查 `zcode.cjs` 得到 Provider Config 两个 env 必须成对、默认模型解析链、`~/.zcode` 不被写入；真实运行了 4 次 `zcode -p`（含 clean env 与注入 env 对照）和一次 `zcode login bigmodel --no-browser --json`。
   - **结果全部是准入前失败**（`Select a model before sending a message`、clean env 下 `无法定位 CLI ZCode Built-in Provider Config`、系统凭据存储不可用），**没有一次拿到真实模型回答**，且该文档走的是 `-p` headless，不是 `app-server`。文档 §9 已明确承认这一点。
   - 已实测有效的部分是：两个 Provider Config env 成对注入后 CLI 确实会读取指定文件（实测 #3 不再报缺路径而是报模型准入），以及不注入时的具体报错文本（实测 #2）。
2. `ZCodeAppServerSession` 注释与代码中的实测陈述：
   - `session/create` 内部用字符串模型导致丢 `options.reasoningLevel`（`:374-375`）：本次在 0.18.4 源码中核实 `WGe(e)` 确实就是 `` `${e.providerId}/${e.modelId}` ``，`xil` 拿它调 `setModel`——**源码级证实注释正确**，补发 `session/setModel` 确有必要。
   - `session/stop` 同步 abort `activeAbortController`、`session/close` 后 resume 报 `project.session-lineage-invalid`（`:224-227`）：源码中 `k5i` 确有 `activeAbortController.abort`、`bGe` 确实释放并清理会话运行时与 eventStore；且 `SGe` 对 `time.deleted` 会话抛 `-32004`，血缘不符抛 `project.session-lineage-invalid`——机制吻合。
3. `scripts/p4-zcode-live.manual.test.ts`（手动脚本，不被默认 `pnpm test` 收集）：
   - 该脚本意图用真实 CLI 测 `deepseek/deepseek-flash` 模型的完整往返（create → prompt → 跨进程 resume → abort stop → 缺失 id 回退 create → closeSession）和 `verifyAdapter` 零 prompt 握手。
   - **本次在 worktree 文档、`artifacts/`、git 提交说明中均未检索到 `[P4-ZCODE-LIVE]` 的落盘输出记录**（grep 无命中，脚本 `afterAll` 也会删除临时目录）。因此它目前只能算“留有真机测试脚本与驱动注释陈述”，**不能在本报告里当作已核验的原始实测证据引用**；04.1 应按 SPEC §6 重跑并保存脱敏原始报文。

### 3.2 必须用隔离账号补录的 04.1 实测清单（建议落盘脱敏 JSONL 报文）

补录时建议同时记录 CLI 版本、OS、账号类型（仅记录非敏感账号 profile 标识与 providerId，不记录 token/email 全值）、每条 RPC 耗时与到达顺序：

1. **初始化**：`session/create` 前/后 `session/requestRuntimePreferences` 实际到达次数与 `scope`；分别测试“正常回 prefs”与“回 `-32601` 错误”两种策略下服务端是否正常推进（核对回退默认 `nativeSearchEnhancementsEnabled:true` 是否触发额外本地搜索工具行为）；原生 `runtime/capabilities` 返回内容。
2. **线程创建**：真实 `Wje` 快照完整字段清单；`settings.model.available` 每项 `ref`/`label`/`reasoning.levels` 的实际值；`session/create` 只传 `model` 不传 `thoughtLevel` 时 `settings.thoughtLevel.current` 与模型实际档位，与补发 `session/setModel`（完整对象）+ `session/setThoughtLevel` 后的对照；验证 `persistAsWorkspaceLastUsed:false` 是否被接受且不写工作区默认。
3. **恢复**：同一 nativeSessionId 跨进程 `session/resume` 是否成功、返回 `session.sessionId` 是否一致；**记忆连续性验证**（第一轮植入特定代号，跨进程 resume 后追问代号，不能只比 id 字符串）；用错误 workspace 路径 resume 的错误码与 message（区分 `-32004` 与 `project.session-lineage-invalid`）；`session/close` 后再 resume 的真实错误码/文本。
4. **模型与 provider**（账号隔离实测的重中之重）：
   - 账号型 provider（如 `account:bigmodel-individual-coding-plan`）与非账号 provider 在发 prompt 前分别触发哪些反向请求：重点确认 `interaction/requestProviderRuntimeHeaders` 是否每次模型请求都发、params `reason`/`accountAccess` 长什么样、桌面版正常回包里 `requestAuth` 的语义（只记录键名与来源类别，不记密钥值）。
   - `interaction/requestCredentialCipher` 首次触发时机（open 时？首次模型请求读 token 时？）、`operation` 与 `value` 的前缀类别（只记录如 `enc:v1:`/`enc:v2:os:`/`enc:v2:env:` 的前缀标签，不记录 value 本体）、按 §2.2 双层 result 回包后是否能成功解密并继续。
5. **输出**：调 `session/subscribe`（分别试 `deliveryKind:'desktop-continuous'` 与 `'web-remote-replayable'`）后 `session/event` 的真实序列：是否有 `turnId` 缺失的 `text_delta`、批次合并间隔、`seq` 与 `eventId` 单调性；不订阅时确认确实只有 `computer-use/operation-event` 和 `v4/telemetry/event`；终态三通道（`session/event` `type:'turn.completed'`、`computer-use/operation-event` `kind:'turn-completed'`、`v4/telemetry/event` `kind:'turn.terminal'`）的到达先后顺序，选定唯一权威终态信号避免提前结算。
6. **错误**：模型不存在（`bad-model`）、凭据/账号不可用、额度耗尽、并发 send 触发 `-32010`、长回合超时；核对 `turn-failed`（`computer-use/operation-event`）与 `turn.terminal status:'failed'` 是否总成对到达、错误文案以哪个为准，避免 `state.updated reason:'prompt_failed'` 抢跑丢详情。
7. **取消**：活动回合（长输出 + 带工具调用回合各一次）发 `session/stop`：记录 RPC ack 延迟、随后是否收到 `turn.terminal status:'interrupted'` 及 `errorCode:'USER_INTERRUPT'`、`session/event` 的对应终止事件；检查工具子进程/后代是否仍在运行（`cancel.descendants` 证据）。
8. **关闭**：`session/create` 不传 `persistence`（或传 `immediate`/`deferred`）时，原生 `session/close` 不传 `expectedPersistence` 与传对应值时的 `{closed}` 差异；ephemeral close 后进程是否自行退出还是需宿主 kill；persistent 不发 native close 仅杀子进程后，下一进程 resume 的可靠性；用忽略 SIGTERM 的后代进程验证 `process/stop` 的 `tree_cleared` 口径（AC13）。

---

## 4. CLI 版本差异与能力限制判定（unsupported vs unverified）

### 4.1 版本差异事实（目前只有单一实测版本线）

- 本机只有 **0.18.4** 一条线（桌面 4.2.1 内置 `zcode.cjs`），且 `zcode` shim 绑定桌面 App 路径；仓库证据（`TK_MONEY_ZCODE_CHANNEL_EVIDENCE.md`）与 P4 脚本均针对 0.18.4。
- ZCode 私有协议没有 ACP 那样的 `initialize` 版本协商，因此**版本兼容只能靠在 `session/create` 返回快照里校验 `protocol.name === 'ZCode Protocol'` 且 `protocol.version === 1`**（`Wje` 中 `d.literal(spt)` / `d.literal(apt)`，若不符 ZCode 自己 parse 也会失败），并结合 CLI 版本/二进制指纹做 capability 记录。若未来 CLI 升级改了 `Sgn`/`Ept`（例如新增必填字段或改 `turn.terminal` 状态枚举），sidecar 应靠 schema/快照校验失败显式报 `schema_incompatible`，不能静默降级。
- 升级 `coreVersion`/`adapterVersion` 后按 `compatibility.md` 纳入宿主 `configDigest` 重新验证，不能继承旧版本验证缓存。

### 4.2 能力声明逐项建议（区分 AIE 布尔能力位与宿主 passport）

TK-Money 现有 passport 在 `zcode-app-server-session.ts:80-116`（`ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION = 'zcode-app-server-session/v3'`）。AIE 侧 capabilities descriptor 形状可参考 `genericAcpCapabilitiesDescriptor`（`acp-session-adapter.ts:54-73`）和 codex 描述符（`registry.ts:15-26`）。

| 能力 | TK-Money 现状 | 代码/协议事实依据 | AIE 适配器建议声明（首版 04.2/04.4 初态） | passport / 宿主侧建议 |
|---|---|---|---|---|
| 流式输出 `liveDelta` / `events.stream` | `streams:true`（passport 为 `unverified`），但真实代码路径实际无流式（见 §2.1） | 原生支持 `session/subscribe` + `session/event` `model.streaming`；若适配器实现订阅和解析则为真 | **实现 `session/subscribe` 解析后可声明 `liveDelta: true`**，04.4 真机实测流式到达时间验证；未实现前必须 false | `events.stream` 保持 `unverified` 直至真机探针通过，不因 AIE 接通自动升 verified |
| 结构化输出 `structuredOutput` | `structured_output: unsupported` | `Vgn`（`session/send`）无 `outputSchema`/`responseFormat` 字段且 `.strict()`；`cli-detector.ts:1026` 也是 `supportsStructuredSchema:false` | `structuredOutput: false`, `outputSchemaSupported: false` | 保持 `unsupported`；05.2 走提示词契约 + 宿主校验（SPEC 05.2 明确允许） |
| 会话恢复 `resumeProofSupported` | `session.resume: unverified` | 原生 `session/resume` RPC 存在并返回快照，但**未校验账号一致、未在本轮核实跨进程记忆连续**。且 AIE `resumeProofSchema.method` 枚举只有 `thread_resume_rpc / session_load_rpc / journal_cursor / none`（`schema.ts:65`） | 04.2 先实现 `recover`；`resumeProofSupported` 在 04.1 隔离实测跨进程记忆连续前可先声明 `false`，实测通过后声明 `true`（或在实现完整且自测通过后直接声明 `true` 但把 verified 晋升留给宿主 04.4）。method 建议复用 `'session_load_rpc'`（`detailRef` 写明 `session/resume RPC`）以避免改枚举破坏旧端；若新增枚举值须宿主先容错（`compatibility.md` 规则 4）。**严禁只凭 id 字符串相同报 resumed**（`schema.test.ts` 明确拒绝 `same_thread_id_string`） | `session.resume` 保持 `unverified`，由宿主验证记录晋升；recover 逻辑遵守 `allowRecreate` |
| 根回合取消 `cancel.turn` | `turnCancel: true`（机械），passport `cancel.turn: unverified`（scope `root_turn`） | `session/stop` RPC 存在且有 ack | `session/cancel` 实现真实 `session/stop` + 有界等待；StopReceipt 按确认程度给 `turn_ended` / `requested` / `unknown`，**永不报 `tree_cleared`** | 保持 `unverified`（`scope:'root_turn'`），与现行注释口径一致（`:75-79`） |
| 后代取消 `cancelDescendants` / `cancel.descendants` | `unsupported` | `session/stop` 只 abort 根 controller，无原生后代取消证明 | `cancelDescendants: false` | 保持 `unsupported`；进程组回收只对应 `close`/`process/stop` 的 `tree_cleared` |
| 用量 `usage.turn` / `usage.tree` / `usage.cost` | 三项全 `unsupported` | 原生其实有 `v4/telemetry/event kind:'usage.delta'`（单次模型请求 token 数）和 RPC `session/usage {sessionId}`（会话累计 token，无金额字段，`jgn`/`cjs`）。但单回合 token 精确归属未验证，金额无数据 | AIE descriptor 保持 `usageTree: false`（可在事件里透传已观测的 `usage.delta` 事实为可选 telemetry 事件，但不声明计费/用量能力位） | **保持 `unsupported`**（依据 SPEC 04.4“无证据时声明不支持或未知”与 §4.4“token 数不能直接当扣费、未知金额存空”）。若未来升级，最多把 `usage.turn` 单独提为 `unverified` 并实测对账，不从本次直接声明支持 |
| MCP `mcp.stdio` / `mcp.http` | 均 `unsupported`，`mcpChannel` 语义为 `none`（`service.ts:3392-3393`） | **原生协议其实支持 `mcpServers`**：`session/create`（`Ept`）与 `session/resume`（`Mgn`）都接受 `Qve[]`（stdio `{name,command,args,env:[{name,value}],...}` 或 http/sse `{name,type:'http'|'sse',url,headers:[...]}`），且有 `mcp/list` RPC。但“把 MCP 服务器传给 ZCode”不等于“完成宿主 MCP 握手与工具就绪核验” | **首版 `mcpChannel: 'none'`、`capabilities.mcpChannel: 'none'`**。若 `session/open` 收到非空 `hostMcpServers`：要么明确报 `capability_unsupported`（推荐，避免宿主以为挂了 MCP 实际没挂），要么拒绝派发需工具任务。注意 AIE `hostMcpServerInputSchema` 强制要求 `url`（`schema.ts:139-143`），纯 stdio 声明在当前 schema 里就过不去 | 首版维持 `mcp.stdio`/`mcp.http: unsupported`（与现状完全一致，满足 SPEC 出口“不丢失原本可用的能力”）。若后续要启用，把 `mcpChannel` 设为 `'session'` 并单独验收握手/工具清单（AC12），再升 `unverified` |
| 原生工具/沙箱 `sandboxModes` / `tools.workspace` | `tools.workspace: unverified`；`sandbox` 参数在 TK-Money 侧未下发 | ZCode `mode` 是 `plan/build/edit/yolo/guarded/auto` 权限模式（默认配置 `permission.mode:"build"`），不是 Codex 的 OS 沙箱；`session/create` 支持 `toolAllowlist`/`toolDenylist` | AIE `sandboxModes: []`（对齐 ACP 的保守口径）；适配器内部可将宿主只读意图映射为 `mode:'plan'` 或加 `toolDenylist`，但在 04.1/04.4 用文件系统证据证明只读有效前不声明支持 `read-only`/`workspace-write` 沙箱 | `tools.workspace` 保持 `unverified` |
| 原生审批拦截 `nativeApprovalInterceptable` | `onPermission` 形同虚设，实际靠默认配置 | 原生有 `interaction/requestPermission` 反向请求可拦截 | **首版若未完整接通 `host/approval` + H2 绑定则声明 `false`**，并对所有权限请求回 `deny` fail-closed（最安全）；只有完整接通权限桥并通过 AC11 测试后才声明 `true`。注意 `nativeApprovalInterceptable:false` 不等于工具自动放行，需配合 `mode`/`toolAllowlist` 防执行越权 | 与 AIE 声明保持一致 |
| 附件图片 `attachments.image` | `unsupported` | `Vgn` 有 `attachments`（`aI` 通用 record）但具体图片附件 schema 本轮未展开核实 | 不支持图片输入（`content` 仅字符串） | 保持 `unsupported` |
| 模型列表 `models` | 不探测（`model-list.ts:330`） | 快照里有 `settings.model.available`（`s4r` 含 `ref` 和 `reasoning.levels`），但 AIE `server.ts:217-218` 固定对 `runtime/models` 抛 `capability_unsupported` | 首版 `models: false`，不在 04.2 顺带改 `runtime/models` 公共分支（SPEC 05.4 专门处理） | 05.4 再评估 |
| steer / 并发 send | 不支持并发 prompt（busy 抛错） | `session/send` 遇活动回合直接 `-32010` 拒绝 | `steer: false`（SPEC §3.1 未声明 steer 时只允许排队至下一安全回合，可在适配器或宿主层排队，不可并发直发） | 保持 `steer:false` |

---

## 5. AIE-04.2 适配器落地方案建议

### 5.1 新增独立 `family`：`'zcode_app_server'`

**必须新增 family，不能复用 `'acp'` 或 `'codex_app_server'`。** AIE 当前 `RuntimeFamily` 联合类型确实只有这两种（`ts/src/runtime-plugin.ts:3`：`export type RuntimeFamily = 'codex_app_server' | 'acp'`）。

- 不能复用 `acp` 的原因见 §1.2 与 §2：ACP 适配器内部硬编码 `initialize {protocolVersion}` → `session/new` → `session/prompt`（RPC 完成才结算）→ `session/cancel` notification（`acp-session-adapter.ts:839-895, 537-605`），与 ZCode 的信封帧格式、方法名、结算模型、权限回包、反向请求全部不同。
- 不能复用 `codex_app_server` 的原因：`session-manager.ts` 的 Codex 分支依赖 `StructuredAgentRegistry`/`StructuredAgentSessionAdapterRouter` 和 `CodexSessionAdapter`（`session-manager.ts:82-97`），且 Codex 走 `thread/start`/`turn/start` 协议。

### 5.2 RuntimePlugin 注册字段设计

在 `ts/src/adapters/registry.ts` 的 `BUILTIN_RUNTIME_PLUGINS`（`:34-100`）中新增一项：

```ts
{
  runtimeId: 'cli_zcode',
  family: 'zcode_app_server',           // 需同步扩展 runtime-plugin.ts:3 的 RuntimeFamily
  binaryName: 'zcode',
  defaultArgs: ['app-server'],
  mcpChannel: 'none',                   // 首版与现状一致；'none' 在 RuntimeMcpChannel 中已存在（runtime-plugin.ts:4）
  modelStrategy: 'generic-string',      // 见下方说明；或新增 'zcode-provider-model' 枚举值
  defaultFallbackModel: null,           // 不要配默认 fallback 模型，缺失时如实报模型不可用
  allowDshCredentials: false,           // ZCode 拒绝 dshCredentials
  envKeyPrefix: 'AGENT_INTERACTION_ZCODE',
  capabilities: (coreVersion, adapterVersion) => zcodeAppServerCapabilitiesDescriptor(coreVersion, adapterVersion)
}
```

字段逐项说明与注意点：

- **`binaryName` 与 `defaultArgs`**：
  - `defaultArgs: ['app-server']` 只在以下两种情况下自动生效：未配 `_ARGS_JSON` 时（`registry.ts:195-197`），或 `legacyEntryEnv` 分支。若用户在统一启动配置 `AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON` 里写 `args: ["/path/to/zcode.cjs"]`（用 Node 24 当 executable），**适配器/启动校验必须自动确保 argv 以 `'app-server'` 结尾**，否则 ZCode 会进入默认交互 CLI 而不是 app-server，stdout 帧格式对不上导致超时。建议在 ZCode adapter spawn 前断言规范化后的 argv 包含 `'app-server'`（若用 `AcpLaunchSpec` 通用配置，在 ZCode launch 组装处统一补齐）。
  - `registry.ts` 的 `resolveLaunchSpecForPluginFromEnv` 单引擎别名会读 `${envKeyPrefix}_EXECUTABLE` / `_ARGS_JSON` / `_ENV_JSON`（`:184-211`），所以 `AGENT_INTERACTION_ZCODE_EXECUTABLE` + 默认 `['app-server']` 天然可用。`legacyEntryEnv` 不要配（ZCode 没有 Node entry 分离的 legacy 语义）；`legacyHomeEnvKey` / `legacyAgentsHomeEnvKey` **不要配**（避免把 `${envKeyPrefix}_HOME` 误映射到 `ZCODE_STORAGE_DIR` 造成只隔离一半目录）。
- **`modelStrategy`**：现有联合类型为 `'codex' | 'dsh-tuple' | 'generic-string'`（`runtime-plugin.ts:5`）。实测检索发现 AIE 核心代码目前**并未消费 `plugin.modelStrategy`**（它只在 plugin 声明里，ACP 适配器按 runtimeId 自行处理模型），因此填 `'generic-string'` 不会触发错误解析。但为免误导后续维护者，推荐把 `RuntimeModelStrategy` 扩展 `'zcode-provider-model'`，并在 ZCode 适配器内部解析模型字符串：
  - `session/open.model`（AIE schema 为 `string | null`）支持 `"providerId/modelId"`（按**最后一个 `/`** 切分，与 TK-Money `resolveZcodeModelSelection` 的 `lastIndexOf('/')` 一致）或裸 `modelId`（配 launch env 里声明的默认 providerId）；`effort` 映射为 `options.reasoningLevel` 并同时调 `session/setThoughtLevel`。
  - 默认模型三元组（providerId/modelId/reasoningLevel）和默认 provider 配置来源只从受信 sidecar 启动 env 读取，不内置硬编码 `GLM-5.4` 账号套餐默认值（避免换账号后默认模型必然不存在）。
- **`capabilities` descriptor 返回形状**：外层 `{runtimeId:'cli_zcode', supported:true, adapterVersion, engineVersion:null, coreVersion, capabilities:{...}}` 对齐现有插件（`registry.ts:15-26`、`acp-session-adapter.ts:54-73`）。已核对 `protocol/v1.schema.json` 的 `$defs.RuntimeDescriptor` / `$defs.RuntimeCapabilities`：`RuntimeCapabilities.required` 只有 `nativeApprovalInterceptable, sandboxModes, resumeProofSupported, steer, liveDelta, models` 6 项，且未设 `additionalProperties:false`，所以附带 `mcpChannel`、`cancelDescendants`、`structuredOutput`、`outputSchemaSupported`、`stopStates` 等键不会违反 JSON Schema。
- **H1 启动配置约束（重点）**：
  - `server.ts:112-128` 已经把 `options.runtimeLaunchSpecs`、`AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON` 和各插件单引擎 env 合并为 launch map 传给 `SidecarSessionManager`（内部字段名目前叫 `acpLaunchSpecs`）。因此 ZCode 只要注册进 `BUILTIN_RUNTIME_PLUGINS`，`resolveAllPluginLaunchSpecs`（`registry.ts:214-231`）就会自动为它解析启动配置，**不需要在 `server.ts` 新增 `zcodeLaunchSpec` 专用参数**。
  - 会话参数里传来的任何 `executable` / `args` / `launchSpec` / 完整 `env` 一律忽略/拒绝（`sessionOpenParamsSchema` 是 `z.object` 非 strict，未知键会被 zod strip 掉；`dshCredentials` 若出现在 `cli_zcode` 请求里必须显式抛 `invalid_params`，参照 `session-manager.ts:381-383`）。
  - 若需要给 ZCode 会话传“按账号选择的配置档案”，只传**不透明的非敏感 profile 引用 ID**（例如新增可选 `providerProfileRef` 或复用受信 sidecar 预注册的账号别名），由 sidecar 查自己启动 env 里的受信 profile 表换取 env/文件路径，**绝不让会话参数直接指定任意文件路径或任意 env map**。

### 5.3 各文件具体改动点（精确到分支与函数）

以下文件均位于 AIE 仓库：

1. **`ts/src/runtime-plugin.ts`**
   - `:3` `RuntimeFamily` 改为 `'codex_app_server' | 'acp' | 'zcode_app_server'`。
   - 可选：`:5` `RuntimeModelStrategy` 加 `'zcode-provider-model'`。

2. **`ts/src/adapters/registry.ts`**
   - `:34-100` `BUILTIN_RUNTIME_PLUGINS` 加入 `cli_zcode` 插件描述（代码里按 `registry.ts` 已有写法 import 新的 `zcodeAppServerCapabilitiesDescriptor` 与 `ZCODE_RUNTIME_ID` 常量；注意守卫测试只禁 `session-manager.ts` 和 `server.ts` 出现 `cli_` 字面量，`registry.ts` 允许）。

3. **`ts/src/client-protocol/jsonl-channel.ts`（复用现有传输的关键前置补丁）**
   - 为 `JsonlRpcChannelOptions` 增加可选 `frameFormat?: 'jsonrpc2' | 'zcode'`（默认 `'jsonrpc2'`，保证现有宿主通道、Codex、ACP 行为逐字节不变）。
   - 所有出站组帧处按 `frameFormat` 决定是否带 `jsonrpc:'2.0'`：`:91`（parse error 响应）、`:110`（无 handler 的 `-32601`）、`:116`（成功响应）、`:122`（错误响应）、`:162`（`request`）、`:168`（`notify`）、`:174`（`sendResult`）、`:178`（`sendError`）。
   - 入站 `handleLine` 已兼容 `string | number` id 和无 `jsonrpc` 的报文（`:99-140`），无需大改；建议仅在响应 `id` 找不到 pending entry 且携带 `error` 时打一条脱敏 debug log（ZCode `-32600 invalid-message` 诊断全靠这个，否则静默挂超时极难排查）。
   - `onRequest` handler 若返回 `undefined`，`:116` 会把 `result` 写成 `null`；ZCode 反向请求返回 `{}` 或具体对象即可，`session/stop` 的 result 在 ZCode 侧是 `{}`，适配器主动请求 `session/stop` 收到 `{}` 可正常 resolve。

4. **新建目录 `ts/src/adapters/zcode/`**
   - `zcode-session-adapter.ts`：核心类 `ZcodeSessionAdapter`，导出 `ZCODE_RUNTIME_ID = 'cli_zcode'`、`ZCODE_SIDECAR_ADAPTER_VERSION` 和 `ZcodePreDispatchCancelError`（或直接复用 ACP 的 `PreDispatchCancelError`）。建议方法集对齐 `AcpSessionAdapter` 被 manager 调用的签名，方便 manager 对称接入：
     - `openSession(input)`：校验 launchSpec → 生成该会话独占的 Personal Config 文件（见 §5.5）→ spawn（`detached: process.platform !== 'win32'`, `shell:false`, `windowsHide:true`）→ 用 `frameFormat:'zcode'`、`idPrefix:'z'` 的 `JsonlRpcChannel` → `onRequest` 路由到 §2.2 的 6 类反向请求处理器（未知方法抛 `rpcCode:-32601`）→ `session/create`（`workspace:{workspacePath:cwd, workspaceKey:cwd}`, `model`, `persistence`, `mcpServers` 仅在启用时传）→ 校验 `protocol` 与 `session.sessionId` 和 `settings.model.available`（空数组抛 `DomainRpcError('model_unavailable', ..., {failureKind:'model_unavailable'})` 或按无凭据特征映射 `auth_required`）→ 补 `session/setModel` + `session/setThoughtLevel`（都带 `persistAsWorkspaceLastUsed:false`）→ 调 `session/subscribe`（`deliveryKind:'desktop-continuous'`）开启流式 → 建 `SessionRecord`（含 `generation`, `attemptId`, `seq`, `idempotency` map, `activeTurn`, `lastConfirmedTurnId/Status`, `openToolCalls`）。
     - 事件归属与 `attemptId`/`turnId`：事件 envelope 必须满足 `agentInteractionEventSchema`（`schema.ts:75-93`）。`nativeSessionId` 用 `session.sessionId`（即 `sess_...`），`sessionId` 用宿主协议 sessionId（不要把两者混了）。`turnId` 从通知 `params.turnId` 或 `params.payload` 归属到当前 `activeTurn`；`seq` 在 `sessionId + generation` 内严格单调递增。`durable` 只对控制/审批/错误/终态事件设 true，正文/思考 delta 设 false（`session-manager.ts:154-156` 已按 `event.durable` 分流走 request+ack 或 notification）。
     - 终态判定：以 `v4/telemetry/event` `kind==='turn.terminal'`（`status:'success'` → completed，`'interrupted'` → cancelled/interrupted，`'failed'` → failed + `errorMessage`/`errorRetryable`）为主终态信号，结合 `session/event` 的 `type:'turn.failed'` / `turn.completed` 校验；`computer-use/operation-event` 只作辅助生命周期事件或备选兜底（避免和 failed 详情抢跑）；对 `turnId` 与 `finishedTurns`（有界集合）去重，忽略 `stopRequested` 后的迟到非终态数据污染下一回合（SPEC §4.3）。
     - `sendPrompt(input)`：先做 signal abort 检查（abort 则抛 pre-dispatch cancel）→ 检查 `activeTurn`（忙时若宿主已排队则可本地排队或直接报 busy，按契约二选一并写进 compatibility.md，禁止同时往原生发两个 prompt）→ 发 `session/send {sessionId, content:text, modelSelection?:...}` → 收到 `{accepted:true}` 立即返回 `{sessionId, generation, attemptId, accepted:true, nativeTurnId:null}`，后台由 turn promise 跟踪终态并推送事件。若 `session/send` 本身报错（如 `-32010`/`-32031`）且发生在受理前，走 `toDomainError` 映射并确保未派发不谎报 accepted。
     - `cancelSession(sessionId, waitMs, generation)`：generation 校验 → 有 active turn 则发 `session/stop {sessionId}`（短超时如 3s）并有界等待活动 turn 终态 → 返回符合 `stopReceiptSchema` 的 `StopReceipt`：确认终态 `state:'turn_ended'`；`session/stop` 已 ack 但回合终态未确认 `state:'requested'`；RPC 失败/超时且回合状态不明 `state:'unknown'`；无活动回合 `state:'turn_ended'`。`lastConfirmedTurnId`/`lastConfirmedTurnStatus` 如实填（没有则 null）。
     - `closeSession(sessionId)`：参照 `acp-session-adapter.ts:604-657` 的进程治理写法：标记 closed、若有活动回合尝试 `session/stop`（短超时）→ 对 ephemeral 会话可尝试 `session/close {sessionId}`（短超时 1-2s，忽略失败但记录非敏感日志）→ 关闭 channel → 用 `@agent-interaction/orca-vendored` 的 `forceTerminateProcessTree(child)` 与 `childProcessHasExited`（导入方式见 `acp-session-adapter.ts:14`）确认进程组与根进程退出 → `groupQuiet && exited ? 'tree_cleared' : exited ? 'process_exited' : 'unknown'`。**不要因为 `session/close` 返回 `{closed:true}` 就报 `tree_cleared`**，进程树退出才是依据；persistent 会话不要为清理而发原生 `session/close`。
     - `recover(input)`：校验 resume id（`nativeSessionId ?? resumeToken`）与账号 profile 指纹匹配（见 §5.5）→ 拉起新子进程（建议 recover 总是新拉一个干净子进程，避免原进程内 `session/resume` 命中 `SGe` 首行内存缓存直接返回旧 record）→ `session/resume {sessionId, workspace:{workspacePath:cwd, workspaceKey:cwd}}` → 核对返回 `session.sessionId === 请求的 resumeId` → 按需 `session/setModel` → 重新 `session/subscribe` → 返回 `sessionRecoverResultSchema` 合法对象（`outcome:'resumed'`, `resumeProof:{verifiedAt, method:'session_load_rpc', detailRef:'session/resume RPC verified native session id and snapshot'}`）。失败时：`allowRecreate` 不为 true → `outcome:'unrecoverable'`, `resumeProof.method:'none'`；`allowRecreate` 为 true → 走 `session/create` 后返回 `outcome:'recreated'`, `resumeProof.method:'none'`。所有失败路径必须回收刚拉起的子进程。
     - `getSessionOpenInfo`, `getSessionGeneration`, `getRecoverySnapshot`（供 manager 取 `lastConfirmedTurnId/Status` 和 `openToolCalls`），`closeAllSessions()`。
   - `zcode-errors.ts`：错误分类函数（可参考 `codex/errors.ts` 的 `classifyCodexError` 和 `acp-session-adapter.ts` 的 `toDomainError` 模式），处理 ZCode 特有错误串与码：`-32004`/`project.session-lineage-invalid`/`Session not found`（recover 内部识别为可判定的恢复失败，不当成传输崩溃）、`-32010`（并发 busy）、`Select a model before sending a message`（`model_unavailable` 或配置错误）、`auth`/`401`/`login`（`auth_required`）、`quota`/`insufficient`（`quota_exhausted`）、`-32022`（区分是回合超时还是反向请求超时）、超时（`timeout`）。所有对外错误消息和 `detailRef` 用 `redactCodexText` 或同级脱敏函数截断并去密钥。
   - `zcode-provider-config.ts`：负责 builtin 配置路径解析、per-session Personal Config 文件原子写出（0600）和账号上下文 env 组装（纯 Node 实现，**禁止 import TK-Money 代码**，AIE `AGENTS.md` 硬约束）。

5. **`ts/src/sidecar/session-manager.ts`（核心分发改造点，逐行核对）**
   - 顶部 import 与类字段（`:74-128` 附近）：加 `zcodeAdapter`、`zcodeAdapterVersion`，构造时实例化并注入 `sendHostEvent`、`onApprovalRequest`（新的 ZCode 权限桥处理函数）、`log` 等。launch specs 直接复用构造里已合并的 `this.acpLaunchSpecs`（`:133`，该 map 名字虽叫 acp 但 `server.ts:116` 传进来的 `acpLaunchSpecs` 实际是 `resolveAllPluginLaunchSpecs` 的全量结果）。
   - **`getSessionGenerationFor` / `isAcpSession`（`:268-277`）**：这是最容易漏掉的坑。目前非 ACP 会话一律去 `this.adapter`（Codex）查 generation。必须新增 `isZcodeSession(sessionId)`（先查 `this.sessionRuntime.get(sessionId)` 对应 plugin 的 `family === 'zcode_app_server'`，再 fallback `this.zcodeAdapter.getSessionOpenInfo(sessionId)`），并让 `getSessionGenerationFor` 按三路分发。
   - `open`（`:304-307`）：`if (plugin.family === 'zcode_app_server') return this.openZcode(params, plugin)`。新增私有 `openZcode`（模仿 `openAcp` `:380-425`）：拒绝 `params.dshCredentials`、校验 `cwd` 是已存在目录、`requireLaunch`（无配置抛 `engine_not_installed`）、已存在 sessionId 的幂等逻辑（同 generation 返回已有结果、不同 generation 抛 `stale_generation`）、调 `zcodeAdapter.openSession`（传入 `resumeSessionId: params.resumeToken ?? null` —— 若 open 内做 resume，失败时**不得静默新建**，应抛出让宿主走 `session/recover` 决定 `allowRecreate`）、成功后 `this.sessionRuntime.set(params.sessionId, runtimeId)` 并 `this.journal?.bindSession(...)`（对齐 `:418-420`）。返回 `sessionOpenResultSchema` 兼容结构（`hostMcp: {status:'not_configured', toolCount:null}`，`modelUsed` 带实际模型）。
   - `send`（`:451-477`）：在 `useAcp` 之外加 `isZcodeSession` 分支调 `zcodeAdapter.sendPrompt`；若 `params.outputSchema` 非空且 ZCode `structuredOutput:false`，抛 `capability_unsupported`（不要像旧 ACP 那样静默忽略）；`effort` 按契约传给 ZCode adapter；`PreDispatchCancelError` 捕获分支（`:478`）把 ZCode 的 pre-dispatch abort 也归入 `accepted:false, cancelledBeforeDispatch:true` 返回。
   - `cancel`（`:506-512`）：加 ZCode 分支调 `zcodeAdapter.cancelSession(params.sessionId, waitMs, params.generation)` 并用 `stopReceiptSchema.parse`（`:494-502` 公共的 `activeAttemptControllers` abort 与 `cancelledAttempts` 记录保留在前面即可覆盖 ZCode 派发前取消）。
   - `close`（`:516-538`）与 `processStop`（`:663-674`）：加 ZCode 分支调 `zcodeAdapter.closeSession(...)`（不存在时抛 `session_not_found`），清理 `this.sessionRuntime.delete(sessionId)`，返回 `stopReceiptSchema.parse(...)`。
   - `recover`（`:553-556`）：`recoverPlugin.family === 'zcode_app_server'` 时走 `recoverZcode`（校验 cwd、`dshCredentials` 拒绝、`requireLaunch`，调 `zcodeAdapter.recover`，成功结果 `sessionRecoverResultSchema.parse`，`this.sessionRuntime.set` 与 `journal.bindSession` 对齐 `:650-657`）。**注意 `recover` 的 `recoverRuntimeId`（`:549-552`）**：sidecar 重启后内存 `sessionRuntime` 为空，若宿主没传 `params.runtimeId` 会默认落到 `defaultCodexPlugin.runtimeId` 走 Codex！04.4 联调必须确保 TK-Money 在 `session/recover` 显式传 `runtimeId: 'cli_zcode'`（schema `sessionRecoverParamsSchema` 已有 `runtimeId` 可选字段，`schema.ts:234`），或在 ZCode `recover` 分支做防御。
   - `closeAll`（`:676-680`）：`Promise.all` 加上 `this.zcodeAdapter.closeAllSessions()`。
   - `getAdapterVersion()`（`:141`）：目前固定返回 Codex 版本常量；`toZcodeOpenResult` 里直接写 `this.zcodeAdapterVersion`（对齐 `toAcpOpenResult` 用 `this.dshAdapterVersion` 的做法 `:372`），不要调用 `getAdapterVersion()`。
   - ZCode 权限桥 `handleZcodeApprovalBridge`：把 `interaction/requestPermission` 映射成 AIE 标准 `approvalRequestSchema` 经 `host/approval` 发给宿主（保持 H2 校验：`decision.requestId === requestId && decision.generation === input.generation && decision.paramsDigest === paramsDigest` 且当前 session generation 未变，参考 `:257-263`）。`toolName` 直接用 `params.toolName`（脱敏截断），`resourceRef` 取安全的命令/资源摘要（**绝不包含 `input` 里的密钥字段**），`paramsDigest` 对完整 params 做 canonical JSON SHA256；只有 host 返回 `allow_once`/`allow_session` 才回 ZCode `{decision:'allow'}`，其余（含超时、异常、digest 不符、session 已关闭）一律回 `{decision:'deny', reason:...}`。对同一 `params.requestId` 的重发（不同 `server-N` id）做 in-flight promise 复用，避免同一动作在宿主弹出多个审批单；但每个到达的 JSON-RPC `id` 最终都要有响应（可缓存首个结果，后续同 `requestId` 的重复请求直接复用/回相同 decision 或 fail-closed deny，注意 `requestClient` 只消费它仍记录的 key，已 resolve 的旧 key 服务端会忽略）。未知反向请求直接抛 `{rpcCode:-32601}`。

6. **`ts/src/sidecar/server.ts`**
   - 方法 switch（`:205-241`）：`session/open`、`send`、`cancel`、`close`、`recover`、`process/stop` 已统一委托给 `sessionManager`，无需为新 family 加 case。
   - `runtime/models`（`:217-218`）：保持 `capability_unsupported`（与 `models:false` 一致）。
   - `SidecarServerOptions`（`:41-56`）：无需加专用 `zcodeLaunchSpec`（用已有的 `runtimeLaunchSpecs` 即可），保持核心不感知具体 runtimeId。
   - 版本号：`:20-21` `SIDECAR_CORE_VERSION` / `SIDECAR_ADAPTER_VERSION` 按发布版本统一 bump（当前 `41692557` 为 `'0.6.5'`）。注意 `ts/scripts/build.mjs:13,19` 用 `pkg.version` 生成 `agent-interaction-ts-${version}.cjs`，而 `ts/package.json` 的 `main`/`bin` 手写了文件名（`0.6.4` 时曾和 `version` 不一致，`0.6.5` 才改齐）——bump 时三处必须一起改齐，同时同步 `acp-session-adapter.ts` 与 `codex-session-adapter.ts` 中的默认版本常量。

7. **`ts/src/client-protocol/schema.ts` 与 `protocol/v1.schema.json` 与 `protocol/compatibility.md`**
   - `protocol/v1.schema.json` 是**手工维护的静态文件**：`ts/scripts/build.mjs:35` 只是把它复制到 `dist/protocol-v1.schema.json`，没有代码生成脚本；`ts/src/client-protocol/schema.test.ts:18,30` 用 AJV 编译它并与 zod schema 做双校验。凡改 `schema.ts` 必须同步手改 `v1.schema.json`。
   - 若按本方案**首版不加协议新字段、不扩 `resumeProof.method` 枚举**（`model`/`effort`/`runtimeId`/`resumeToken` 等现有字段已够用，ZCode 的 `providerId/modelId` 打包进 `model` 字符串，`effort` 走 `reasoningLevel`）：
     - `schema.ts` 可以不改字段；只需确保 `v1.schema.json` `$defs.RuntimeDescriptor` 能容纳新 descriptor（已验证可以），并在 `protocol/compatibility.md` 第 7 条后补一条 `0.7.0` 说明（新增 `cli_zcode` 与 `zcode_app_server` family、`model` 字符串的 `providerId/modelId` 编码约定、`resumeProof` 使用 `session_load_rpc` 或映射值及含义、`outputSchema` 对该 runtime 不支持等）。
   - 若决定给 `session/open`/`recover` 加可选不透明 `accountProfileRef`（或不透明 provider 配置引用）以支持 sidecar 重启后的账号匹配校验：
     - 同步改 `schema.ts:167` `sessionOpenParamsSchema`、`:230` `sessionRecoverParamsSchema`（加 `.optional()` 字符串）和 `v1.schema.json` `$defs.SessionOpenParams` / `$defs.SessionRecoverParams`（同样 `required` 不加新键），并在 `compatibility.md` 声明为向后兼容可选字段、更新 `schema.test.ts` 覆盖双校验器接受/拒绝样本。
     - 若坚持新增 `resumeProof.method` 枚举值（如 `'session_resume_rpc'`），按 `compatibility.md` 规则 4“新增枚举值需宿主先做容错映射”，须先确认 TK-Money 消费端容错，再同步 `schema.ts:65`、`v1.schema.json` `$defs.ResumeProof`、`schema.test.ts`（其中 `:88` 断言枚举值列表）及 TK-Money `src/shared/agent-interaction-contracts.ts`（SPEC 4.1 明确要求同步宿主契约文件）。**为减少跨仓阻塞，首版更推荐复用现有 `'session_load_rpc'` 枚举值并在 `detailRef` 写明 `session/resume RPC`。**

8. **测试与守卫文件**
   - `ts/src/sidecar/plugin-registry.test.ts:17-22`：零 `'cli_'` 字面量守卫保持通过（分支一律按 `plugin.family === 'zcode_app_server'` 或查表后的 family 字符串判断，不在 `session-manager.ts`/`server.ts` 写 `'cli_zcode'`）。
   - 同文件 `:30-36`：内置 runtime 列表断言建议补上 `cli_zcode`（现有断言只检查 5 个 id 和首项 `cli_codex`，不加不会挂，但应补覆盖）。
   - 同文件 `:45` 的测试标题是“adding a new plugin ... requires zero changes to ... dispatch”，但它只测了复用 `family:'acp'` 的情况。新增 family 后建议补一个用例证明 `family:'zcode_app_server'` 正确路由到 ZCode adapter（且不会误落入 Codex 默认分支），不要篡改原测试含义。
   - 排查其他写死内置 runtime 数量的测试（如 `server.test.ts`、`t1-protocol-integration-e2e.test.ts`、`turn-params-and-usage.test.ts`），实施时以全量 `pnpm test` 结果为准。

### 5.4 建议目录结构与最小验收测试集

**建议文件布局**

```text
ts/src/adapters/zcode/
  zcode-session-adapter.ts        # ZcodeSessionAdapter、ZCODE_RUNTIME_ID、descriptor 导出
  zcode-capabilities.ts           # 可并入上文件；单独放便于单测声明一致性
  zcode-provider-config.ts        # Provider Config 文件生成与账号 env 组装（0600/原子写）
  zcode-errors.ts                 # ZCode RPC/回合错误 -> DomainRpcError/EngineFailureKind
  zcode-session-adapter.test.ts   # 适配器单元测试（直连假 stdio 子进程，不经过 sidecar）
conformance/fixtures/
  fake-zcode-app-server.mjs       # 行为贴近真实 0.18.4 的私有协议夹具
ts/src/sidecar/
  zcode-sidecar-e2e.test.ts       # 真实 SidecarServer + 假 CLI 进程经 stdio 全链路测试
```

**假夹具 `fake-zcode-app-server.mjs` 设计要点（避免重犯 TK-Money 旧假夹具偏离真实协议的错误）**

- 入站帧严格按 `Sgn` 四选一 `.strict()` 校验：**收到带 `jsonrpc` 字段的帧必须回 `{id:'invalid-message', error:{code:-32600,...}}` 且不执行该方法**——这一条能直接抓住 `JsonlRpcChannel` 配置漏改。
- `session/create`/`session/resume` 返回符合 `Wje` 结构的完整快照（含 `protocol:{name:'ZCode Protocol',version:1}`、`session.sessionId`、`settings.model.available` 项用 `{ref:{providerId,modelId},label,reasoning}` 结构）。
- 只有收到 `session/subscribe` 后才推 `session/event`（`params.type:'model.streaming'`、`params.payload.delta`）；同时无条件推 `computer-use/operation-event` 和 `v4/telemetry/event`（`status` 用真实的 `'success'|'interrupted'|'failed'`）。
- `session/send` 立即回 `{accepted:true, sessionId, stateRevision}`；活动回合未结束时第二次 send 回 `-32010`。
- `session/stop` 回 `{}` 并可配置延迟推 `status:'interrupted'`；`session/close` 支持模拟 `{closed:false}`（`expectedPersistence` 不符）和 close 后 resume 报 `project.session-lineage-invalid`。
- 可按环境变量/指令触发全部 6 种反向请求，并用 Zod 或手写严格校验检查 sidecar 回包形状，超时记录 fail。

**最小验收测试集（在 AIE 仓库运行，04.2 出口）**

1. 传输与插件契约单测：
   - `JsonlRpcChannel` 新增 `frameFormat:'zcode'` 测试：发出的 request/notify/result/error 帧均无 `jsonrpc` 键；`sendError`/`sendResult` 的 id 与数字或字符串 id 精确匹配；默认模式（不传 `frameFormat`）输出帧仍带 `jsonrpc:'2.0'`（防回归 Codex/ACP）。
   - `plugin-registry.test.ts`：零 `cli_` 字面量守卫、`initialize`/`runtime/capabilities` 含 `cli_zcode`、未配置 launch 时 `cli_zcode` `session/open` 报 `engine_not_installed`、未知 runtime 仍 `capability_unsupported`。
2. 适配器单元测试（`zcode-session-adapter.test.ts`）：
   - `session/requestRuntimePreferences` 回包含合法 `nativeSearchEnhancementsEnabled` 且响应 <15s；`interaction/requestOfficialMcpAuthHeaders` 回 `{ok:false, reason:'official_auth_unavailable'}`；未知反向请求回 `-32601`。
   - 权限请求：模拟 1s/2s 重发不同 `server-N` id 同 `requestId` → 宿主只收到一次有效审批（或幂等处理），host allow → 回 `{decision:'allow'}`，digest 篡改/超时/generation 变更 → 回 `{decision:'deny'}`。`interaction/requestUserInput` 未桥接时回合法 `Vje`（`action:'cancel'`/`'decline'`）不悬挂。
   - `interaction/requestCredentialCipher`：验证回包是双层嵌套 `OZ` 结构且 `requestId` 原样回显（不支持解密时回 `ok:false` 而不是挂起，日志中无 `value` 原文）。
   - 流式与终态：`text_delta` 进 `host/event/append`（`durable:false`、文本 payload），`turn.terminal` 终态 `durable:true` 并等 `journalAck`；非当前 sessionId/generation 的事件被忽略；旧 turn 迟到终态不结束新 attempt。
3. sidecar E2E 测试（`zcode-sidecar-e2e.test.ts`，用 `launchSpecs`/`runtimeLaunchSpecs` 注入 `{executable:process.execPath, args:[fakeScript], envPolicy:'isolated', env:{...}}` 启动真实 sidecar server）：
   - open → send 受理回执 → 收流式与终态 → close（`StopReceipt.state` 为合法五级枚举）→ 再次 recover 成功 `resumed`（新 child 重新拉起）。
   - send 前取消返回 `accepted:false, cancelledBeforeDispatch:true`，假引擎确认零 `session/send`（AC07）。
   - 活动回合取消：`session/cancel` 后收到 `turn_ended` 或 `requested`/`unknown`（模拟 stop 不回 ack 时断言**绝不返回 `turn_ended` 或 `tree_cleared`**）。
   - recover 失败两分支：原生 resume 报错时 `allowRecreate:false` → `unrecoverable`；`allowRecreate:true` → `recreated` 且 `resumeProof.method === 'none'`；原生 `session/close` 后再 resume 走此路径。
   - H1 安全：会话 params 塞 `executable`、`args`、`env` 不改变子进程启动命令；传 `dshCredentials` 返回 `invalid_params`；错 generation 的 send/cancel/close 返回 `stale_generation`。
   - 双会话并发隔离：两个不同模型/账号 profile 的 ZCode 会话并发 open/send，断言子进程 env 中 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 路径不同、文件内容各自独立，事件不串 sessionId（对应 SPEC 04.3 与 AC04/AC18 前置）。
4. 04.4 真机门槛（隔离账号下执行，本调研未执行）：真实 sidecar 构建产物（CJS）连接真实 `zcode app-server`（0.18.4），跑通“两轮指代对话 + 流式到达 + 跨进程 recover 记忆连续 + 活动回合取消 + 进程树停止核查 + 双项目不同账号模型并发不串用”，并按 AC11/AC12/AC13/AC14 补对应场景记录。

---

### 5.5 AIE-04.3 凭据与模型隔离：具体风险点与实现注意

04.3 要求“凭据按账号与会话隔离，不能修改用户全局默认配置，并发两个项目不串用模型或登录态”。结合 `zcode-provider-runtime.ts` 现状和本次从 0.18.4 源码新挖出的事实，重点风险如下：

1. **`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 是磁盘文件路径，不是模型字符串值**
   - **成对注入硬约束**：`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 与 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 必须同时给路径，只给一个 ZCode 直接报错；两个都不给时 ZCode 自己找路径，而桌面版内置候选路径在独立 Electron/sidecar 启动时常常找不到（`TK_MONEY_ZCODE_CHANNEL_EVIDENCE.md` 实测 #2 已复现）。
   - **共享文件覆盖风险**：TK-Money 把 Personal Config 写到 `join(dirname(logPath), 'zcode-provider-config.json')`（`zcode-provider-runtime.ts` 的 `buildZcodeProviderSpawnEnv`）。如果 AIE 直接复用 sidecar launch `env` 里的一个固定 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 路径给所有会话共用，两个并发项目/不同模型会话会读写同一个 JSON 文件——后写覆盖先写的 `defaultModelSelection`，启动时序交错时后到会话或 registry-fallback 可能拿到另一会话的模型。
   - **正确做法**：sidecar 在受信 state 根目录（由 sidecar 启动 env 指定，如 `AGENT_INTERACTION_ZCODE_STATE_DIR`，**不要放进业务 `cwd`** 以免模型工具读到或被 git 追踪）下，按 `<accountProfileId>/<sessionId>/personal-provider-config.json` 为每个会话生成独占文件（目录 0700、文件 0600、临时文件 + 原子 rename，逻辑可参考 `writeZcodePersonalProviderConfigFile` 但需独立实现），子进程 env 里的 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 由 sidecar 填这个路径，覆盖 `launchSpec.env` 里的同名键。因为路径是 sidecar 内部基于受信配置生成的，不是会话参数指定的任意路径，不违反 H1。
   - **模型 RPC 侧防污染**：`session/setModel` 与 `session/setThoughtLevel` 的 `persistAsWorkspaceLastUsed` 在 Zod schema（`Ygn`/`Xgn`）里**默认是 `true`**——会写入 ZCode 的“工作区最近使用模型/档位”配置存储。若 `storage.dir` 指向共享目录，会污染用户桌面版或其他会话的工作区默认模型。AIE 适配器调用这两个方法时必须显式传 **`persistAsWorkspaceLastUsed: false`**。

2. **合并用户全局 Personal Config 会把密钥/规则带进会话目录（跨账号污染源）**
   - TK-Money `buildZcodePersonalProviderConfigContent` 把用户全局 personal config 的整个 `config` 段 `...userSection` 拷进新文件，只删了 `defaultModelSelection`。`TK_MONEY_ZCODE_CHANNEL_EVIDENCE.md` §8.2 自己记录了一个后果：**若用户 `providerConfigRules` 里配置了 API key，会被复制到宿主数据目录**。
   - 更隐蔽的是 `readUserZcodePersonalProviderConfig` 优先读 `env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`：在 sidecar 继承环境里若残留了另一个账号的 personal config 路径，就会跨账号混规则。
   - **AIE 侧建议**：默认**不读取、不合并** `~/.zcode/v2/provider_config.json` 的规则段，只生成最小合法结构（符合 `uqs` strict schema 的 `{schemaVersion:1, config:{providerConfigRules:{providerRules:[]}, modelConfigRules:{providerModelRules:[], manualProviderModelRules:[]}, defaultModelSelection:{...}}}`）。自定义 provider 的非敏感规则模板若确实需要，必须由宿主通过受信 sidecar 启动 env 显式提供模板内容（按账号 profile 绑定），而不是自动读用户全局文件。

3. **env 继承与 `envPolicy:'isolated'` 的双刃剑**
   - AIE `buildLaunchEnv`（`acp-session-adapter.ts:214-230`）在 `envPolicy === 'isolated'` 时只保留 allowlist 系统变量（`PATH, HOME, USER, LOGNAME, SHELL, TMPDIR, LANG, LC_ALL, ...` 及代理/CA 变量，见 `:187-197`）再叠加 `spec.env`（跳过 `electron_run_as_node`）。
   - 好处：sidecar 父进程里残留的 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`、`DEEPSEEK_API_KEY` 等不会漏进 ZCode 子进程（这比 TK-Money `zcode-app-server-session.ts:298` 直接 `{...process.env}` 安全得多）。
   - 风险：`spec.env` 会**全量注入**子进程。若宿主把全局默认账号的 env 写进统一的 ZCode `launchSpec.env`，所有会话都会共享这套凭据 env。因此按账号区分的环境变量应由 ZCode 适配器在 `open`/`recover` 时根据账号 profile 解析后叠加到**该会话独立 spawn env** 上，而不是全塞在一个共享 `launchSpec.env` 里。另外注意 POSIX allowlist 不含 `XDG_CONFIG_HOME`，若某 Linux 环境依赖它定位配置需显式放 `spec.env`（并实测）。

4. **凭据文件路径与 Session DB 路径的真实控制变量（容易设错变量名）**
   - 从 0.18.4 源码 `F8a`/`M2n` 核实，凭据文件解析顺序是：
     1. `ZCODE_CREDENTIALS_FILE`（若设置**必须是绝对路径**，否则报错）；
     2. `join(env.ZCODE_DATA_BASE_DIR ?? homedir(), '.zcode', 'v2', 'credentials.json')`。
   - **`ZCODE_HOME` 不能用来隔离凭据/配置目录**：全量检索 `zcode.cjs` 中 `ZCODE_HOME` 只出现在遥测 device MID 解析，不控制配置/凭据目录。真正的“`.zcode` 上级目录”变量是 **`ZCODE_DATA_BASE_DIR`**（注意它会再拼一层 `.zcode/v2`，例如设 `ZCODE_DATA_BASE_DIR=/tmp/acctA` 后凭据在 `/tmp/acctA/.zcode/v2/credentials.json`）。
   - **Session SQLite DB 默认仍落在全局 `~/.zcode/cli/db/db.sqlite`**：默认配置 `nf` 是 `storage:{dir:"~/.zcode", sessionDbPath:"~/.zcode/cli/db/db.sqlite"}`，`mfe` 对 `sessionDbPath` 做 `~/` 展开。`ZCODE_` 前缀 env 映射函数 `GUe`（前缀常量 `zNa="ZCODE_"`）支持：
     - `ZCODE_STORAGE_DIR` → `storage.dir`（同时也被剪贴板/exec 临时目录等直接使用）
     - `ZCODE_SESSION_DB_PATH`（或 `ZCODE_SESSION_DB`）→ `storage.sessionDbPath`
     - 因为默认 `sessionDbPath` 是写死的 `~/.zcode/cli/db/db.sqlite` 字符串，**只设 `ZCODE_STORAGE_DIR` 不一定能改变 `sessionDbPath` 默认值**（`sessionDbPath` 不自动相对 `storage.dir` 拼），建议隔离账号时**显式注入 `ZCODE_SESSION_DB_PATH` 到账号专属 sqlite 路径**，同时配 `ZCODE_DATA_BASE_DIR`（或直接 `ZCODE_CREDENTIALS_FILE` 绝对路径）。否则 A 账号会话写进全局 DB，B 账号进程在同 workspace 下仍可能通过血缘检查并 `session/resume` 出 A 的会话。
   - **04.3 隔离验收必查项**：在跑双账号并发会话前后对比真实 `~/.zcode`（含 `v2/provider_config.json`、`v2/credentials.json`、`cli/db/db.sqlite` 及 mtime/变更文件列表），断言**零写入**；所有凭据副本/config 文件权限为 0600。

5. **最大隐藏雷区：app-server 强制把凭据加解密委托给客户端（`interaction/requestCredentialCipher`）**
   - 0.18.4 源码链路：`app-server` bootstrap 里 `O = sll(() => gt)`（`sll` 创建 `N2n` 凭据 cipher 桥），随后 `NA({env:e.env, cipher:O.cipher})` 构造共享凭据库 `createSharedZCodeCredentialStore`。`NA` 内部是 `o = e.cipher ?? P2n(...)`——因为 `e.cipher` 已传入，**不会走本地 `P2n`（OS keyring / `ZCODE_CREDENTIAL_SECRET`）分支**！
   - 结果：`NA.load(key)` 对文件里读到的**每一条凭据值**都调用 `o.decrypt(value)`（`o.encrypt` 同理），而桥 cipher 的 encrypt/decrypt 就是向客户端发 `interaction/requestCredentialCipher` RPC，且**无超时、无重发**。明文值或非 `enc:v2:` 前缀值在迁移检查里也会调 `decrypt`（`sxt` 对 `!needsMigration` 的项还会试解密）。
   - 由此产生三个硬要求：
     - **AIE ZCode 适配器无论如何都必须应答 `interaction/requestCredentialCipher`**，不能漏给通用“未知请求丢弃”逻辑，否则一旦读取凭据文件里的记录，整个模型请求会永久挂起且无任何报错。
     - **不能直接复制用户 `~/.zcode/v2/credentials.json` 到隔离目录就以为能用**：里面的 `enc:v2:os:...` 密文需要桌面进程原本持有的 OS keyring 密钥才能解，而 app-server 又只问客户端桥要结果。AIE sidecar 既没有现成的桌面 keyring 密钥，也不应越权去碰用户桌面钥匙串。可行路径需按 04.1 隔离账号实测选定：
       - 方案 A（推荐优先验证）：每个隔离账号在独立 `ZCODE_DATA_BASE_DIR` / `ZCODE_CREDENTIALS_FILE` 下由用户完成一次独立的 `zcode login bigmodel`（或隔离账号自己的登录流程），并验证该隔离目录里凭据存储的实际加解密链路——如果 `credentials.json` 里存的是非 `enc:v2` 或本地文件 cipher 可解的格式，桥回包怎么处理要按实测报文对齐（例如 sidecar 桥能否代理给本地标准 cipher 还是需宿主支持）。
       - 方案 B：由 sidecar 实现本地 cipher 桥应答器（只在隔离账号专属目录和 sidecar 受控 secret 下工作，不碰用户全局 keychain），按 `P2n`/`R2n` 的格式规则做 AES-GCM 加解密——但这要求隔离凭据本身是用该 secret 加密的，不能解密桌面版写的 `enc:v2:os:` 密文。
       - 方案 C（兜底）：当 sidecar 无法完成 cipher 操作时，立即回符合 `OZ` 的失败结构 `{requestId: params.requestId, result:{ok:false, error:{code:'CREDENTIAL_SECURE_STORAGE_UNAVAILABLE', message:'Credential cipher is not available for this runtime account'}}} `（error.code 符合 ZCode 的 `^[A-Z][A-Z0-9_]{1,63}$` 正则能被上层结构化识别），让模型请求**快速失败并报 `auth_required`**，而不是挂起 180 秒或永久挂死。
     - **日志与审批隔离**：`interaction/requestCredentialCipher` 和 `interaction/requestProviderRuntimeHeaders` 的 params/result 含明文凭据或 headers，**绝不走 `host/approval` 展示给业务审批卡片、绝不写进 `host/event/append` 业务事件、绝不拼进 `resourceRef`/`reasonSummary` 或原始日志**；只在内存中处理，排障日志最多记录 method、`requestId`、`operation` 和成功/失败布尔。同样 `session/requestRuntimePreferences` 以外的敏感反向请求也不要开 payload debug dump。

6. **`interaction/requestProviderRuntimeHeaders` 与账号 token 的关系（04.1 必查）**
   - 默认端口 `bzi` 对所有会话返回 `shouldRefreshBeforeModelRequest() === true`，模型请求前回调 `Gk` 会调它拿 `requestAuth`（含 `apiKey`/`headers`/`accountScope`）。若桌面版账号模型每次请求都依赖宿主回传 `requestAuth.headers`/`apiKey`，那么 AIE 适配器只回空 headers 或 `headersApplied:true` 空 `requestAuth` 很可能导致 401 或鉴权失败；回 `headersApplied:false` 则直接抛 `-32031` 终止回合。
   - 04.1 隔离账号实测要确认：使用已登录隔离账号的 `account:...` 模型时，ZCode 是自己在进程内用 credentialStore 解析 token（只是向桥请求了 cipher 解密），还是还需要客户端在 `requestProviderRuntimeHeaders` 里回传鉴权头。只有实测报文能给出结论，这直接决定 04.2/04.4 能否支持账号套餐模型，还是首版只支持自带 key 的非账号 provider。

7. **原生恢复必须绑定账号指纹（SPEC 04 出口“账号不匹配时阻止恢复并提示选择正确账号”）**
   - ZCode 的 `session/resume` 血缘校验只看 workspace（`workspacePath`/`workspaceKey`/`workspaceIdentity`，`i8i`/`UQn`）和 `time.deleted`（`SGe`），**完全不校验当前进程用的是哪个登录账号或哪套 provider 凭据**。同 workspace 下用错账号进程 resume，可能直接成功恢复出另一个账号创建的线程上下文（或用新账号给旧上下文继续付费生成）。
   - 因此 AIE ZCode adapter 必须在会话打开时记录 `{nativeSessionId, accountContextFingerprint}`（`accountContextFingerprint` = 账号 profile ID + 非敏感配置来源标识/服务端地址的 SHA256，不含密钥），并持久化在 sidecar 可恢复的位置（或要求宿主在 `session/recover` 参数中传不透明的账号 profile 引用并与当前 launch 解析出的 profile 比对）。`recover` 时若发现 `accountContextFingerprint` 不一致：直接返回 `outcome:'unrecoverable'`（非敏感 `detailRef` 注明 `account context mismatch`，提示宿主选择正确账号），**禁止自动 resume、禁止自动 recreate 成新空线程**（除非宿主显式 `allowRecreate:true` 且明确知情上下文重建）。

以上结论均已按只读方式核对完毕，可直接作为 AIE-04.1 隔离实测脚本清单与 AIE-04.2 实现拆分的依据。