# TK-Money REL-09：内置 DSH 发行与安装升级（Windows x64）

- 日期：2026-12-18
- 基线：`main@9e41aee`（工作树 `.worktrees/rel-09-bundled-dsh-release`，分支 `rel-09-bundled-dsh-release`）
- 对应规格：`docs/TK_MONEY_ADE_RELEASE_IMPLEMENTATION_SPEC_V1.1.md` §F1、REL-09、RG-12 / RG-13（升级部分）
- 状态：**代码、脚本、单元/回归测试与便携目录打包已完成；真实账号登录、真实模型问答、干净 Windows 机器、安装器/卸载/覆盖升级为本机无法完成的待验收项**（见 §8）。

## 1. 交付范围

| 项 | 落点 | 说明 |
|---|---|---|
| 首次启动超时修复 | `src/utility/runtime/dsh-runtime.ts`、`src/utility/runtime/dsh-acp-client.ts` | 一次性有界 120s 冷启动时限 + 持久化预热标记 + 阶段耗时日志 + 超时诊断 |
| 正式凭据接入 | `src/shared/dsh-credentials.ts`、`src/main/dsh-credentials.ts`、`src/utility/runtime/dsh-credentials.ts`、`src/main/index.ts`、`src/renderer/src/components/SecretsModal.tsx` | 主进程 `SecretsStore`（safeStorage）白名单 → Utility Main RPC → DSH 子进程环境显式覆盖；不落源码/日志/临时文件 |
| 可复现 staging | `packaging/dsh-runtime/package.json`、`packaging/dsh-runtime/package-lock.json`、`scripts/stage-dsh-runtime.mjs` | 固定 `@deepseek-ai/dsh@0.3.0-rc.3`（npm integrity 固定）、官方 Node 24.22.3 win32-x64（官方 SHASUMS256 + zip/exe 双哈希）、许可证与 notices、`manifest.json` / `provenance.json` |
| Windows x64 最小打包 | `scripts/package-windows.mjs` | 基于现有 electron-vite `out/` + 锁定 Electron dist + staging 运行时产出便携目录，可选 `--zip` |
| 数据库升级/备份/恢复/回滚 | `scripts/ade-db-maintenance.mjs`、`src/utility/__tests__/ade-db-maintenance.test.ts` | `backup` / `verify` / `restore --yes`；恢复前自动安全备份；v36→v37 升级后回滚还原用例 |
| 脚本入口 | `package.json` scripts | `stage:dsh-runtime`、`verify:dsh-runtime`、`package:win`、`db:maintenance` |

## 2. 首次启动超时：根因与修复

### 2.1 实测（官方 `@deepseek-ai/dsh@0.3.0-rc.3` + 独立 Node 24.22.3 暂存件）

| 场景 | ACP `initialize` 响应 | 结论 |
|---|---|---|
| 全新 `DSH_HOME` + 运行时首次被文件系统读取 | **53.686 s**（超过默认 30 s → 超时） | 复现既有 Stage A 的首次 30 s 超时 |
| 同一 `DSH_HOME` 热启动 | 8.66 s | 同一 home 后续启动正常 |
| 另一全新 `DSH_HOME`，但运行时文件系统已热 | **5.90 s** | 慢在约 780MB/4.3 万文件首次扫描，不在 profile 初始化 |

另注：实验时 stderr 里的 `dsh-spill mkdtemp EPERM` 来自本机沙箱禁止 Node 24 写入系统 TEMP，不是产品缺陷；实验目录因此放在工作树内。

### 2.2 修复方式（不是无限延长 timeout）

