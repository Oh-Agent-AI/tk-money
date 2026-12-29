# AIE-01 发布与宿主独立安装验收记录（PR-01 / PR-02）

对应 [AIE 迁移与旧驱动退役规格 V1.0](TK_MONEY_V1.5_AIE_MIGRATION_AND_LEGACY_RETIREMENT_SPEC_V1.0.md) AIE-01（01.1～01.4 本机可覆盖部分）与验收矩阵 AC01、AC02、AC20（macOS 部分）。双仓操作规则见 [双仓维护手册](DUAL_REPO_MAINTENANCE.md)。

验收日期：2026-12-28。验收机：macOS x64（Apple 宿主，`darwin-x64`），Node `v24.22.3`（`node:sqlite` 可用），pnpm `10.34.10`。SPEC §1 表内「核查时未发现远端 v0.6.5 标签」是规格撰写时点的核查记录；本次执行时 `v0.6.5` 已正式发布，以下均为发布后实测事实。

## 1. PR-01 验收卡（01.1、01.2，AC01/AC02 引擎侧）

| 字段 | 实测内容 |
|---|---|
| 工作包与责任 | AIE-01 / PR-01；执行：本会话；目标平台：GitHub Actions ubuntu-latest 发布、macOS x64 消费 |
| 版本 | AIE 标签 `v0.6.5`（`isDraft: false`），tag `targetCommitish` 与剥离 commit 均为 `41692557a2d0e84937b41cb3b3ff66cf4ef4db1c`（远端分支 `feat/standalone-release`）；发布标签 CI run `52198560478`，`verify` 与 `release` 两个 job 均 `success`；TK-Money 基线 `7d470f2` |
| 协议与清单 | `protocolVersion: agent-interaction/v1`；Release 资产 6 件：`agent-interaction-ts-0.6.5.cjs`、`protocol-v1.schema.json`、`Orca-LICENSE`、`THIRD_PARTY_NOTICES`、`SHA256SUMS`、`agent-interaction-lock.json`（覆盖 01.2 列出的全部资产） |
| 锁一致性 | GitHub Release 下载的 `agent-interaction-lock.json` 与宿主 `packaging/agent-interaction-lock.json` 均为 1115 字节且逐字节 `diff` 无差异；`sourceCommit` = `41692557...`，入口 `agent-interaction-ts-0.6.5.cjs` SHA-256 = `a52f5199416443c651d6d3ed9f9d3b9b2ddc54055ec008d08941d6009ce84f1f`（1,041,288 字节，模式 `0755`）；schema SHA-256 = `1d176b0f110b354feab7d671591dc68da4b355202dcaa77b15187c6295db5e8f`（29,531 字节）；`THIRD_PARTY_NOTICES` = `70b6f8f6...`；`Orca-LICENSE` = `ff1b611f...` |
| 干净构建复验 | 独立临时 worktree 检出 `4169255` 执行 `typecheck`、`build`、`pnpm test`（46 文件 / 249 测试全过）、`shasum -a 256 -c SHA256SUMS` 全 OK、OI-1 确定性报告 `git diff` 无差异、`release-manifest.mjs` 生成的消费锁与宿主锁零差异、许可证审计 `unknownLicenses: []`；本地构建哈希与 Release 工件一致（可复现构建） |
| 上线结论 | 允许发布（已发布正式 Release，非草稿）；无原地替换（后续任何引擎改动必须发 `0.6.6` 或更高版本） |
| 回退 | 回退到与旧宿主匹配的上一套已发布工件（Codex legacy 驱动已删除，不得用 `0.6.4` 搭配要求 `0.6.5` 的宿主混跑，见 `CODEX_SESSION_RETIREMENT.md`） |

## 2. PR-02 验收卡（01.3、01.4 macOS 部分，AC01、AC02、AC20 macOS 部分）

