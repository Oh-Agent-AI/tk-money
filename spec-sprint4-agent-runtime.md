# SPEC：Sprint 4 — 可插拔 Agent Runtime（本机 CLI + 原生多模态 API）

> 版本：v0.1（调研与设计稿）· 日期：2026-12-12  
> 关联基线：[PRD v0.3](prd-crossborder-ade-v0.3.md) · [多 Agent 项目看板产品规格](多Agent项目看板产品规格.md) · [任务执行器](src/utility/executor/task-executor.ts)

---

## 1. 实地调研结论（本机实测 + 生态核查）

### 1.1 本机环境实测结果（2026-12-12 Windows 实探）

| Runtime | 本机状态 | 实测版本 / 路径 | 已验证的非交互调用方式 | 结构化输出约束 | 多模态看片/生片能力 |
|---|---|---|---|---|---|
| **Codex CLI (`codex`)** | ✅ 已安装 | `codex-cli 0.175.0` (`AppData\Roaming\npm\codex.ps1`) | `codex exec --skip-git-repo-check --sandbox read-only -C <dir> --json -`（stdin 传 Prompt） | ✅ 原生 `--output-schema <file>` + `-o <file>` | 支持 `-i <img...>` 传关键帧图；**不支持直传 `.mp4`** |
| **Claude Code (`claude`)** | ✅ 已安装 | `2.1.234` (`AppData\Roaming\npm\claude.ps1`) | `claude -p --output-format json --no-session-persistence --permission-mode plan`（stdin 传 Prompt） | ✅ 原生 `--json-schema <schema>` | 支持读图片；**不支持直传 `.mp4`** |
| **Gemini CLI (`gemini`)** | ✅ 已安装 | `0.9.0` (`AppData\Roaming\npm\gemini.ps1`) | `gemini -o json --approval-mode default`（stdin 传 Prompt） | 仅 `-o json` 外层包壳，业务 JSON 需 Zod 校验 | 文本/代码可用；**`0.9.0` 偏旧且不支持直读 `.mp4` 二进制** |
| **Antigravity CLI (`agy`)** | ✅ 已安装 | `1.5.29` (`AppData\Local\agy\bin\agy.exe`，原生 `.exe`) | `agy --print --output-format stream-json --json-schema <schema.json> --mode plan --sandbox --add-dir <assetDir>`（stdin 传 Prompt，支持 `--model`、`--effort`、`--print-timeout`） | ✅ 原生 `--json-schema <file>`（兼容 `stream-json` 最终结果校验） | ✅ **原生直接看 `.mp4` 视频 + 原生读图 + 内置 `gemini-api` 插件能力** |
| **MiniMax CLI (`mmx`)** | ✅ 已安装且已登录 | `1.0.12` (`AppData\Roaming\npm\mmx.ps1`，`config.json` 已配 Key) | `mmx video generate --prompt ... [--first-frame ...] [--subject-image ...] --download <out> --non-interactive --output json`；`mmx speech synthesize --text-file - --out <mp3>` | ✅ `--output json --non-interactive` | ✅ **海螺 2.3/02/S2V-01 生片 + `speech-2.8-hd` 多语言口播 + 配乐 + 生图（支持 `--region cn/global`）** |
| **Gemini API (`@google/genai >= 3.8.0`)** | 🔌 按 Key 启用 | SDK 直连（Interactions API） | `files.upload(mp4)` + `interactions.create` | ✅ 原生 JSON Schema Structured Output | **原生直看 `.mp4`（含 Agentic Video）+ `gemini-omni-1.2-flash` 生片 + `gemini-embedding-2` 查重 + `gemini-decision-1` 审片** |

### 1.2 核心架构结论（为什么采用「双模 Runtime」）
1. **为什么不能只做 API**：在自用与首批工厂共创试点阶段，本机已装好 `codex`、`claude`、`gemini`（以及可加装的 `agy`），直接复用已有订阅额度跑规划、拆解、脚本与文本复审，**边际 API 成本几乎为零**，完美契合 Orca “Bring your own agents” 的 ADE 基因。
2. **为什么不能只做 CLI**：
   - ① 现有 `codex` / `claude` / `gemini 0.9.0` 均**无法直接原生看 `.mp4` 音画、无法生成 9:16 视频片段、无法算多模态视频向量查重**；
   - ② 未来面向江浙沪/深圳传统工厂小白运营交付桌面软件时，不能要求客户安装和登录 3 个海外开发者 CLI。
