# TK-Money V1.5 D5-E 项目工作群与 Agent 会话连续性实施证据

> 依据：`docs/TK_MONEY_V1.5_D5E_PROJECT_TEAM_CHAT_SPEC_V1.2.md`
> 分支：`feature/v1.5-d5-e`
> 基线：`c7a4f3e`（D5-D 已含共享团队消息、讨论时间线与交接）；工作树：`.worktrees/v1.5-d5-e`

状态：D5-E E1–E5 与 E7-01～E7-09 已完成离线实现、集成与定向验证。聊天与项目成员统一重构已完成 Batch 1–6 工程实现，schema 53；统一成员资料、任务授权 ID、结构化引用、共享 Transcript/Composer 和成员面板已接入。真实外部 Runtime H1–H9、跨重启原生 resume、跨 Agent 交接与费用对账仍未执行，保持待验。各批次只记录实际运行过的验证。

## E1 · 项目工作群

范围：新旧项目默认成员与欢迎消息、老项目幂等升级、Bot 原文与团队消息稳定投影、默认管家一次路由、项目群界面、原计划卡与看板入口；E4 未部署时不提供 Agent 投递或已读承诺。

验收：T01–T04、T21、T37–T38 已通过（E1 宿主 11 例）；项目群 store/界面 15 例通过；`src/renderer/src` 43 文件 409 例通过；宿主相邻回归 116 例通过。

## E7-01 · 最小团队记忆索引

范围：TeamDigest 契约、来源/受众/版本/可见性索引、schema 48 迁移；不接模型、不做后台提炼，保留旧 MEMORY.md 与复盘记录。

验收：E7-01 索引 12 例、V48 迁移 2 例通过；旧 MEMORY.md/复盘/自建文件不变，零模型调用。


## E2 · 成员身份、工作上下文与可验证续接

范围：schema 49 `team_contexts`、消费回执、连续性记录与 Codex persistent 门控；成员/上下文隔离、五组工作上下文、live/resumed/rebuilt/evidence_only/blocked、事实工作摘要恢复。

验收：E2 9 例、V49 迁移 2 例通过；覆盖 T05–T10、T26 及 persistent 门控，未做真实外部调用。

## E3 · 管家组队与成员生命周期

范围：邀请/复用/同名独立成员、稳定 shortId、停用 wait/handoff/cancel、停止未核实阻断、Manager 动作与手工路线；邀请零进程/零 scope/零租约/零推理。统一 MemberProfilePanel、成员目录缓存、邀请/停用按钮与右栏导航已接入。

验收：E3 11 例通过，覆盖 T11/T12、Manager 动作幂等与回执；`manager-task-contract`、`bot-manager-actions` 等相邻回归通过。

## 当前集成验证

- `pnpm run typecheck`：通过。
- E1/E2/E3/E7-01 联合定向：5 文件 45/45 通过。
- E1 宿主与 Bot 相邻回归：6 文件 116/116 通过。
- Renderer 全量：43 文件 409/409 通过。

## E4 · 定向投递、增量与真实 MCP

范围：schema 50 `team_deliveries`；明确 mention/requestReply 才建投递，普通通知零推理；queued/processing/processed 与 deferred/blocked/cancelled/uncertain；调用前持久化 dispatch intent、未知回执不凭租期重发、对账幂等；同成员单回合串行、忙时排队；`consumeTeamContext` 仅在成功回执后推进；自动往返上限转管家待处理；真实 MCP 团队工具经现有授权路径，拒绝伪造身份/跨项目/跨工单；TEAM_CHANGED 提示经 utility-bridge → main → preload 转发。

验收：E4 14 例、V50 迁移通过，覆盖 T13–T18、T23、T39–T42；未做真实外部 Runtime 调用。

## E5 · 群内规划与正式决策留痕

范围：`team-decisions.ts`、计划确认/改图来源 messageId 与版本决策审计、只读决策列表/正式结论/进度回写合并/三筛选、质检身份与旧报告不混用。群文本“可以/确认/粘贴 JSON”只提示或忽略，不执行；正式点击只认原卡 actionId、当前用户与版本。集成层 `TEAM_SEND` 已在进入 `bot.send` 前拦截确认类文本并写入不含正文的指引系统事件。

验收：E5 9 例通过，覆盖 T19–T24、T43–T44；集成 IPC 2 例覆盖群文本不触发管家/确认与成员邀请/停用 IPC。

## E7-04～E7-09 · 团队记忆、简报、忘记与费用门禁

