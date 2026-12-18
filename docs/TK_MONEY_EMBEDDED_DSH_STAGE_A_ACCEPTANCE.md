# TK-Money 内置 DSH 第一轮迭代验收记录（Stage A / DSH-01 + DSH-02 + MCP 接入预研）

- 日期：2026-12-17
- 验收者：主代理（lead），独立复跑；子代理的原始结果另见 DSH-02 验收文档
- 主基线：`main@82914b1`
- 集成分支：`feat/dsh-stage-a-integration`（验收代码基线 `4ead1c5`；本文档与收口修正随后提交）
- 范围：[RFC V0.1](./TK_MONEY_EMBEDDED_DSH_GOAL_ORIENTED_ORCHESTRATION_RFC_V0.1.md) §7 A 阶段（DSH-01、DSH-02）+ §7.1 的 MCP 注入接入预研
- **结论：A 阶段门禁未通过**。不能据此进入 B 阶段（Task/Run 分派、业务 MCP/权限）。DSH-01 是脚手架，AT-01 未通过；DSH-02 的 AT-02 主路径通过，但取消覆盖子树失败；DSH-04 仅完成客户端传参。**同日真机复验见 §7**：真实 Electron 窗口的外部 DSH 路径通过；手动 staging 的内置 DSH 冷启动 30s 超时，warm 启动后成功问答。

## 1. 结论总表

| 项 | 结果 | 依据 |
|---|---|---|
| DSH-01 来源解析 / 隔离 / 可见性（代码与单测） | **部分通过（脚手架，真机 UI 已验证，见 §7）** | 16 个单测（含新增 timeout fail-closed）；`pnpm run typecheck` 通过；本机实测报告 `source=external`、版本 `0.3.0-rc.3`；真机 UI 显示来源 |
| DSH-01 AT-01：无外部 DSH 的干净安装环境 | **未通过（已真机复验，见 §7）** | 手动 staging 后来源显示与 warm ACP 通过，但首次 start 30s 超时；仍无安装器与干净环境实跑 |
| DSH-02 AT-02 / 真实原生 Subagent 主路径 | **通过** | 真实 DSH `0.3.0-rc.3` + 真实模型 `deepseek-account/deepseek-flash`；2 个原生子 Agent 并发完成（独立复跑：overlap 581 ms；根等待 1,028 ms） |
| DSH-02 扩展：`session/cancel` 覆盖子树（DSH-06 / AT-08 相关） | **未通过** | cancel 只结算根 turn；+4.5 s 后两个子会话仍未结束，`session/close` 开始后约 10 ms 才 `turn/end` |
| ACP usage 是否覆盖全树（DSH-05 相关） | **未通过 / 缺口确认** | ACP 只有 `usage_update {used,size}`（根上下文占用）；prompt 响应无 usage 字段；子会话用量不在 ACP 中 |
| DSH-04 预研：`mcpServers` 透传（new/resume/回退 new） | **通过（仅客户端传参）** | 24 个 ACP 相关用例通过（含新增 5 个）；未做宿主 MCP server、授权、真实 DSH MCP 端到端 |
| 类型检查 | 通过 | `pnpm run typecheck`（node + web）exit 0 |
| 构建 | 通过（需 worktree 本地 TEMP） | 默认 TEMP 下 esbuild 清理临时文件 `Access is denied`；换 workspace 内 TEMP 后 `pnpm run build` 成功 |
| 全量回归 | **首次 1 个超时；第二次全量通过** | 首次：140 文件，1 failed / 139 passed；1337 用例：1 failed / 1335 passed / 1 skipped。失败为 `db-migration-v31` 5s 超时；单独复跑 2/2 通过；之后第二次全量：140 文件全过，1337 passed / 1 skipped（1338），490.12 s |

> **不能把“AT-02 主路径通过”写成“DSH-02 / A 阶段通过”。** 取消与全树用量是 RFC §4.4、DSH-06、AT-08、DSH-05 的前置事实，本次实测是否定的。

## 2. 主代理实际运行的命令与结果

### 2.1 定向回归（集成后）

