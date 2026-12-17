# TK-Money DSH-01 第一轮实现：DSH 来源解析、数据目录隔离与最小打包路径

- 日期：2026-12-17
- 分支：`feat/dsh-01-runtime-source`（基于 `main@82914b1`）
- 状态：**DSH-01 第一轮最小实现；AT-01 尚未通过**。没有完整安装器，没有随包暂存真实 DSH 运行时，也没有用内置布局跑过真实 Session。
- 边界：只做 DSH-01；没有实现 DSH-02/03/04，没有改 HC-09/HC-16 门禁，没有删除外部 DSH 路径。

## 1. 本轮完成什么

| 项 | 实现 | 验证程度 |
|---|---|---|
| 来源类型与选择 | `bundled`（TK-Money 自带固定版本）/ `external`（已安装桌面版或 PATH/npm），`auto` 默认优先内置；`TK_MONEY_DSH_SOURCE=auto\|bundled\|external` | 单测 + 注入的临时 bundled 布局探测（mocked 入口只是打印版本） |
| 固定版本 | `BUNDLED_DSH_VERSION = '0.3.0-rc.3'`，`@deepseek-ai/dsh`；`engines.node = ^24.22.3 \|\| >=26.13.1` | 官方包 `package.json` + npm registry 元数据核对 |
| 内置候选校验 | `manifest.json`（schemaVersion/package/version/node/platform/entry/nodeExecutable）+ 入口与 Node 文件存在性 + 相对路径防逃逸 | 单测覆盖缺 manifest、坏 JSON、版本/Node/平台不匹配、缺文件、路径逃逸 |
| 失败关闭 | 候选目录存在但校验失败 → `available:false`、`source:'bundled'`、note 写明原因；**不调用外部查找** | 单测断言 `findExternal` 未被调用 |
| 外部来源可见 | 无内置候选时 `auto` 才退到 external；`RuntimeInfo.source='external'`、note 写明“未暂存内置”，ACP 日志 `source=external` | 单测 + 原有外部检测回归 |
| 界面 | `RuntimeInfo.source?`（可选字段，旧 fixture 兼容）；`AuditDrawerModal` 显示“TK-Money 内置 / 外部 DSH”徽标与原版本号；内置不可用时显示“内置不可用” | renderer helper 单测；未做真实窗口点击验收 |
| 启动隔离 | 内置 DSH 的 `DSH_HOME` / `DSH_AGENTS_HOME` 固定在 `ADE_DATA_DIR/dsh/` 下；内置命令走环境白名单；外部 DSH 仍继承原环境 | 单测 + mock ACP 子进程实际读回环境 |
| 最小打包路径 | 目录约定 + manifest 约定 + dev/packaged 路径接线 + 明确的安装器缺口 | **没有真实暂存、没有安装包验证；AT-01 未过** |

## 2. 已核对的约束（2026-12-17，本机）

- 安装的桌面版是 DeepSeek Harness 0.3.0-rc.3；其 `resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json`：`version: "0.3.0-rc.3"`、`engines.node: "^24.22.3 || >=26.13.1"`、`license: "MIT"`。
- 官方 npm registry 对 `@deepseek-ai/dsh@0.3.0-rc.3` 返回：`license: MIT`、`engines.node: ^24.22.3 || >=26.13.1`、`dist.integrity: sha512-ASBp5S7iLwPiXq4F2ieQm7dxuXJllid2BcKgxkI2kkOUBIZBXbXblhIBP44Oes+Uq/j5189J6/nIPgcXTNPxUA==`。这只作为固定版本的溯源记录；真实暂存时还应记录生成的 lockfile 与第三方 notices。
- TK-Money `package.json` 声明 `electron: ^35.0.2`，当前工作区安装的是 **Electron 35.7.5**；实测 `ELECTRON_RUN_AS_NODE=1 electron.exe -p process.versions.node` 输出 **22.16.0**（系统 `node --version` 为 v22.19.0）。两者都不满足 DSH 的 Node 引擎要求，不能假设 Electron 自带 Node 可以直接启动内置 DSH。
- 本机桌面版另带官方 Node **24.22.3**（`resources/runtime/primary-runtime/dependencies/node/bin/node.exe`，约 94 MB），说明“独立 Node 运行时 + 官方 npm 包”是可行的最小方向；但把它直接当安装器方案仍属未验证。
- 仓库**没有** electron-builder / @electron-forge / electron-packager / extraResources 配置；`electron.vite.config.ts` 只有 `build`，`pnpm run build` 是 `electron-vite build`，只产出 `out/`，不会生成安装器或复制额外资源。因此本轮不能诚实地宣称已有内置发行包。

