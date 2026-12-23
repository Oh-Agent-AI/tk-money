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

最终工程验证：`pnpm run typecheck`、`pnpm run build` 与 `pnpm run package:darwin` 通过；复审修复后的最终全量 `pnpm test` 为 **309 个文件通过 / 3 个跳过，2914 条通过 / 6 条跳过 / 0 失败**（785.38 秒）。跳过项为真实 D5-E Runtime 验收与既有真实机器外部依赖探针。

桌面离线验收（2026-12-23）：使用真实 Electron、隔离用户目录和 SQLite，未调用外部模型。覆盖 1440/1100/800 三宽度、Manager/Agent 成员面板、Manager 引用预览与发送、项目暂停时 direct 历史读取、@成员菜单、群信息、计划/审批卡和任务讨论。12 项检查通过，pageerror 与 console error 均为 0；12 张截图和报告在 `/tmp/d5-e-unified-visual/`。

UI/UX 视觉走查结论：消息层级、单层结构化卡、统一输入舱、成员面板与三宽度布局通过；完整 UX 暂不签收。群“全部 / 重要动态 / 与我相关”筛选尚未实现；群头部“运行”和“看板”仍指向同一入口，“原管家对话”命名与统一管家私聊不一致；成员列表英文角色、短 ID 与较长辅助文字仍增加阅读密度。上述问题需单独收口后再做最终 UX 签收。

桌面包：`dist/TK-Money-ADE-0.1.0-darwin-x64`。打包后的 `.app` 使用独立数据目录完成创建项目、打开项目群、schema 53 升级与零页面错误冒烟；报告为 `/tmp/d5-e-packaged-smoke-report.json`。

真实 Runtime 实测（2026-12-23）：

- **Codex `0.178.0`**：真实 app-server 握手通过，`tk-money-ade` MCP 为 `ready`，关闭与进程树退出均确认；全程未发提示词。通过生产 `ensureSessionAdapterVerified(force)` 写入验证记录后，工作记忆启用时 direct 会话确认为 `persistent`。真实暗号回合被账户用量上限拒绝，宿主返回 `uncertain` 且未自动重试；跨重启暗号回读因此仍待额度可用后完成。
- **ZCode `0.18.4`**：真实进程可启动；首个只读短回合被 CLI 以 `Select a model before sending a message` 拒绝，账本为 `uncertain`，未盲目重发。需先核对当前账户模型选择及宿主 Provider Config，再完成回环/交接。
- **Antigravity**：已定位 `/Applications/Antigravity.app`，但宿主 ACP 驱动需要的 `agy` CLI 未在 PATH 或既有安装位置解析到；未发起 ACP 或模型调用。

复审修复（2026-12-23）：UCR-FIX-01～05 已实施。Manager 与普通 interpret 只在真实模型调用前标记派发；已生成业务回复的 Manager manual/retryable 回合正常落账；Bot/Agent 只读对账可从已落库回复或 turn-end 收敛；会话归属校验先于账本重放；公开群引用与 Share 撤权按目标受众重新判定；direct opening/blocked 时底栏 Runtime 锁定。专项 56/56、D5 系列 327/327、Renderer 508/508 通过，真实 Electron 三宽度与补充交互场景 12 项复验通过。

仍待真实外部 Runtime 验收：H1–H9 完整业务链、Codex 跨重启暗号回读、真实多 Agent 接力、外部发布与按量/订阅费用对账。上述失败均保持明确阻断，不将 CLI 已安装等同于模型调用或续接验收通过。
