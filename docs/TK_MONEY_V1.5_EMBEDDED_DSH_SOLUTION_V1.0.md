# TK-Money V1.5 内置 DSH 完整方案（V1.0）

- **状态**：阶段 0–4 已实现并完成 macOS 实测；阶段 5 已完成无密钥 ACP/MCP/桌面验收，真实模型与外部账单验收待执行
- **适用分支**：`feature/v1.5-runtime-cli-lifecycle`（合并自 `feature/v1.5-d5-e-unification`）
- **关联文档**：
  - [D5-E 项目工作群规格](TK_MONEY_V1.5_D5E_PROJECT_TEAM_CHAT_SPEC_V1.2.md)
  - [D5-E 统一重构规格](TK_MONEY_V1.5_D5E_CHAT_MEMBER_UNIFICATION_REFACTOR_V1.1.md)
  - [D5-E 复审修复规格](TK_MONEY_V1.5_D5E_UNIFICATION_REVIEW_AND_FIX_SPEC.md)
  - [D5-E UI 简化规格](../docs/TK_MONEY_V1.5_D5E_UI_SIMPLIFICATION_SPEC_V1.0.md)
  - [DSH 运行时瘦身说明](TK_MONEY_V1.5_DSH_RUNTIME_SLIMMING_SPEC_V1.0.md)

---

## 1. 结论

**内置 DSH 是 TK-Money ADE 内部的项目管理 Bot 无头引擎，不是独立产品发行物，也不是官方 DSH Desktop 的缩微版。**

ADE 负责产品壳、界面、项目上下文与经营护栏；DSH 只负责无头模型回合、会话/工具执行与 ACP 协议。目标形态是：

```text
一个安装包
├── ADE 主程序（Electron Renderer / Main / Utility）
├── ADE 业务能力（项目群、任务、审批、记忆、目录、浏览器、素材）
├── DSH Headless Engine（仅 ACP profile 最小闭包）
├── 唯一 Node 运行时（优先复用升级后的 Electron Node；过渡期由 ADE 统一提供）
└── 可选能力包（默认不携带：Office、语音、实验 UI、独立客户端）
```

默认模型访问官方 DeepSeek Messages API，同时允许在设置中把 API Base URL 改为第三方兼容端点；API Key 与 Base URL 一起注入 DSH，Key 只发送到 Base URL 所在源。

---

## 2. ADE 与 DSH 的职责边界

| 归属 | 负责内容 | 不应下沉到 DSH |
|---|---|---|
| **TK-Money ADE** | 项目群、任务看板、成员资料、项目设置、权限/预算/审批、项目目录、记忆与业务事实、浏览器 Harness、素材、交付与经营证据、会话展示 | 产品 UI、项目注册表、经营工作流、授权策略 |
| **DSH Headless Engine** | 引擎进程启动/退出、ACP 会话与回合、模型调用、必要工具执行、MCP 客户端、结果回传与错误语义 | 独立 Web/Desktop 壳、产品账号体系、第二套记忆/审批/项目目录 |
| **共享方式** | ADE 通过 IPC、MCP（HTTP）和 ACP 向 DSH 提供受控能力 | 直接共享不同版本的 npm 包或进程内可变状态 |

内置 DSH 不启用官方 Desktop 的 `dsh-web-app`、`dsh-desktop-host`、客户端 UI、CUA 桌面操控和产品埋点。

---

## 3. 总体架构

```mermaid
flowchart LR
    subgraph ADE["TK-Money ADE"]
        R["Renderer<br/>项目群 / 看板 / 成员资料 / 设置"]
        M["Main<br/>窗口 / 浏览器 Harness / 密钥存储"]
        U["Utility<br/>AgentSessionService / 任务 / 审批 / 记忆 / DB"]
        MCP["ADE MCP Host<br/>会话级短期凭据 / 工具"]
        R --> M
        R --> U
        U --> MCP
        M -->|"加密密钥按白名单 RPC"| U
    end

    subgraph DSH["内置 DSH Headless Engine"]
        ACP["dsh --profile acp<br/>dsh-base + dsh-acp-app"]
        TOOLS["可选工具<br/>fs / bash / search / web"]
        ACP --- TOOLS
    end

    subgraph EXT["外部运行时（保留）"]
        CODEX["Codex app-server"]
        OTHER["mcode / agy / zcode / 外部 DSH"]
    end

    U -->|"ACP over stdio<br/>session/new / resume / prompt"| ACP
    MCP -->|"Streamable HTTP MCP"| ACP
    U --> CODEX
    U --> OTHER
    M["SecretsStore<br/>DEEPSEEK_API_KEY + DEEPSEEK_BASE_URL"] --> U
```