## 3. 来源解析

实现：`src/utility/runtime/dsh-runtime.ts`（解析、manifest 校验、环境白名单）与 `src/utility/runtime/cli-detector.ts`（外部 DSH 查找、RuntimeInfo 探测）。

- `resolveDshRuntime()` 是纯解析（不 spawn、不建目录），依赖通过参数注入（`findExternal`、`bundledRoot`、`dataDir`、`env`），因此可单测。
- 首选工具：`runtime/` 下的 `source` 是 `RuntimeSource = 'bundled' | 'external'`；`RuntimeInfo.source` 可选，只有 cli_dsh 填。
- 来源偏好：`TK_MONEY_DSH_SOURCE`，空值/`auto` → auto，`bundled` → 只用内置，`external` → 明确选择外部；非法值 → 不可用（source 为空、note 报配置错误），不会悄悄按 auto 处理。

决策表（`TK_MONEY_DSH_SOURCE` 为空或 auto）：

| 内置候选目录 | 结果 |
|---|---|
| 存在且 manifest/入口校验通过 | `bundled`；命令 = 内置 `nodeExecutable` + `entry`，`envPolicy:'isolated'`，`dshVersion` 为固定版本 |
| 存在但校验失败 | 不可用，`source:'bundled'`，报出具体原因；**不查找/不回退 external** |
| 不存在 | 走原有 external 查找（桌面版 → PATH/npm）；`source:'external'`，note 写明“未暂存 TK-Money 内置 DSH”；`autoFallbackToExternal:true` |

显式 `bundled`：即使候选不存在也只报未暂存，不查 external。显式 `external`：即使内置可用也跳过它。外部 DSH 的原有桌面版/PATH/npm 顺序与启动参数不变。

探测（`probeDshRuntime`）：bundled 的 `--version` 必须成功且与 manifest 固定版本一致才 `available:true`；不一致/失败 → `available:false` 并保留固定版本号说明，不回退。external 维持原有探测语义（超时容忍、fallback package.json），只在 note 末尾追加来源说明。ACP 启动日志新增 `source=bundled|external`（内置再加 `version=0.3.0-rc.3`）；内置不可用时 `DshAcpSession.start()` 抛出解析出的具体原因。

来源的真实含义：

- `bundled`：TK-Money 自己暂存/随包分发的固定版本 DSH（独立 Node + 官方 `@deepseek-ai/dsh@0.3.0-rc.3`）。
- `external`：本机原有 DeepSeek Harness 桌面版或 PATH/npm 的 dsh。旧的 `resolveBundledDsh()` 实际查的就是它，已改名为 `resolveExternalDshDesktopCommand()`，不再叫作 bundled。

## 4. 内置 runtime 的目录与 manifest 约定

暂存根目录（`defaultBundledDshRoot`）：

1. `ADE_DSH_RUNTIME_DIR` 环境变量（主进程注入；测试可用）；
2. 否则 `<process.resourcesPath>/dsh-runtime`（打包后）；
3. 否则 `<cwd>/resources/dsh-runtime`（直接跑 Node/测试）。

主进程按 `app.isPackaged ? join(process.resourcesPath,'dsh-runtime') : join(app.getAppPath(),'resources','dsh-runtime')` 传给 utility 进程；该目录被 `.gitignore` 忽略，**不提交真实二进制**。

建议的暂存布局（校验器只依赖 manifest 里的相对路径，不依赖固定子目录名）：

