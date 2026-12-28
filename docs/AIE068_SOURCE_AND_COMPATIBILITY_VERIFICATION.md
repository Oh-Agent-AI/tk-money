# AIE 0.6.8 远端源码核对与宿主兼容验证记录

记录日期：2026-12-28。本文记录用户反馈「AIE 更新到了 0.6.8」后的实际远端核对、引擎本地构建测试与宿主兼容验证结果。

## 1. 远端真实状态：源码已到 0.6.8，但 v0.6.7 / v0.6.8 均未打 tag、未发 Release

- 远端分支 `feat/standalone-release` 从 `0.6.6` 的 `aa5fb1d` 前进到了 **`d107785c6102c22cddc85ff00f5e1b9c3b2c1e2c`**，在其上叠加 2 个提交：
  - `5929e58`（`0.6.7`）：`ts/package.json` 版本升为 `0.6.7`。ACP 审批收紧：`allow_once` 原生执行只选原生 `kind === 'allow_once'` 的选项，`allow_session` 由宿主记住授权而每次原生仍按单次放行；显式 `optionId` 不能扩大授权，重复 ID / 空 ID / 过期 / 非活动回合拒绝；MCP 握手轮询按预算退避（25ms→500ms）；`jsonl-channel` 分片优化与有界背压队列。
  - `d107785`（`0.6.8`）：版本与版本常量升为 `0.6.8`。新增会话级 `send` 派发登记 `ts/src/adapters/send-registry.ts`（同键同参去重返回原回执、同键异参 `invalid_params`、并发冲突 `backpressure`、取消隔离）；journal 恢复游标按未确认持久化事件缺口取最小安全 `replayFromSeq`；`process/stop` 携带 generation 时校验代际。
- **未发布状态（经 `git ls-remote` 与 `gh release list` 核实）**：远端**不存在** `refs/tags/v0.6.7` 或 `refs/tags/v0.6.8`；GitHub Releases 的 Latest 仍是 **`v0.6.6`**（只有 `v0.6.5`、`v0.6.6` 两个 Release）。标签 CI 最近一次跑的是 `v0.6.6`（run `52216216799`）。`0.6.7` 与 `0.6.8` 提交 push 到 `feat/standalone-release` 不会触发 `ci.yml`（其 push 分支过滤只有 `main` 和 `v*` tag，且无 PR）。因此当前**无法**通过 `fetch:agent-interaction` 从正式 Release 拉取 `0.6.8`。
- 线协议契约：`0.6.6`→`0.6.8` 之间 `ts/src/client-protocol/schema.ts` 与 `protocol/v1.schema.json` **零改动**，`protocolVersion` 仍为 `agent-interaction/v1`；`protocol/compatibility.md` 新增 0.6.7、0.6.8 行为说明（宿主 `process/stop` 应继续携带 generation，宿主 `client.processStop` 接口已有 generation 字段）。`v1.schema.json` SHA-256 仍为 `0.6.6` 的 `31966eb6...`。

## 2. AIE 0.6.8（d107785）本地构建与全量测试

在 AIE 仓库新建临时独立 worktree（detached 检出 `d107785`）实测，全部通过后已清理临时 worktree（提交已在远端分支上）：

- `pnpm install --frozen-lockfile` 通过（锁未改）。
- `pnpm run typecheck` 通过（0 错误）。
- `pnpm run build` 连跑两次，产物 `agent-interaction-ts-0.6.8.cjs` SHA-256 两次一致：**`a3b7896ad1bfdf52107f09e9b52c66c9f5fe552a126c882b5aad618723656300`**（大小 **1,061,218** 字节）；`shasum -a 256 -c SHA256SUMS` 四项全部 `OK`。
- 完整 `pnpm test`：**50 个测试文件全过、274 个测试全过、0 失败**（Duration 109.4s），与其 `docs/AIE_0.6.8_OPTIMIZATION.md` 声明的 50 文件 / 274 用例一致并在 macOS 上独立复现。
- `release-manifest.mjs` 本地生成候选 lock（仅用于临时离线暂存联调，未写入宿主分支提交）：`version=0.6.8`、`sourceCommit=d107785...`、`entryFile=agent-interaction-ts-0.6.8.cjs`、schema SHA `31966eb6...`。