```powershell
$env:pnpm_config_verify_deps_before_run='false'
pnpm test src/utility/__tests__/dsh-runtime-source.test.ts src/utility/__tests__/cli-runtime.test.ts `
  src/utility/__tests__/cli-script-host.test.ts src/utility/__tests__/cli-detection-cache.test.ts `
  src/utility/__tests__/dsh-session.test.ts src/utility/__tests__/dsh-acp.test.ts `
  src/utility/__tests__/mcode-acp.test.ts `
  src/renderer/src/components/chat/agent-switcher-helpers.test.ts `
  src/utility/__tests__/agent-session-service.test.ts
```

结果：**9 个文件 / 148 个用例通过**（69.59 s）。之后增加了 timeout fail-closed 用例并单独运行通过（见 §2.4）。

### 2.2 类型检查与构建

- `pnpm run typecheck`：exit 0（`tsc --noEmit -p tsconfig.node.json` 与 `tsconfig.web.json` 均无诊断）。
- `pnpm run build`：默认系统 TEMP 下两次失败于 `[vite:esbuild-transpile] remove C:\Users\gold3\AppData\Local\Temp\esbuild-...: Access is denied`（环境/文件权限，非代码编译错误）。
  - 用工作区内 `.tmp-build-temp` 作为 `TEMP`/`TMP` 后成功：main 193 modules、preload 24.07 kB、renderer 1709 modules。
  - `.tmp-build-temp` 仅用于本轮，不提交。

### 2.3 全量回归

```powershell
$env:pnpm_config_verify_deps_before_run='false'; pnpm test
```

首次结果（440.12 s）：**140 个测试文件：139 passed / 1 failed；1335 passed / 1 failed / 1 skipped（1337）**。

唯一失败：`src/utility/__tests__/db-migration-v31.test.ts` → `v29 升级到 v31...` 在负载下超过默认 5000 ms（`Test timed out in 5000ms`）。立即隔离复跑：

```powershell
$env:pnpm_config_verify_deps_before_run='false'; pnpm test src/utility/__tests__/db-migration-v31.test.ts
```

结果：**2/2 通过**（1.25 s；首用例 681 ms）。因此记为“与负载相关的既有时序用例超时，单独复跑通过；全量仍不能记作全绿，未修改该测试的超时”。

在 timeout fail-closed 修正和文档提交之后，又运行了一次完整全量（`pnpm test --reporter=dot`，后台任务 `pwsh-db57ad5e235c4698`，开始于 17:15:38）：**exit 0；140 个测试文件全部通过；1337 passed / 1 skipped（1338）；490.12 s**。这次结果包含新增的 timeout fail-closed 用例（所以总数比首次多 1）。首次的超时仍未在测试侧修复，记为负载相关的既有时序问题；以第二次全量通过作为本轮最终回归结果。

### 2.4 主代理对 DSH-01 timeout 分支的验收修正

审阅发现 `probeDshRuntime` 对 bundled 的 `--version` 超时分支返回了 `available: Boolean(resolved.resolvedPath)`（即可能为 true），与设计文字“`--version` 必须成功且等于固定版本才 available:true”不一致。已在集成分支改为 `available: false` 并在 note 写明“固定版本无法确认，按不可用处理（未回退到外部 DSH）”，补 `treats a timed-out bundled --version probe as unavailable without external fallback` 用例；该用例单独运行通过（1 passed / 15 skipped，14.0 s）。此前 15 个 DSH-01 用例均已通过。

### 2.5 DSH-01 本机真实来源探测（临时用例，已删除）

临时 vitest 用例调用 `resolveCliDshRuntime()` / `detectInstalledRuntimes({force:true})`：

- `source: "external"`、`preference: "auto"`、`autoFallbackToExternal: true`；
- `available: true`、`version: "0.3.0-rc.3"`、解析路径 `...\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`；
- note 明确“未暂存 TK-Money 内置 DSH（固定 0.3.0-rc.3）；当前使用本机外部 DSH”。

这验证了“不把外部桌面版伪装成内置”和来源可见；**不是 AT-01 的干净内置环境验证**。

### 2.6 DSH-02 主代理独立复跑（真实 DSH + 真实模型）

```powershell
node scripts/dsh-acp-subagent-acceptance.mjs `
  --out .verify/dsh-02-subagent-acceptance/2026-12-17-lead --force
```

