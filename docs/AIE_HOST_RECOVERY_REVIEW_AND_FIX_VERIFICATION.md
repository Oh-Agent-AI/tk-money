# AIE 宿主恢复修复（`268779b`）代码审查与修复验证记录

> 日期：2026-12-28  
> TK-Money worktree：`/Users/em/project/tk-money/.worktrees/engine-v0.2-phase2`  
> 分支：`feat/engine-interaction-v0.2-phase2`  
> 被审查提交：`origin/fix/aie-host-recovery-856b014` 的 HEAD `268779b`（`fix(aie): reconnect shared sidecar, persist scoped receipts before ACK and launch native Windows Codex`）  
> 合并方式：`git merge --ff-only origin/fix/aie-host-recovery-856b014`（本分支从 `856b014` 快进到 `268779b`，**保留作者原提交不改写**；本文件所述修复作为其上的独立修复提交）

## 1. 审查结论（对原始提交 `268779b`）

原提交方向正确、核心设计合理，但**原样不能直接合入主线**，原因有三：
1. 数据库 schema 从 61 升到 62 后未按 `AGENTS.md` 同步迁移测试与版本断言，实测 40+ 个测试文件因硬编码版本 61 失败；缺 `db-migration-v62` 旧库升级与数据保留测试。
2. Windows 原生 Codex 路径 `windows-codex.ts` 把官方包内路径 `vendor/<triple>/bin/codex.exe` 误写为 `vendor/<triple>/codex/codex.exe`，真 Windows 按官方 npm 包结构安装会全部找不到 `codex.exe`（其单测用字符串 mock `exists` 掩盖了该问题）。
3. 新增的“共享 sidecar 断线重连”能力只有局部单测，缺“杀掉真实 sidecar 进程 → 下一次业务 `send` 自动重启 sidecar 并 `recover` 续接原会话”的端到端验证。

## 2. 原提交审查确认正确的部分（未改动其行为）

- **持久化后再回 `journalAck`（H4）**：新增 `src/utility/agent-interaction/receipts.ts` 把回执写入业务库新表 `agent_interaction_receipts`，只存路由元数据与 `event_digest`（完整事件 JSON 的 SHA-256），不落模型正文或工具入参；用 `db.isTransaction !== false` 拒绝在外层未提交事务内回 ACK（已在 Node `v24.22.3` 实测该属性在事务外为 `false`、事务内为 `true`）。重放相同收据返回原 `hostSeq` 与 `deduplicated: true`；内容摘要冲突或同 generation 出现更低未登记 `seq` 时抛错 NACK（fail-closed）。
- **跨会话去重键隔离**：`event-bridge.ts` 内存 `seenEventIds` 的 key 改为 `[sessionId, generation, eventId]` JSON 数组字符串，修掉不同会话相同 `eventId` 互相误判重复的隐患；`lastSeqByStream` 的 `\u0000` key 格式未变，`clearSessionBinding` 前缀清理仍然匹配。
- **断线状态不冒充已退出**：`client.ts` 原有 `onTransportClosed` 在 `terminate` 时触发，hub 调各 driver 的 `transportLost()`：标 `closedFlag`、注销 hub、在途 prompt 以 `result_unknown` 拒绝（不盲目自动重发副作用），不置 `engineExited`（不伪造 `tree_cleared`）。`DshSessionManager.get`/`acquire` 本就会过滤 `isClosed` 句柄并触发 `ensureSession` 重建。
- **重连并发防护**：`runtime-host.ts` 的 `start()` 在 `stopPromise` 未结束时串行接续；重启前停掉旧 processManager 并清旧 client/hub/MCP 映射；回调里检查 `this.clientInstance === client` 防旧实例干扰；`createDriver` 在 `await this.start()` 后复核 hub/client 一致性。
- **顺带修正的小问题**：`failureError` 的 runtime 不再写死 `'cli_codex'`（改为 `this.opts.runtimeId`）；`sendSession` 响应回来时检查 `active.attemptId === attemptId`；`engine.exited` 同步标句柄关闭；`isClosed` 纳入 `client.isClosed`。
- **schema 迁移编号与备份配置**：`SCHEMA_VERSION` 61→62 在主线 `origin/dev`（当前 61）上没有撞号；迁移表 `version: 62, name: 'agent_interaction_receipts_v62'` 与备份后缀 `agent-interaction-receipts-v62` 均走 `schema.ts` 正规 `MIGRATIONS` 流程。
- **口径说明（非缺陷，已在文档明确）**：`receiptWriter` 先落库收据再回 ACK，随后才把事件交给 `onDurableEvent` 投影。若进程在两者之间崩溃，重放时按已登记收据去重并跳过投影——这保证了不重复投递副作用与“不盲目重发”，符合业务安全语义；但意味着 **`journalAck` 代表“宿主已登记持久化收据”，不等于“已投影进 `agent_session_events`”**。

