# TK-Money V1.5 · Runtime CLI 生命周期实施证据

日期：2026-12-23  
分支：`feature/v1.5-runtime-cli-lifecycle`（基于 `feature/v1.5-d5-e-unification` 的 `e0c4e16`）  
基线说明：该分支沿用当前工作树中尚未提交的 D5-E 统一重构改动；本记录只覆盖 Runtime CLI 生命周期相关实现。

## 1. 已实现范围

### R1 · 统一 CLI 描述、解析与设置

- 新增共享 `runtime-cli-descriptors.ts`，集中声明命令名、安装目录、安装来源、版本参数、登录方式和能力边界。
- `resolveCliCommand` 统一收敛到显式 `binaryPath`、进程 PATH、官方默认目录和 bundled DSH 来源。
- `getSearchDirs` 覆盖 macOS/Linux 常见目录、Windows npm/Antigravity 目录；无 shell PATH 时可解析官方默认目录。
- 新增持久化 `runtime_cli_overrides_v1`，保存后使检测缓存失效；检测与实际启动共用同一解析结果。
- 新增有超时的登录 shell PATH 刷新，只导入 PATH，不保留 profile 输出。
- 设置页接入 `RuntimeSetupPanel`，分开展示 Binary、登录、协议和真实实测，支持 Binary Path 保存/清除、刷新、手动命令复制、安装日志与状态。
- 所有新增 IPC 沿 `shared/ipc.ts`、`preload/index.ts`、`main/index.ts`、`utility/index.ts` 接通。

### R2 · 安装计划与执行边界

- 官方安装入口只由宿主描述表提供，不接受 Renderer 传入命令文本。
- 安装前展示平台、架构、来源 URL、完整命令、目标目录、超时和安全说明，确认后才执行。
- `planHash` 不一致、过期、自定义路径已存在或重复并发请求均拒绝或复用当前 operation。
- 同一 Runtime 同时只有一个安装 operation；支持取消与进程树终止。
- 安装日志有界、脱敏并限制读取尾部。
- 安装回执不明或重启时仍在运行的操作转为 `uncertain`，不自动重放。
- 安装成功后强制重新检测并验证版本，不自动修改项目绑定。

### R3 · 登录、验证与真实调用

- 登录状态独立于安装状态，提供等待用户、验证、成功、失败、取消状态。
- 当前登录采用 CLI 自有登录引导与重新检测：不读取、复制或回传用户 token。
- Codex 增加只读 `login status` 探测。
- 协议验证复用既有 `verifyAndRecordSessionAdapter` 零提示词握手；Runtime 路径或版本变化自动使旧验证失效。
- 真实实测保持单独确认，不作为向导完成的强制条件；拒绝无明确确认的调用。

### R4 · 冷启动与默认绑定

- 新增首次启动欢迎页与项目内向导，覆盖创建项目、Runtime 检测、安装或选择已有 CLI、登录、连接验证、管家绑定和返回。
- 零 Runtime 时保持项目、消息和本地数据可保存，不生成虚假回复。
- 跳过与关闭向导写入持久化状态；项目群保留“继续配置”入口。
- 已完成项目的用户新建其他项目时不自动重播向导；显式“继续配置”可为新项目重新启动流程。
- 管家绑定只作用于当前项目 Coordinator，不修改全局默认、其他项目或 Worker。
- 完成后返回原项目工作群，不自动发送草稿、不创建任务、不确认计划。
- 打包运行时默认不再自动写入演示项目；开发/测试环境仍可通过默认条件或 `ADE_SEED_DEMO=1` 使用演示数据。

## 2. 自动化验证

### 类型检查与构建

```bash
export PATH="/Users/em/tools/node-dist/node-v24.22.3-darwin-x64/bin:/tmp/tk-review-bin:$PATH"
pnpm run typecheck
pnpm run build
pnpm run package:darwin
```

结果：

- Node/Web 类型检查通过。
- 生产构建通过。
- macOS 打包通过：`dist/TK-Money-ADE-0.1.0-darwin-x64`。

### 新增定向测试