3. **最优解**：在 `TaskExecutor` 下抽象统一 **`AgentRuntime`** 接口——**“大脑层”支持本机 CLI 与原生 API 按角色自由绑定；“手脚与硬护栏”（工厂实拍槽位、FFmpeg、剪映草稿双导出、账号浏览器、状态机、审批失效、预算熔断）永远由 `tk-money` 底座强掌控**。

---

## 2. 系统架构与安全边界

```mermaid
flowchart TB
  UI["Renderer: 任务详情 / 工作台 / 设置面板"] <-->|IPC| MAIN["Electron Main<br/>safeStorage · 浏览器沙箱 · 媒体协议"]
  MAIN <-->|JSON-RPC| UTIL["utilityProcess: TaskExecutor + GuardrailEngine"]

  UTIL --> RT["RuntimeRouter（按 AgentRole 选执行后端）"]

  subgraph Brain["可插拔大脑层（只产结构化 JSON，不碰浏览器/DB/审批）"]
    CLI["CLI Agent Runner<br/>codex / claude / agy / gemini<br/>stdin 传参 · 只读沙箱 · 进程树可取消"]
    GAPI["Gemini Native Multimodal Adapter<br/>@google/genai >= 3.8.0<br/>gemini-4-hydrogen · omni-1.2-flash<br/>embedding-2 · decision-1 · 3.8-tts"]
    LOCAL["Built-in Local Engine<br/>零依赖离线兜底（现有规则/ffprobe）"]
  end

  RT --> CLI
  RT --> GAPI
  RT --> LOCAL

  CLI & GAPI & LOCAL -->|严格 Zod Schema 校验| UTIL

  subgraph Hands["确定性手脚层（底座强控制）"]
    FF["ffmpeg 9:16 标准化 + 工厂实拍槽位绑定"]
    JY["4A generate_capcut_draft.py 剪映草稿双导出"]
    DB[("SQLite: AgentRun · ArtifactVersion · Cost · Embedding")]
  end

  UTIL --> FF --> JY --> DB
```

### 不可逾越的 4 条安全边界
1. **CLI 绝不碰敏感状态**：外部 CLI 子进程运行在隔离的任务临时目录（`<dataDir>/runs/<runId>/`），**拿不到 SQLite 连接、拿不到账号 Cookie/Partition、拿不到 `safeStorage` 明文密钥**（除非显式使用 `api_gemini` 后端）。
2. **最小权限执行**：调用 `codex` 固定加 `--sandbox read-only`；调用 `claude` 固定加 `--permission-mode plan --no-session-persistence`（纯结构化分析时禁用写工具）；绝不在无人值守下盲目传 `--dangerously-skip-permissions` 或 `--yolo`。
3. **无 Shell 注入（Windows 安全）**：严禁 `exec("codex " + prompt)` 拼字符串！Prompt 一律通过 **子进程 `stdin` 管道**写入（同时彻底规避 Windows 8,191 字符命令行截断问题）；Windows npm `.cmd` shim 优先解析出底层的 `node.exe + cli.js` 路径直接 `spawn(process.execPath, [entryJs, ...args], { shell: false })`，仅在二进制 `.exe` 时直接 `spawn`。
4. **结构化契约校验**：任何 Runtime 返回的结果必须先通过底座的 **Zod Schema 强校验**，校验失败则标记 `AgentRun = failed` 并保留原始日志供排障，绝不污染 `benchmarks` / `tasks` / `assets`。

---

## 3. Runtime 注册表与按角色绑定策略

### 3.1 支持的 `RuntimeProviderId`

```ts
export type RuntimeProviderId =
  | 'cli_agy'        // Antigravity CLI (装好后支持原生看片)
  | 'cli_codex'      // Codex CLI 0.175+ (已装)
  | 'cli_claude'     // Claude Code 2.1+ (已装)
  | 'cli_gemini'     // Gemini CLI (已装，建议升级 >=0.68 体验更佳)
  | 'cli_mmx'        // MiniMax mmx 1.0.12 (已装且已鉴权：海螺视频 + 多语言口播 + 配乐)
  | 'api_gemini'     // @google/genai 直连 (原生看片 / 向量去重 / 校准审片 / 生片)
  | 'local_builtin'  // 本地零依赖引擎 (现有离线兜底)
```