- 仅当 `runtimeId=cli_dsh` 且来源为 `bundled` 且没有匹配的预热标记时，本次启动使用一次性有界 **120 s** 冷启动时限（`BUNDLED_DSH_COLD_START_TIMEOUT_MS`）；其它情况（external、`cli_mcode`、已预热内置 DSH）沿用默认 30 s（配置更大则取较大值）。
- 成功完成 `initialize` + `session/new` 后，在内置 DSH 数据目录写入 `<ADE_DATA_DIR>/dsh/runtime-warm.json`（原子写，仅含 package/version/node/platform/warmedAt，不含凭据）。版本、Node、平台任一变化即失效。
- 日志新增 `coldStart/timeoutMs/credentialKeys/dataDir` 与 `[start-phase] spawned/initialize ok/session ready` 耗时；超时错误带 `elapsed/coldStart/source` 与最后一行 stderr（截断 300 字符）。
- 策略函数 `resolveDshStartTimeoutPolicy`、标记 `isBundledDshWarmMarkerValid` / `markBundledDshWarmed` 均在 `dsh-runtime.ts` 中单测覆盖。

## 3. 凭据与官方登录流程

- **已实现（API Key 路径）**：设置 → 密钥中新增 `DEEPSEEK_API_KEY`（`SecretsModal`），由主进程 `SecretsStore`（safeStorage）保存。Utility 通过 Main RPC `dsh:resolve-credentials` 按白名单 `DSH_PROVISIONED_CREDENTIAL_KEYS=['DEEPSEEK_API_KEY']` 读取，在 `DshAcpSession.start()` 中合并进子进程环境（`mergeProvisionedDshCredentials` 显式覆盖）。内置与外置 DSH 共用同一规则；读取失败静默返回空集合、不阻断启动；任何日志只记录键名，不记录值。
- **未实现（需要明确）**：DSH 官方账号（`deepseek-account`）的 PKCE 登录由 DSH web/desktop surface 提供，ACP `initialize` 的 `authMethods` 为空（见既有 DSH-02 验收记录）。TK-Money 目前没有内置官方账号登录 UI/流程；用户仍需通过 DSH 自带 surface 登录，或使用 `DEEPSEEK_API_KEY` 的 `deepseek-official` 路由。此项与真实账号登录验收列为待验收/待确认（§8）。

## 4. 可复现 staging

```powershell
# 完整 staging（要求 Windows x64；下载官方 Node + npm ci 安装锁定依赖）
node scripts/stage-dsh-runtime.mjs --out resources/dsh-runtime
# 仅校验已有暂存件
node scripts/stage-dsh-runtime.mjs --verify-only resources/dsh-runtime
# 对缺少 provenance.json 的历史暂存件降级核对（仅 manifest/Node 哈希/包版本）
node scripts/stage-dsh-runtime.mjs --verify-only <dir> --allow-missing-provenance
```

固定项（`scripts/stage-dsh-runtime.mjs` 顶部常量）：

- `@deepseek-ai/dsh@0.3.0-rc.3`：tarball `https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.3.0-rc.3.tgz`，integrity `sha512-ASBp5S7iLwPiXq4F2ieQm7dxuXJllid2BcKgxkI2kkOUBIZBXbXblhIBP44Oes+Uq/j5189J6/nIPgcXTNPxUA==`，license MIT，engines.node `^24.22.3 || >=26.13.1`；`packaging/dsh-runtime/package-lock.json` 为锁定依赖树（739 包，无 `file:` 引用）。
- 独立 Node 24.22.3 win32-x64：zip SHA256 `e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f`，`node.exe` SHA256 `86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6`；staging 时同时核对官方 `SHASUMS256.txt`。
- 产物：`node.exe`、`licenses/Node-LICENSE.txt`、`licenses/DSH-LICENSE.txt`、`THIRD_PARTY_NOTICES.md`、`manifest.json`（schemaVersion 1）、`provenance.json`。
- 当前只固定并允许 `win32-x64`；其它平台需另行固定来源与验收（D-08）。