范围：同主题合并/冲突/迟到版本保护、成员事实摘要、无模型简报、额度与费用未知对账、纠正/忘记防重放、统一三入口加载去重、生成/学习/外发/后台开关默认关闭。模型摘要保持 proposed，需宿主核实后才成为 current。

验收：E7 作业 12 例通过，覆盖 T27–T35；E7-01 索引 12 例与 V48/V49 迁移回归通过；项目设置中的团队记忆查看与开关已接入，真实外部模型提炼与费用对账未执行。

## 集成验证结果

环境：macOS，Node `v24.22.3`，PATH 含 `/tmp/tk-review-bin`。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node/web） |
| `pnpm run build` | 通过 |
| `pnpm test v15-05d-d5-e` | 7 文件 78/78 通过（含 E1/E2/E3/E4/E5/E7-01/E7 jobs） |
| `pnpm test v15-05d-d5 src/renderer/src` | 71 文件 702/702 通过 |
| `pnpm test rel-04-ade-mcp r4-aa08-collaboration bot-runtime manager-task-contract` | 4 文件 77/77 通过 |
| 全量 `pnpm test`（最终复跑） | 277 文件通过 / 2 跳过，2680 通过 / 4 跳过 / 0 失败（715.06 秒）；已修复旧断言 4 项与 macOS `/var`→`/private/var` 测试路径别名 2 项 |

## E6 统一重构与桌面验收

实施分支：`feature/v1.5-d5-e-unification`。Batch 1 提交为 `e0c4e16`，后续 Batch 2–6 在同一工作树实施。

- 私聊固定 `team_contexts('direct')`，默认不 `fresh`；跨成员代际隔离与三条发送链持久化 `clientRequestId` 已覆盖 U01–U05。
- v51 为 `chat_send_requests`；v52 为成员资料、Runtime 偏好、生命周期、任务授权 ID 与作者快照；v53 仅保存 Manager 私聊结构化引用指针。真实旧库双次升级与授权集合不变性测试通过。
- `ChatMessage + ChatBlock[]`、单次关联原卡字典、共享 `Transcript + ConversationComposer` 已接入项目群、管家私聊、Agent 私聊和任务讨论；保留 `liveTurnSlot`、原审批与运行时权限通道。
- Manager 与 Agent 共用五段式 `MemberProfilePanel`；群信息 Tab、返回滚动、独立项目群导航、成员目录单缓存与 revision 冲突已覆盖。
- 群转 Agent/Manager 私聊只提交结构化引用指针，宿主在发送与历史读取时双向鉴权；撤权后正文与模型摘要同步脱敏。

最终工程验证：`pnpm run typecheck`、`pnpm run build` 与 `pnpm run package:darwin` 通过；当前工作树 HEAD `c426c8c`（包含 D5-E UI 收口与 runtime CLI 修复）的全量 `pnpm test` 为 **314 个文件通过 / 3 个跳过，2939 条通过 / 6 条跳过 / 0 失败**（645.01 秒）。跳过项为真实 D5-E Runtime 验收与既有真实机器外部依赖探针。

桌面离线验收（2026-12-23）：使用真实 Electron、隔离用户目录和 SQLite，未调用外部模型。覆盖 1440/1100/800 三宽度、Manager/Agent 成员面板、Manager 引用预览与发送、项目暂停时 direct 历史读取、@成员菜单、群信息、计划/审批卡和任务讨论。12 项检查通过，pageerror 与 console error 均为 0；12 张截图和报告在 `/tmp/d5-e-unified-visual/`。

UI/UX 收口（2026-12-23）：按 `TK_MONEY_V1.5_D5E_UI_SIMPLIFICATION_SPEC_V1.0.md` 完成 UIS-01～09 主体。左栏恢复「项目群 / 管家 / 项目看板 / Agent 会话」四个一级入口，项目群头部收敛为单行并改用 `全部 / 讨论 / 正式卡片 / 任务动态` 筛选；消息操作改为悬停浮现，结构化卡片不再叠加文本操作链；`MemberProfilePanel` 角色中文化、工作与能力折叠、保存栏按需出现；窄窗 `<960px` 自动收起左栏、准备清单默认折叠。入口审计补齐三项：`openRightPanel('bot')` 旧深链接高亮并跳到默认管家的「群与成员」资料 Runtime 区；项目目录与项目共享记忆管理归口到「项目看板 → 项目设置」。仍保留已知缺口：D5-D 改图差异历史预览与任务关系/项目风险图无独立 UI；团队记忆来源查看/修改/忘记仍待补齐；D5-D 讨论与交接区依赖「就绪与版本」开关（默认关闭）。

