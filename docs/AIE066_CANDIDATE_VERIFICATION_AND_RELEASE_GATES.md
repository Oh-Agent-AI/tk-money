# AIE 0.6.6 本地候选验证与正式发布门禁记录

对应《TK-Money V1.5 · AIE 运行时迁移与旧驱动退役规格 V1.0》AIE-03.1 PR-04 门禁收口及 PR-05 前置准备。本文记录 0.6.6 **本地候选**的实测结果与正式发布前仍须满足的条件。关联文档：[AIE-03.1 PR-04 验收卡](AIE03_1_DSH_COMPARISON_AND_PR04_CARD.md)、[ACP 03.2～03.4 预研与 E-1～E-9 清单](AIE03_2_TO_03_4_ACP_PREMIGRATION_GAP_REVIEW.md)、[双仓维护手册](DUAL_REPO_MAINTENANCE.md)。

> **发布状态（2026-12-28 更新）**：AIE **`0.6.6` 已正式发布上线**，正式 Release 地址 <https://github.com/Oh-Agent-AI/agent-interaction-engine/releases/tag/v0.6.6>（`isDraft: false`、`isPrerelease: false`，GitHub `/releases/latest` 已指向它）。TK-Money 主分支 `feat/engine-interaction-v0.2-phase2` 当前提交的 lock 仍锁定 `0.6.5`；正式锁升版已在本地独立分支 **`feat/aie-0.6.6-lock`**（提交 `b707975`）完成并通过全量、打包与 AC01 验收（尚未 push / 建 PR，详见第 6 节）。下文第 1～2 节保留本地候选验证时的原始记录备查。

## 0. 正式发布记录（2026-12-28 已完成）

- 远端发布分支：`refs/heads/feat/standalone-release` 从 `4169255` 快进 2 个提交推至 `aa5fb1dca531b136f76dabb72f481264ec60d838`（普通非强推快进；`main` 保持 `9fc2f6d` 未合并，与 `v0.6.5` 发布布局一致）。
- 远端标签：附注 tag `v0.6.6`（tag object `1d1a09f51992c9fdacabee0b46a530c30da9e58b`），剥离提交 `refs/tags/v0.6.6^{}` = `aa5fb1dca531b136f76dabb72f481264ec60d838`。
- 标签 CI：run **`52216216799`**（`completed / success`），`verify` 在 Ubuntu 上以 1m10s 全过（install、typecheck、全量 Test、build、SHA256SUMS、OI-1 确定性报告 `git diff` 检查、消费锁与 tag 版本检查），`release` 以 6s 生成草稿。仅有一条 GitHub Actions Node 20 action 弃用提示，不影响结果。
- 草稿核对与发布：核对 6 件资产齐全、`shasum -a 256 -c SHA256SUMS` 全 OK、lock `version/coreVersion/adapterVersion = 0.6.6`、`sourceCommit = aa5fb1d...`；CI（Ubuntu）产出的 CJS SHA-256 为 **`8d7b708f90c95ef25aaba615d7db4ed211987697fda79ad604ddcd38439aab5f`**（1,055,370 字节），与本地 macOS 两次构建哈希**逐字节一致**。随后执行 `gh release edit v0.6.6 --draft=false --latest --target aa5fb1d...` 正式发布（publishedAt `2026-12-28T03:23:23Z`，`targetCommitish` = `aa5fb1d...`）。
- Schema 变更复核：`protocol-v1.schema.json` SHA 从 `0.6.5` 的 `1d176b0f...` 变为 **`31966eb6419f958e7346c41e3d23136a7034a3efd52a022cabd1711e5337c57f`**（30,597 字节），差异仅为 0.6.6 已审核的可选字段（recover `effort`、ApprovalDecision `optionId`、ApprovalRequest `toolKind/options/toolCall`）；协议版本仍为 `agent-interaction/v1`，宿主侧契约已同步并通过测试。
- 正式 Release 在线消费验证：在临时干净 worktree（检出宿主 `e067a6c`、无相邻引擎仓、无预置 `resources/agent-interaction`）放入从正式 Release 下载的 lock 后运行 `pnpm run fetch:agent-interaction`（走 `gh release download v0.6.6` 在线下载）与 `verify:agent-interaction` 均成功，下载入口 SHA 与上述正式哈希一致；`typecheck` 通过；sidecar 相关测试通过（其中新跨版本测试 5/5 全过，证明宿主完全消费正式发布包；该临时目录未链接 `dsh-runtime` 子目录，另 2 条内置 DSH 专项按 `runIf` 显式跳过，而同哈希 bundle 在上一节轮 A 全量中已实跑通过）。验证后临时 worktree 已用普通 `git worktree remove` 清理。