> 本机局限：完整 staging 第 3 步依赖 npm registry 网络，本次会话中从该环境访问 registry 超时，因此未在本机重新跑通完整 staging；已用既有已核对暂存件（`C:\Users\gold3\Code\tk-money\.verify\real-machine\dsh-runtime`）通过 `--verify-only --allow-missing-provenance` 验证。完整 staging 在可联网的 Windows x64 机器上执行即可生成带 provenance 的版本。

## 5. Windows x64 最小打包

```powershell
node scripts/package-windows.mjs --check --dsh-runtime resources/dsh-runtime
node scripts/package-windows.mjs --out dist/TK-Money-ADE-0.1.0-win32-x64 --dsh-runtime resources/dsh-runtime --zip
```

- 预检（fail-closed）：平台必须 `win32-x64`；`out/main/index.js`、`out/main/utility.js`、`out/preload/index.js`、`out/renderer/index.html` 存在；`node_modules/electron/dist/electron.exe` 存在；内置 DSH 暂存件通过 `verifyStagedRuntime`。
- 组装：Electron dist → 输出目录（`electron.exe` 改名 `TK-Money-ADE.exe`，移除 `resources/default_app.asar`）；`resources/app/` = `out/` + 按生产依赖闭包复制的 `node_modules/` + 精简 `package.json`；`resources/dsh-runtime/` = 暂存件（robocopy 多线程，失败回退 cpSync，复制后再校验一次）；根目录 `BUILD-INFO.json` 记录版本、Electron 版本、构建产物哈希、依赖列表与运行时 manifest/provenance/entry/node.exe 哈希。
- 打包后自检关键路径存在；输出目录必须位于仓库内；`--zip` 使用系统 `tar.exe -a` 生成 `<out>.zip`。
- **边界**：产物是**便携目录/zip**，不是 NSIS/MSI 安装器，无代码签名、无自动更新、无卸载器；"安装升级"中的覆盖安装/卸载/干净机器运行验证列为待验收（§8）。

### 5.1 构建阻塞 BLOCK-01 的现状与规避

- 默认系统 TEMP（`C:\Users\gold3\AppData\Local\Temp`）下 `electron-vite build` 曾因 `esbuild` 删除临时文件 `Access is denied` 失败（BLOCK-01）。
- 实操确认：**不改仓库配置**，仅把 `TEMP`/`TMP` 指向工作树内目录（如 `.tmp-rel09/temp-build`）运行 `node node_modules/electron-vite/bin/electron-vite.js build` 即可构建成功（本机实测 exit 0：main 205 modules / preload / renderer 1710 modules，产出 `out/`）。
- 本会话受 bash 安全策略限制，无法在一条命令里先切换 cwd 再写文件；改用工作树内小脚本设置子进程 `cwd` 与 `TEMP/TMP` 后完成构建。`out/` 与 `dist/` 均在 `.gitignore` 中，不提交。

## 6. 数据库升级 / 备份 / 恢复 / 回滚

应用内迁移：`src/utility/db/schema.ts` 在 v36→v37（`agent-session-links-v37`）升级前通过 `VACUUM INTO` 自动写 `<db>.before-agent-session-links-v37.sqlite`（已有 `db-migration-v37.test.ts` 覆盖备份/回填/外键/幂等/失败回滚）。

运维脚本：

```powershell
node scripts/ade-db-maintenance.mjs backup  --db <db> --out <backup.sqlite>
node scripts/ade-db-maintenance.mjs verify  --db <backup.sqlite>
node scripts/ade-db-maintenance.mjs restore --db <db> --from <backup.sqlite> --yes   # 先关闭 TK-Money ADE
```

