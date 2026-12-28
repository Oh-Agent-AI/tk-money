# TK-Money 与 Agent Interaction Engine 双仓库维护手册

版本 V1.0 · 适用于 `agent-interaction/v1` 与 TypeScript sidecar

**引擎独立发布，宿主显式选版。** 两个仓库可以放在任意目录，分别安装依赖、提交、评审和发布。日常维护 TK-Money 只需要经验证的引擎产物。运行时不下载最新引擎。

## 1. 从哪里开始

| 需求 | 首选仓库 | 入口 |
|---|---|---|
| 修改派工、替补成员、预算、审批、签收、记忆、聊天展示 | [TK-Money](https://github.com/Oh-Agent-AI/tk-money) | `src/utility/`、`src/renderer/` |
| 修复宿主启动 sidecar、会话归属、事件登记、审批转发 | TK-Money | `src/utility/agent-interaction/`、`src/utility/agent-session/service.ts` |
| 修复 CLI 握手、原生会话恢复、流式协议、进程树、技术 Journal | [Agent Interaction Engine](https://github.com/Oh-Agent-AI/agent-interaction-engine) | `ts/src/sidecar/`、`ts/src/adapters/`、`ts/src/journal/` |
| 新增协议字段、改动取消语义或适配新 CLI | 先引擎，再宿主 | 引擎的 `protocol/v1.schema.json`、宿主的 `src/shared/agent-interaction-contracts.ts` |
| 更新桌面安装包内置引擎 | TK-Money | `packaging/agent-interaction-lock.json`、`scripts/package-*.mjs` |

**例子**：管家发现文案成员失效后，由宿主决定是否换人、是否授权重试。引擎报告进程是否已退出、原生回合能否恢复。若同一宿主进程内重新申请客户端仍拿到关闭对象，先排查宿主的 `runtime-host.ts`。若新客户端已启动但无法恢复原生线程，再查引擎适配器。

### 不可跨越的边界

- TK-Money 独占业务库写入、项目与成员绑定、消息受众、MCP 凭据、费用和权限审批。引擎只接收本次会话所需上下文和受限工具配置。
- 引擎管理原生进程和技术事件。宿主核对会话、代次与尝试归属，持久化登记后才能确认耐久事件。技术 ACK、模型自述、进程退出都不能单独证明任务签收。
- Codex 生产会话使用 AIE。其他运行时按已验证能力逐个接入。禁止将旧 Codex 驱动重新导入生产路径。
- 两仓之间不使用相邻源码路径、Git 子模块或本地包链接。宿主不提交 `resources/agent-interaction/`、个人登录态、真实项目数据库或令牌。

## 2. 查清正在运行的版本

在 TK-Money 根目录运行以下命令。

```sh
git status -sb
git rev-parse HEAD
node -p "JSON.stringify(require('./packaging/agent-interaction-lock.json'), null, 2)"
pnpm run verify:agent-interaction
```

记录宿主提交、锁中的 `sourceCommit`、协议版本、入口文件 SHA-256 和实际握手返回的 core / adapter 版本。安装包另查 `BUILD-INFO.json` 的 `agentInteraction` 字段。锁文件决定期望值，校验和握手决定实际可用性。

| 本手册编写时的基线 | 版本 |
|---|---|
| TK-Money 接入改造 | `717dfc0`，分支 `feat/engine-interaction-v0.2-phase2` |
| Engine 发布流程改造 | `655b2df`，分支 `feat/standalone-release` |
| TK-Money 首次接入产物 | `agent-interaction-ts@0.6.4`，来自 `9fc2f6d221bedec9211c7d5f00d9f0a80ba85f55` |

本次 Codex 驱动退役使用本地候选版本 `0.6.5`（来源 `4169255`）。发布前先确认引擎的提交、标签和工件在远端可用。具体回归范围见[退役记录](CODEX_SESSION_RETIREMENT.md)。

引擎仓库新增构建和发布工具不会自动改变宿主锁。用新提交生成的清单会写入新的 Git HEAD。即便 CJS 字节相同，也应单独审核来源变更。上表仅作追溯，后续以目标宿主提交中的锁为准。

## 3. 日常开发与离线接入

### 只维护 TK-Money

使用 Node.js 24、pnpm 和对应分支的依赖锁。以下命令在宿主根目录运行。先安装依赖，然后按环境选择一种获取方式。

```sh
pnpm install --frozen-lockfile
```

**已有正式 Release** 时，先确认 GitHub CLI 对引擎仓库有读取权限，再运行：

```sh
gh auth status
pnpm run fetch:agent-interaction
```

**离线或尚无正式 Release** 时，取得对应版本的 CI 工件并解压。将路径替换为直接包含四个文件的目录。

```sh
pnpm run stage:agent-interaction --from /path/to/unpacked
```

需要版本化 CJS、`protocol-v1.schema.json`、`THIRD_PARTY_NOTICES` 和 `Orca-LICENSE`。若历史版本没有发布工件，可在独立引擎仓库检出锁中的准确提交，按第 4 节构建，使用其 `ts/dist` 暂存。宿主仍按原锁验证文件，禁止为通过检查而改写摘要。

```sh
pnpm run verify:agent-interaction
pnpm run check:legacy-boundary
pnpm run typecheck
pnpm test agent-interaction utility-bridge
pnpm run build
pnpm dev
```

日常测试优先读取已暂存产物。若显式设置了 `TK_MONEY_AGENT_INTERACTION_TS_ENTRY`，请检查它是否指向当前锁定文件。正式安装环境禁用入口覆盖。

## 4. 独立开发和发布引擎

在引擎仓库根目录使用 Node.js 24 和项目声明的 pnpm 版本。当前 CI 固定 pnpm 10.34.10。

```sh
git status -sb
git rev-parse HEAD
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
pnpm run build
(cd ts/dist && sha256sum -c SHA256SUMS)
```

macOS 可将校验命令替换为 `(cd ts/dist && shasum -a 256 -c SHA256SUMS)`。历史提交请使用上述 pnpm 构建入口，直接从其他工作目录调用旧脚本可能改变 bundle 内部路径和摘要。

1. 更新 `ts/package.json` 中的版本、main、bin，同步实际握手版本。协议变更先补充兼容性用例。检查依赖与许可证清单。
2. 提交后在干净工作树构建。支持新发布脚本的版本运行 `node scripts/release-manifest.mjs`，检查 `ts/dist/agent-interaction-lock.json`。历史提交可能尚无该脚本。
3. 正常提交走 PR。当前工作流覆盖 PR、main 和版本标签。CI 生成名为 `sidecar` 的工件。普通功能分支只推送、不创建 PR 时不会触发该工作流。
4. 发布负责人确认版本后，在已验证提交上创建并推送与包版本一致的 `vX.Y.Z` 标签。标签 CI 校验版本与文件摘要，使用同一批文件创建 Release 草稿。
5. 复核标签提交、清单、四个必需文件和 SHA256SUMS，确认后发布。草稿、CI 工件和已发布 Release 分别记录。已发布版本不可原地替换，修正发新版本。

## 5. TK-Money 选版与联合验收

每次升级单独建立宿主 PR。兼容升级可以先发布引擎，旧宿主继续使用原锁。遇到破坏性变化，先约定协议版本、兼容窗口和拒绝不兼容版本的行为，保留旧版可运行组合。

1. 从已审核的发布来源取得候选清单，核对仓库、标签目标提交、协议、实现、入口文件、大小、摘要和许可。禁止盲目覆盖宿主锁。
2. 用 `git diff --no-index packaging/agent-interaction-lock.json /path/to/candidate/agent-interaction-lock.json` 比较。退出码 1 表示存在差异。若 Schema 摘要改变，逐项检查宿主解析、审批及取消语义。
3. 在升级分支替换已审核的锁，重复第 3 节的获取、验证、类型检查和构建。发布前执行完整 `pnpm test`，记录跳过项。更新锁后务必重新构建宿主，避免已编译的锁与资源不匹配。
4. 在目标系统按宿主打包要求准备 Electron、共享 Node 和 DSH 资源，分别运行 `pnpm run package:win`、`pnpm run package:darwin`。从非源码目录启动安装包，在无引擎源码的机器验收。

| 场景 | 通过条件 |
|---|---|
| 首次启动与恢复 | 能握手、创建会话，明确区分原会话恢复和新建 |
| Manager 派工与 Worker 进度 | 事件归属正确，能看到工具活动与交付物，其他成员私聊不可见 |
| 工具与审批 | 未授权操作拒绝，撤权后再次调用立即受限，无越权发布或扣费 |
| 取消、崩溃与迟到结果 | 未确认停止时不显示安全停止，旧代次不污染新任务，未知外部结果先对账 |
| 资源故障 | 缺包、版本或摘要错误明确失败，不加载未验证入口 |
| 桌面安装包 | Windows、macOS 分别记录版本、启动路径、真实对话和关闭结果 |

模拟 CLI、真实 sidecar、真实模型、安装包及真实经营分别留证。真实模型测试可能消耗订阅或费用，仅在授权测试环境启用。当前 `ADE_REAL_AIE_T2B=1` 和 `ADE_REAL_AIE_T2C=1` 控制两组真机测试。

## 6. 故障处理和回退

| 症状 | 首查项 | 恢复办法 |
|---|---|---|
| Release 下载失败 | 标签、发布状态、仓库读取权限、gh 登录 | 使用同一版本的已验证离线工件 |
| Stage 报大小或哈希不符 | 锁定提交、依赖锁、构建入口、工作目录 | 用原始 CI 文件重新暂存，保留错误摘要供对照 |
| 开发正常，安装后启动失败 | 安装包资源目录、BUILD-INFO、CLI 路径 | 补齐打包步骤后重建并实机验证 |
| 进程退出后仍返回旧客户端 | 宿主 Runtime Host 的连接与启动缓存 | 先隔离未完成执行，验证新客户端可用后再恢复派工 |
| 引擎结束但任务没有签收 | 事件登记、ACK、产物版本、签收回执 | 对账后补偿，禁止把模型回复直接写成完成 |

**回退顺序**

1. 暂停受影响的派工和自动重试，记录在途任务、attemptId、外部动作回执和未决审批。保留脱敏日志。
2. 优先恢复上一份已验收安装包。源码回退使用专门的回退提交恢复兼容宿主代码和锁，重新暂存旧版产物并构建。保留用户数据，涉及数据库变更时先核实向后兼容性。
3. 复核握手、授权、会话恢复和产物读取。已发布、已扣费或状态未知的动作先查外部回执，确认无重复风险后恢复派工。
4. 记录失败版本并暂停推广。修复后发新版本，重新执行联合验收。

## 7. 可复制的交接记录

```text
变更目的与负责人
引擎 PR / 提交 / 标签 / CI 工件
宿主 PR / 提交 / 锁文件差异
协议版本 / adapterVersion / 入口 SHA-256
自动化通过、失败、跳过及原因
真实 CLI 与模型 / 操作系统 / 安装包验证记录
授权、停止、重连及重复执行检查
已知风险 / 上一可用组合 / 回退负责人
发布决定与日期
```

记录仅附脱敏证据。不要提交 API Key、Cookie、MCP Bearer、真实客户数据或完整生产日志。