### 3.2 自动探测（`detectInstalledRuntimes()`）
启动及打开设置面板时，探测每个 Runtime 的真实可用状态：
- `available: boolean`、`version: string | null`、`resolvedPath: string | null`、`supportsNativeVideo: boolean`、`supportsStructuredSchema: boolean`、`authStatus: 'ready' | 'missing_key' | 'unknown'`、`note: string`。

### 3.3 按角色推荐默认绑定（用户可在设置里一键修改）

| AgentRole | 模式 1：本机 CLI 优先（零/低 API 成本，试点推荐） | 模式 2：全原生多模态 API（最佳看片/审片/工厂交付） | 自动降级链 |
|---|---|---|---|
| **Coordinator**（计划预览） | `cli_agy` 或 `cli_codex` | `api_gemini` (`gemini-4-hydrogen`) | `→ cli_claude → local_builtin` |
| **Research**（竞品拆解） | **`cli_agy`**（原生直看 `.mp4`！）或 `cli_codex`（配关键帧 `-i`） | `api_gemini` (`gemini-4-hydrogen` 原生直看 `.mp4` + Agentic 模式) | `→ cli_codex → local_builtin` |
| **Creative**（脚本与槽位文案） | `cli_agy` / `cli_claude` / `cli_codex` 写多语言脚本 + 本地 `ffmpeg/4A` 实拍装配 | `api_gemini` 脚本 + 可选 `gemini-omni-1.2-flash` / `gemini-3.8-flash-lite-tts` 生成 AI 槽位 | `→ local_builtin` |
| **Compliance**（合规终审） | **`cli_agy`**（直看成片 `.mp4` + 实拍图）+ 本地哈希查重 | `api_gemini` (`gemini-embedding-2` 视频向量去重 + `gemini-decision-1` 校准裁决) | `→ cli_codex → local_builtin` |
| **Channel / Growth** | 仍诚实标注 `supported: false`（留给 Sprint 5 渠道接入） | 同左 | 不伪造执行 |

---

## 4. CLI Agent Runner 统一执行协议

### 4.1 各 CLI 精确调用规范（均已实测本机 `--help`）

1. **`cli_codex`（已装 `0.175.0`）**：
   - 命令：`codex exec --skip-git-repo-check --sandbox read-only -C <runDir> --output-schema <runDir/schema.json> -o <runDir/output.json> --json [-i <frame1.jpg> -i <frame2.jpg> ...] -`
   - Prompt 经 `stdin` 写入；`stdout` 按行解析 JSONL 事件流作为实时进度日志；退出码 0 后读取 `<runDir/output.json>` 做 Zod 校验。
2. **`cli_claude`（已装 `2.1.234`）**：
   - 命令：`claude -p --output-format json --json-schema <compactSchemaStr> --no-session-persistence --permission-mode plan --tools ""`（当只需读附带文件摘要时禁用外部工具，保证纯推理、零副作用、高速度；需读本地图片时启用受控 `Read` + `--add-dir <runDir>`）
   - Prompt 经 `stdin` 写入；解析 JSON 响应中的 `structured_output` / `result` 并做 Zod 校验。
3. **`cli_agy`（已装 `1.5.29`，首选主力，原生 `.exe` 无需 `.cmd` 包装）**：
   - 命令：`agy --print --output-format stream-json --json-schema <runDir/schema.json> --mode plan --sandbox --add-dir <mediaDir> --print-timeout 180s`（可选 `--model <model>`、`--effort <effort>`、`--log-file <runDir/agy.log>`）。
   - Prompt 经 `stdin` 写入，附带待分析的 `.mp4` 视频与工厂实拍图绝对路径；`stream-json` 按行解析为 `AgentRun` 实时日志，最终结构化结果再经底座 Zod 强校验！
   - 探测时除检查 `PATH` 外，自动兜底探测 `%LOCALAPPDATA%\agy\bin\agy.exe`（与 Orca 做法一致，防止未重启会话时漏检）。
4. **`cli_gemini`（已装 `0.9.0`）**：
   - 命令：`gemini -o json --approval-mode default`（stdin 传 Prompt + 要求纯 JSON 块，提取并经 Zod 校验）。

### 4.2 进程生命周期、取消与可观测性
- **支持取消（`supportsCancel: true`）**：CLI Runner 与 API Adapter 均绑定 `AbortController`。用户在任务详情点「取消执行」时：
  - API 请求立即 abort；
  - CLI 子进程在 Windows 上调用 `taskkill /PID <pid> /T /F`（POSIX 上 `kill -SIGTERM` 进程组），防止孤儿进程残留；
  - `AgentRun` 状态准确落为 `cancelled`，任务回到 `running` 或 `todo`，绝不破坏历史产物。