关键约束：

1. DSH 只挂载 `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-acp-app`（`--profile acp`）。
2. 宿主 MCP 是 ADE Utility 进程内的 HTTP 服务，每个会话每次 new/resume 签发新 token；DSH 不需要启动 ADE 的 stdio MCP 子进程。
3. DSH 以独立子进程运行，使用受控白名单环境和隔离 `DSH_HOME`。
4. ADE 业务层不依赖 `@agentclientprotocol/sdk`；`DshAcpSession` 自行实现 ACP JSON-RPC over stdio，协议保持兼容即可不重写业务层。

---

## 4. 启动与协议链路

### 4.1 启动解析

1. `resolveCliDshRuntime()` 解析 `cli_dsh`：
   - `auto`：存在内置候选目录时只校验内置；校验失败不回退外部 DSH。
   - `bundled`：只允许内置。
   - `external`：显式使用外部 DSH。
2. `DshAcpSession.start()` 通过 `buildCliSpawnEnv` 构建环境：
   - 内置 DSH：白名单宿主环境 + 受控 `DSH_HOME` / `DSH_AGENTS_HOME` + 白名单凭据。
   - 外部 DSH：继承旧环境 + 白名单凭据覆盖。
3. 启动命令为：

```text
<node> <entry> --profile acp
```

### 4.2 ACP 必保契约

| 方法 | 作用 |
|---|---|
| `initialize` | 协议版本、能力握手 |
| `session/new` | 新建原生会话、传入 `cwd` 与宿主 `mcpServers` |
| `session/resume` | 续接原生会话；必须重新传入本次 `mcpServers`，DSH 不沿用上次声明 |
| `session/set_config_option` | 下发模型、推理强度等 |
| `session/prompt` | 提交回合 |
| `session/update` | 流式消息、工具调用、计划、用量 |
| `session/cancel` | 取消根回合 |
| `session/request_permission` | 权限/升级审批请求 |
| `session/close` | 原生关闭会话 |

### 4.3 会话持久化与生命周期

- 会话记录、原生 sessionId 与轮次持久化由 ADE 持有；`resolveSessionPersistence` 统一裁决 `ephemeral` / `persistent`。
- `DshAcpSession` 在已有 `resumeSessionId` 时先试 `session/resume`，失败回退 `session/new`。
- 会话空闲回收、进程树退出、取消超时与未知结果保持现有 fail-closed 语义；`cancel.descendants` 当前仍为 `unsupported`，关闭会话或进程树回收是完整停止手段。
- DSH 的 `session/prompt` 不回传完整 usage，单回合成本保持未知，不伪造 0。

---

## 5. 能力清单与接入层

| 能力 | 接入层 | 当前状态 |
|---|---|---|
| 文件读写、编辑、patch、globs/grep | DSH base 内置 `tool-fs`、`tool-fs-search`、ripgrep | 默认挂载，真实工具回合未验收 |
| bash 前台/后台 jobs | DSH base 内置 `tool-bash`、`tool-jobs` | 默认挂载，真实执行与取消未验收 |
| 浏览器 | ADE Main `BrowserHarness` + ADE MCP `ade_browser_research`（任务只读）/ `ade_browser_use`（管家 ZCode 风格交互） | 管家可用 `ade_browser_use` 执行 open/navigate/snapshot/click/fill/wait 等操作；来源必须由 CEO 在项目设置中批准；真实 Chromium 与真实模型未验收；登录态账号分区尚未接入 |
| 网页搜索/抓取 | DSH `tool-web`（`web_search` / `web_fetch`） | HTTP 文本能力；非浏览器；注意绕过 ADE 来源审批的边界 |
| 会话持久化/续接 | DSH JSONL + ACP resume，ADE 会话记录 | 代码具备；跨重启 resume 未验收 |
| 项目记忆 | ADE `project_memory` 审批快照 + prompt-memory | ADE 层已有；不引入 DSH 记忆引擎 |
| 技能 | DSH `skill` / `skill-filesystem` / `tool-skill` | 引擎具备；需核对 ADE `skills/` 扫描与实际读取 |
| 子代理/团队/计划/Todo/Goal | DSH base 工具 | 代码具备；费用与取消后代边界未闭环 |
| 审批 | ACP `session/request_permission` → ADE 授权 | 通道已接；DSH 仅发 toolCallId，人工审批细节待完善 |
| 定时任务 | ADE scheduler | 不接 DSH schedule，避免绕过预算/审批 |
| Office 转换 | 无 | 不内置 LibreOffice；按需独立能力处理 |
| 语音/媒体生成 | ADE 其他执行器或后续能力包 | 当前内置 DSH 不接 |
| 插件市场/模型自装插件 | 无 | 明确不开放 |