## 3. 本次修复内容（在 `268779b` 之上的独立修复提交）

改动面非常克制：**生产代码只改 1 行**（`windows-codex.ts` 路径段名 `'codex'` → `'bin'`）；其余全部为测试同步、测试补强和验证文档（另给实测单跑就要 2.5–3.5s、并行 I/O 负载下会超默认 5s 的 `bot-manager-cost.test.ts` v24 旧库迁移用例按仓库惯例设显式超时 `20_000`，不改任何断言）。具体：

1. **Windows 原生 Codex 路径修复（`src/utility/agent-interaction/windows-codex.ts`）**
   - `vendor` 路径从 `'vendor', cpu + '-pc-windows-msvc', 'codex', 'codex.exe'` 改为 `'vendor', cpu + '-pc-windows-msvc', 'bin', 'codex.exe'`，与官方启动器 `/usr/local/lib/node_modules/@openai/codex/bin/codex.js` 的 `findCodexExecutable()`（`vendorRoot/<targetTriple>/bin/codex.exe`）完全一致。
   - 其三个候选根目录布局核对无误：`<pkgRoot>/node_modules/@openai/...`（嵌套依赖布局）、`<scopeDir>/@openai/codex-win32-<arch>/...`（提升后 scope 同级布局，含 pnpm `.pnpm` 虚拟目录）、`<pkgRoot>/vendor/...`（包内 vendor 回退，与官方 `catch` 分支一致）。
2. **`windows-codex.test.ts` 补强**
   - 期望路径改为 `bin/codex.exe`；新增反向断言：只有旧的错误 `vendor/<triple>/codex/codex.exe` 存在而 `bin` 不存在时必须抛错（防回归旧错误路径）。
   - 新增在真实临时磁盘目录树（真实文件写入 + 真实文件系统 `exists` 检查，只把 `win32.join` 反斜杠转回宿主分隔符）上的测试：分别只建「嵌套 node_modules」「scope 同级提升」「包内 vendor」三种布局之一，且同时放一个错误的 `codex/codex.exe` 干扰文件，断言函数准确返回真实存在的 `bin/codex.exe` 路径。
3. **Schema v62 测试同步与新增 `db-migration-v62.test.ts`**
   - 同步了 47 个已跟踪测试文件中的 `SCHEMA_VERSION` 断言、`MAX(version)` 断言、末行 migration 记录断言，以及显式列全 `schema_migrations` 行的数组/元组期望（如 `contract-v12-v14`、`db-migration-v23`、`db-migration-v29` 补全 61、62 行，`runtime-executor-integration` 版本序列补 62）。过程中用“扫描全部含 `{ version: N, name: ... }` 连续数组最大版本”的方法找出了未含 `toBe(61)` 字面量的漏网文件（`v23`、`v29/v30/v31/v32`），并修复了 `v29` 数组曾漏 v61 行的问题。
   - 新增 `src/utility/__tests__/db-migration-v62.test.ts`：真实 v61 库升级两次验证：
     - 升级前备份文件 `<db>.before-agent-interaction-receipts-v62.sqlite` 生成，且备份自身仍为 `MAX(version) = 61`、无 `agent_interaction_receipts` 表（原始 `DatabaseSync` 只读打开核对，不触发再迁移）；
     - 升级后 `MAX(version) = 62`、迁移行名称 `agent_interaction_receipts_v62`，表列齐全；
     - 原项目与任务行内容完全不变；新表 `UNIQUE(session_id, generation, event_id)` 与 `UNIQUE(session_id, generation, seq)` 各自拒绝重复、不同 generation 的同 seq 可正常插入；
     - 两遍重开与清理重开幂等。
