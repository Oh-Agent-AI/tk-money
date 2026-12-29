# AIE-02 旧单轮 ZCode 适配器（CliResumeSession）退役记录

本记录对应《TK-Money V1.5 · AIE 运行时迁移与旧驱动退役规格 V1.0》AIE-02 / PR-03。基线为 TK-Money `7d470f2`（AIE 锁定 `0.6.5`），本次改动不改变生产路由：`cli_zcode` 生产常驻驱动一直是 `ZCodeAppServerSession`（`zcode app-server`），`CliResumeSession` 此前仅存在于类型来源与独立测试中。

## 删除与保留边界

- 物理删除 `src/utility/agent-session/cli-resume-session.ts` 与 `src/utility/__tests__/cli-resume-session.test.ts`。
- 删除 `AgentSessionServiceOptions.createCliSession` 注入点及 `service.ts` 内的优先分派死分支，测试统一经 `createSession` 注入。
- 删除共享描述表中的死枚举与死函数：`resumable_cli`（`RuntimeSessionAttachment`）、`resume_cli`（`RuntimeDriverKind`）、`ResumableCliRuntime`、`CLI_RESUME_RUNTIMES`、`isResumableCliRuntime`，以及 `planner.ts`、`runtime-setup-service.ts` 中的恒空/恒假分支。`AGENT_SESSION_RUNTIMES` 值与顺序不变（仍等于 `SESSION_DRIVER_RUNTIMES`）。
- `CliResumeSessionOptions` 中仍被消费的字段（`runtimeId`、`workDir`、`resumeSessionId`、`sessionPersistence`、`logPath`、`onEvent`、`modelSelection`、`commandOverride`、`providerEnvOverride`）收归 `ZCodeAppServerSessionOptions` 自身声明，不再依赖旧模块。
- `AgentSessionServiceOptions.cliResumeModelSelection` 更名为 `zcodeModelSelection`（私有解析方法同步更名）。`sessionAdapterFingerprint` 中的 `cliResume: { kind: 'cli-resume-handshake/v1', modelSelection }` 键名与字符串原样保留，历史指纹 digest 语义不变（AC19）。
- 不触碰 `ZCodeAppServerSession` 常驻行为与 `runZcodeAppServer` 单次调用封装（后者归 AIE-05.3 处理）。`ZCODE_CAPABILITY_FACTS`、能力护照与历史会话数据库记录均不改动。

## 旧用例去向对应表

旧文件共 8 条 `cli-resume-session.test.ts` 用例，外加 6 个文件中的引用点。旧实现专有的逐消息进程参数与最终 JSON 解析私有细节不作为等价依据：

