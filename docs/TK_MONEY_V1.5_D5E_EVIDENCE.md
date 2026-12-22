# TK-Money V1.5 D5-E 项目工作群与 Agent 会话连续性实施证据

> 依据：`docs/TK_MONEY_V1.5_D5E_PROJECT_TEAM_CHAT_SPEC_V1.2.md`
> 分支：`feature/v1.5-d5-e`
> 基线：`c7a4f3e`（D5-D 已含共享团队消息、讨论时间线与交接）；工作树：`.worktrees/v1.5-d5-e`

状态：D5-E E1–E5 与 E7-01～E7-09 已完成离线实现、集成与定向验证；schema 50。真实 Runtime/桌面 H1–H9 与 E6 真机验收未执行。各批次只记录实际运行过的验证，不把待实施用例写成已通过。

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

范围：邀请/复用/同名独立成员、稳定 shortId、停用 wait/handoff/cancel、停止未核实阻断、Manager 动作与手工路线；邀请零进程/零 scope/零租约/零推理。IPC/UI 由主 Agent 集成。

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

验收：E7 作业 12 例通过，覆盖 T27–T35；E7-01 索引 12 例与 V48/V49 迁移回归通过；未接设置页 UI 与真实外部模型。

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

## E6 未完成 / 边界

- 真实 Electron 桌面 H1–H9、真实 Codex persistent 跨进程 resume 比对、真实外部 Agent 交接与付费调用尚未执行，均保持待验，不宣称真机通过与零费用。
- E3 仅完成宿主动作、生命周期与 IPC；项目群 @ 选择器已显示成员，邀请/停用管理按钮与设置页开关未接入 UI。
- E7 设置页查看/纠正/忘记/暂停 UI 与 MCP 团队记忆查询未接入；当前提供宿主 API 与测试。
- 群原生发言经 `bot.send` 的失败重放沿用原幂等回执，不自动二次调用管家，避免未知回合重复计费；需要人工确认后发新消息继续。
- D5-D 历史遗留的独立改图预览入口仍未新增，仅保留成功回执历史。