## 1. AIE 0.6.6 本地候选来源与版本

- 分支：`feat/0.6.6-engine-hardening`（在 AIE 仓库 `/Users/em/project/agent-interaction-engine` 本地分支中，基线 `41692557` 即 `v0.6.5`）。
- 提交（2 个，均为本地提交）：
  - `c5eddf50485c85bd742fd273a582874991360094` `fix: harden ACP launch, lifecycle, tree stop, MCP readiness and usage for 0.6.6`
  - `aa5fb1dca531b136f76dabb72f481264ec60d838` `feat(approval): include sanitized tool context and options in ACP approval requests`（分支当前 HEAD）
- 版本：`ts/package.json` 为 `0.6.6`，`main`/`bin` 指向 `./dist/agent-interaction-ts-0.6.6.cjs`；各版本常量（`SIDECAR_CORE_VERSION`、`SIDECAR_ADAPTER_VERSION`、Codex/DSH `adapterVersion` 等）同步为 `'0.6.6'`；线协议保持 `agent-interaction/v1`；`resumeProof.method` 枚举不变（沿用 4 个既有值，ACP 续接仍标 `session_load_rpc`）。
- 本地候选 `release-manifest.mjs` 生成的 lock 元数据（在 `aa5fb1d` 干净 HEAD 上生成并逐项断言）：`version = coreVersion = adapterVersion = 0.6.6`，`sourceCommit = aa5fb1dca531b136f76dabb72f481264ec60d838`，`entryFile = agent-interaction-ts-0.6.6.cjs`，入口 SHA-256 `8d7b708f90c95ef25aaba615d7db4ed211987697fda79ad604ddcd38439aab5f`（1,055,370 字节），`protocolVersion = agent-interaction/v1`。

## 2. AIE 引擎侧验证结果（在 `/tmp/aie-0.6.6-work` 的 `aa5fb1d` 干净 HEAD 执行）

| 命令 / 检查 | 结果 |
|---|---|
| `pnpm install --frozen-lockfile` | 通过，锁文件未变 |
| `pnpm run typecheck` | 通过（0 错误） |
| `pnpm run build`（连续两次） | 两次产物 SHA-256 完全一致（`8d7b708f...`），`git diff --exit-code -- docs/oi-1/bundle-verification.json` 通过，OI-1 closure 检查通过（`inputs=756, vendoredInputs=660`） |
| `cd ts/dist && shasum -a 256 -c SHA256SUMS` | 4 项全部 `OK`（bundle、`protocol-v1.schema.json`、`THIRD_PARTY_NOTICES`、`Orca-LICENSE`） |
| `pnpm test`（含 pretest build 的完整 AIE 套件） | **48 个文件全过、265 个测试全过，0 失败、0 跳过、0 重跑**（Duration 约 104s） |
| `node scripts/release-manifest.mjs` + Node 断言脚本 | 生成 lock 的版本、`sourceCommit`（等于 HEAD）、`entryFile`、SHA 全部核对一致 |
| `node scripts/audit-licenses.mjs` | `unknownLicenses: []`（70 个依赖项许可证与基线一致）；未改任何 Lovecast MIT 头的 Orca 派生文件，新进程树模块为原创，故 `THIRD_PARTY_NOTICES` 无需变更 |

注：验证后临时 worktree `/tmp/aie-0.6.6-work` 已用普通 `git worktree remove`（不带 `--force`）清理；提交与分支保留在引擎仓库中。`docs/oi-0/license-inventory.json` 因审计脚本会写入本机 pnpm store peer 路径噪音未提交刷新（CI 不对该文件设 diff 门禁）。

## 3. E-1～E-8 与配套缺口的收口状态