- 实际退出码：**1**（预期：脚本在扩展取消检查失败时返回 1）
- `verdict=partial`，`at02Verdict=pass`，`extendedVerdict=fail`
- 28 项检查：**27 pass / 1 fail / 0 skipped**
- 根会话：`3831d5ce-3240-4939-b1e6-b0875284fec2`；子会话：`2951be1e-689f-44df-8970-0d7fb974e847`（alpha）、`a2636384-c6e5-4c6b-91ef-fdbe90fbab32`（beta）
- 结果：`ALPHA-0BB5F27B:405`、`BETA-6F803733:437`；两个子会话 turn 重叠 **581 ms**；根 turn 结束比最后子会话结束晚 **1,028 ms**；主回合 `stopReason=end_turn`（4,791 ms）
- root 工具只有 2 个 `subagent`；子会话无工具；workspace 前后不变；permission 请求 0
- 取消场景：收到 2 个 `started subagent` 后发 `session/cancel`，根在 6 ms 后 `cancelled`；+4.5 s 两个子会话（`3296e89e-...`、`5c495ee2-...`）仍无 `turn/end`；`session/close` 开始后约 10 ms 才出现 `turn/end reason.kind=aborted, reason.reason.kind=parent`；close 后 stdin EOF 进程 exit 0
- 证据：[summary.json](../.verify/dsh-02-subagent-acceptance/2026-12-17-lead/summary.json)、[console.log](../.verify/dsh-02-subagent-acceptance/2026-12-17-lead/console.log)、`acp-transcript.jsonl`、`session-evidence.json`、`session-logs/`
- 与子代理首次真实运行（`8105973` 的 `.verify/.../2026-12-17`）结论一致：`at02=pass`、扩展取消失败。子代理完整报告见 [DSH-02 验收文档](./TK_MONEY_EMBEDDED_DSH_DSH_02_ACP_SUBAGENT_ACCEPTANCE.md)。

### 2.7 DSH-04 预研（仅 ACP 客户端传参）

- 提交：`ed79b73` + `a233dad`（`feat/dsh-04-acp-mcp-config`）
- 改动：`DshAcpSessionOptions.mcpServers`（stdio/http 本地类型）；`DshAcpRunOptions.mcpServers`；`session/new` 与 `session/resume`（含 resume 失败回退 new）使用同一份声明；默认仍 `[]`；`session/new` 失败写日志并原样抛错。
- 锁定 `@deepseek-ai/dsh-acp@0.3.0-rc.3` 的 ACP SDK 1.4.0 zod schema 把 stdio `args`/`env` 与 http `headers` 列为必填，缺字段会被 `vecSkipError` 静默丢弃；因此本地类型把这三项设为必填，调用方即使为空也应显式传 `[]`。
- 主代理运行 ACP 相关 3 文件 **24 个用例通过**：`dsh-acp.test.ts`、`dsh-session.test.ts`、`mcode-acp.test.ts`。
- **未做**：宿主 MCP server、工具实现、每会话/任务授权、真实 DSH 的 MCP 端到端、service/task-executor 注入 pass-through；因此 DSH-04 未开始验收。

## 3. 合并的提交

| 来源分支 | 提交 | 内容 |
|---|---|---|
| `feat/dsh-04-acp-mcp-config` | `ed79b73`、`a233dad` | ACP MCP 传参、测试、类型修正 |
| `feat/dsh-02-subagent-acceptance` | `8105973` | 真实 ACP 验收脚本、DSH-02 证据与文档 |
| `feat/dsh-01-runtime-source` | `8c7831d` | 来源/隔离/显示脚手架、测试、实现文档 |
| 集成 | `fd44fa2`、`4ead1c5` + 收口提交 | 合并、RFC 按实测回填、timeout fail-closed 修正、本验收记录 |

本轮只在本轮 worktree/分支中工作；未在 main 直接改代码。验收只证明上述已运行范围。

## 4. 本轮实测改变的计划事实

