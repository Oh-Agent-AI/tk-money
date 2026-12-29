# TK-Money 开发指南

本文件适用于 TK-Money 源码仓库。TK-Money 是基于 Electron、React、TypeScript 和 SQLite 的经营型 Agent 工作台。用户经营项目目录中的指令文件由用户管理。

## 从仓库根目录运行

使用 pnpm 和支持 `node:sqlite` 的 Node.js 环境。按本次改动选择验证命令。

| 目的 | 命令 |
|---|---|
| 在新检出中安装锁定的依赖 | `pnpm install --frozen-lockfile` |
| 启动 Electron 桌面应用 | `pnpm dev` |
| 运行单个回归文件（示例） | `pnpm test src/utility/__tests__/hc-04-delivery-contract.test.ts` |
| 检查 Node 和 Web 类型 | `pnpm run typecheck` |
| 运行全量回归（主套件并行 + 媒体/ffmpeg 名单串行） | `pnpm test`（带参数 `pnpm test <文件>` 时直接单次跑指定测试） |
| 构建主进程、preload 和 renderer | `pnpm run build` |

## 从哪里改

- **桌面交互**：从 `src/renderer/src/` 找到用户入口。新增 IPC 时，沿 `src/shared/ipc.ts`、`src/preload/index.ts`、`src/main/index.ts` 和 `src/utility/index.ts` 核对契约与处理函数。
- **任务与交付**：复用 `src/shared/execution-contract.ts` 和 `src/utility/coordinator/plan-validation.ts`。修改签收条件时，同时检查 `src/utility/db/task-lifecycle.ts` 的直接完成与人工验收路径。核对实际交付的项目、任务、运行和版本。
- **会话驱动与 AIE**：`cli_codex` 生产会话唯一走 `agent-interaction-ts` sidecar（经 `service.ts` 与 `src/utility/agent-interaction/`，无 legacy 回退开关）。旧 Codex 驱动与停用的 `CliResumeSession` 单轮 ZCode 适配器（含 `createCliSession`、`CLI_RESUME_RUNTIMES` 等）均已删除，ZCode 常驻和一次性结构化调用统一走 AIE 的 ZCode Adapter。生产和测试均禁止重新引入（含类型引用），由 `pnpm run check:legacy-boundary` 检查。单测用 `AgentSessionServiceOptions.createSession` 注入 mock，集成测试使用锁定的 AIE 产物。
- **Skill 与知识**：将可选工作方法放入 `skills/`，领域资料放入 `knowledge/`。规划与执行共用 `src/shared/skill-applicability.ts`。在装配记录中区分推荐、发送和实际读取。
- **数据库**：迁移入口在 `src/utility/db/schema.ts`。新增迁移时核对主线已用编号，同步更新版本及迁移测试，用旧版数据库验证升级和数据保留。

## 保留的执行约定

- Manager 根据目标和可用能力规划，Worker 选择方法。宿主根据已确认的任务契约、权限及预算校验操作。平台、角色和关键词可用于推荐候选方法。
- 修改浏览器访问逻辑时，覆盖候选来源、CEO 批准和撤权后的再次访问。执行前由宿主核对来源、范围和有效期。修改工作区能力时，同步检查规划与执行入口对实际 Runtime 观测指纹的判定。
- 修改 Manager 续跑时，复用检查点、租约版本和幂等记录。重试沿用原授权及累计用量，未知费用保持未知，结果不明的外部动作先对账。
- 任务完成、产物签收、经营目标达成各有对应证据。缺失经营指标时保留待核验状态。

## R4 任务与验收

处理已有工作包时沿用规格中的编号。需求、验收用例和已验证范围分别见 [R4 主规格](docs/TK_MONEY_V1.4_R4_AGENT_OPERATIONS_SPEC.md)、[联合验收清单](docs/TK_MONEY_V1.4_R4_ACCEPTANCE.md) 和 [M3/M4 集成记录](docs/TK_MONEY_V1.4_R4_SUBAGENT_PHASE2_ACCEPTANCE.md)。

交付时列出实际运行的命令、结果和跳过项。桌面交互记录实际操作及可见结果，Runtime 能力记录实测版本和授权范围，经营试点引用真实交付与指标。