| 项 | 本地 0.6.6 候选与宿主状态 | 验证级别 | 剩余缺口 |
|---|---|---|---|
| E-1 `envPolicy` | `buildAcpLaunch` 改为 `base.envPolicy ?? 'isolated'`；`buildLaunchEnv` 在 inherit 与 isolated 都剔除 `ELECTRON_RUN_AS_NODE`；文档明确 inherit 继承 sidecar 环境（宿主需透传的键放 `spec.env`） | AIE 单测 + 真 sidecar e2e（inherit marker 到达子进程且无关密钥不泄漏） | 宿主 `process-manager.ts` 给 sidecar 自身 env 很窄，外部 CLI 需要额外环境时宿主应显式放进 `launch.env`（当前内置 DSH 用 isolated 已正确） |
| E-2 `startupTimeoutMs` | `parseUnifiedRuntimeLaunches` 校验正整数并透传，`buildAcpLaunch`/`requireAcpLaunch` 到子进程启动全链路透传 | AIE 单测 + 真 sidecar 超时实测（350ms 超时拒绝且子进程回收，5000ms 放行） | 宿主 `acp-launch.ts` 目前仍未主动写 `profile.startTimeoutMs`（引擎已能接收；后续可显式补写对齐 legacy 90s 预算） |
| E-3 崩溃与 close/stop 幂等 | 引擎：非主动退出（含空闲与活动回合）先发 `turn.completed` 终态再发 `durable: true` 的 `engine.exited`；`hasSessionRecord` 区分未知与已关闭；`recentlyClosedReceipts`（200 条 LRU）与 `lastStopReceipt`/`closePromise` 保证重复 close/stop 返回同回执而非 `session_not_found`。宿主：`handleDurableEvent` 与 `handleLiveEvent` 均处理 `engine.exited`（含 `67b10a0` 修的 live 路径） | 真 sidecar + 真宿主 `AgentSessionService` + 真 SQLite `agent_interaction_receipts`：空闲杀子进程后 `engine.exited` 落库（`attempt_id IS NULL`）、重复 ack 不重复插行；H5 套件全过 | 按设计（SPEC §4.3/H5），根已死但树快照不完整时 close 回执为 `process_exited`，宿主 `process_exited` 保持资源占用待人工核实（不误放资源）；TaskExecutor 遇到该资源阻断后的自动对账流程仍按既有 REL-10 规则走人工/显式对账 |
| E-4 全树 `tree_cleared`（AC13） | 新原创 `acp-process-tree.ts` 按 PPID 链 BFS 枚举（含 `setsid` 换组后代），发信号前快照，整组 SIGKILL + 非根组后代 PID 补杀，全表退出确认且 `complete: true` 才给 `tree_cleared`；快照失败/存活后代绝不给 `tree_cleared`。取消仍绝不报 `tree_cleared`/`process_exited` | AIE 假 CLI 派生真实 `detached` 孙进程测试 + 宿主真 sidecar 端到端 AC13 测试（孙进程忽略 SIGTERM，close/stop 后真实消失且回执 `tree_cleared`/`stopped`/`confirmed`） | Windows 分支仍走原 `taskkill /T` 逻辑，Windows 真机未实测（本机无 Windows 环境） |
| E-5 `expectedTools` / MCP 门禁（AC12） | 引擎：`expectedTools` 贯通 open/recover 到 session 与 probe，`ready` 需 `lastToolNames` 数组且含全部期望工具，到期缺项落定 `failed`，`requireHostMcpReady: true` 阻断所有非 ready 发送。宿主：`service.ts` 驱动创建已支持透传 `expectedTools`/`requireHostMcpReady`（默认 false 保持 §8.4 对话信封回退） | 真 sidecar 端到端：缺 `ade_required_tool` 时 `driver.prompt` 被拒且线路 `session/prompt` 为 **0 帧**；工具补齐后的新会话正常放行 | **宿主任务级调用入口未完全接线**：`buildSessionDriver` 输入已支持这两个字段，但 `ensureDriver`（业务 `open`/`openForRun` 派工）与 `TaskExecutor` 尚未把任务所需工具清单传进来。因此 AC12「声明必需工具的业务任务未就绪不派发」在业务任务层仍需补一次显式接线验收（普通对话按 §8.4 走信封回退是既定产品语义） |
| E-6 recover `effort` | `sessionRecoverParamsSchema` 加可选 `effort`（与 open 同形），`protocol/v1.schema.json` 同步，AJV+zod 双校验通过；`recoverAcp` 透传给适配器 | AIE e2e（recover 后 `set_config_option` 收到 effort）+ 真 sidecar 宿主兼容测试 | `resumeProof.method` 名称沿用 `session_load_rpc` 以兼容 0.6.5 宿主 schema，已文档说明 |
| E-7 ACP `usage` | AIE 从 `result.usage` 映射 `tokenUsageWireSchema` 非负整数字段（含 `cachedReadTokens`→`cachedInputTokens` 兼容）放入 `turn.completed.payload.usage`；宿主按锁 `coreVersion` 在 `>=0.6.6` 时把 `usage.turn` 标 `unverified`（0.6.5 标 `unsupported`），宿主驱动解析进 `send` 结果 | 真宿主 `service.send` 在 0.6.6 下收到 `{inputTokens:12, outputTokens:5, totalTokens:17}`，在 0.6.5 下保持未知不伪造 | `contextWindow`/`usage.tree` 口径仍非整树 token；引擎 token 数仍按宿主规则与实际费用区分，未知金额继续记 `null` |
| E-8 模型分支 | 删除 `o.name` 死代码；模型 `set_config_option` 失败包为 `model_unavailable`（脱敏、`retryable:false`） | AIE 适配器测试 + 全量 AIE 套件 | 通用模型 `modelOptionOf` 比 legacy 略宽（支持 `category==='model'`）保留为已知差异；成员模型值须按 CLI 宣告 value 配置 |
| 审批 `optionId` / `binding` | `ApprovalRequest` 增可选 `toolKind`/`options`/脱敏 `toolCall`，`ApprovalDecision` 增可选 `optionId`（两侧 zod 与 JSON Schema 同步）。宿主 `options` 透传给 `onPermission`，`binding` 用 legacy 同款 `driverPermissionBindingFromAcpToolCall`，`optionId` 原样透传给 sidecar 按原生 options 复核（拒绝项/未知项 fail-closed）。H2 `requestId`/`generation`/`paramsDigest` 绑定原样保留 | 真 sidecar 交叉组合测试：0.6.6 下选到指定 `opt-second`（假 ACP 实收 `optionId` 并回 `Picked:opt-second`），0.6.5 sidecar 下自动回退选首个 allow；H5-6 审批红线全绿 | 0.6.5 宿主业务 `onPermission` 上层 UI 是否已把真实用户点选 option 回传，取决于宿主各调用点实现（审批桥层已具备透传能力）；`handleAcpApprovalBridge` 只在收到对象 verdict 时发对象结果 |