1. **`session/cancel` 不是子树取消。** 对 `0.3.0-rc.3`，要停住后代只能 `session/close`（会关闭整个根会话，是否满足取消语义待设计）或宿主按进程树兜底。RFC §1.2 的 README 静态概括已按实测回填并明确“DSH-06 / AT-08 未通过”。在解决前不能把取消能力宣称为覆盖子树。
2. **ACP usage 只是根会话上下文占用**（`usage_update {used,size}`，响应无 usage），不覆盖子会话；不能拿来当全树 token/成本或硬预算口径。需要全树用量时另查官方 SDK/插件或宿主可控路径。
3. **AT-02 主路径已由真实模型证据支持**（两次独立运行：子代理一次 + 主代理一次），不是静态文档推断。
4. **真实内置已手动 staging 真机跑通 warm，但冷启动失败且发行仍未完成。** 用官方 `@deepseek-ai/dsh@0.3.0-rc.3` + Node 24.22.3 手工 staging 到 `resources/dsh-runtime` 后，产品能识别 `TK-Money 内置` 来源并真实问答；但首次 start 在 30s 超时（见 §7）。还没有安装器、没有干净无外部 DSH 环境验收。
5. DSH-04 目前只是协议传参；在宿主 MCP 工具面/授权完成前不应向 panel/bot 会话默认注工具。

## 5. 未验证 / 跳过（诚实清单）

- AT-01 仍未通过：手动 staging 已做 `--version` / ACP / 新会话 / 真实问答（§7），但首次冷启动 30s 超时；无安装器、无干净无外部 DSH 环境、未做安装包构建，取消/回收未验证。
- DSH-01 内置布局的真实凭据是**手工复制**到临时 `DSH_HOME` 后完成问答（不是产品凭据供给）；代理未测试；安装/升级与部署路径未验证。
- 真机 UI 已用 Playwright `_electron` 驱动真实构建的 Electron 窗口做可见结果验收（设置卡、Agent 会话回复，见 §7）；未用 CUA 可访问性树做人工鼠标点击验收（CUA 应用访问授权超时）。
- 子代理权限上行/MCP 继承、全树用量/预算、取消/恢复、未知副作用对账、浏览器租约、DSH-03 及之后阶段；Claude Code/Antigravity 会话化、异构协作。
- 全量回归首跑有 1 个超时（单独复跑与第二次全量均通过）；未改该测试的超时设置，后续仍需留意负载下的时序敏感性。
- 未跑 `--launch dsh` 或 `--skip-cancel` 变体；DSH-02 脚本只做了默认 desktop 启动路径的真实验收。

## 6. 下一轮（建议顺序，不越过门禁）

1. **DSH-02 取消**：在 `0.3.0-rc.3` 上确定方案（例如任务取消时使用 `session/close` + 重新开会话；或宿主按进程树兜底），并做真实回归，覆盖根/子树/用量/close 后恢复；在此之前不得把 `session/cancel` 当成用户可用的取消。
2. **DSH-05 / 全树用量**：查官方 SDK/插件或会话日志，明确根/子用量口径和成本未知；否则只允许受限试验任务。
3. **DSH-01 AT-01**：暂存真实 Node 24.22.3 + 官方 DSH 0.3.0-rc.3（含来源/锁/许可），补打包器复制到 `resources/dsh-runtime`，在干净 Windows 机跑通 ACP；在此之前 `TK_MONEY_DSH_SOURCE` 默认 auto 仍是明确的 external fallback（UI/日志可见，不伪装内置）。
4. **DSH-04 真实最小切片**：宿主只读 MCP server + 每会话/任务授权 + new/resume 真实挂载验证；只读优先，不宣称沙箱/自动执行/全树预算。
5. 上述 A 门禁通过后再进入 B 的 DSH-03（Task/Run 归属）等；不新增 agent runtime adapter。

## 7. 真机补充验收（2026-12-17，构建自 `640d569`）

**方法**：`pnpm run build` 后，用 Playwright `_electron` 启动 `out/` 的 Electron 主进程（真实 main / preload / renderer / utility），以 `--user-data-dir` 指向 `.verify/real-machine/user-data`（原始 `tk-money-ade/ade-data` 的副本，路径已重写为副本内，不写原库）；启动环境删除 `ELECTRON_RUN_AS_NODE` 与继承的 `DSH_*`。模型用账号路由 `deepseek-account/deepseek-flash`。这是真实 Electron 窗口的程序化验收（不是单测/mock）；未做人工鼠标验收。