- **超时保护**：默认 180s（视频生成 600s），超时自动终止进程树并将 `AgentRun` 标为 `failed`。
- **日志留痕**：实时截留最近 8KB 关键事件/输出到 `<runDir>/run.log`，并在 `AgentRun.summary` 与任务详情抽屉展示，**彻底杜绝“假进度条”**。

---

## 5. Gemini 原生多模态通道规范（`api_gemini`）

仅在用户配置 `GEMINI_API_KEY`（经 `safeStorage` 加密存储，由 Main 通过受控内部 IPC 仅透传给 `utilityProcess`）并选择 `api_gemini` 时启用：

1. **安全密钥通道**：
   - 新增 Main ↔ Utility 内部单向请求（或启动/更新时通过 `utilityProcess.postMessage` 下发内存态密钥缓存，**绝不写入环境变量或日志、绝不回传给 Renderer**）。
2. **模型选型（严格对齐 2026-12 官方 `@google/genai >= 3.8.0`）**：
   - **原生看片拆解（Research）**：`client.files.upload(mp4)` → **`gemini-4-hydrogen`**（支持 `processing.type = 'agentic'` 动态看片）+ Structured Output → 一次直出 `StoryboardBlueprint + VisualLock`；自动读取响应 `usage` 计算费用并写 `cost_entries`！
   - **原生视频向量查重（Compliance）**：**`gemini-embedding-2`** 对每条 `generated_video` 算向量存入 `video_embeddings` 表，余弦相似度 > 阈值（默认 `0.90`）直接拦截（覆盖同账号 30 天、跨账号、跨竞品样本）。
   - **校准合规裁决（Compliance）**：**`gemini-decision-1`**（`v1beta` Decisions API）同时输入「商品实拍图 + 复刻成片 mp4」，对 5 项红线输出校准后的 `yes/no` 与置信度。
   - **AI 槽位视频生成与口播（Creative · 可选开关，默认仅在用户开启「启用 AI 视频生成」时消耗预算）**：
     - 非实拍槽位调 **`gemini-omni-1.2-flash`**（支持最多 6 张商品实拍参考图、9:16 3–15s、局部换品编辑）— 若因区域限制（EEA/UK/部分美国州）返回空视频，明确提示原因并安全降级；
     - 多语言口播调 **`gemini-3.8-flash-lite-tts`**；
     - 预留 `VideoGeneratorAdapter` 接口，后续可无缝挂 `Seedance 2.0` / `Kling`。

---

## 6. 数据模型、IPC 与 UI 增量改动

### 6.1 数据库增量迁移（Schema v3 → v4，向后兼容）
1. **新表 `runtime_bindings`**：`agent_role TEXT PRIMARY KEY`, `runtime_id TEXT NOT NULL`, `model_override TEXT`, `extra_config_json TEXT NOT NULL DEFAULT '{}'`, `updated_at TEXT NOT NULL`。
2. **新表 `video_embeddings`**：`asset_id TEXT PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE`, `project_id TEXT NOT NULL`, `account_track_id TEXT`, `model TEXT NOT NULL`, `vector_json TEXT NOT NULL`, `created_at TEXT NOT NULL`。
3. **扩展 `agent_runs`**：增量添加 `runtime_id TEXT`, `model_used TEXT`, `log_path TEXT` 字段（老记录默认 `runtime_id = 'local_builtin'`）。

### 6.2 新增 IPC 通道
- `RUNTIMES_DETECT`：探测本机 `agy / codex / claude / gemini / api_gemini / local_builtin` 可用性与版本；
- `RUNTIMES_GET_BINDINGS` / `RUNTIMES_SET_BINDING`：读写每个 `AgentRole` 绑定的 Runtime 与模型覆盖；
- `RUNTIMES_TEST`：对指定 Runtime 执行一次轻量连通性烟测（5 秒超时，不改业务数据）；
- `TASKS_CANCEL_RUN`：取消正在运行中的 `AgentRun`（触发进程树终止 / `AbortController`）；
- `TASKS_GET_RUN_LOG`：读取指定 `AgentRun` 的真实执行日志尾部。