### 5.1 工作目录边界

- **任务会话**（`purpose=task_run`）：`workDir` 绑定任务工作目录，由 ADE 执行器传入。
- **管家交互会话**（`surface=bot`）：当前默认落在会话日志目录，不直接操作项目目录；项目读写通过 ADE 只读 MCP/任务派发完成。
- `tools.workspace` 尚未有当前指纹的宿主验证记录；工作区外写入和 shell 提权继续走 fail-closed / 人工审批。

---

## 6. 模型、凭据与 Base URL

### 6.1 配置入口

设置 → 密钥：

- `DEEPSEEK_API_KEY`
- `DeepSeek API Base URL`（默认 `https://api.deepseek.com/anthropic`，可保存第三方地址、可恢复官方）

Base URL 保存在主进程安全存储中，经专用 IPC 以非密钥形式读写；API Key 仍不向 Renderer 返回明文。

### 6.2 注入链路

```text
Renderer 设置
  → Main SecretsStore（safeStorage）
  → RPC dsh:resolve-credentials（白名单）
  → Utility mergeProvisionedDshCredentials
  → DSH 子进程环境：DEEPSEEK_API_KEY + DEEPSEEK_BASE_URL
```

白名单只允许：

```text
DEEPSEEK_API_KEY
DEEPSEEK_BASE_URL
```

其他宿主 Key 不会透传给内置 DSH。Base URL 校验规则：仅 HTTP(S)，不能内嵌用户名、密码、查询参数或片段；空值表示使用官方默认地址。

### 6.3 路由与默认模型

- `deepseek-official` 是 API Key 路由；默认模型为 `deepseek-official/deepseek-flash`，可选 `deepseek-official/deepseek-v4-pro`。
- 账号路由保留为手动选项，不作为默认：`deepseek-account/deepseek-flash`、`deepseek-account/deepseek-v4-pro`，需要已有 DSH 账号登录态。
- DSH 的 `deepseek-official` 通过 `DEEPSEEK_BASE_URL` 选择端点；Key 只向该 Base URL 所在源释放。
- 第三方端点必须兼容 DeepSeek Messages/Anthropic 协议，实际请求路径为 `{baseURL}/v1/messages`；非官方端点不请求 `/models`，使用 DSH 内置模型目录（`deepseek-flash` / `deepseek-v4-pro`）。如果第三方仅支持 OpenAI Chat Completions 或使用不同模型 ID，需要额外协议适配/模型目录配置，不能只换 Base URL。

---

## 7. DSH 运行时布局与打包瘦身

### 7.1 当前发行物

```text
TK-Money-ADE.app/Contents/Resources/
├── app/                     # ADE 构建产物 + 宿主生产依赖 + skills
├── node/
│   └── bin/node             # 全应用唯一的官方 Node 24.22.3
└── dsh-runtime/             # 仅 ACP 运行时与裁剪后的 JS 依赖
    ├── manifest.json        # nodeSource=shared / nodeExecutable=shared
    ├── entry: node_modules/@deepseek-ai/dsh/lib/bin.js
    └── node_modules/
```

旧基线（HEAD `c426c8c` 打包）：`.app` 约 1.2G，`dsh-runtime` 约 869M（其中 `node_modules` 748M、私有 Node 约 120M），ZIP 约 407M，DMG 约 580M。