| 真机项 | 结果 | 证据 |
|---|---|---|
| 设置 → 执行引擎，外部 DSH 卡片 | **通过**：显示 `外部 DSH`、`0.3.0-rc.3`、`...\resources\runtime\cli\bin\dsh.cmd`，note 标明未暂存内置 | [settings-external.txt](../.verify/dsh-stage-a-real-machine/settings-external.txt) |
| Agent 会话页面用外部 DSH 发真实 prompt | **通过**：UI 显示 `思考` 后回复 `OK-UI-DSH-RM3-20261217`；DB：`sess_e424…` / native `762c29dc…` / model `deepseek-account/deepseek-flash` / active；事件 user→thought→text→usage→turn-end(`end_turn`) | [session-external-ui.txt](../.verify/dsh-stage-a-real-machine/session-external-ui.txt)、[截图](../.verify/dsh-stage-a-real-machine/session-external-reply.png)、[会话日志](../.verify/dsh-stage-a-real-machine/logs/sess_e42401ba1487.session.log) |
| 手动 staging 官方内置：`npm install --ignore-scripts` `@deepseek-ai/dsh@0.3.0-rc.3`（666 packages）+ DSH 桌面版自带 Node `24.22.3` + manifest → `resources/dsh-runtime`（gitignored，~780 MB / 43,393 files） | 完成（非安装器） | [manifest](../.verify/dsh-stage-a-real-machine/manifest.json) |
| 设置 → 执行引擎，内置 DSH 卡片 | **通过**：显示 `TK-Money 内置`、`0.3.0-rc.3`、入口 `resources\dsh-runtime\node_modules\@deepseek-ai\dsh\lib\bin.js`、独立 `DSH_HOME` | [settings-bundled.txt](../.verify/dsh-stage-a-real-machine/settings-bundled.txt)、[截图](../.verify/dsh-stage-a-real-machine/settings-bundled-dsh-card.png) |
| **内置 DSH 首次从新 `DSH_HOME` 启动** | **失败**：`sess_6e89…` start `09:43:48.609Z`，initialize 发于 `09:43:48.627Z`，到 `09:44:18.649Z` 报 `DSH ACP start timed out after 30000ms`，会话 `failed`；日志只有 start/initialize | [session-builtin-cold.txt](../.verify/dsh-stage-a-real-machine/session-builtin-cold.txt)、[失败会话日志](../.verify/dsh-stage-a-real-machine/logs/sess_6e89bea5dae2.session.log)、[summary.json](../.verify/dsh-stage-a-real-machine/session-summary.json) |
| 同内置路径的后续成功会话 | **通过**：`sess_e1e9…` start `09:44:56.14Z`（`source=bundled version=0.3.0-rc.3`）→ session/new `09:45:03.3Z` → 真实回复 `OK-UI-DSH-BUILTIN-20261217` `09:45:06.576Z` → `turn-end end_turn`；子进程命令行确认 `resources\dsh-runtime\node.exe …\lib\bin.js --profile acp` | [session-builtin-cold.txt](../.verify/dsh-stage-a-real-machine/session-builtin-cold.txt)（首次测试同一输出含后续 success）、[成功会话日志](../.verify/dsh-stage-a-real-machine/logs/sess_e1e9184a0418.session.log)、[截图](../.verify/dsh-stage-a-real-machine/session-builtin-reply.png) |
| 重启后再用内置（warm） | **通过**：`sess_97de…` 于 `09:46:51.261Z` 启动，约 16.1 s 取得精确回复 `OK-UI-DSH-BUILTIN-20261217`，无 start timeout | [session-builtin-warm.txt](../.verify/dsh-stage-a-real-machine/session-builtin-warm.txt)、[日志](../.verify/dsh-stage-a-real-machine/logs/sess_97de4a78a7ec.session.log) |

**关键失败**：内置 DSH 从全新 `DSH_HOME` 首次启动时，在 30 秒（`DshAcpSession.start()` 的 `startTimeoutMs`）内没有返回 initialize 响应，会话被记为 failed。首次超时后约 37 秒出现第二次会话 `sess_e1e9…` 并成功（验收脚本在超时后没有再次点击发送；是否界面自动重试/排队未确认，需复现）。warm 重跑稳定、无超时。因此：