## 4. 宿主双轮全量验证（冻结提交 `168e9ff92feaec10f28b85bf59fd9a603d21b3b1`）

两轮严格**顺序串行**执行（每轮独占 CPU，不并行其他测试或构建），两轮都在运行前核对 `verify:agent-interaction` 通过、`typecheck:node` 与 `typecheck:web` 无错误、生产 `build` 成功（vite main/preload/renderer 全部 `built in`），随后运行无参数 `pnpm test`：

| 验证环境 | sidecar 与锁 | `pnpm test` 结果（0 失败） |
|---|---|---|
| 轮 A：`/tmp/tk-aie066-cand` 隔离临时 worktree（检出 `168e9ff`，`resources/` 为真实目录，离线 `stage-agent-interaction.mjs` 暂存本地 0.6.6 候选并临时替换未提交 lock） | AIE `0.6.6` 本地候选 bundle（SHA `8d7b708f...`） | 主套件 420 文件过 / 6 跳过（4315 测试过 / 11 跳过）；串行媒体组 13 文件全过（120 测试过 / 1 跳过）。合计 **4335 测试过 / 12 跳过，0 失败**（测试墙钟 486.2s） |
| 轮 B：主 worktree（检出同一 `168e9ff`，工作区干净，提交的正式 lock 未改） | 正式 GitHub Release `v0.6.5` 锁与 bundle（SHA `a52f5199...`） | 主套件 420 文件过 / 6 跳过（4312 测试过 / 14 跳过）；串行媒体组 13 文件全过（120 测试过 / 1 跳过）。合计 **4332 测试过 / 15 跳过，0 失败**（测试墙钟 480.1s） |