| 旧位置 | 旧用例 / 引用 | 现行去向 | 处理方式与差异 |
|---|---|---|---|
| cli-resume-session.test.ts #1 | 首轮建会话、次轮 `--resume` 续接、text/turn-end 事件 | `zcode-app-server-session.test.ts`「resumes an existing native session instead of creating a replacement」「ephemeral 忽略旧原生会话并在本地关闭时请求 session/close」 | 原生 RPC `session/resume` 替代 `--resume` argv，已有测试覆盖；归档逐消息 argv 断言 |
| cli-resume-session.test.ts #2 | 失败状态抛出错误而非空回复 | `zcode-app-server-session.test.ts`「surfaces the protocol terminal error for a failed turn」 | 由协议 `turn.terminal` failed 映射替代 stdout JSON status；已有测试覆盖 |
| cli-resume-session.test.ts #3 | stdout 缺 session id 告警一次并记日志 | `rel-06-session-adapter-verification.test.ts`「start 拿不到会话 id 或抛错：failed，不写 verified」 | 旧逻辑依赖每条消息重解析 stdout JSON；常驻会话在 `start` 建会话阶段即校验 sessionId 并判失败；归档单次告警去重私有状态断言 |
| cli-resume-session.test.ts #4 | 空消息拒绝、close 后拒绝 prompt、waitForExit | `zcode-app-server-session.test.ts` 新增「rejects empty prompts, rejects prompts after close, and settles waitForExit after close」 | 原样保留断言迁移到 `ZCodeAppServerSession`（`already closed` 文案按现行驱动匹配） |
| cli-resume-session.test.ts #5 | 注入 Provider 环境变量、默认模型与日志 | `zcode-app-server-session.test.ts` 新增「injects providerEnvOverride into spawned app-server env...」 | 直接读取假 app-server 子进程真实环境变量与 `session/create`、`session/setThoughtLevel` 参数核验，比旧 stdout 回显更强 |
| cli-resume-session.test.ts #6 | 宿主配置 modelSelection 生效 | `zcode-app-server-session.test.ts` 新增「passes a host-configured modelSelection...」+ 既有 `zcode-model-selection.test.ts` | 核验 `session.modelSelection` 与 RPC `session/create` model 参数；服务层透传测试迁至 `createSession` |
| cli-resume-session.test.ts #7 | `providerEnvOverride: null` 不注入环境 | `zcode-app-server-session.test.ts` 全部既有用例（`options()` 默认 `providerEnvOverride: null`） | 既有假 app-server 套件每次启动均在 `providerEnvOverride: null` 下运行并通过 |
| cli-resume-session.test.ts #8 | 真实环境解析并写出合并后的个人 Provider 配置 | `zcode-app-server-session.test.ts` 新增「resolves real provider env from environment and merges user rules...」+ `zcode-provider-runtime.test.ts` | 验证 `zcode-provider-config.json` 落盘、合并用户 `providerRules`、子进程读到两个环境变量 |
| agent-session-cancel.test.ts（2 处实例） | 不支持根取消的驱动 cancelTurn 返回 false；Stop Run 进程树回收 | 改为 `createSession` 注入的最小非取消句柄 | 第一处保留 `cancel.turn: unsupported` 护照、signal 未 abort、回合正常完成断言；第二处按规格改用**真实子进程 + 孙进程**树，断言进程表快照含两个 PID 且停止后全部退出，`stopRun` 返回 `process_tree / isolated / stopped` |
| agent-session-capability-passport.test.ts | CliResume 护照形状 | 改为 `ZCodeAppServerSession` 护照 | 核验 `zcodeAppServerSessionCapabilitySnapshot()` 同源、13 项能力键齐全、无自报 `verified`，流式/取消能力按 ZCode app-server 真实契约断言 |
| rel-06-session-adapter-verification.test.ts | `FakeZcodeSessionDriver` 选项类型与注入 | 改用 `ZCodeAppServerSessionOptions` 与 `createSession` | 零提示词握手、失败判 failed、护照版本不符、模型变更改 configDigest 等断言不变；`zcodeModelSelection` 参数名同步更新 |
| zcode-model-selection.test.ts | `CliResumeSessionOptions` 类型与 `createCliSession` | `ZCodeAppServerSessionOptions` + `createSession` | 断言成员 `model_override` 解析后透传给 ZCode 驱动 |
| v15-05d-d5-e02-identity-context.test.ts | `createCliSession` 记录 ZCode persistence | `createSession`（`fleet.drivers`） | 断言 ZCode 会话句柄收到 `runtimeId: 'cli_zcode', sessionPersistence: 'persistent'` 不变 |
| runtime-descriptors.test.ts / zcode-app-server-session.test.ts / planner.ts | `CLI_RESUME_RUNTIMES`、`isResumableCliRuntime` | 删除恒空/恒假断言，保留列表内容与顺序断言 | `AGENT_SESSION_RUNTIMES` 仍断言完整 6 项列表 |

## 守卫与回退

- `scripts/check-legacy-boundary.mjs` 扩展封禁：`cli-resume-session.ts`（含测试文件）文件名、`agent-session/cli-resume-session` 模块路径、`CliResumeSession` 系列类型/常量/函数、`createCliSession`、`CLI_RESUME_RUNTIMES`、`ResumableCliRuntime`、`isResumableCliRuntime`、`cliResumeModelSelection`、`resumable_cli` 与 `resume_cli`。历史指纹键 `cli-resume-handshake/v1` 不在封禁范围。
- 回退路径：`cli_zcode` 生产驱动在本批前后均为 `ZCodeAppServerSession`，回滚本提交只恢复旧测试与旧死代码，不改变业务回滚能力。Codex 回滚仍按《双仓维护手册》恢复匹配的宿主、锁与引擎工件。