```text
resources/dsh-runtime/                  # gitignored（仅本机暂存/打包时存在）
  manifest.json
  runtime/
    node/node.exe                       # 官方 Node 24.22.3（win-x64）；其它平台按 platform 字段
    dsh/node_modules/@deepseek-ai/dsh/lib/bin.js
    dsh/node_modules/...                # 官方包的运行时依赖 + 许可证/notices/lockfile
```

`manifest.json`（schemaVersion 1）：

```json
{
  "schemaVersion": 1,
  "package": "@deepseek-ai/dsh",
  "version": "0.3.0-rc.3",
  "node": "24.22.3",
  "platform": "win32-x64",
  "entry": "runtime/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js",
  "nodeExecutable": "runtime/node/node.exe"
}
```

校验规则（`inspectBundledDsh`）：根目录存在、`manifest.json` 是合法对象；`schemaVersion===1`；`package==='@deepseek-ai/dsh'`；`version` 精确等于 `BUNDLED_DSH_VERSION`；`node` 满足 `^24.22.3 || >=26.13.1`；`platform===<process.platform>-<process.arch>`；`entry`/`nodeExecutable` 是根内相对路径（拒绝绝对路径和 `..` 逃逸）；两个文件存在且是文件。**任一失败都是 fail-closed。** 校验器只静态核对，不验证二进制哈希/签名或真实 `--version`（后者由探测做，且当前没有真实暂存件可测）。

ACP 实际启动形态：`<内置 nodeExecutable> <entry> --profile acp`（`--profile acp` 仍来自 `ACP_LAUNCH_PROFILES.cli_dsh`）。

## 5. 启动配置与数据目录隔离（官方机制）

依据安装包 0.3.0-rc.3 的源码/文档：

- `@deepseek-ai/dsh-home-paths/src/index.ts`：`resolveDshHome()` 的优先级为显式参数 → `DSH_HOME`（非空非纯空白）→ `~/.dsh`；harness 的全部用户数据放在这一个根下（profiles、sessions、凭据、storages 等）。`DSH_AGENTS_HOME` 是独立的共享 agent 配置根（默认 `~/.agents`，读用户级 `AGENTS.md` 与 skills）。
- `@deepseek-ai/dsh-official-bundles/src/bundles.ts`：`acp` 是随附模板（`@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-acp-app`）；`@deepseek-ai/dsh-app-boot/src/profile.ts` 的 `loadProfile()` 会在 `$DSH_HOME/profiles/<name>` 缺失时用该模板初始化并 `mkdirSync(..., {recursive:true})`。所以给一个全新 `DSH_HOME` 后直接 `--profile acp` 会首次创建 profile。
- 已做的**非捆绑实测**：设临时 `DSH_HOME`（和 `DSH_AGENTS_HOME`）后运行本机**外部桌面版** `dsh --profile acp --dump-config`，退出码 0、dump 26374 字节；临时 home 下出现 `profiles/acp/{cordis.patch.yml,cordis.yml,package.json,pnpm-workspace.yaml}`。这只证明该版本确实按 `DSH_HOME` 定位/初始化随附 profile，**不证明**内置 npm 布局、独立 Node 24.22.3、真实 ACP Session 可用（AT-01 未过）。

本轮实现：