两轮 `git status` 收尾均只有 `?? resources`（临时 worktree 里 `resources/` 目录与临时 lock 改动在验证后已用不带 `--force` 的 `worktree remove` 清理，未入任何提交）。跳过项差异 3 条正好对应 `aie-hardening-engine-compat.test.ts` 中 `runIf(IS_ENGINE_066_PLUS)` 的 0.6.6 专属测试：在 0.6.5 下按版本显式跳过，在 0.6.6 下全部实际运行并通过。

宿主模型列表缓存隔离修复（`ddb9f04`）另已验证：6 个相关测试文件 82 测试通过（新增隔离/围栏/lastGood/`errorKind` 测试 31 条），合并后与审批测试合跑 7 文件 112 测试全过，并包含在上述两轮全量中。

## 5. 后续宿主升锁与 PR-05 的执行门禁（升锁分支本地已验收，待 push/PR 与 PR-05 门禁）

第 1 步（发布 AIE `0.6.6`）已按下面流程执行完毕（详见第 0 节）。第 2 步的宿主升锁分支已在本地完成验收（见第 6 节），但**尚未 push / 建宿主 PR**；第 3 步（业务任务级工具门禁入口与真实模型/业务验收、PR-05 默认切换）**仍未执行**。按《双仓维护手册》，Engine 先发版、宿主再显式选版：

1. **发布 AIE `0.6.6`（须用户明确授权 push/tag/Release）**
   - 审查本地分支 `feat/0.6.6-engine-hardening`（2 个提交，当前 HEAD `aa5fb1d`）。可按团队习惯合入/推送发布分支（如 `feat/standalone-release` 或 `main`，注意此前 `v0.6.5` tag 指在 `feat/standalone-release` 的 `4169255` 上，合并提交会改变 `sourceCommit` 但不改变源码内容下的确定性 bundle SHA——发布前以 CI 实际构建的 SHA 为准）。
   - 推送后在目标发布提交上创建并推送 tag `v0.6.6`（`ts/package.json` 版本已是 `0.6.6`，`release-manifest.mjs` 的 tag/version 一致性校验会通过）。tag CI 会跑 `typecheck`、全量测试、build、SHA256SUMS、OI-1 报告 `git diff --exit-code` 并生成草稿 Release。
   - 核对草稿资产（版本化 CJS、`protocol-v1.schema.json`、双许可/声明、`SHA256SUMS`、由 CI 在目标 commit 生成的 `agent-interaction-lock.json`）后发布正式 Release（`isDraft: false`）。
2. **宿主更新正式锁并升锁验收**
   - 从正式 Release 获取 `agent-interaction-lock.json` 更新 `packaging/agent-interaction-lock.json`（不要在正式 lock 中手工写本地临时哈希代替发布产物校验；复核 CI 生成锁与本地确定性构建哈希一致，以及 `sourceCommit` 等于 tag 剥离 commit）。
   - 执行 `pnpm run fetch:agent-interaction`（或离线 `stage:agent-interaction --from` 对正式发布包）、`verify:agent-interaction`、干净检出独立取包复验（AC01/AC02）与全量 `pnpm test`。已发布 `0.6.5` 保留在 GitHub Releases 供回滚（回滚用整套匹配的旧宿主提交 + 旧锁 + 旧工件）。