桌面包：`dist/TK-Money-ADE-0.1.0-darwin-x64`。打包后的 `.app` 使用独立数据目录完成创建项目、打开项目群、schema 53 升级与零页面错误冒烟；报告为 `/tmp/d5-e-packaged-smoke-report.json`。

真实 Runtime 实测（2026-12-23）：

- **Codex `0.178.0`**：真实 app-server 握手通过，`tk-money-ade` MCP 为 `ready`，关闭与进程树退出均确认；全程未发提示词。通过生产 `ensureSessionAdapterVerified(force)` 写入验证记录后，工作记忆启用时 direct 会话确认为 `persistent`。真实暗号回合被账户用量上限拒绝，宿主返回 `uncertain` 且未自动重试；跨重启暗号回读因此仍待额度可用后完成。
- **Kimi Code CLI**：按官方 `kimi acp` 接入为常驻 ACP Runtime（`cli_kimi`，适配器 `dsh-acp-session/v1`），复用现有 CLI 安装/登录/协议验证/实测 UI；共享 Runtime 描述表、检测元数据、ACP 启动配置、成员引擎选择与执行器结构化调用均已登记。官方安装入口为 `https://code.kimi.ai/kimi-code/install.sh`，登录使用 `kimi login`（device-code）或 API Key。真机安装 Kimi Code CLI `2.10.2` 后：协议握手通过、项目群管家真实回复 `OK`、群内 `@Agent` 定向回复与分项回执通过、Agent 私聊真实回合通过、关闭应用后同 profile 重启确认真实 `session/resume`（`resumed`，native session id 不变）并可继续回复。真机验收发现并修复两处 UI 缺陷：新建 Agent 后目录刷新未同步 @ 候选成员；成员已回复后底部仍显示过时“排队”静态回执。两处修复均经真机复验与单测通过；无残留 `kimi acp` 进程。
- **ZCode `0.18.4`**：现默认使用 `zcode app-server`（`session/create` + `session/send`），`ADE_ZCODE_TRANSPORT=cli` 保留一次性 `-p` 回退。真实 Electron 复验确认 Provider Config 成对注入、app-server 进程可回收，Built-in 定位错误消失；适配器指纹独立为 `zcode-app-server-session/v1`。本机缺少独立 CLI 的 `account-provider:*` 登录记录，`settings.model.available=[]`，默认 `account:bigmodel-individual-coding-plan/GLM-5.4` 不进入 Provider Registry，真实回复仍需先执行 `zcode login bigmodel`。该启动前失败归类为 `failed + dispatched_at=NULL`，不误记 `uncertain`；同一请求可安全重试且不重复落库，错误中显示登录指引并清理 Electron IPC 前缀。
- **Antigravity**：已定位 `/Applications/Antigravity.app`，但宿主 ACP 驱动需要的 `agy` CLI 未在 PATH 或既有安装位置解析到；未发起 ACP 或模型调用。

复审修复（2026-12-23）：UCR-FIX-01～05 已实施。Manager 与普通 interpret 只在真实模型调用前标记派发；已生成业务回复的 Manager manual/retryable 回合正常落账；Bot/Agent 只读对账可从已落库回复或 turn-end 收敛；会话归属校验先于账本重放；公开群引用与 Share 撤权按目标受众重新判定；direct opening/blocked 时底栏 Runtime 锁定。专项 56/56、D5 系列 327/327、Renderer 508/508 通过，真实 Electron 三宽度与补充交互场景 12 项复验通过。

仍待真实外部 Runtime 验收：H1–H9 完整业务链、Codex 跨重启暗号回读、真实多 Agent 接力、外部发布与按量/订阅费用对账。上述失败均保持明确阻断，不将 CLI 已安装等同于模型调用或续接验收通过。

## 内置 DSH 完整方案实施（2026-12-23）

实施分支：`feature/v1.5-runtime-cli-lifecycle`。方案：`docs/TK_MONEY_V1.5_EMBEDDED_DSH_SOLUTION_V1.0.md`。本轮由多个子 Agent 并行实现，主 Agent 完成集成与验收。

### 运行时与共享 Node