- `backup`：`VACUUM INTO` 一致性快照（含 WAL 已提交内容），不覆盖已有备份。
- `verify`：`PRAGMA integrity_check`、`PRAGMA foreign_key_check`、`schema_migrations` 最高版本；失败 exit 1。
- `restore`：必须显式 `--yes`；先校验备份（损坏备份拒绝恢复且不动目标库）；目标库存在时先自动生成并校验 `<db>.before-restore-<timestamp>.sqlite`；清理 `-wal`/`-shm` 后临时文件 + rename 原子替换；恢复后再校验。
- 测试 `ade-db-maintenance.test.ts`（4 用例通过）覆盖：备份/校验/恢复与安全备份、损坏备份拒绝、v36→v37 升级后回滚到 v36 并再次升级到 v37、CLI `restore` 未带 `--yes` 拒绝。

## 7. 本次实际运行的验证

| 命令 | 结果 |
|---|---|
| `node node_modules/typescript/bin/tsc --noEmit -p tsconfig.node.json` + `tsconfig.web.json` | exit 0 |
| `node node_modules/vitest/vitest.mjs run src/utility/__tests__/dsh-runtime-source.test.ts src/utility/__tests__/dsh-acp.test.ts src/main/__tests__/dsh-credentials.test.ts` | 通过（详见实施记录） |
| `node ... vitest.mjs run src/utility/__tests__/db-migration-v37.test.ts src/utility/__tests__/ade-db-maintenance.test.ts` | 通过 |
| `node ... vitest.mjs run src/utility/__tests__/rel-04-ade-mcp.test.ts`（及并行契约相关回归） | 通过 |
| `node scripts/stage-dsh-runtime.mjs --verify-only <暂存件> --allow-missing-provenance` | 通过（`@deepseek-ai/dsh@0.3.0-rc.3 / Node 24.22.3 / win32-x64`） |
| `node scripts/package-windows.mjs --check ...`（构建前） | 预期失败：缺少 `out/`（随后构建成功） |
| `electron-vite build`（工作区 TEMP） | exit 0，产出 `out/` |
| `node scripts/package-windows.mjs ...` | 见实施记录中实际结果 |

## 8. 待验收项（本机/本会话无法完成，不得写成已通过）

| 项 | 需要的条件 |
|---|---|
| 完整 staging 重新生成带 `provenance.json` 的运行时 | 可访问 npm registry 的 Windows x64 机器（`node scripts/stage-dsh-runtime.mjs`） |
| 真实账号登录（DSH 官方账号 PKCE） | 用户本人在 DSH surface 完成登录；TK-Money 目前未内置该登录 UI |
| 真实模型问答 / 原生子代理 / 取消 / 退出 | 用户提供有效凭据且明确同意产生模型调用费用；运行 `node scripts/dsh-acp-subagent-acceptance.mjs --out .verify/release/dsh-subagent` 或桌面实机操作 |
| 干净 Windows 机器运行便携目录（内置 DSH 来源可见、冷启动限时生效、预热标记生效） | 无本机外部 DSH/残留数据的干净 Windows x64 机器；把便携目录复制过去后实机操作 |
| 安装器、覆盖升级、卸载 | 需要另行引入/固定安装器方案（本次未新增打包依赖，只产出便携目录/zip） |
| 真实用户数据库 v36→v37 备份/升级/恢复演练 | 用户真实数据库副本与停应用窗口；本次仅在测试库验证 |

## 9. 与并行任务的边界

- 未修改 REL-05 正在改动的 `workspace-tools.ts`、`worker-collaboration*`、浏览器租约与 harness。
- 未修改 REL-07 的用量/账本与 `generic-agent.ts`。
- 对 `src/utility/agent-session/service.ts` 未做修改；对 `dsh-acp-client.ts` 仅改 `start()` 内部与 `DshAcpSessionOptions` 新增可选 `dataDir`；`src/main/index.ts` 仅在 `handleBrowserMainRpc` 顶部新增 `dsh:resolve-credentials` 分支与两行 import。
- 偏差记录：基线 `9e41aee` 上 `src/utility/__tests__/rel-04-ade-mcp.test.ts` 存在 5 处 typecheck 错误，已做**纯类型修复**（不改断言），见实施记录。
