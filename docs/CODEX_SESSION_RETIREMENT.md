# Codex 常驻会话退役记录

本次针对 TK-Money 功能分支 `d683295` 与双仓接入改造的合并基线 `2759b16`，落实[退役规格 T4](TK_MONEY_BUSINESS_LEGACY_RETIREMENT_SPEC_V1.0.md) 的 Codex 部分。旧驱动在该基线已退出生产。删除隔离区不改变生产路由，主要减少重复维护。另有独立的 AIE 行为修复，验收时需同时记录宿主和引擎提交。

## 生产边界

- 删除宿主的 Codex App Server 会话类、JSON-RPC 类型和旧审批映射。测试和类型导入也受 `pnpm run check:legacy-boundary` 检查。历史护照版本字符串仍用于验证旧证据不会被新驱动借用。
- 宿主保留会话和项目映射、业务审批与工具授权、停止判决和 SQLite 回执。引擎管理原生线程、事件和进程树。关闭期间收不到终态时，在途请求以 `result_unknown` 结束，禁止盲目重发。只有 `tree_cleared` 支持显示安全停止。
- 不删除一次性 CLI、工作区沙箱、ACP 模型探测和常驻驱动、ZCode App Server。旧 ZCode 单轮 `CliResumeSession` 适配器已按 AIE-02 退役，迁移与测试对应表见 [AIE-02 退役记录](AIE02_CLI_RESUME_SESSION_RETIREMENT.md)。未修改用户数据库和历史会话。

## 旧断言去向

可在 `2759b16` 查看旧版 `src/utility/__tests__/codex-app-server-session.test.ts` 的 19 个用例。以下按行为归档，不将旧实现和现行实现的测试数相加。

| 旧用例顺序 | 现行验证位置与差异 |
|---|---|
| 1、3、4 多轮、恢复、模型、结构参数 | 宿主 `agent-interaction-codex-native`、`agent-interaction-session-driver`、H5-3 与引擎 `turn-params-and-usage`、`codex-e2e`。以恢复证明区分续接和重建。旧类特有的事件顺序、私有字段不作为等价依据。 |
| 2 旧类的 userAgent 最低版本拒绝 | 归档该类内部版本门槛。AIE 在握手记录版本，宿主核对锁、协议、适配器与实测能力。不能据此断言任意旧 CLI 都可用。 |
| 5、6 结构化结果和失败通知 | 宿主 `agent-interaction-codex-native`、`engine-failure-drivers`、`codex-schema-compatibility` 和引擎 `codex-e2e`。验证 item / turn 结果优先级、重试、终态、额度、取消和超时。 |
| 7 审批 | H5-6、`agent-interaction-bridges`、`agent-interaction-session-driver` 及引擎审批回放。旧 REL-03 原生方法到路径的解析测试随解析器归档。新桥只映射协议提供的动作和摘要，不能把缺失的路径当成授权。 |
| 8–11 忙碌、关闭、迟到回执和中断 | 宿主 `agent-interaction-session-driver`、H5-1、2、9、`p5-driver-stop-verdict` 及引擎 `codex-e2e`。检验 ACK 未返回即关闭、拒绝并发、未确认停止和迟到回合隔离。 |
| 12–19 MCP、续接、凭据和裁剪参数 | H5-3、4、7、`agent-interaction-service-integration` 及引擎 `codex-e2e` 检查实际就绪、拒绝、重签、日志脱敏和启动参数。旧轮询器的所有私有状态排列未逐一移植。 |

## 发布和复验

1. 先按[双仓手册](DUAL_REPO_MAINTENANCE.md)构建引擎 `4169255` 的 0.6.5，核对发布清单与宿主锁。0.6.4 对部分失败通知等待到超时，不能直接替换 0.6.5 的二进制。线上回滚应恢复上一套匹配的宿主、锁与工件。
2. 在宿主运行 `pnpm run verify:agent-interaction`、`pnpm run typecheck`、`pnpm test`、`pnpm run build`。容器 PID 1 必须能回收孤儿进程，否则用 init 或 subreaper 启动测试。主套件并发上限为可用核心数与 4 的较小值。带参数调试和直接运行 Vitest 时串行，保留媒体文件选择。
3. 本次 Linux 普通工作目录下，Codex CLI 0.172.0-alpha.2 在隔离 CODEX_HOME 中成功创建原生线程并返回 tree_cleared。相同测试在 /tmp 下读取 AGENTS.md 被拒，改动 CODEX_HOME 位置也未解决。保留只读策略，需在目标平台复查受限目录。此次冒烟未调用订阅模型，不能替代真实业务或 Windows 验收。

## 本地验证结果

- 引擎构建、TypeScript、46 个文件 249 条测试通过。宿主锁校验、退役边界正反例、测试分组检查、Node 和 Web 类型检查、Electron 生产构建通过。
- 首轮主套件 424 文件，4,250 通过、17 失败、11 跳过。首轮运行期间还在调整关闭逻辑。失败包括 11 条子进程回收、4 条迁移超时和 2 条新关闭回归。
- 以 Linux subreaper 启动新进程，串行复跑全部 8 个失败文件及 5 个相关文件，227 通过、1 跳过，覆盖首轮全部失败。另跑媒体组 12 文件，105 通过、1 跳过。复跑和首轮有重叠，本记录不代表同一提交一次全量零失败。
- 合入前需用匹配的已发布工件复验干净检出。当前 Linux 验证没有覆盖 Windows 原生启动、订阅模型交付、长期观察窗口。