本轮最终 macOS x64 包实测：`.app` 约 609M，ZIP 227,689,403 bytes（约 217.1MiB），DMG 309,169,824 bytes（约 294.8MiB）；包内只有 `Contents/Resources/node/bin/node` 一份 Node 24.22.3，`dsh-runtime` 不再包含私有 Node。具体体积以同目录 `BUILD-INFO.json` 与最终归档为准。

### 7.2 必须保留

- ACP 协议：`@agentclientprotocol/sdk`
- ADE MCP 挂载：`@modelcontextprotocol/client`、`/core`、相关 schema
- 模型与工具核心：`dsh-llm-*`、`dsh-acp`、`dsh-base` 实际加载行
- 文件/搜索/终端：`dsh-fs*`、`dsh-tool-fs*`、`dsh-bash-*`、`dsh-subprocess*`、`dsh-util-ripgrep`、`@vscode/ripgrep`（含当前平台二进制）
- 沙箱/审批：`dsh-sandbox*`、`dsh-user-approval`、`dsh-permission-presets`
- 会话持久化与 SQLite 查询相关模块
- `zod`（DSH 4.6.6 与宿主 3.25.76 主版本不同，禁止合并）
- OpenTelemetry 相关包（除非同时在 patch 中禁用对应行并单独验收）

### 7.3 优先裁剪

1. **文件级低风险清理**：`*.map`（约 108MiB）、`*.d.ts`（约 37MiB）、包内顶层 `docs/`（约 14MiB）、`node-pty` 非当前平台 prebuilds（约 23MiB）；之后验证再考虑 `src/`（约 47MiB，部分包导出 `./src/*`）。
2. **非 ACP 闭包大件**：`dsh-client-ui-*`（约 92MiB）、`dsh-experimental-*`（约 44MiB）、`libreoffice-kit-*`（约 163M）、`sherpa-onnx-*`（约 36M）、`@modelcontextprotocol/server`（仅 CUA 使用）。
3. **条件裁剪**：`openai` / `@anthropic-ai/sdk` / `@google/genai`（懒加载，非默认 DeepSeek 路由，需验证自定义 provider）、`sharp`（图片附件；若删则必须在 patch 中关闭 `readImage`）。
4. **宿主 app 清理**：`lucide-react`、`zustand` 已由 renderer bundle 携带，移出生产依赖复制；`playwright-core` 按主进程真实使用路径核对。
5. **打包方式**：按芯片抽薄，清理开发元数据，DMG 使用高压缩等级；重新生成许可证与 provenance。

### 7.4 体积目标

| 阶段 | 解压后 APP | ZIP |
|---|---:|---:|
| 第一批明显裁剪后 | 约 600–700MiB | 约 230–280MiB |
| 无头引擎理想态 | 约 400–550MiB | 约 150–220MiB |

体积目标必须在真实打包后实测验收；不把“删了目录”当成压缩体积结果。

---

## 8. Node 运行时统一方案

### 8.1 当前事实

- Electron `35.7.5` 内置 Node `22.16.0`。
- DSH `0.3.0-rc.3` 要求 Node `^24.22.3 || >=26.13.1`。
- DSH 的 `bin.js` 使用 `import.meta.main`；Node 22.16 不满足该行为，且当前 `engines` 也不满足。
- 现有 manifest/校验要求 `nodeExecutable` 必须位于 DSH 根目录内，并固定 Node 24.22.3 哈希。

### 8.2 路径

**目标：全应用只保留一份 Node，DSH 不再带私有 Node 副本。过渡方案已在本轮 macOS 包落地。**

1. **过渡方案（风险最低）**：在 ADE 资源层放唯一一份共享 Node `24.22.3`，DSH 的 manifest 只声明共享模式，启动命令指向宿主注入的共享 Node；`dsh-runtime/node` 删除。需修改：
   - `dsh-runtime.ts`：放宽根内 `nodeExecutable` 校验，支持宿主注入路径与版本校验；
   - staging / verify 脚本：支持共享 Node 哈希校验，不再强制 runtime 内 node；
   - package 脚本：不再对已删除的 runtime/node 计算哈希；
   - 启动 env：对共享 Node 保持隔离环境，不自动注入 `ELECTRON_RUN_AS_NODE`。