| 字段 | 实测内容 |
|---|---|
| 工作包与责任 | AIE-01 / PR-02；执行：本会话；目标平台：macOS x64 独立检出与 `.app` 打包 |
| 干净环境 | 在 `/tmp/tk-clean-host-aie01` 执行 `git clone --no-checkout` 后检出 `7d470f2f2df61c5393f1c32ae8f6fd9d28815433`（`feat/engine-interaction-v0.2-phase2` 基线）；路径无相邻 `agent-interaction-engine` 目录；检出初始无 `resources` 目录；`CI=true pnpm install --frozen-lockfile` 成功（5.5s，锁文件一致） |
| 在线取包（AC01） | `pnpm run fetch:agent-interaction` 成功（从 `gh release download v0.6.5` 下载锁定 4 文件并经 `stageAgentInteraction` 校验写入），`pnpm run verify:agent-interaction` 返回 `{"ok":true,...}`。四文件大小、SHA-256、`lstat` 普通非软链、可执行位（`.cjs` 为 `0755`、其余 `0644`）全部与锁一致 |
| 离线暂存 | `gh release download v0.6.5` 独立下载全量资产后 `(cd ... && shasum -a 256 -c SHA256SUMS)` 四项全 `OK`；按规格 8.1 原样执行 `pnpm run stage:agent-interaction --from /tmp/aie065-offline-unpacked` 成功并重新生成确定性 `manifest.json`；`verify:agent-interaction` 通过 |
| AC02 负向阻断（CLI 层 7 项） | 全部以退出码 1 拒绝且无下载替代、无静默降级：①暂存后追加字节 → `size mismatch`；②等长翻转字节 → `sha256 mismatch`；③移走 `protocol-v1.schema.json` → `missing staged artifact`；④暂存目录入口改为软链 → `staged artifact must be regular non-symlink file`；⑤`--from` 源目录入口为软链 → `source artifact must be regular file`；⑥`manifest.json` `version` 改为 `0.6.4` → `staged manifest.json does not match lock metadata`；⑦源目录 `SHA256SUMS` 与锁不符 → `source SHA256SUMS disagrees with lock` |
| AC02 进程启动层阻断 | 在干净检出运行 `src/utility/__tests__/agent-interaction-process-manager.test.ts`（8 测试全过）：`AgentInteractionProcessManager.start()` 在大小篡改（`SIDECAR_ARTIFACT_SIZE_MISMATCH`）、等长哈希篡改、入口软链（`SIDECAR_ARTIFACT_NOT_REGULAR_FILE`）下拒绝 spawn 且 `pm.pid` 为 `null`；哈希合法但握手 `coreVersion` 错配（`9.9.9`）下返回 `SIDECAR_VERSION_MISMATCH` 且状态回到 `stopped`；`locked sidecar interop` 用真实暂存 `0.6.5` sidecar 完成握手与不支持 runtime 拒绝断言 |
| AC20 / 01.4 含空格与中文路径 | 暂存到 `/tmp/TK 引擎 空间验收/agent-interaction` 后 `verify-only` 通过；以该路径为 `resourcesRoot` 构造 `AgentInteractionProcessManager`（`allowEnvOverride: false`）真实启动锁定 `0.6.5` sidecar，`initialize` 握手成功（`protocolVersion=agent-interaction/v1`、`coreVersion=0.6.5`、`backend=agent-interaction-ts`），`pm.stop()` 正常关闭（专项测试 1 过，运行后已删除临时测试文件） |
| macOS 独立打包 | 在 `7d470f2` worktree 执行 `node scripts/package-darwin.mjs --out dist/aie-065-verify`（构建产物 `out/` 与内置 DSH `0.3.0-rc.3` 自检通过，ad-hoc codesign）：包内 `Contents/Resources/agent-interaction/` 四文件与 `manifest.json` 齐全，入口 SHA-256 为 `a52f5199...`；外层 `BUILD-INFO.json` 的 `agentInteraction` 记录 `version=0.6.5`、`sourceCommit=41692557...`；`codesign --verify --deep --strict` 通过（`CODESIGN_OK`）。验证后已删除该临时打包目录 |
| 实测命令与结果 | `pnpm install --frozen-lockfile`（过）、`pnpm run fetch:agent-interaction`（过）、`pnpm run stage:agent-interaction --from ...`（过）、`pnpm run verify:agent-interaction`（过）、`pnpm test src/utility/__tests__/agent-interaction-process-manager.test.ts <临时路径测试>`（2 文件 9 测试全过）、`shasum -a 256 -c SHA256SUMS`（全 OK）、`codesign --verify --deep --strict`（过） |
| 上线 / 物理删除结论 | PR-02 本范围：允许在 macOS 按锁定版本取包与打包。本工作包不删除运行时旧路径 |

## 3. 本机未覆盖项与原因（按 SPEC §6 如实标注）

| 项目 | 状态 | 原因与后续要求 |
|---|---|---|
| 01.4 Windows 安装包、Windows npm shim、Windows 原生启动/关闭/重启/恢复、POSIX `ps` 测试夹具替换 | 未验证 | 当前验收机为 macOS，无 Windows 真机或 Windows runner 会话。需在 Windows 环境单独执行并填写验收卡 |
| 01.4 Linux 开发环境启动/关闭/重启/恢复完整循环 | 部分覆盖 | 标签 CI（ubuntu-latest）全量测试、哈希与构建通过；本机无 Docker/Podman/Colima（`command -v docker podman colima` 均为空），未在本机重跑 Linux 容器循环。Linux 容器 PID 1 孤儿回收前提见 `CODEX_SESSION_RETIREMENT.md` |
| 01.5 Linux `/tmp` 临时目录读取 `AGENTS.md` 被拒交叉复验 | 未验证 | 该问题特定于 Linux 受限临时目录与 Codex 沙箱读取策略；本机无 Linux 环境。需在 Linux 分别比较普通工作区、受限 `/tmp` 目录、独立 `CODEX_HOME` 三格，合法工作区可启动、受限目录给可执行提示且不放宽权限 |
| 订阅模型真实业务交付 | 未在本工作包执行 | AIE-01 只验收发布与安装/握手/防篡改；真实模型回合需要单独核对模型费用授权后按 AIE-03 / 第 6.1 节剧本执行 |