3. **剩余代码接线与 PR-05 验收门禁**
   - 宿主 `TaskExecutor` / 任务派工把「任务必需宿主工具」明确映射到会话 `expectedTools` / `requireHostMcpReady`（区分任务会话与普通信封回退对话），补任务级 AC12 阻断与恢复验收。
   - 外部 `cli_dsh` 若需 `envPolicy: 'inherit'` 环境透传，宿主 `acp-launch.ts` 把需要的非敏感/白名单环境显式放进 `launch.env`（不要全量倾倒宿主全部密钥进 sidecar env JSON），并可把 `profile.startTimeoutMs` 写入 launch。
   - **真实模型（L4）与真实业务（L5）验证**：须用户明确授权模型额度与隔离项目后执行（PR-05：DSH 新旧路径相同只读匿名样本对照、Manager/Worker/群聊/私聊实际 backend 记录、AC16/AC17/AC19/AC21、真实回滚演练、指标记录）。未执行前 `cli_dsh` 默认保持 `legacy`（灰度/默认切换/物理删除维持 PR-04 验收卡的「否/否/否」）。
   - 模型发现 `runtime/models`（SPEC 05.4 引擎方法实现、Codex `model/list` 与 ACP 轻量探测适配器、`capabilities.models` 协商）未在 `0.6.6` 实现，仍返回 `capability_unsupported`（宿主侧缓存 AC18 已在宿主本地修复），建议单列为下一引擎工作包，不在本次 0.6.6 安全加固里混入未验收新能力。
   - ZCode（AIE-04）适配器与 `JsonlRpcChannel` 裸帧模式尚未在 AIE 实现（04.1 调研已完成入库）；Windows/Linux 原生平台验收（AIE-01 剩余项）仍待对应环境。

## 6. 本地宿主升锁验收记录（2026-12-28 已完成，尚未 push）

- 升锁分支：本地分支 **`feat/aie-0.6.6-lock`**，冻结提交 **`b707975e9bea15e945453eec706c43dec058f661`**（基于 `feat/engine-interaction-v0.2-phase2` 的 `05a4c1a`，仅将 `packaging/agent-interaction-lock.json` 10 行替换为正式 GitHub Release `v0.6.6` 的 lock）。替换前已用 `git diff --no-index` 审阅差异：只有 `version/coreVersion/adapterVersion`（`0.6.5`→`0.6.6`）、`sourceCommit`（`aa5fb1d...`）、`entryFile`、CJS 哈希与大小、schema 哈希与大小变化；`THIRD_PARTY_NOTICES` 与 `Orca-LICENSE` 未变。
- 在独立临时 worktree（独立 `resources/` 真实目录、`node_modules` 软链只读、不改动主仓共享 `resources/agent-interaction`）按严格 `set -euo pipefail` 执行完整链路，脚本 exit 0：
  - 在线 `fetch:agent-interaction`（从 GitHub Release `v0.6.6` 下载）与 `verify:agent-interaction`、`check:legacy-boundary`、`check-parallel-test-split` 全部 PASS；
  - `pnpm run typecheck`（node + web）与 `pnpm run build` 通过；
  - 无参数 `pnpm test`：主套件 420 文件过 / 6 跳过（**4315 测试过 / 11 跳过**），串行媒体组 13 文件全过（**120 测试过 / 1 跳过**），合计 **4335 测试通过 / 12 跳过，0 失败**（测试墙钟 508.5s；全部 0.6.6 加固测试与内置 DSH 真实探测均实跑通过，跳过项仅为仓库既有 opt-in 用例）；
  - macOS 打包 `package-darwin.mjs` 通过：`.app` 内 `agent-interaction-ts-0.6.6.cjs` SHA-256 为 `8d7b708f...`、schema 为 `31966eb6...`、`BUILD-INFO.json` 的 `agentInteraction` 为 `0.6.6` / `aa5fb1d...`，`codesign --verify --deep --strict` 通过（验证后已删除临时打包目录）。
- AC01 干净机独立验收：另在 `/tmp` 用 `git clone --branch feat/aie-0.6.6-lock` 做全新克隆（remote 改为 GitHub 地址、无相邻引擎仓、初始无 `resources`、真实 `pnpm install --frozen-lockfile` 非软链 `node_modules`，6s 完成），运行 `fetch:agent-interaction` 在线取包、`verify:agent-interaction`、`check:legacy-boundary` 与真实 `AgentInteractionProcessManager`（`allowEnvOverride: false`）默认 `resources` 启动握手测试全部通过（`protocolVersion=agent-interaction/v1`、`coreVersion=0.6.6`、`backend=agent-interaction-ts`；2 测试文件 9 用例全过）。
- 临时克隆与升锁临时 worktree 均已用普通 `git worktree remove`（不带 `--force`）清理，分支 `feat/aie-0.6.6-lock` 完整保留在本地供推送/建 PR；主分支 `feat/engine-interaction-v0.2-phase2` 的锁与远端分支均未改动。