4. **新增真实 sidecar SIGKILL → 自动重连 → recover 集成测试**（`agent-interaction-service-integration.test.ts`）
   - 在 `cli_codex` 默认 AIE 路径下（不传 `runtimeBackends` 策略，只固定锁定 bundle entry 和共享假 Codex 可执行文件）：
     1. `open` + 第 1 轮 `send` 成功，落库 `nativeSessionId`；`agent_interaction_receipts` 行数 > 0 且含 `turn.completed` 回执行；
     2. 对真实 sidecar 进程树发 `SIGKILL`（不经宿主优雅 close）；
     3. 轮询直到宿主会话管理器因 `isClosed` 返回 `manager.get === null`（证明传输断开已传播到旧句柄）；
     4. 发下一次业务 `send`：自动拉起新 sidecar 并走 `session/recover` / `thread/resume`，**`nativeSessionId` 与第 1 轮相同**，假 Codex 请求日志中 `turn/start` 总数精确为 **2**（证明没有重发上一轮未知结果请求）、`thread/resume` ≥ 1，回执表行数继续增加。

## 4. 验证命令与结果

环境：Node `v24.22.3`、pnpm `10.34.10`，PATH 含 `/tmp/tk-test-bin`（ffmpeg）与 `/usr/local/bin`；锁定 sidecar bundle `agent-interaction-ts-0.6.4.cjs`（SHA-256 `e06707635da8366880617a92668cd9e866fd1aa26b9183d179588edfc5cc3598`）。

| 验证项 | 命令 / 范围 | 结果 |
|---|---|---|
| 修复前原提交复现（独立临时 detached worktree `/tmp/tk-review-268779b`，跑完已清理） | `typecheck:node` + 其新增测试 + schema 版本测试批次 | typecheck 通过；作者 4 个测试文件全过；含硬编码 `toBe(61)` 的版本测试 40 文件（41 用例）失败（另有 1 个 H5 bundle 定位为临时 `/tmp` 目录无相邻引擎仓的环境因素，指定 `TK_MONEY_AGENT_INTERACTION_TS_ENTRY` 后 H5 全过，不计为代码失败） |
| 静态与打包门禁 | `pnpm run check:legacy-boundary`、`pnpm run typecheck`（node+web）、`pnpm run build` | 全部通过（守卫扫描 925 个 ts 文件 PASS，生产代码 0 运行时隔离区引用） |
| Schema 全部相关测试清扫 | 所有内容含 `schema_migrations` 或 `SCHEMA_VERSION` 的 55 个测试文件一起跑 `vitest run`（日志 `/tmp/schema-all-tests.log`） | **Test Files 55 passed (55)，Tests 324 passed (324)，0 失败** |
| Windows 原生 Codex 测试 | `src/utility/__tests__/windows-codex.test.ts` | 全过（含真实磁盘三布局与错误路径反向断言） |
| sidecar 重连与现有 AIE 集成 | `agent-interaction-service-integration.test.ts`（含新 SIGKILL 重连用例，单测耗时约 2.1s） | 全部通过（SIGKILL 重连、原 nativeSessionId 续接、receipts 落库断言均过）；同批 48 个文件重跑后全过 |
| H5 / ACP 握手 / 驱动薄层 / 桥 | `agent-interaction-h5-conformance`、`agent-interaction-acp-handshake-e2e`、`agent-interaction-bridges`、`agent-interaction-runtime-host`、`agent-interaction-session-driver`（带锁定 bundle env） | 全部通过 |
| 全量回归 | 全量回归第 1 次 | `pnpm test`（串行 `fileParallelism:false`） | 4391 通过 / 15 跳过、1 个失败：`bot-manager-cost.test.ts` 的 v24 旧库迁移用例在默认 5s 下超时（非断言失败；单独连跑 3 次实测 2.54～3.45s 且 9 个用例全过，并行 I/O 下挤超 5s）。按仓库慢迁移惯例给该用例设显式超时 `20_000`，不改任何断言 |
| 全量回归第 2 次（最终结果） | `pnpm test`（含前置 `check-legacy-boundary`，`set -o pipefail`） | **全绿**：Test Files **429 passed \| 7 skipped (436)**，Tests **4392 passed \| 15 skipped (4407)**，0 失败；`Duration 1644.07s`，`RECOVERY_FULL_TEST2_EXIT=0`（新增 v62 迁移用例与新 SIGKILL sidecar 重连用例均在全量中实际执行并通过） |

## 5. 未执行事项

- 未在 Windows 真机运行（本机为 macOS x64）；Windows 路径正确性通过官方 `codex.js` 源码核对 + 真实目录布局文件测试验证，Windows 端到端运行仍需在 Windows 机器实测确认。
- 本次只把作者修复分支经审查修正后合入本分支；T3（ACP runtime 逐个切 AIE）与 T4（物理删除 `legacy/` 文件）不在本次范围。