- DSH staging 默认生成 `nodeSource=shared`、`nodeExecutable='shared'`，共享 Node 固定在 `Resources/node/bin/node`（Windows 为 `bin/node.exe`）；旧私有 Node manifest 保持兼容。Main → Utility 通过 `ADE_DSH_NODE_EXECUTABLE` 注入，DSH 隔离环境不透传该路径或 `ELECTRON_RUN_AS_NODE`。
- 新增 `scripts/prune-dsh-runtime.mjs`：默认 dry-run，Level 1 清理 map/d.ts/docs/非当前平台 node-pty，Level 2 按显式白名单与保留闭包裁剪；重建 notices/provenance，清理失效 `.bin` 链接。阶段 3 的 OpenAI/Anthropic/Google SDK 与 sharp 保留。
- 宿主生产复制闭包仅为 `playwright-core@1.59.1`、`zod@3.25.76`；`lucide-react`、`zustand` 移到 devDependencies，锁文件 frozen/offline 校验通过。
- 新增 `scripts/dsh-headless-acceptance.mjs`：支持动态包加载 trace、真实模型/工具回合、跨进程 resume、分级超时、进程树清理、JSONL 脱敏审计。

### 复审修复

- 修复 DSH 启动 RPC/配置失败时子进程未登记且泄漏的问题；启动失败保留原错误并有界回收进程树。`session_close` 只有在 OS 进程实际退出后才确认资源释放。
- 修复 ADE MCP 退挂后仍写 `verified`：声明 MCP 的 Runtime 必须 `mcpAttached=true` 且 `hostMcpStatus=ready`。
- 默认管家跨重启复用同项目、同 Runtime、非成员绑定的 closed 会话，实际走 `session/resume` 并签发新 MCP token；不改变 panel/task_run/direct 的选择边界。
- native_session 可复用模型预写且内容完全一致的交付文件；不一致、空文件、目录、symlink 均拒绝且不覆盖、不登记产物。
- 修复共享 `conversation.read` 漏合并确定性 `team_welcome` 的问题；欢迎消息仍不写第二份表记录，正反向分页与增量游标不重复。

### 最终工程验证

- `pnpm run typecheck`：Node/Web 通过。
- `pnpm run build`：通过。
- `node --test scripts/__tests__/dsh-shared-node.test.mjs scripts/__tests__/prune-dsh-runtime.test.mjs`：14/14 通过。
- 最终 `pnpm test`：**320 个文件通过 / 3 跳过，3006 条通过 / 6 跳过 / 0 失败**，743.29 秒。跳过项为既有真实机器/真实业务门控。
- `pnpm run verify:dsh-runtime-darwin`：旧私有运行时兼容校验通过；最终 shared 暂存件单独校验通过。

### 最终裁剪与真实 ACP

最终 staging 从固定官方 Node/DSH 来源重新生成。Level 2 后运行时逻辑字节为 **173,179,718 B（约 165.2MiB）**，删除 107 个白名单包目录；verify 通过。`scripts/dsh-headless-acceptance.mjs --runtime-dir /tmp/tk-dsh-final-runtime --node /tmp/tk-dsh-final-node/bin/node --resume` 实测 **7 项通过 / 0 失败 / 3 项模型相关跳过**，动态加载集合为 230 个包。证据：`/tmp/dsh-headless-acceptance-evidence/final-l2-shared/`。

最终包：`dist/TK-Money-ADE-0.1.0-darwin-x64`；ZIP `227,689,403 B`，DMG `309,169,824 B`，`.app` 分配占用约 609M。ad-hoc codesign 严格校验通过；包内仅一份 Node 24.22.3，`dsh-runtime/node` 不存在；BUILD-INFO 的四项构建输入哈希与最终 `out/` 一致。

### 打包桌面验收

使用真实打包 Electron、独立 `--user-data-dir` 和 SQLite，无演示数据。项目创建、默认群/成员/欢迎消息、自定义 Base URL 保存及恢复官方、内置 DSH 检测均通过；最终 7 项检查全部 true，pageerror/console error 为 0。截图与报告：`/tmp/dsh-final-desktop/project-group-final.png`、`/tmp/dsh-final-desktop/final-report.json`。

打包内纯 `protocol` 验证为 `verified` / Runtime `ready`。审计 `agent.session_adapter_verified` 记录 `mcpAttached=true`，`session_close` 和实际进程树退出均通过；证据：`/tmp/dsh-final-desktop/protocol-evidence.json`。该路径不发送模型提示词。另一次 `runRealProbe` 在隔离环境无 Key 时于模型调用前明确报 `no API key`，未记为模型验收通过。

### 仍待外部条件验收

真实 DeepSeek 正文/工具回合与外部扣费、真实模型主动调用 ADE MCP、带历史暗号的跨重启回读、真实 BrowserHarness 模型链、多子代理实际费用对账仍需有效 Key 和对应业务场景。`native_session` 内部工具额度、DSH `workspace` 宿主探测、提权请求完整动作载荷及全树费用仍是方案中明确的限制，不把当前未知记为 0 或已验证。Windows 仅完成契约/单测，未做真机 staging 与打包。