### 6.3 UI 增量改动（克制、功能优先）
1. **「审计与技能」或独立「执行引擎设置」面板**：
   - 顶部显示本机 CLI 探测矩阵（`Codex 0.175.0 ✅`、`Claude Code 2.1.234 ✅`、`Gemini CLI 0.9.0 ✅`、`Antigravity agy ❌ 未安装`、`Gemini API Key 状态`）+ 一键「重新检测」与「连通性测试」；
   - 角色绑定表：为 `Coordinator` / `Research` / `Creative` / `Compliance` 下拉选择执行引擎与可选模型名（例如把 Research 设为 `api_gemini` 或 `cli_codex`，Coordinator 设为 `cli_codex`，Creative 脚本设为 `cli_claude`）。
2. **任务详情抽屉 (`TaskDetailDrawer`)**：
   - 每个 `AgentRun` 卡片显示实际使用的 `runtimeId` + `modelUsed`，附「查看执行日志」展开区；
   - 当 `run.status === 'running'` 且对应 Runtime `supportsCancel === true` 时，才显示可点击的 **「取消执行」** 按钮（严格遵守看板规格 §5）。

---

## 7. 实施拆分建议（两阶段交付，随时可验）

| 阶段 | 范围 | 产出与验收标准 |
|---|---|---|
| **Sprint 4A：CLI Runtime 引擎底座（推荐立刻开工，零 API 费用立即可测）** | ① Schema v4 迁移（`runtime_bindings` + `agent_runs` 扩展）<br>② Windows 安全的 CLI 探测与无 Shell 注入 `CliRuntimeRunner`（支持 `codex` / `claude` / `agy` / `gemini` + stdin + JSON Schema 校验 + 进程树取消 + 日志留痕）<br>③ 接入 `Coordinator`（智能计划预览）、`Research`（传 1fps 关键帧由 Codex/Claude 出真实带货分镜蓝图与钩子文案）、`Creative`（AI 生成多语言脚本 + 本地实拍/剪映双导出）、`Compliance`（规则+AI 复审）<br>④ 「执行引擎设置」UI + 任务详情取消/日志查看 + 全量单测 | 在你本机不填任何 API Key，直接用已装的 **`codex` / `claude`** 跑通「智能计划预览 → 竞品关键帧拆解出真带货脚本 → FFmpeg + 剪映草稿双导出 → 取消/失败重试」全闭环 |
| **Sprint 4B：Gemini 原生多模态通道（按需启用）** | ① 引入 `@google/genai >= 3.8.0` + `safeStorage` 内部密钥透传<br>② `gemini-4-hydrogen` 原生直接看 `.mp4`（含 Agentic 模式）+ 真实 Token 记账<br>③ `gemini-embedding-2` 视频向量余弦查重（`video_embeddings`）+ `gemini-decision-1` 校准审片<br>④ 可选开关接入 `gemini-omni-1.2-flash`（9:16 槽位生成/换品）+ `gemini-3.8-flash-lite-tts` 口播 | 填入 `GEMINI_API_KEY` 后，上传 `.mp4` 无需抽帧拼宫格直接原生看片拆解、向量相似度准确抓出跨号雷同视频、并能按需生成真实 AI 槽位片段 |

---

## 8. 待 Bear 拍板确认（确认后立即分派多 Agent 开工）

1. **执行顺序**：是先交付 **Sprint 4A（本机 `codex` / `claude` / `gemini` / `agy` CLI Runtime 立刻跑通）**，还是 **4A + 4B（同时接上 `@google/genai` 原生看片）** 一起并行做？
2. **默认角色绑定偏好**（基于本机已装 CLI）：
   - Coordinator / Research / Compliance 默认走 **`codex`（支持 `-i` 传图 + `--output-schema`）** 还是 **`claude`（支持 `--json-schema`）**？（填了 `GEMINI_API_KEY` 时是否自动优先让 Research / Compliance 切到 `api_gemini` 原生看片？）
3. **Antigravity (`agy 1.5.29`) 登录确认**：已完成安装，请你在终端执行一次 `agy login` 完成 Google 账号登录；登录完成后 Sprint 4A 就能零 API 费用直接用 `agy` 原生看 `.mp4` 视频拆解与审片！
4. **AI 视频生成默认开关**：Creative 执行时，非实拍槽位默认是 **「先用免费本地实拍/图文动画快速出剪映草稿，勾选才调 `gemini-omni-1.2-flash` 花钱生视频」**，是否符合你的成本控制预期？