## 3. 发现的宿主兼容交互点与修复（宿主本地提交 64f7b68）

- 实测宿主代码（`711d5f3`）挂 `0.6.8` sidecar 时，跨版本审批测试首轮失败：用户/宿主选了一个原生 `kind: 'allow_session'` 的选项，宿主返回 `{ decision: 'allow_once', optionId: <会话选项id> }`，而 `0.6.7+` 适配器只匹配 `o.kind === 'allow_once' && o.optionId === explicitOptionId`，匹配不到即 fail-closed 选了拒绝项（预期 `opt-second`，实际收到 `opt-reject`）。这是**正确的安全拒绝**，暴露了宿主映射不符合 `0.6.7+` 语义。
- 修复提交（在 TK-Money 本地分支 `feat/engine-interaction-v0.2-phase2` 上，**未 push**）：
  - **`64f7b68`** `fix(aie): map session-scoped ACP approvals to native allow_once option for AIE >=0.6.7`（改 `src/utility/agent-interaction/session-driver.ts` 与两个测试文件）。
  - 映射规则：原生 `allow_once` 类选项原样传用户所选 `optionId`；会话/长期类（`kind === 'allow_session'` 或 `'allow_always'`）传 `decision: 'allow_session'` 并附**真实原生 `allow_once` 选项的 ID**（宿主记住会话授权、原生单次执行，在 `0.6.6` 与 `0.6.7+` 上均成立，不会选到长期按钮、也不扩大单次原生权限）；未列入选项仍原样传给 sidecar 复核拒绝。
  - 同步更新 `agent-interaction-approval-optionid.test.ts`（含新增 `kind: 'allow_session'` 用例，共 18 用例）与跨版本测试 `aie-hardening-engine-compat.test.ts`（覆盖「显式选第二个 `allow_once`」与「选会话级选项降级原生 `allow_once`」两轮真实 sidecar 交互）。

## 4. 宿主测试结果与机器内存 swap 抖动说明（如实区分代码与环境）

### 4.1 在正式锁下的完整验证（全绿，一次通过）

冻结提交 **`64f7b68b92dd442aa1ef6a523f576639780ad748`**，主 worktree 提交的正式 `0.6.5` 锁（CJS SHA `a52f5199...`）：
- `verify:agent-interaction`、`check:legacy-boundary`、`typecheck`（node+web，日志确认 `typecheck:web` 执行且无 error TS）、`build`（vite 各端 `built in` 成功）全部通过。
- 完整无参数 `pnpm test` **exit 0 全绿**：主套件 420 文件过 / 6 跳过（**4313 测试过 / 14 跳过**），串行媒体组 13 文件全过（**120 测试过 / 1 跳过**），合计 **4333 测试通过、0 失败**（串行墙钟 104.2s，正常水平）。这证明 `64f7b68` 提交本身在正式锁下完全健康，与 `0.6.5` 回退兼容。

### 4.2 挂 0.6.8 暂存包（临时离线锁，不写入提交）

