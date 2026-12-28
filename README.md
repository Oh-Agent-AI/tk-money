# TK-Money

TK-Money 是面向项目负责人和运营团队的桌面工作台。你可以在项目里向主 Agent 提出经营目标，审阅任务计划，在看板上跟踪执行和阻塞，再根据交付物与经营数据判断下一步。

例如，推广一款新产品时，可以先让 Agent 根据现有资料整理卖点、起草两版文案。你在看板里验收文案，决定是否发布。发布后，再用实际注册量、成本等数据评估效果。文案已交付和注册目标已达成是两个独立的判断。

## 从源码启动

准备有图形界面的桌面环境、Git、Node.js 和 pnpm。建议使用 Node.js 24 和 pnpm 11。数据库依赖 Node.js 内置的 `node:sqlite`。

```sh
git clone https://github.com/Oh-Agent-AI/tk-money.git
cd tk-money
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` 启动 Electron 开发窗口。使用主 Agent 对话前，先在本机安装并登录所选 Agent 的 CLI。视频处理任务还需要可用的 FFmpeg 和 ffprobe。

## 独立交互引擎

详见[双仓库维护手册](docs/DUAL_REPO_MAINTENANCE.md)，包含发布、选版、验收和回退流程。

Codex 会话及桌面打包需要 [Agent Interaction Engine](https://github.com/Oh-Agent-AI/agent-interaction-engine) 的锁定发布产物。引擎独立维护 CLI 通信、会话和进程。TK-Money 通过 `agent-interaction/v1` 管道对接，负责项目、成员、任务、记忆、授权、工具、预算与业务验收。日常开发无需检出引擎仓库。

- 已发布对应 GitHub Release 时，使用具有该仓库读取权限的 GitHub CLI 运行 `pnpm run fetch:agent-interaction`。命令固定下载锁中的版本，不追踪 latest。
- 离线或尚无对应 Release 时，取得引擎 CI 的 sidecar 工件并解压，运行 `pnpm run stage:agent-interaction --from /path/to/unpacked`。目录直接包含 CJS、协议 Schema 和许可文件。
- 运行 `pnpm run verify:agent-interaction` 和 `pnpm test agent-interaction utility-bridge`。本地缓存位于 `resources/agent-interaction/`，不提交 Git。Windows 与 macOS 打包会再次校验并复制这些文件。安装后无需再下载引擎。

升级时单独审核发布清单的仓库、提交、协议、版本与摘要，确认来源后再替换 `packaging/agent-interaction-lock.json`。若协议 Schema 有变化，同步审核 `src/shared/agent-interaction-contracts.ts` 与授权、取消、恢复测试。重新暂存、执行回归并重建安装包。回退时恢复上一个已验收的宿主版本及配套锁和产物。不要通过关闭完整性校验解决版本冲突。

## 第一次使用

1. 在左侧选择 **新建项目**，填写项目资料，进入项目对话。
2. 打开 **Bot 设置 → 主 Agent**，选择本机可用的运行时和模型。已有全局默认配置时，可以沿用默认值。
3. 发送下方示例需求。检查计划中的任务、输入、交付物和费用，确认后到 **项目看板** 查看任务状态。
4. 打开待验收任务，核对实际文件。若内容需要修改，退回并附上具体意见。遇到等待授权的任务，在 **项目设置** 查看运行环境、费用授权和待人工处理的事件。

> 我们准备推出一款支持离线编辑、可导出 Markdown 的桌面笔记应用，目标用户是经常出差的咨询顾问。请根据以上资料起草两版各 100 字以内的中文推广文案，分别突出离线工作和交付报告的场景。只交付文案草稿，无需联网、发布或投放广告。

### 需要浏览器调研时

进入 **项目设置 → 浏览器研究来源授权**，提交来源候选，例如 `https://example.com`。由 CEO 核对用途、范围和期限并批准。聊天中提到的网址可用于提出候选。规划和执行时，宿主会复核授权状态以及工作区运行时资格。

如果出现 `observation_missing`，表示宿主缺少当前运行时的核验记录。工作区执行需要与实际适配器版本、操作系统和配置匹配的有效记录。指纹接入和核验条件见 [Runtime 实施说明](docs/TK_MONEY_V1.4_R4_HC16_RUNTIME_FINGERPRINT_IMPLEMENTATION.md)。

## V1.4 R4 进度

以下范围依据 [M3/M4 集成记录](docs/TK_MONEY_V1.4_R4_SUBAGENT_PHASE2_ACCEPTANCE.md)（`b896a00`）。产品设计与验收用例分别见 [R4 主规格](docs/TK_MONEY_V1.4_R4_AGENT_OPERATIONS_SPEC.md) 和 [联合验收清单](docs/TK_MONEY_V1.4_R4_ACCEPTANCE.md)。

| 功能 | 已接入 | 待验证或补齐 |
|---|---|---|
| Skill 与知识 | 按任务选择方法，隔离异常管理技能 | 真实模型使用效果与采纳证据 |
| 浏览器来源 | 候选、审批、撤销及执行前复核 | Electron 实机交互验收 |
| 工作区运行时 | 规划和执行前核对宿主观测记录 | 真实环境自动探测与隔离实验 |
| 长任务恢复 | Manager 事件回合持久化检查点和累计用量 | Worker 续跑、供应商对账及 72 小时演练 |

## 本地数据与开发

桌面端默认将 SQLite 数据库保存在 Electron 用户数据目录下的 `ade-data/ade.sqlite`。开发时可通过 `ADE_DB_PATH` 指定独立的数据库文件。项目工作目录可在 Bot 设置中查看。其余宿主环境变量开关（DSH 来源选择、安全护栏等）见[宿主环境变量开关说明](docs/TK_MONEY_HOST_ENV_SWITCHES.md)。

| 命令 | 用途 |
|---|---|
| `pnpm run typecheck` | 检查 Node 和 Web 两套 TypeScript 配置 |
| `pnpm test` | 运行 Vitest 全量测试 |
| `pnpm run build` | 构建主进程、preload 和渲染进程，输出到 `out/` |
| `pnpm preview` | 启动本地构建预览 |

桌面界面位于 [src/renderer](src/renderer)，进程间契约位于 [src/shared](src/shared)。规划、调度、执行与持久化逻辑位于 [src/utility](src/utility)。经营方法和领域资料分别位于 [skills](skills) 和 [knowledge](knowledge)。

## 许可证

[Apache License 2.0](LICENSE)