```bash
pnpm test \
  src/utility/__tests__/runtime-cli-lifecycle.test.ts \
  src/utility/__tests__/runtime-setup-ipc.test.ts \
  src/renderer/src/components/settings/runtime-setup-ui.test.ts \
  src/renderer/src/components/board/ProjectTeamChatPanel.test.ts
```

最新新增实现覆盖：

- 默认目录解析、显式 override 优先、带空格与 `~` 的路径、拒绝 shell 片段。
- 登录 shell PATH 有界导入。
- 安装计划确认、planHash 拒绝、取消、重复启动复用 operation、日志脱敏、重启 `uncertain`。
- 登录缺失、取消后不被后续核对覆盖、协议失败/通过、路径或版本变化后握手失效。
- 冷启动未创建项目时跳过持久化、跳过/续配、多项目显式续配、完成后项目 Manager 绑定。
- Host IPC 的 Setup、Binary Path、安装计划、未确认真实调用拒绝、登录准备与向导完成。
- React 服务端渲染下统一面板、欢迎页和项目向导可见内容。

定向结果：4 个文件、25 条全部通过。

### 全量回归

```bash
pnpm test
```

本次运行结果：

- 测试文件：310 通过、3 失败、3 跳过。
- 测试用例：2927 通过、4 失败、6 跳过。
- 4 条失败均来自当前工作树既有的 D5-E 文案断言：实现已改为“尚未配置 AI 引擎”，但 `bot-runtime.test.ts`、`bot-remember.test.ts` 与 `v15-05d-d5-e01-project-team.test.ts` 仍期待旧文案“还没有接入 Agent”。
- 上述 4 条失败不在 Runtime CLI 生命周期代码路径中；未在本次改动中修改这些测试。
- 新增 Runtime CLI 测试均通过。该次全量运行早于随后补充的“无项目跳过/多项目续配”用例；最终定向 4 文件、25 条通过。

## 3. 真实 Electron 验证

脚本：`/tmp/runtime-cli-visual.mjs`  
输出：`/tmp/runtime-cli-visual-{1440,1100,800}/`、`/tmp/runtime-cli-visual-packaged-final-800/`

覆盖流程：

1. 全新 profile 与数据库启动，零项目欢迎页直接出现。
2. 点击“创建第一个项目”，完成项目创建后自动进入 Runtime 向导。
3. 统一 Runtime 面板加载，填写隔离的测试用 Claude Binary Path，保存并检测。
4. 选择 Runtime，展示登录、协议、管家绑定清单。
5. 保存当前项目管家绑定并完成向导。
6. 返回项目工作群；数据库核对 `team_messages` 中用户消息数为 0，`project_runtime_bindings` 只写入当前项目 Coordinator。
7. 打开“设置 → 执行引擎”，显示统一 Runtime 面板。

结果：

- 1440、1100、800 三档宽度各 10/10 检查通过。
- 打包应用 800 宽度最终冒烟 10/10 检查通过。
- 所有运行均 `pageErrors = 0`、`consoleErrors = 0`。
- 说明：应用窗口 `minWidth` 为 1100；800 宽度通过 Playwright viewport 模拟验证响应式布局。

## 4. 未执行或仍需后续验收

- 未执行真实网络官方安装脚本，避免在验收环境下载和写入用户全局目录；安装器通过注入 runner 验证计划、取消、日志、成功与失败状态。
- 浏览器/Device Code 登录尚未由宿主自动拉起并回填回调；当前为 CLI 自有登录引导、状态探测与重新验证，属于后续可扩展项。
- 尚未在真实 Electron 中点击 ACP/app-server 协议握手；测试通过注入验证器覆盖成功、失败与失效，生产回调已接入既有会话适配器验证服务。
- 未执行会产生模型费用的 L4 真实实测，只验证了显式确认门禁。
- RCL-01～33 尚未逐条全部真实环境验收；已有自动化集中在路径、安装、登录/协议状态、冷启动与返回边界。

## 5. 当前结论

R1、R2、R4 的首版工程实现和 R3 的状态/验证边界已落地，Electron 冷启动闭环通过；完整发布仍需要补齐全量回归基线的 4 条既有文案断言，以及上述真实安装、真实协议和登录自动化待验项。