- bundled 命令的 `env` 固定注入：`DSH_HOME=<ADE_DATA_DIR>/dsh/home`，`DSH_AGENTS_HOME=<ADE_DATA_DIR>/dsh/agents`（`ADE_DATA_DIR` 未设时退回 `<cwd>/.ade-data`）。不把 `ADE_DATA_DIR` 本身、数据库路径或应用 secrets 传给 DSH。
- external 不注入这套目录，继续沿用旧行为（外部 DSH 自己的 `~/.dsh` 或宿主已设的 `DSH_HOME`）。
- 子进程环境由 `buildCliSpawnEnv()` 统一构造：
  - `envPolicy:'isolated'`（bundled）：只复制白名单宿主变量（Windows：`Path/SystemRoot/WINDIR/SystemDrive/ComSpec/PATHEXT/TEMP/TMP/USERPROFILE/APPDATA/LOCALAPPDATA/ProgramFiles*/ProgramData/处理器架构/OS…`；POSIX：`PATH/HOME/USER/SHELL/TMPDIR/LANG/LC_*/TZ…`；两边都含 DSH 官方文档认可的 `HTTP(S)_PROXY/ALL_PROXY/NO_PROXY`、`NODE_EXTRA_CA_CERTS`、`SSL_CERT_FILE`、`NODE_USE_ENV_PROXY`、`DSH_TELEMETRY_DISABLED`），再覆盖受控 `DSH_HOME/DSH_AGENTS_HOME`。
  - 明确**不继承**：`DEEPSEEK_API_KEY`/`OPENAI_API_KEY` 等 provider 密钥、`ADE_DATA_DIR`/`ADE_SKILLS_DIR`、`DATABASE_URL`、`NODE_OPTIONS`、`COMPUTERNAME`、宿主 `DSH_HOME`/`DSH_AGENTS_HOME`、任意 `DSH_*` 宿主配置等。
  - 未设 `envPolicy`（external 与既有其他 CLI）：仍是 `{...process.env, ...cmd.env}`，不改变外部行为。
- 注意：按 DSH 官方 network-proxy 文档，`HTTP(S)_PROXY` URL 允许内嵌代理凭据，属于有意转发的网络配置；其它 provider 凭据没有透传。**内置 DSH 的登录/凭据供给本轮没有实现**（全新空 `DSH_HOME` 没有凭据），不应宣称可无人值守运行。
- 这**不是**沙箱：DSH 仍以当前用户权限运行，会读工作目录 `.env`/`AGENTS.md`，子进程/工具权限、隔离与全树预算属于 HC-09/HC-16 及 DSH-04/05，未在本轮验证。

## 6. 当前仓库条件下可落地的最小打包路径（尚未执行完）

1. 在 `resources/dsh-runtime/`（gitignored）暂存官方 npm 包及锁定依赖：在 `runtime/dsh` 下安装 `@deepseek-ai/dsh@0.3.0-rc.3` 的精确版本、生成并保留其 lockfile；核对 npm integrity（见 §2），附 MIT LICENSE 与全部第三方 notices。
2. 放入官方 Node **24.22.3**（当前目标 win32-x64，解压官方 `node-v24.22.3-win-x64.zip` 的 `node.exe` 与 LICENSE）到 `runtime/node/node.exe`。
3. 按 §4 写 `manifest.json`。可用新增的解析器自检：暂存后启动 app 看 `cli_dsh.source==='bundled'` 或直接调用 `resolveCliDshRuntime()`（并跑真实 `--version`）。
4. `pnpm run build` 之后，当前只有 `out/`；发给用户的安装器需要引入一个打包工具（本仓库目前没有），并在其配置中把 `resources/dsh-runtime/` 复制到安装目录的 `resources/dsh-runtime/`（即 `process.resourcesPath/dsh-runtime`）。本轮没有添加第二个打包工具，也没有验证 asar/extraResources/签名/杀软/平台权限。
5. 在**无全局 dsh、无已安装 DeepSeek Harness 桌面版**的干净机器/VM 上安装并验证：来源 bundled、版本 0.3.0-rc.3、真实启动命令与真实 ACP Session（之后才进入 DSH-02）。这一步是 AT-01 的门槛，**未做，未通过**。

## 7. 实际执行的验证

因为 worktree 的 `node_modules` 是指向主工作区的 junction，直接 `pnpm run typecheck` / `pnpm test` 会触发 pnpm 的 deps 检查并尝试 `pnpm install`（报 `ERR_PNPM_UNSAFE_MODULES_DIR` 后退出 1）。按约束**没有**运行、也没有绕过安装；改用同一 junction 内的本地二进制：