- **AT-01 仍未通过**：没有安装器、没有干净无外部 DSH 环境，且首次冷启动超时是实测失败。
- 但已实证：手工 staging 的官方 runtime 被产品识别为 `TK-Money 内置`，真实 prompt 经生产 ACP driver 走 `resources/dsh-runtime/node.exe … --profile acp` 得到真实回复并落库（`user → thought → text → usage → turn-end`）。这补上了「真实内置布局」的 warm 路径。
- 下一轮必须先处理：复现首次冷启动超时，决定 `startTimeoutMs`、预热/重试策略、或 DSH profile 首次初始化耗时。不能仅以 warm 成功掩盖冷启失败。

**staging 说明**：验收时把手工 staging 的 runtime 临时放到 `resources/dsh-runtime`（`.gitignore` 忽略，不随本次提交），验完已移回 `.verify/real-machine/dsh-runtime` 保留，避免把仓库的默认启动来源从 external 改成未完成凭据供给的内置版。manifest 是手工创建的 `{schemaVersion:1, package:'@deepseek-ai/dsh', version:'0.3.0-rc.3', node:'24.22.3', platform:'win32-x64', entry:'node_modules/@deepseek-ai/dsh/lib/bin.js', nodeExecutable:'node.exe'}`。`node.exe` 来自本机 DSH 桌面版自带 Node `24.22.3`。内置 `DSH_HOME` 中的账号凭据是手工复制自现有登录（仅本地 `.verify`，未进 git，验收后已删除）。这不是「安装器已实现」。

## 8. 代码事实核对（2026-12-18，基于 6e685a4）

> 本文档是 Stage A 验收记录：§1 结论总表、§2 命令与结果、§3 提交清单、§4/§5 的实测结论与诚实清单、§7 真机记录均为历史证据，原样保留，不在核对范围。以下条目描述的「当时未完成/现状」已被后续提交改变；是否已按当时建议补齐对应真实验收，本核对未查证，以各自验收记录为准。

| 原文位置 | 原文说法 | 现状 | 依据 |
|---|---|---|---|
| §2.7（行 104） | 未做：宿主 MCP server、每会话/任务授权、service/task-executor 注入 pass-through | 代码现状已变（MCP 参数透传）：宿主 ADE MCP（host/凭据/授权/资源）已实现，service 经 `buildSessionDriver` 按会话签发配置并透传驱动；「真实 DSH 的 MCP 端到端验收」是否已完成，本核对未查证 | `src/utility/mcp/ade-mcp-host.ts:197-222`、`src/utility/agent-session/service.ts:1940-1956`、`src/utility/agent-session/driver-factory.ts:33-52` |
| §4.5（行 123） | DSH-04 目前只是协议传参；在宿主 MCP 工具面/授权完成前不应向 panel/bot 会话默认注工具 | 前半已过时（MCP 参数透传）：宿主 MCP 工具面与每会话授权已实现；注入点在 `buildSessionDriver`，`mcpEnabled` 时对支持 MCP 的常驻运行时会话统一生效，代码不按 surface（panel/bot/task_run）区分 | `src/utility/agent-session/service.ts:1940-1956`、`service.ts:1838-1852` |
| §5（行 128） | DSH-01 内置布局的真实凭据是手工复制到临时 `DSH_HOME`，不是产品凭据供给 | 作为当时记录成立；现状已变：主进程安全配置按白名单下发 `DEEPSEEK_API_KEY` 的产品凭据供给已实现，内置与外置 DSH 共用同一供给规则 | `src/utility/runtime/dsh-credentials.ts:35-46`、`src/utility/runtime/dsh-acp-client.ts:783-789` |
| §6.3（行 138） | `TK_MONEY_DSH_SOURCE` 默认 auto 仍是明确的 external fallback（不伪装内置） | 代码现状已变：`auto` 优先内置候选目录（manifest 校验，失败即不可用、不回退外部），候选目录完全不存在才走外部查找并标 `autoFallbackToExternal`；另有 `stage:dsh-runtime`/`verify:dsh-runtime` 脚本做随包分发 | `src/utility/runtime/dsh-runtime.ts:458-499`（「不会回退到外部 DSH」在 `:494`）、`package.json:16-17` |