在临时 worktree `/tmp/tk-aie068-host-verify` 挂 `0.6.8` bundle（SHA `a3b7896a...`）与临时候选 lock（`0.6.8`）：
- `stage-agent-interaction` 与 `verify-only` 通过，`typecheck`（node+web）通过，`build` 通过。
- 挂 `0.6.8` 前定向预检 6 文件（跨版本 5 用例、审批 optionId、服务集成、真实 DSH 对照、H5 10 用例、回执桥）**56 测试全过**。
- **完整主套件（并行 426 文件）在 `0.6.8` 下 100% 通过**：`Test Files 420 passed | 6 skipped (426)`，**`4316` 测试通过、0 失败**（Duration 467.4s）。所有 sidecar 跨版本、审批、usage、崩溃回执落库、AC13 换组树清理、AC12 工具门禁、真实内置 DSH 与 H5 用例全部在 `0.6.8` 上实跑通过。
- **同一轮的串行媒体组与随后重跑受机器内存耗尽干扰，未能取得一轮干净的 13/13 单次全绿**（非断言回归）：
  - 首轮串行媒体组耗时异常涨到 `2001s`（正常 83–104s）：其中 `runtime-executor-integration.test.ts` 的一条 `cliRunnerOverride`（不走 sidecar）用例耗时 `1814s` 后才报 `90s` 超时（说明进程/事件循环或子进程管道被阻塞约 30 分钟而非逻辑死循环），`runtime-cli-lifecycle` 一条 5s 超时用例实际 44.7s 才触发；串行组 11/13 文件通过、118 测试通过，2 用例超时失败。
  - 首轮并行阶段（挂 `0.6.8` 更早一次尝试，主套件 Duration `1307s`）的 14 个失败全部是 `5s` 测试超时或 `10s` hook 超时，**串行复跑这 10 个文件 `85/85` 全过**（含 `p4-host-mcp-verification` 3/3）。
  - 随后补跑中 `runtime-executor-integration.test.ts` 单独跑 **6/6 通过（42s）**，但另一批手动 `pnpm test <13文件>` 走的是 `passthrough` 模式（非官方 `serial-media` 阶段），混入了隔离用例 `runtime-cli-lifecycle`（它在该轮出现 7 个超时/登录 shell PATH 探测失败，而在官方 `serial-media` 阶段它是全过的）。
  - **根因实锤（现场抓取证据）**：卡住时用 `sysctl vm.swapusage` 与 `memory_pressure` 实测本机 16 GB 物理内存几乎占满（free 约 300 MB），**swap 总量 10.24 GB 已用 9.45 GB（92%）**；`ps` 抓到 vitest 主进程下的 fork worker 被替换（旧 PID 消失、新 PID 只有几十秒大），对该旧 worker 跑 macOS `sample` 返回「process no longer appears to be running」——**vitest 子进程 worker 在内存压力/交换抖动下被系统杀掉并重启**，导致测试被中断重跑或长时间卡住（未超时的孤儿 `node -e` 进程也是父 worker 被杀后留下的）。本机还同时开着 Chrome、ChatGPT/Codex、Kimi、ZCode、Grok Bot、Discord、VS Code 等多个高内存应用，且有系统守护进程（`airportd`、`launchservicesd` 等）持续高 CPU。
  - 为停止在 swap 抖动里继续消耗资源，已通过 `TaskStop` 主动终止该临时批次任务，确认其进程组（PGID `5392`）无残留子进程后，用普通 `git worktree remove`（不带 `--force`）清理干净临时 worktree（未触碰主仓或其他会话进程）。

结论：
- `0.6.8` 引擎本身测试健康（AIE 侧 50 文件 / 274 测试全过）；宿主 `64f7b68` 在正式 `0.6.5` 锁下**完整全量一次全绿**，在 `0.6.8` 下**完整主套件 4316 测试全绿**。
- 挂 `0.6.8` 包的**单次「主套件 + 串行媒体组」一次完整全绿**尚因本机 swap 内存耗尽未跑出；需先释放内存（关闭部分高内存应用或重启机器清掉 9 GB swap）后再补跑一次，不能写成已在 0.6.8 上一把全绿。

## 5. 后续动作与明确授权边界

1. `64f7b68` 这个宿主兼容修复对 `0.6.5`、`0.6.6` 和 `0.6.7+` 都是安全的（会话级授权统一在宿主记忆、原生按 `allow_once` 单次执行），后续无论宿主升 `0.6.6` 还是升 `0.6.8` 的升级分支都应包含它。之前本地建的 `feat/aie-0.6.6-lock`（`b707975`）分支早于 `64f7b68`，若用它做正式升 `0.6.6` PR 建议把 `64f7b68` 一并合入/ cherry-pick 后重跑验证。
2. 若要把 `0.6.8` 正式用于 TK-Money：必须先推送 tag `v0.6.8`（指向 `d107785`）让 tag CI 在 Ubuntu 全量验证并生成草稿 Release，核对后发布正式 Release（`v0.6.7` 无 tag 不会自动补发，宿主直接从 `0.6.5` 或 `0.6.6` 升 `0.6.8` 即可），宿主再按升锁分支更新 `packaging/agent-interaction-lock.json` 并复跑全量。**以上 tag/Release/push 操作需要明确指令**；另外 `0.6.7`/`0.6.8` 不是本会话推送的，发布前请确认没有另一个会话正在负责 `0.6.8` 发布流程，避免抢发或重复 tag。