- `node node_modules/typescript/bin/tsc --noEmit -p tsconfig.node.json` → 退出 0
- `node node_modules/typescript/bin/tsc --noEmit -p tsconfig.web.json` → 退出 0
- `node node_modules/vitest/vitest.mjs run src/utility/__tests__/dsh-runtime-source.test.ts` → 15 passed
- `node node_modules/vitest/vitest.mjs run src/utility/__tests__/cli-script-host.test.ts src/utility/__tests__/cli-detection-cache.test.ts src/utility/__tests__/dsh-session.test.ts src/utility/__tests__/dsh-acp.test.ts src/utility/__tests__/mcode-acp.test.ts` → 5 files / 39 passed
- `node node_modules/vitest/vitest.mjs run src/utility/__tests__/cli-runtime.test.ts` → 34 passed
- `node node_modules/vitest/vitest.mjs run src/renderer/src/components/chat/agent-switcher-helpers.test.ts` → 34 passed
- `node node_modules/vitest/vitest.mjs run src/renderer` → 25 files / 285 passed
- `node node_modules/vitest/vitest.mjs run src/utility/__tests__/agent-session-service.test.ts src/shared/__tests__/runtime-adapter-capability.test.ts` → 2 files / 28 passed
- 上述相关文件的合并复跑（10 files：`dsh-runtime-source`、`cli-runtime`、`cli-script-host`、`cli-detection-cache`、`dsh-session`、`dsh-acp`、`mcode-acp`、renderer 的 `agent-switcher-helpers`、`agent-session-service`、`runtime-adapter-capability`）→ **10 files / 150 passed**
- 真实安装的 `dsh --version` → `0.3.0-rc.3`；临时 `DSH_HOME` 下 `dsh --profile acp --dump-config` → 退出 0，临时目录生成 `profiles/acp/*`（见 §5）。
- **未做**：`pnpm test` 全量、`pnpm run build`、真实安装包、真实内置布局、真实模型/ACP Session、跨平台；这些不构成本轮通过项。

## 8. 未验证 / 阻塞（诚实清单）

- **AT-01 未通过**：没有安装器/随包分发，没有干净无全局 DSH 环境实测；只能证明“来源解析 + 暂存校验约定 + 外部路径回归”，不能证明“应用内 DSH 可启动”。
- 内置 staged 布局尚未用真实 `@deepseek-ai/dsh@0.3.0-rc.3` + Node 24.22.3 运行；npm 布局下 bundle 解析/首次初始化、真实 `--version`、ACP session/new、prompt、取消、退出回收均未验证。
- 真实 Node 24.22.3 可执行文件的版本/哈希/签名未在运行时校验（本轮只检查 manifest 中声明的 node 满足 engines、文件存在）；包哈希/许可证/notices 还没有真实锁入暂存件。
- 凭据供给（账号登录/安全存储/显式配置）、代理下的实际访问、子代理权限与工具隔离、全树用量与预算、取消/恢复等属于后续 DSH-02+ 或 HC-09/HC-16，未验证，不宣称。
- UI 只做了 helper 单测；没有在 Electron 窗口中实际点击“重新探测本机 CLI”检查文案。

## 9. 主代理验收时该看什么

1. `src/utility/runtime/dsh-runtime.ts`：来源决策表、版本常量、manifest 校验、`DSH_HOME/DSH_AGENTS_HOME`、环境白名单。
2. `src/utility/runtime/cli-detector.ts`：`resolveCliDshRuntime`、`probeDshRuntime`、旧桌面查找改名、`buildCliSpawnEnv`。
3. `src/utility/runtime/dsh-acp-client.ts`：启动改用带来源解析与 `buildCliSpawnEnv`，日志有 `source/version`。
4. `RuntimeInfo.source`（`src/shared/contracts.ts`）与 `AuditDrawerModal` / `runtimeSourceBadge`。
5. 测试：`src/utility/__tests__/dsh-runtime-source.test.ts`（含 fail-closed、不回退断言、环境隔离、临时 bundled 探测）、`dsh-session.test.ts` 的隔离子进程测试。
6. 本文件 §6/§8：实际缺口，不要把 DSH-01 第一轮当成 AT-01 已过。