2. **最终方案**：升级到内置 Node 24.22.3 的 Electron 版本，DSH 直接复用 `process.execPath` + `ELECTRON_RUN_AS_NODE=1`；同时核验 Electron fuses、Windows `toSpawnableCommand` 不再改写到外部 Node，并回归 `node:sqlite`、`node-pty` 与进程树退出。

---

## 9. 数据隔离、安全与打包护栏

- 内置 DSH 的 `DSH_HOME` / `DSH_AGENTS_HOME` 位于 ADE 数据目录内的隔离路径，不读取用户官方 Desktop 的 `~/.dsh` 登录态。
- 宿主环境只允许系统变量、代理/TLS 配置和受控 DSH 目录；不继承 `DEEPSEEK_API_KEY`、`OPENAI_API_KEY`、`NODE_OPTIONS` 等。
- API Key 不进入日志、不返回 Renderer；Base URL 只经专用配置通道读写。
- 内置 DSH 校验失败不回退外部 DSH；外部 DSH 仍需显式来源策略。
- 工作区外写入、shell 提权、浏览器访问、外部动作继续由 ADE 权限、预算、审批与撤销门禁控制。
- 不启用 DSH 模型自装插件、插件市场、CUA 桌面操控与官方 Desktop 私有宿主；不把 Desktop UI bundle 塞入安装包。
- 裁剪后必须重新生成许可证/notice，任何缺失的运行时能力按 fail-closed 记录，不静默降级。

---

## 10. 当前实现状态

### 10.1 已实现（静态/定向验证）

- 内置 DSH 解析、隔离环境、启动参数 `--profile acp`、沙箱与凭据注入链路。
- 共享 Node 24.22.3：`Resources/node/bin/node` + `ADE_DSH_NODE_EXECUTABLE`，支持旧私有 Node manifest；staging/verify/package 均核对官方哈希。
- ACP 运行时裁剪：`scripts/prune-dsh-runtime.mjs` 默认 dry-run，Level 1/2 显式白名单与保留闭包检查，重新生成 notices/provenance；阶段 3 条件 SDK 保留。
- ACP 会话驱动：new/resume/prompt/update/cancel/close/权限请求；MCP 声明在 new/resume 传递；启动失败有界回收进程树，关闭确认要求实际进程退出。
- 默认管家 closed 会话跨重启复用并走原生 resume；声明 ADE MCP 的适配器只有在 `mcpAttached=true` 且 `hostMcpStatus=ready` 时才可验证通过。
- 项目群、管家与 Agent 私聊、成员统一资料、共享 Transcript/Composer 与任务讨论。
- `DEEPSEEK_API_KEY` 安全存储与白名单注入；`DEEPSEEK_BASE_URL` 新增配置、校验、官方默认与第三方覆盖；默认模型改为 `deepseek-official/deepseek-flash`。
- 管家浏览器交互：新增 `ade_browser_use`，按 ZCode Browser Use 的“快照 opaque ref + revision + 宿主动作”方式开放 open/navigate/snapshot/screenshot/click/fill/wait 等能力；来源只来自 CEO 批准的项目级浏览器来源授权，Grant 绑定管家会话并在回合结束撤销。当前上下文仍是隔离研究分区，不含登录态账号 Cookie。
- 本轮 `pnpm run typecheck`、`pnpm run build`、staging/prune 脚本测试与最终全量回归见 [D5-E 实施证据](TK_MONEY_V1.5_D5E_EVIDENCE.md)。
- 无密钥真实 DSH 已验证 `--version`、默认配置、ACP initialize/new、跨进程 resume、close 与进程树清理；最终裁剪运行时的动态加载集合仍为 230 个包。

### 10.2 尚未真实验收

1. 干净数据目录 + 有效 API Key 的内置 macOS 打包 DSH 真实模型回合与后台扣费核对。
2. 真实模型主动调用 ADE MCP 工具。当前指纹下的打包 `verifyAdapter` 已通过，审计确认 `mcpAttached=true`、session close 与进程退出。
3. fs 读写、glob/grep（ripgrep）、bash、权限审批、取消与进程树退出。
4. 带真实模型历史的 `session/resume` 暗号回读，以及工作记忆/项目记忆注入。无 Key 的跨进程协议 resume 已通过。
5. 正式任务的 `native_session` / `workspace` 多轮工具闭环与真实交付登记。
6. ADE BrowserHarness 真实 Electron Chromium + 真实模型链路（包括管家 `ade_browser_use` 的真实 click/fill 回执）；登录态账号浏览器分区与账号选择授权仍待单独接入。
7. 多子代理费用/取消、全树成本口径。
8. 官方 Desktop 真机首启配置叠加（本机无官方 Desktop 安装件，属未知）。

---

## 11. 分阶段实施与验收

### 阶段 0：建立动态加载基线

- 复制当前 `dsh-runtime` 到临时 lite 目录。
- 用动态 loader hook 记录 `--version`、`--profile acp --dump-default-config`、全新/已有 `DSH_HOME` 的 ACP 握手与真实工具回合加载的包集合。
- 将静态闭包与动态 trace 取并集作为裁剪白名单；不直接改 `resources/dsh-runtime` 原件。

### 阶段 1：低风险文件清理

- 删除 `.map`、`.d.ts`、顶层 `docs/`、非当前平台 `node-pty` prebuilds。
- 验证脚本：`verifyDshRuntimeDarwin`、`--dump-config-schema`、ACP 启动与回合。
- 重新生成 notices/provenance。

### 阶段 2：高价值闭包裁剪

- 依次裁剪 LibreOffice kit → 实验 UI → 客户端 UI → 语音/媒体 → MCP server/CUA 相关未挂载包。
- 每批独立回归：ACP 启动、fs/bash/grep、MCP 工具、权限、resume、进程退出。
- 同步移除宿主 `lucide-react`、`zustand` 的生产复制。

### 阶段 3：条件 SDK 裁剪

- 对 `openai` / Anthropic / Google SDK、`sharp` 分别做 A/B；确认默认 DeepSeek 路由不受影响，并明确“自定义 provider/图片附件”的支持边界。
- `node-pty` 建议只保留当前平台最小 prebuild，不整包删除。

### 阶段 4：唯一 Node 收口

- 过渡期实现 ADE 共享 Node 24；中长期评估 Electron 升级到 Node 24.22.3 并切到 `ELECTRON_RUN_AS_NODE=1`。
- 更新 manifest、verify、package、warm marker 与测试，验证版本/ABI/签名。

### 阶段 5：真实 Runtime 验收

1. 设置页配置 DeepSeek API Key + Base URL（官方或第三方），确认密钥与地址均注入 DSH，日志不泄露。
2. 真实模型短回合：正文返回、`end_turn`、扣费核对。
3. ADE MCP：`hostMcpStatus=ready`、真实调用至少一个工具；验证 resume 新 token。
4. 文件/终端：读写、grep、bash、越界拒绝、提权审批、取消与进程树退出。
5. 正式任务：`native_session`/`workspace` 模式完成真实小任务，登记产物并经过人工验收；不得绕过 `task-lifecycle` 门禁。
6. 记忆与续接：跨重启 resume、项目记忆注入；多子代理取消与费用记录。
7. 可行时补 BrowserHarness T2 真实 Electron Chromium 与 T3 真实模型链；登录态自动化和自动发布仍按产品边界处理。

### 最终验证命令

```bash
pnpm run typecheck
pnpm test
pnpm run build
node scripts/package-darwin.mjs --zip --dmg
```

打包后用独立 `ADE_DATA_DIR` 启动 `.app` 做冒烟，记录实际 ZIP/DMG 体积、pageerror、console error 与真实工具验收结果。

---

## 12. 风险与明确不做

- **配置态依赖风险**：用户已有 `DSH_HOME` 可能包含自定义 `cordis.patch.yml`；裁剪后必须测试“旧数据目录原地升级启动”，缺失自定义包应明确报错而非静默成功。
- **动态加载风险**：非字面量 `import()`、Worker、子进程、子代理入口可能绕过静态闭包；以动态 trace + 真实回合兜底。
- **npm 依赖不共享**：`zod` 宿主 3.25.76 与 DSH 4.6.6 主版本不同，维持进程隔离。
- **Node 升级风险**：不能给 Node 22 打补丁后强行运行 DSH；`import.meta.main` 与 engines 校验均是硬门槛。
- **明确不做**：不接官方 Desktop 私有宿主、不把完整 DSH Web/UI 打入包、不开放模型自装插件、不把登录态浏览器/自动发布/重型 Office 当成本轮内置 DSH 核心能力。
