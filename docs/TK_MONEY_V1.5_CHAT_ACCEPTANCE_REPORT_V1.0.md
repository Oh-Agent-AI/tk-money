# TK-Money V1.5 项目聊天、Manager 与 Agent Session 真机验收报告与缺陷修复指南（V1.0）

- 验收日期：2026-12-24
- 验收分支：`cursor/phase-a-blockers-1e80`
- 基线提交：`a080a9f5f92b1a8ec5fbc4f3914ee5fbc2cf418e`
- 关联 PR：`https://github.com/Oh-Agent-AI/tk-money/pull/10`（验收时状态 `OPEN / MERGEABLE / CLEAN`）
- 关联规格：`docs/TK_MONEY_V1.5_PROJECT_CHAT_ORCHESTRATOR_SESSION_SPEC_V1.5.md`（阶段 A–D）
- 数据库 Schema：55
- 证据截图持久目录：`/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/`（共 11 张 PNG + `index.json`，本文图片链接均指向该目录绝对路径，便于在本机直接点击打开；截图不进 git）

## 0. 评审修复记录（相对 `f8807dc`）

本段只记录代码评审后的自动化修复，不替代下文真机结论。桌面端与真实 Runtime 的 PC-23 / PC-24 **没有**在本轮重跑。仓库内仍没有上文引用的规格文件 `docs/TK_MONEY_V1.5_PROJECT_CHAT_ORCHESTRATOR_SESSION_SPEC_V1.5.md`。

已修复：schema 55 升级前关闭同一归属的重复 active 会话；会话创建与成员绑定同一事务；Manager 回合把父回合接入生产执行；父回合 ID 对照本项目事件；关闭会话不能再关联；撤销响应不再带回摘要；关联来源引用落库；私密 Agent 回合不注入关联摘要；用户任务流转带上 `taskId`；Manager Runtime 保存必须带 `expectedRevision`；A1 窗口用例的填充时间戳。

本轮实际执行：

- `pnpm run typecheck`：通过
- `pnpm test`：332 个测试文件通过 / 4 个跳过；3070 条用例通过 / 7 条跳过
- `pnpm run build`：通过

## 1. 报告使用说明

本报告同时服务于两类执行者：人工开发者与代码修复 Agent。缺陷编号约定：

- `BUG-01` ~ `BUG-06`：功能逻辑、状态机、后端/投影语义缺陷，要求代码修复 + 自动化回归。
- `DEC-01` ~ `DEC-03`：涉及产品语义边界的决策项，修复前需确认结论（文中给出推荐默认值；若按推荐值直接执行，视为采用推荐默认值）。
- `UX-01` ~ `UX-10`：界面信息架构、视觉层级与文案一致性问题，以真机截图对比作为主要验收依据。

修复纪律（遵循仓库 `AGENTS.md`）：

1. 不破坏既有幂等与对账语义：`clientRequestId`、租约版本、重试沿用原授权、`uncertain` 先对账不重调模型等规则必须保留。
2. 任务完成、产物签收、经营指标达成继续分开举证；不得为了让状态好看而放宽验收门禁。
3. 修改数据库或共享筛选/投影契约时，同步检查新旧两条读取路径，避免重复实现再次漂移。
4. 每条 `BUG` 修复必须附带或更新对应自动化测试（见 §8 测试文件索引），并通过 §7 的必跑命令。

## 2. 验收环境与方法

- 桌面端：真实 Electron 应用，`--window-size=1440,900`，独立 `--user-data-dir` 隔离 profile，独立 SQLite 数据库（非生产库）。
- 操作路径：真实 UI 点击/键盘输入与正式 preload IPC（`window.ade.*`）结合；消息、任务、审计、卡片均落库并经正式查询接口回读。**未使用 mock Runtime。**
- 模型运行时：
  - 主力：Kimi Code `2.10.2`（ACP 常驻会话，订阅鉴权路径，未单独填第三方 Base URL/Key）。
  - 补充：Antigravity `1.6.3` 早期跑通真实 PC-23 / PC-24 验收，后续复测触发个人配额耗尽，本批对话截图统一改用 Kimi Code 2.10.2。
- 自动化验证基线（本轮修复提交后已执行）：
  - `pnpm run typecheck`：通过
  - `pnpm run build`：通过
  - `pnpm test`：329 个测试文件通过 / 4 个跳过；3052 条用例通过 / 8 条跳过（记录值）
  - Kimi Code 2.10.2 真实 PC-23 / PC-24 验收脚本：通过

## 3. 场景验收结论矩阵

| 场景 | 验收结论 | 证据截图 | 关联问题 |
|---|---|---|---|
| 群聊同时 @ 两个 Agent 分别回复 | 通过（功能）；回执 UI 重复 | [01](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/01-multi-agent-group-two-agents.png) | UX-02 |
| 群聊默认发给 Manager 并真实回复 | 通过 | [02](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/02-project-chat-manager-real-reply.png) | UX-01 / UX-02 / UX-04 |
| 群聊“仅 Manager 可见”消息隔离与回复 | 部分通过：可见性隔离与回复正确，但出现重复气泡、草稿残留与转圈 | [03](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/03-project-chat-private-manager-audience.png) | BUG-04、UX-05 |
| 群文本“可以”与伪造审批 JSON 拦截 | 通过：居中系统提示正确，后端 `author.kind === 'system'`，未执行历史卡 | [05](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/05-formal-confirm-guard-system-notices.png) | 无 |
| 执行后“需要你决策”正式卡与管家进展汇报 | 部分通过：卡片与汇报真实生成；但筛选归类交叉、卡片/汇报重复、文案含英文枚举 | [04](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/04-workflow-needs-you-and-execution-report.png) | BUG-03（关联 DEC-02）、UX-04、UX-06、UX-08 |
| 手动看板状态流转 `todo -> review` 与看板列更新 | 部分通过：状态与看板列更新正确，时间线有记录；但“正式变更”筛选为空、横幅误称“已产出” | [06](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/06-manual-status-moved-timeline-publish.png)、[07](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/07-board-columns-after-status-move.png) | BUG-02、BUG-05、UX-08 |
| 任务评论“公开到项目聊天”同步 | 通过：群里出现评论气泡，同步后按钮消失防重复 | [08](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/08-task-comment-published-drawer.png)、[09](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/09-task-comment-published-in-group.png) | UX-08（命名一致性） |
| Agent 私聊单轮回复 | 通过 | [10](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/10-agent-direct-single-turn.png) | UX-09 |
| 全新 Agent 私聊两轮上下文记忆 | 通过（功能）：第二轮准确只回复代号 `FRESH_CTX_9931`；但首轮误报上下文重建 | [11](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/11-agent-private-two-turn-memory.png) | BUG-01、UX-07、UX-09 |
| 跨上下文冲突 Agent 新私聊防绕过门禁 | 通过（设计行为）：拒绝打开并提示不以新会话规避；缺自助处理指引 | 无单独截图（运行日志/界面提示已核对） | DEC-03 |
| 真实计划制定（`plan` 阶段）与计划确认卡闭环 | **未通过**：Kimi Code 规划 180 秒超时，群里回写“计划制定失败：超时 180 秒”，未生成成功计划确认卡 | [09](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/09-task-comment-published-in-group.png) | BUG-06 |

## 4. 功能与逻辑缺陷（BUG）

### BUG-01（P1）全新私聊首轮误判为 `rebuilt`，展示误导性“线程恢复失败”提示

- 证据：[截图 11](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/11-agent-private-two-turn-memory.png)（全新“私聊复盘 Agent”第一轮即出现顶部蓝色重建横幅、右上“已按摘要重建”胶囊、消息流“已在新会话中继续”三处提示）。
- 复现步骤：
  1. 进入一个从未打开过私聊的活跃 Agent，点击“新建私聊”。
  2. 首次建立原生 ACP 线程并发送一条消息。
  3. 观察私聊面板顶部、右上角状态标签和消息流分隔提示。
- 期望：首次创建原生线程属于正常新会话（`live`），不显示重建横幅、不插入“已在新会话中继续”通知。
- 实际：被标记为 `rebuilt`，附带工作摘要，并触发 `native_session_replaced` 通知。
- 代码根因：
  - `src/utility/agent-session/service.ts:1152-1162`：`deriveStartContinuity(info)` 在 `!info.createdNew` 返回 `live`、`previousNativeId` 匹配返回 `resumed`、不匹配返回 `rebuilt` 之后，兜底分支 `return { mode: 'rebuilt', reason: 'initial_new_thread' }` 把**首次创建（`previousNativeId == null`）**也归为 `rebuilt`。
  - `src/utility/agent-session/service.ts:1412-1430`：`derived.mode === 'rebuilt'` 时构造 `summaryText` 并记录 `native_session_replaced` 通知。
  - `src/renderer/src/components/agent-session/direct-binding.ts:124-128` 与 `:138-153`：将 `rebuilt` 映射为“已按工作摘要重建上下文（rebuilt）：…原生线程未能直接恢复…”及“已按摘要重建”标签。
- 修复要求：
  1. `previousNativeId == null && !info.previousNativeId` 的首次新建分支返回 `{ mode: 'live', reason: 'initial_new_thread' }`（或在类型允许下引入明确的 `created` 语义，优先复用 `live` 避免扩散枚举与 DB CHECK 约束改动；注意 `schema.ts` 对 `continuity_mode` 有 CHECK 约束，**不要为此新增枚举值以免触发 schema 迁移**）。
  2. `rebuilt` 仅用于：旧 `nativeSessionId` 存在但恢复失败/换了新 ID，或显式 `rebuildFailureReason` 非空。
  3. 检查首条用户消息前缀注入逻辑（`team-deliveries.ts:1962` 附近 `continuityMode === 'rebuilt' && summaryText`）：确认首轮新建不会误附“重建摘要”前缀（首轮项目简报若属于原有 briefing 注入则保持不变，仅去除“因重建而附摘要”的分支）。
- 自动化验收：
  - 在 `src/utility/__tests__/` 对应 session service 测试或新增用例：首次打开私聊断言 `continuityMode === 'live'`、`notice` 不含 `native_session_replaced`、摘要消息流无重建提示。
  - 更新/补充 `src/renderer/src/components/agent-session/direct-binding.test.ts`：`live` 时 `notice === null`。
- 真机验收：全新 Agent 第一轮对话顶部无蓝色重建横幅，右上显示“在线私聊”或“新建会话”，消息流无“已在新会话中继续”。

### BUG-02（P1）任务状态流转未归入“正式变更”，且审计分类函数重复实现

- 证据：[截图 06](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/06-manual-status-moved-timeline-publish.png)（“全部”下可见灰色 `状态流转：todo -> review`，切到“正式变更”为空）。
- 复现步骤：
  1. 在项目看板手动将任一任务从 `todo` 移到 `review`。
  2. 打开任务抽屉 →“讨论与动态”，确认“全部”中有 `状态流转：todo -> review`。
  3. 点击“正式变更”筛选。
- 期望：“正式变更”显示该次状态流转记录（`todo -> review`），且以清晰的变更条目样式呈现。
- 实际：“正式变更”为空；该记录在“全部”里以 `system` 普通系统行渲染。
- 代码根因：
  - 审计落库动作码为 `action: 'task.transition'`（`src/utility/db/task-lifecycle.ts:1161` 附近，`reason` 才是 `状态流转：...`）。
  - 分类函数 `kindFromAudit` / `taskKindFromAudit` 只把含 `plan_patch` / `dependencies` / `plan` 的动作归为 `change`：`task.transition` 不含这些子串，最终返回 `'system'`。而 `changes` 筛选仅匹配 `kind === 'change'`。
  - 两处重复实现且规则一致地错：
    - `src/utility/db/task-timeline.ts:33-50`（`kindFromAudit`、`matchesFilter`）
    - `src/utility/chat/conversation-message-reader.ts:262-280`（`taskKindFromAudit`、`matchesTaskFilter`）
  - 两处都有 `action.includes('review')` 判为 `'quality'` 的规则：若动作码包含 `review`（例如 `task.review` 或动作码里带状态名 review），会被误判为“质检”。当前 `TaskDiscussionPanel.tsx:63` 实际走 `useConversationTranscript` → `conversation-message-reader.ts`。
- 修复要求：
  1. 抽取唯一的共享分类函数（放在 `src/utility/db/` 或共享内部模块供两处引用，删除重复副本），`TaskTimelineFilter` 分类规则只维护一份。
  2. 明确映射表（精确匹配动作码前缀，替代宽泛 `includes`）：
     - 任务状态流转（`task.transition`）、负责人/优先级/字段修改、计划与依赖调整 → `'change'`。
     - 质检报告、验收结论（需区分“验收操作改变状态”还是“质检记录”：若一条审计同时是状态流转，优先归入 `'change'`，避免同一动作在多个筛选下不可预期；具体动作码清单先从 `task-lifecycle.ts` / `publish.ts` 枚举核对后写死测试样例）→ 按核对后的映射表归类。
  3. 同步检查 `TaskTimelineItemView` 渲染分支（`src/renderer/src/components/chat/MessageBlockRenderer.tsx` 或任务时间线行渲染），确保 `'change'` 类型有对应的可读标签（如“变更”徽标），不会落入未知兜底。
- 自动化验收：
  - 更新 `src/utility/__tests__/chat-conversation-reader.test.ts`（约 1012 行已有 `taskFilter: 'changes'` 用例）与 `task-timeline` 测试：构造 `task.transition` 审计，断言 `all` 与 `changes` 均返回、`discuss` 与 `quality` 不返回；并断言两条读取路径（`tasks.timeline` 与 conversation reader）对同一审计集合结果一致。
- 真机验收：重复 `todo -> review`，切到“正式变更”能直接看到该条状态流转。

### BUG-03（P1）群“任务动态”筛选收不到进展汇报，分类边界交叉

- 证据：[截图 04](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/04-workflow-needs-you-and-execution-report.png)（“正式卡片”下有汇报与卡片）、[截图 09](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/09-task-comment-published-in-group.png)。
- 复现步骤：
  1. 让项目产生管家“进展汇报”（`progress` 类型 `bot_messages`）与系统通知，手动流转一次任务状态。
  2. 在项目聊天切换“任务动态”与“正式卡片”筛选。
- 期望：“任务动态”能看到管家进展汇报、任务状态/进度动态；“正式卡片”集中展示需要决策或确认的卡片。
- 实际：管家“进展汇报”只出现在“正式卡片”，不进“任务动态”；手动状态流转也不产生任何群动态块，导致“任务动态”在缺少系统提示消息时为空。
- 代码根因：
  - `botBlocks`（`src/utility/chat/chat-message-projector.ts:507-522`）把 `progress` / `report` 分别映射为 `{ kind: 'progress' }` / `{ kind: 'report' }`。
  - `src/shared/chat/group-filter.ts:5-21`：`CARD_KINDS` 包含 `'progress'` 和 `'report'`，因此它们命中 `'cards'`；而 `'updates'` 仅匹配 `message.author.kind === 'system'` 或 `timeline_event` / `status` 块。
  - `ProjectTeamChatPanel.tsx:253-256` 用 `filterProjectGroupMessages(messages, messageFilter)` 过滤；手动状态流转不写群消息（`task-lifecycle.ts` 只写审计和任务讨论时间线），因此不会出现在群流中。
- 修复要求：先按 **DEC-02** 确认边界（默认推荐方案见 §5），再同步修改 `group-filter.ts` 及其单元测试 `src/shared/__tests__/chat-group-filter.test.ts`；若 `DEC-01` 采用推荐方案（手动流转写一条轻量群系统动态），确认其 `author.kind === 'system'` 或块为 `status`，能被 `updates` 命中，且不会让 `'discuss'` 混入（`status` 已使 `discuss` 排除该消息，符合预期）。
- 自动化验收：`chat-group-filter.test.ts` 覆盖 `progress`、`report`、`approval/plan`（`needs_you` 对应 `approval` 块）、纯文本、`system` 作者消息在四个筛选下的归属。
- 真机验收：触发一次执行汇报与一次手动状态流转后，“任务动态”可见对应轻量条目，“正式卡片”只保留需决策的卡。

### BUG-04（P0）`TEAM_SEND` 同步阻塞等模型回完，导致草稿残留、loading 假死与重复消息

- 证据：[截图 03](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/03-project-chat-private-manager-audience.png)（两条完全相同的“仅 Manager 可见”用户气泡，第一条已回复，第二条尚无回复，输入框仍保留同一段原文且发送按钮在转圈）。
- 复现步骤：
  1. 项目聊天受众切到“仅 Manager 可见”，输入一段文字并发送。
  2. 在 Manager 模型生成期间观察输入框与消息流：用户气泡已出现在流里，但输入框原文未清空、发送按钮持续 loading。
  3. 在等待期间编辑一下输入框（或切换受众/任务再切回，或网络/IPC 抖动导致回执 `uncertain` 后再次提交），可能产生第二条相同用户消息。
- 期望：点击发送后，用户消息一旦落库，立即清空输入框并恢复输入状态；消息下方显示“发送中 / 等待管家回复”的轻量状态，Manager 回复异步到达。重复点击或重试不得生成第二条消息。
- 实际：前端把“消息落库”与“模型回复完成”绑在同一个 `await` 上，期间草稿一直留在输入框且 spinner 转动；与 `syncChanges` 提前拉取落库气泡叠加，形成“消息已发出但草稿还在”的错觉，诱发二次提交。
- 代码根因：
  - 后端链路同步等模型回合完成：
    - `src/utility/index.ts:1136-1154` `TEAM_SEND`：`await routeTeamSend(...)`。
    - `src/utility/db/team-collaboration.ts:2216-2241`：`await bot.sendIdempotent(...)` / `await bot.send(...)`。
    - `src/utility/bot/runtime.ts:1163-1232`：`sendIdempotent` 的 `execute` 调用 `sendCore(...)`，该 Promise 直到模型理解/回复回合结束才 resolve。
  - 前端状态清理时机错误：
    - `src/renderer/src/store/useTeamStore.ts:781-840`：`set({ sending: true })` 后 `await window.ade.team.send(payload)`，直到返回后才在 828–840 行清空 `draft`；而 782–784 行的 150ms 定时器已把已落库的用户消息同步进 `messages`。
  - 未决状态可被静默清掉：`useTeamStore.ts:700-716` `setAudience` / `setQuoteAudienceFloor` 在 `wasUncertain` 时直接把 `sendError` 和 `lastReceipt` 置空（不清 `lastFailedAttempt`，但用户失去“当前有未核对请求”的提示）。
- 修复要求（**不得牺牲幂等与防重**）：
  1. 推荐方案：将 `TEAM_SEND` 拆为“落库 + 登记派发后立即返回回执（含 `messageId` / `deliveryIds`）”与“后台执行 Manager 回合”两段。回执返回后前端立即执行现有成功分支清理 `draft`、`replyToId`、临时附件与 `sending`（`useTeamStore.ts:827-845` 逻辑前移触发条件为“消息已落库”），`syncChanges` 照常增量拉取。Manager 执行状态通过现有 `team_changes` / 会话事件驱动 typing 或流式状态展示。
  2. 若架构上暂时保留同步 IPC，则前端必须在收到“用户消息已落库”信号（或 150ms 同步确认消息存在后）立即清空草稿并复位 `sending`，绝不能以模型回合完成作为清空草稿的时机；并在 `sending` 期间禁用重复提交但**允许继续输入下一条草稿**（当前草稿被占用不能输入新内容也是问题）。
  3. `sendState === 'uncertain'` 时保留未决提示与“核对结果”入口（沿用 `lastFailedAttempt` 的 `clientRequestId` 幂等核对）；切换受众、任务、引用只能改变新输入上下文，**不得清除未决提示**。确需放弃原请求重发时，必须由用户显式点击“作为新消息发送”并二次确认，生成新 `clientRequestId`。
  4. 检查任务抽屉发送路径 `task-discussion-controller.ts` 是否有同样的草稿清空时机问题，保持一致。
- 自动化验收：
  - 更新 `src/renderer/src/store/useTeamStore.test.ts`：mock `window.ade.team.send` 为可控延迟 Promise，断言消息被同步进列表后（或 IPC 落库返回后）`draft === ''` 且 `sending === false`；断言 `uncertain` 状态下调用 `setAudience` 不会清掉未决提示；断言同一 `clientRequestId` 核对重发不会产生第二条消息。
  - 更新 `src/utility/__tests__/v15-05d-d5-e01-project-team.test.ts` 等路由测试：验证提前返回的回执仍写 `chat_send_requests` 幂等账本、携带 `deliveryIds`，后台失败时回执/状态可追踪且不自动重调模型（`noAutoRetryOnFailure` 语义保留）。
- 真机验收：用一段会让 Manager 思考 15 秒以上的指令测试，发送后 1 秒内草稿清空、按钮恢复、用户气泡留在流中并显示“管家处理中”，只产生一条用户消息。

### BUG-05（P1）无产物任务进入 `review` 显示“已产出，等待人工验收”

- 证据：[截图 06](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/06-manual-status-moved-timeline-publish.png)：横幅“已产出，等待人工验收”，下方产物卡片却写“该任务尚未关联产物版本”。
- 复现步骤：对任意未关联产物的任务手动执行状态流转到 `review`（`todo -> review`），查看抽屉顶部状态横幅与产物区。
- 期望：横幅如实反映“任务已移至待验收，但尚未关联交付产物/版本”（提示需补充交付说明或验收依据），不声称“已产出”。
- 实际：只要 `status === 'review'` 就显示“已产出”。
- 代码根因：`src/renderer/src/components/task-card/meta.ts:383-386` 中 `if (task.status === 'review')` 仅根据 `currentArtifact` 拼 `version`，`currentArtifact` 为空时 `version` 为空字符串，仍拼接 `已产出，等待人工验收`。该函数只接收展示所需参数，未区分“有交付证据的待验收”和“手动移入的无产物待验收”。
- 修复要求：
  1. 在 `meta.ts` 的状态文案函数中区分 `currentArtifact` 是否存在：
     - 有产物版本：`已产出 v{N}，等待人工验收`（保留）。
     - 无产物版本：`已移至待验收，尚未关联交付产物`（tone 可保留 `waiting` 或新增提示性 tone，同时更新该函数单测）。
  2. **门禁核对（不要直接一刀切禁止，避免误伤人工工作流与现有测试）**：检查 `src/utility/db/task-lifecycle.ts` 的 `transitionTaskStatus` 与 `AGENTS.md` 的“任务完成、产物签收、经营目标达成各有对应证据”约定，核对现有测试对“无产物进入 review（区别于 `done`）”的预期。进入 `review` 本身允许暂存候选，但进入 `done` 的证据门禁不得放宽；同时在任务抽屉“无产物待验收”横幅旁提供明确引导（如“补充交付说明”或“退回重做”入口）。
  3. 顺带修正截图 04 同类状态卡片/横幅的角色显示：卡片正文里出现英文枚举 `角色 research 尚未接入自动执行器`（属于卡片正文生成文案或展示层未翻译），使用 `memberRoleLabel` / 角色中文映射统一展示中文角色名（注意 `ROLE_META` 里的 `label` 是“爆款拆解 Research”双语名，可按语境选用纯中文名映射）。
- 自动化验收：补充 `meta` 测试覆盖“有产物 / 无产物”两种 `review` 分支文案；跑 `task-lifecycle` 既有测试确认未改变状态门禁契约。
- 真机验收：无产物任务流转到 `review` 后，横幅与产物区不再自相矛盾。

### BUG-06（P0 未闭环）Kimi Code 真实计划制定 180 秒超时，失败无诊断、无进度反馈

- 证据：[截图 09](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/09-task-comment-published-in-group.png)（连续两条裸文本：“收到，基于原需求重新制定计划（仅生成新的待确认预览，不会自动确认）…” → “计划制定失败：超时 180 秒。可以再发一次目标，或在上方换一个 Agent。”）。
- 复现步骤：在 Kimi Code 作为 Manager 引擎的项目聊天中，发送触发规划或重新规划的目标（如“基于原需求重新制定计划…”），等待 180 秒观察群流与计划卡列表。
- 期望：在规定时间内产出符合 `COORDINATOR_PLAN_JSON_SCHEMA` 的计划预览卡，或超时前有可见进度心跳，失败后保留可排查日志与明确重试入口。
- 实际：180 秒后失败，群里只有纯文本失败说明，没有计划卡，且临时 profile 清理后 `run.log` 一并丢失。
- 已确认的代码事实：
  - `src/utility/bot/runtime.ts:1320-1340` `regeneratePlanFromPrompt` 异步调用 `planAsync(projectId, text)`，失败走 `appendBotText(..., buildPlanFailureMessage(err))`。
  - `src/utility/bot/conversation.ts:175` `buildPlanFailureMessage` 拼出“可以再发一次目标，或在上方换一个 Agent。”（顶栏筛选行并无直接切换 Agent 下拉，引擎入口在“配置”弹层内，指引位置不准确）。
  - `src/utility/coordinator/planner.ts:1515-1540`：当 `sessions && !cliRunnerOverride && isSessionDriverRuntime(binding.runtimeId)` 时走 `runBotTurn({ phase: 'plan', timeoutMs: DEFAULT_TIMEOUT_MS, ... })`；`DEFAULT_TIMEOUT_MS` 来自 `src/utility/runtime/cli-runner.ts:89`，值为 `180_000`。规划与轻量对话共用同一 180s 超时预算。
  - 前端在规划期间没有任何逐字或阶段流式输出（`LiveTurnBlock.tsx` 注释说明 Bot 最终回复是 JSON，不显示 text），用户看到的是 3 分钟静态等待后一条与正文同样式的失败文字。
- **尚未实证的根因（必须承认的边界）**：本次临时 profile 已在脚本结束时删除（`/tmp/tk-v15-work-comm-continue.mjs` 末尾 `rm(profile, ...)`），对应规划 `run.log` 不存在。因此 180 秒内 Kimi 是在长推理、生成超长 JSON、ACP 权限请求被拒后重试，还是工具调用循环，**当前无日志证据，不得凭空断定是 Kimi 模型能力问题或直接调大超时掩盖**。
- 修复要求（分两步走，先取证再定参数）：
  1. **补可观测性与失败留证（第一步必做）**：
     - 规划失败/超时时，在错误落库前把该次规划会话的关键诊断信息写入持久位置（例如 `store.dataDir` 下的 `bot-plan-diagnostics/<projectId>/<timestamp>.json` 或保留对应 run 目录），至少包含：runtime/model、耗时、ACP 收到的 `tool_call` 次数与最近工具标题、权限请求次数及被取消原因、已接收文本字符数与末尾 500 字摘要、最后一条 `session/update` 类型。`runBotTurn` / session port 若暂未暴露统计，需在 `turn.ts` 统计已观测事件数并随超时错误挂载。
     - 规划期间向群流或 Manager 状态区发轻量进度心跳（如“已思考 30 秒 / 正在校验计划结构”，复用 `wf.planning` 状态与 `team_changes` 推送，不刷大量普通消息）。
  2. **修正失败消息与交互**：
     - `buildPlanFailureMessage` 去掉“在上方换一个 Agent”的错误位置描述，改为“可重试规划，或在聊天右上角「配置」中切换管家引擎”，并对超时给出“查看诊断详情”或复制诊断摘要入口。
     - 规划失败消息在 UI 上以警示样式（图标 + 错误色/边条）呈现，且附“重试规划”按钮（按钮触发 `regeneratePlanFromPrompt` 对应 IPC，而不是让用户手打文字再走自然语言理解）。
  3. **完成一次保留证据的真实复现**：
     - 用不自动删除 profile 的真机脚本触发一次 Kimi 规划；若仍超时，读取诊断 JSON 和 `run.log` 后，在本文档或后续修复记录中补充真实根因（是 token 上限截断 JSON、工具循环还是超时预算过小），再决定是调整 `phase: 'plan'` 专属超时（例如独立常量 `PLAN_TURN_TIMEOUT_MS`）、限制计划任务数/精简 schema 输出，还是修复工具/权限配置。**禁止在未看日志前盲目把超时改大就标记完成。**
- 自动化验收：
  - 超时路径单测断言诊断信息被持久化、`buildPlanFailureMessage` 新文案正确、包含重试动作 ID。
  - `pnpm test` 中 `bot-conversation.test.ts`、`bot-runtime.test.ts`、`bot-turn.test.ts` 相关超时断言同步更新。
- 真机验收：Kimi Code 下完整走通“提交目标 → 看到规划进度 → 生成计划确认卡 → 点击卡片正式确认按钮 → 任务落看板”闭环，并截取全流程干净截图（若仍失败，提交诊断 JSON 内容与模型原始尾部输出作为根因证据）。

## 5. 修复前需确认的产品语义决策（DEC）

### DEC-01：手动看板状态流转是否同步一条轻量系统动态到项目群

- 背景：当前 `transitionTaskStatus` 只写任务审计与任务讨论时间线，不写 `team_messages`（群流无感知）；而“任务动态”筛选又因缺少状态类块而内容稀少。
- 推荐默认值（采用即按此实施）：手动 `transitionTaskStatus` 提交时，同步写一条 `audience = 'team'`（或继承任务可见范围，注意 `private` 任务不可泄露到群）、`author.kind = 'system'` 的轻量系统动态到群流（复用系统行 `SystemNoticeLine` 居中灰字渲染，不生成黄色卡片），文案形如“任务「标题」状态流转：待开始 → 待验收”。
- 约束：高频自动调度/批量流转需限流或聚合，不能在一次调度循环里刷屏；私密/仅管理可见任务的状态变动不得写成全员可见。必须同步更新 D5-E 既有测试中对“手动流转不产生群消息”的断言（先 `grep` 确认是否有测试锁死了这一行为，若有，说明原设计为刻意不投影，需同步修改测试注释与规格说明）。

### DEC-02：群筛选 Tab “全部 / 讨论 / 正式卡片 / 任务动态”的归属边界

- 推荐默认值：
  - `正式卡片`（`cards`）：`plan`、`approval`（含 `needs_you`）、`runtime_permission`、`handoff`（以及 `artifact_refs` 若作为独立交付签收卡展示；建议保留 `artifact_refs` 在 cards 或归 updates 二选一并写清注释）。
  - `任务动态`（`updates`）：`progress`、`report`、`timeline_event`、`status` 块，以及 `author.kind === 'system'` 的消息。
  - `讨论`（`discuss`）：仅含 `text` / `quoted_message` 且不含卡片/动态块的消息（现有逻辑基本符合）。
  - `retrospective` / `summary`（复盘/总结卡）：建议归 `cards`（属于结构化正式产出），在代码注释里写明，避免测试与实现理解不一致。
- 修改点：`src/shared/chat/group-filter.ts` 中的 `CARD_KINDS` 与 `UPDATE_KINDS`（从 `CARD_KINDS` 移出 `progress`、`report`），同步更新 `chat-group-filter.test.ts` 用例名“正式卡片与任务动态分开”的期望数组。

### DEC-03：跨上下文冲突拒绝私聊时的用户自助指引

- 背景：实测旧 Agent 因已有跨上下文冲突被 `OPEN_REJECTED` 拒绝，提示“按拒绝原因处理，不以新会话规避拒绝”。防绕过门禁正确，但普通用户不知道该去哪里处理冲突。
- 推荐默认值：保留门禁不变；在前端展示 `OPEN_REJECTED` 时，把后端 `continuity.nextAction` 原文作为主文案，并附一个次级按钮“查看该成员会话”（跳转到 `Agent 会话` 列表并选中对应 `memberId` 的冲突会话），不提供绕过冲突的“强制新开”入口。

## 6. UI/UX 优化项（UX）

以下各项均以真机截图与 Grok Bot / Cursor 项目聊天的清晰度为参照。建议在一个集中批次内完成，完成后按 §7 统一重截审查。

### UX-01（P0）侧栏“项目聊天”与“项目管家”双入口指向同一视图，存在双选中态

- 证据：图 01、04、11 左栏同时出现“项目聊天”和“项目管家”（绿点）。
- 代码位置：`src/renderer/src/components/LeftSidebar.tsx:498-518`（`data-testid="nav-manager-anchor"`），其 `onClick` 为 `setMainView('project-team')`，`aria-current` 和选中样式也判断 `mainView === 'project-team'`；上方“项目聊天”同样判断 `mainView === 'project-team'`。
- 问题：用户已经处在项目聊天时点它毫无反馈（此前实测已反馈此点）；读屏会读出两个 `current="page"`。
- 目标方案：删除侧栏独立的“项目管家”按钮（连同不再使用的 `managerName` / `profileManagerName` 冗余计算若不再被别处引用一并清理）；保留 `data-testid="nav-project-group"` 的“项目聊天”项，把 Manager 的状态指示点放到该项右侧（空闲绿点 / 处理中脉冲动效 / 暂停灰点，带 `aria-label` 说明，同时给“项目聊天”补 `aria-current={mainView === 'project-team' ? 'page' : undefined}`）。同步更新 `LeftSidebar` 相关测试（搜索 `nav-manager-anchor` 的测试引用改为断言“只有一个项目聊天入口、状态点 `aria-label` 正确”）。

### UX-02（P1）顶栏筛选 Tab 与 Manager 引擎配置混排；投递回执三处重复

- 证据：
  - 图 01 顶栏：`全部 | 讨论 | 正式卡片 | 任务动态` 右侧紧挨着 `项目管家 Kimi Code 配置`。
  - 图 01 消息流与底部：用户气泡下已有 `✓ 竞品分析 Agent 已回复 ✓ 内容创意 Agent 已回复`，输入框上方又出现一张卡片条重复同样回执，卡片底部还有一行“已保存到群消息，目标成员均已回复”。
- 代码位置：
  - `src/renderer/src/components/board/ProjectTeamChatPanel.tsx` 顶栏布局与底部回执区（引用 `MemberRouteReceiptList` 的底部容器、`describeTeamReceipt` / `lastReceipt` 展示行）；消息内回执在 `src/renderer/src/components/chat/MessageRow.tsx:135-139`。
- 目标方案：
  1. 顶栏左侧只放筛选 Tab；把 Manager 引擎 chip（如 `管家 · Kimi Code` + 小齿轮/“配置”入口）移到顶栏右侧，与“预算未授权”“更多”按钮组成右侧操作组，筛选区与配置区视觉分离。
  2. 投递/回复回执只保留消息下方的 `MemberRouteReceiptList` 一处（紧凑显示，多位成员可横向排列头像缩写+状态，点击展开详情）。删除输入框上方常驻的回执卡条；`lastReceipt` 的普通成功提示不再常驻，改为短暂（约 4 秒自动消失）的行内轻提示或合并到发送按钮右侧状态位；`uncertain` / `blocked` 错误提示保留在输入框上方并带操作按钮（见 BUG-04）。
- 验收检查点：在 1440×900 窗口下，任意时刻屏幕内同一条消息的回执文本只出现一次；顶栏筛选 Tab 组内不含引擎配置文字。

### UX-03（P0）非用户消息裸文本无气泡容器，且同人连续合并无时间窗导致组头丢失

- 证据：图 09 中“已确认收到仅 Manager 可见的沟通备注…”有 `项目管家` 头像行，但紧随其后的“收到，基于原需求重新制定计划…”和“计划制定失败：超时 180 秒”两段既无头像/署名/时间，又无气泡背景，像两段散落日志，失败文字颜色与正常正文完全相同。
- 代码位置：
  - `src/shared/chat/presentation.ts:25`：`text` 块 `presentation: 'document_flow'`（非用户消息走纯文本流）；`MessageBlockRenderer.tsx:55-75`：非 `user_bubble` 文本直接渲染 `<p>` 或 `<BotTextBody>`，无气泡容器。
  - `src/shared/chat/grouping.ts:96-120`：`continuedSenderIds` 只判断“同作者 + 同一天 + 中间无 breakSenderGroup 块”，**没有时间差上限**；图 09 中后两条文本与前一条 `05:25` 的管家消息间隔数分钟仍被合并，`MessageRow.tsx:62-66` 因此隐藏了它们的署名头。
- 目标方案：
  1. 给 `continuedSenderIds` 增加时间窗阈值（推荐 5 分钟，写常量并导出供测试），超过 5 分钟的下一条消息必须重新显示署名行与时间。
  2. 非用户对话文本（Manager、Agent 的 `text` 块）采用统一浅色层级气泡容器（深色主题用比背景亮一档的 `bg-surface` / 细边框圆角块，左对齐，最大宽度与现有内容列一致；参考 Grok Bot 截图 3–7 的浅灰圆角气泡 + 小头像 + 角色色名字）。若担心一次改 `presentation.ts` 影响面过大，可在 `MessageBlockRenderer.tsx` 的非用户 `text` 分支外层加气泡容器类名，不改 `user_bubble` 与 `compact_status` 分支。
  3. 同一作者连续多条消息（`continuedSender === true`）用左缩进对齐组首正文位置 + 收紧间距（如 `mt-1` 而非大段空白），让眼睛能看出它们属于上面的组首。
  4. 失败/超时类文本（如 `计划制定失败`）不要以普通正文裸排：后端可发结构化块或在文本识别上为 `buildPlanFailureMessage` 增加明确类型/标记（优先通过消息元数据或结构化块区分，避免纯字符串前缀正则误判用户发言；若暂用前缀识别，仅限 `author.kind !== 'user'`），渲染为警示行（警示图标 + 错误色文字 + “重试规划”按钮，配合 BUG-06）。
- 验收检查点：真机重截图 09 同场景，每条失败消息有图标/颜色区分与重试入口；相隔 10 分钟的同人两条消息各自显示署名与时间。

### UX-04（P1）受众术语三套并存，私密消息视觉感知过弱

- 证据：图 03、04、09。输入框开关写“团队可读 / 仅 Manager 可见”，卡片上方标签写“管理可见”（图 04、09），消息上方又写“仅 Manager 可见”（图 03）；私密消息与普通消息仅差一行小灰字。
- 代码位置：`src/renderer/src/store/useTeamStore.ts:35-45`（`messageAudienceLabel` / `composerAudienceLabel` 中 `control` 返回 `'管理可见'`，`private` 返回 `'仅 Manager 可见'`，默认 `'团队可读'`）。
- 目标方案：
  - 统一映射（建议值，同步改 `useTeamStore.test.ts` 约 398–414 行断言）：`team` → `团队可见`；`private` → `仅管家可见`（或保留 `仅 Manager 可见`，二选一全局统一，推荐跟随中文界面用“仅管家可见”）；`control` → 若保留独立管理受众，用“管家与成员管理可见”并在提示中解释谁可见，若 `control` 实际仅 Manager 与系统可看，则直接复用 `仅管家可见`，避免“管理可见”这种模糊词（先查 `team-contracts.ts` 与 reader 对 `control` 的可见性定义再定文案）。
  - 视觉强化：私密消息气泡左上/消息头加 `Lock` 小图标 + 受众文字，气泡加细的主题色边框；输入框切到私密受众时给整个输入框容器加可见描边（如 `ring-1 ring-info-fg/40`）和 placeholder 提示“仅管家可见，其他 Agent 不会看到”，保留现有说明小字但提高对比度。

### UX-05（P1）输入框“当前受众”与“@ 发给谁 / 不关联任务”职责重叠

- 证据：图 01、03 输入区上方一行 `当前受众 [团队可读][仅 Manager 可见]`，框内又有一行 `[@ 发给：项目管家 ▾] [不关联任务 ▾]`，placeholder 再写“可 @ 指定成员”。
- 代码位置：`src/renderer/src/components/board/ProjectTeamChatPanel.tsx:430` 附近（受众开关行）与输入框工具行。
- 目标方案：
  - 合并为输入框底部一条工具栏：左侧为接收对象 chip（默认“默认：管家跟进”，点 `@` 或 chip 选择具体成员），右侧为受众锁开关（一个下拉或互斥切换，文案“团队可见 / 仅管家可见”）。选择“仅管家可见”时自动清空非 Manager 的 `@` 选择（沿用 `useTeamStore.ts:701` 现有逻辑），并在 chip 上明确显示“发给：项目管家”。
  - “关联任务”改为 `+` 或链接图标弹出的菜单项；未关联任务时不常驻“不关联任务”下拉框，关联后才在框内显示可移除的任务 chip。
  - 群 placeholder 精简为“发消息到项目聊天（Enter 发送，Shift+Enter 换行）”。

### UX-06（P1）待决策卡片大色块过重、缺直接动作、与管家汇报同屏重复

- 证据：[截图 04](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/04-workflow-needs-you-and-execution-report.png)。两张大土黄色块卡片上面只写“需要你决策”，任务名埋在正文里；待验收卡唯一按钮是“查看任务”；下方管家又发“【执行报告】本轮有 2 项任务需要你处理”把两条任务重复列一遍；卡片顶标“管理可见”与全局术语不一致；正文出现 `角色 research` 英文枚举。
- 代码位置：卡片渲染在 `src/renderer/src/components/chat/MessageBlockRenderer.tsx` 的 `approval` 分支及对应卡片组件（`needs_you` 卡组件），汇报文本来自后端调度汇报模板（`【执行报告】本轮有 N 项任务需要你处理` 所在 utility 模块）。
- 目标方案：
  - 卡片视觉减重：去掉大面积黄/棕色底填充，改为深色卡片底 + 左侧 3px 琥珀色竖条 + 细边框；第一行直接放加粗任务标题，类型徽标（“待验收”/“人工处理”）放右侧或标题旁，正文只保留一句原因说明。
  - 主按钮按场景给直接行动：待验收卡主按钮“去验收”（点击打开该任务抽屉并定位到验收区），次按钮“查看详情”；人工执行卡主按钮“去处理”（打开任务抽屉），保留“跳过这项任务”为次级文字按钮。
  - 汇报去重：调度循环在已发出未处理的 `needs_you` 卡时，不再追加重复列举同批任务的纯文本段落，改为一句简短聚合引导（或不发文本，仅更新卡片状态）；至少要避免同一轮“卡片 2 张 + 文本复述 2 条”同时出现。
  - 角色枚举中文化（见 BUG-05 第 3 点）。

### UX-07（P1）私聊头部标题重复与状态标签冗余（与 BUG-01 联动）

- 证据：[截图 11](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/11-agent-private-two-turn-memory.png) 右侧顶部：
  - 第 1 行：`与 私聊复盘 Agent 单独会话  研究`
  - 第 2 行蓝色提示：`已按工作摘要重建上下文…`
  - 再往下又一行加粗会话标题：`请记住代号 FRESH_CTX_9931。不要调用工具，只回复“已记住 FRE...`（由首条消息截断生成），外加右上“已按摘要重建”胶囊和“结束会话”。
- 目标方案：
  - 私聊头部主标题固定为 `{displayName} · 私聊` + 角色中文标签；截断的会话摘要标题不放在主标题正下方再重复一行（如需保留会话标题，放在次级弱色小字或会话列表项里即可）。
  - 引擎信息行（`Kimi Code · 默认模型 · 在线`）保留为一行弱色小字即可，不与状态胶囊重复表达“在线”。
  - 修完 BUG-01 后，首轮不出现重建横幅；真实重建发生时，只在头部右侧保留一个可点击的“已重建上下文”胶囊（hover/click 展开摘要说明），不再同时渲染整条蓝色横幅和消息流分隔通知三件套。

### UX-08（P2）任务抽屉时间格式美式化、同步命名不一、产物区按钮重复、会话列表引擎说明硬编码

- 证据：[截图 06](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/06-manual-status-moved-timeline-publish.png)、[截图 08](/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-2026-12-24/08-task-comment-published-drawer.png)。
- 具体项与代码位置：
  1. 日期时间显示 `12/24/2026, 5:49:50 AM`：`src/renderer/src/components/task-card/meta.ts:192-197` `formatDateTime` 使用 `d.toLocaleString()` 未传 locale，跟随 Chromium 默认 `en-US`。改为 `d.toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })`（或项目内已有统一格式化工具，优先复用并全局检查其他 `toLocaleString()` 调用点）。
  2. 同一抽屉里历史评论下方按钮叫“公开到项目聊天”，输入框下方勾选框叫“同步到项目群”（`TaskDiscussionPanel.tsx`）：统一词根为“同步到项目聊天”。发表时的勾选保留“同步到项目聊天”，历史评论按钮用“同步此条到群”（已同步显示“已同步到群”弱标签）。
  3. 产物空状态区同时有右上“前往素材工坊”和底部大按钮“在素材工坊中生产产物”（图 06）：空状态内只保留一个主按钮，去掉重复入口或把右上弱化为纯文字链接。
  4. `src/renderer/src/components/agent-session/SessionListSidebar.tsx:103` 副标题硬编码 `常驻会话 · DSH/Codex/mcode/zcode`，而同页下方引擎已显示 `Kimi Code`：改为不遗漏运行时的通用文案，如 `常驻会话 · 按成员绑定引擎`（或直接列出当前项目实际用到的引擎名集合）。

### UX-09（P2）思考摘要未按回合聚合、出现正文后的孤立思考条

- 证据：图 11 第一条回复上方连续排列 3 个完全一样的“思考摘要”折叠条；第二轮回复 `FRESH_CTX_9931` 下方还多出 1 个孤立的“思考摘要”条。
- 代码位置：
  - `src/utility/chat/chat-message-projector.ts:309-313`：`case 'thought'` 每个 `thought` 事件各生成一个 `thought` 块，不与相邻块合并，也不按 `turnId` 约束位置；仅过滤 `!text`（纯空白字符串可能未被 trim 过滤）。
  - `src/renderer/src/components/chat/MessageBlockRenderer.tsx:77-86`：每个 `thought` 块单独渲染一个 `<details data-testid="thought-disclosure">`。
- 目标方案：
  1. 投影层按会话事件顺序将**同一 turn 内相邻的 `thought` 事件合并为一个块**（文本用换行拼接，过滤 trim 后为空的片段）；若投影输入只有单事件无法直接拿到 turn 边界，在 `conversation-message-reader.ts` 组装消息列表后做一次相邻 `thought` 块合并（仅合并同一消息/同一回合内相邻块）。
  2. 迟到或跨回合的 `thought` 事件按 `turnId` / `runId` 归入对应助手回合消息，而不是作为下一条独立消息排在上一轮最终正文之后（检查 `chat-message-projector.ts` 中 `thought` 与 `text` 事件的归属分组键，确认为何截图里 `thought` 落在最终回复之后）。
  3. 渲染时同一位置若有多个连续 `thought` 块（兼容旧数据），在 `MessageBlockRenderer` 或上层分组为一个“思考过程”折叠条，默认收起；不在正文末尾单独渲染空/碎思考条。
- 自动化验收：补 `thought` 事件投影测试——连续 3 个 thought chunk 输出 1 个块；纯空白 thought 被丢弃；顺序为 `thought... → text(final)` 时不会把 thought 排到下一回合正文之后。

### UX-10（P2）私聊列表与会话详情的状态文案一致性

- 证据：图 10、11 会话列表首项标题取自首条长消息并被硬截断（`请记住代号 FRESH_CTX_9931。不要调用工具，只回复“已记住 F...`），在列表里占两行高。
- 目标方案：私聊会话列表项主标题优先显示成员名（如“私聊复盘 Agent”），副标题显示最后一条消息摘要（单行截断）+ 引擎标签（已有 `Kimi Code · 刚刚` 行可合并）。避免列表项里再重复一遍完整长指令。

## 7. 修复顺序、必跑命令与真机复测门禁

### 7.1 推荐执行批次

1. 批次 1（后端/状态机 P0–P1 根因）：
   - `BUG-01`（首轮误判 rebuilt）
   - `BUG-04`（发送落库即返回、草稿即清与 uncertain 保留）—— 改动面最大，单独分支内先提交并跑透测试
   - `BUG-02`（`task.transition` 归 `change`、统一审计分类函数）
   - `BUG-03` + `DEC-02`（群筛选归属）、`DEC-01`（手动流转写轻量群系统动态，若采纳）
   - `BUG-05`（无产物待验收横幅 + 角色中文化）
2. 批次 2（规划链路取证与修复）：
   - `BUG-06` 第一步先落“诊断信息持久化 + 规划进度心跳 + 失败重试按钮”；随后跑保留 profile 的真机复现，拿到真实卡点证据后再提交第二步参数/链路修复。
3. 批次 3（UI/UX 集中收敛）：
   - `UX-01` ~ `UX-10`（其中 UX-03、UX-07 依赖 BUG-01 / BUG-06 的标识，放在最后一起对图验收）。`DEC-03` 可随本批次一起做前端引导入口。

### 7.2 必跑命令（在 worktree 根目录执行）

| 目的 | 命令 | 通过标准 |
|---|---|---|
| 类型检查 | `pnpm run typecheck` | 0 error |
| 构建 | `pnpm run build` | 成功，无未解析导入 |
| 群筛选与分组单测 | `pnpm test src/shared/__tests__/chat-group-filter.test.ts src/shared/__tests__/chat-presentation-grouping.test.ts` | 全部通过 |
| 消息读取与筛选单测 | `pnpm test src/utility/__tests__/chat-conversation-reader.test.ts` | 全部通过（含新增 `task.transition` 用例） |
| 发送 store 与路由测试 | `pnpm test src/renderer/src/store/useTeamStore.test.ts src/utility/__tests__/v15-05d-d5-e01-project-team.test.ts src/utility/__tests__/v15-05d-d5-e-ipc-integration.test.ts` | 全部通过 |
| 私聊 continuity 测试 | `pnpm test src/renderer/src/components/agent-session/direct-binding.test.ts` 及对应 utility session service 测试 | 全部通过 |
| 群聊面板与任务讨论测试 | `pnpm test src/renderer/src/components/board/ProjectTeamChatPanel.test.ts src/renderer/src/components/task-card/task-discussion-controller.test.ts` | 全部通过 |
| 全量回归 | `pnpm test` | 不新增失败；跳过数不异常增长 |
| Schema 检查（若涉及） | `pnpm test` 中 schema 迁移测试 | 本批推荐不升 schema；若确需改 `continuity_mode` 约束，按 `AGENTS.md` 新增迁移编号并补旧库升级测试 |

> 若搜索发现 `nav-manager-anchor` 等被删除的 `data-testid` 在其他测试中引用，必须同步修改测试，不允许删断言了事。

### 7.3 真机复测矩阵（每轮修复完成后执行）

使用新的干净隔离 profile，窗口 `1440×900`，复用正式 IPC/UI 操作，逐项产出无遮挡、无未发草稿残留的 PNG 截图，归档到 `/Users/em/project/tk-money/artifacts/v1.5-chat-acceptance-fix-verify-<日期>/`：

| 序号 | 复测场景 | 必须观察到的结果 | 对应缺陷 |
|---|---|---|---|
| R1 | 全新 Agent 新建私聊并发第 1、2 条消息验证记忆 | 无重建横幅、无“已在新会话中继续”、右上显示在线/实时状态；记忆准确；思考摘要最多 1 个折叠条且在正文上方 | BUG-01、UX-07、UX-09 |
| R2 | 群聊发送一条需 Manager 思考 15s+ 的指令 | 1 秒内输入框清空、spinner 消失；消息流只有 1 条用户气泡并显示处理中状态；最终收到回复；回执只出现 1 次 | BUG-04、UX-02 |
| R3 | 发送一条 `private` 受众消息后再切回 `team` | 无重复气泡；锁图标与统一受众文案；输入框私密态有整体描边 | BUG-04、UX-04、UX-05 |
| R4 | 手动将无产物任务 `todo -> review` | 横幅提示未关联产物而非“已产出”；任务抽屉“正式变更”筛选能看到该流转；“任务动态”（若 DEC-01/02 采纳）有对应轻量动态 | BUG-02、BUG-03、BUG-05、DEC-01 |
| R5 | 触发执行产生待决策卡与进展汇报 | “正式卡片”只显示可交互决策卡；“任务动态”显示进展汇报；同屏不出现卡片与文本清单重复罗列；主按钮为直接场景动作 | BUG-03、UX-06 |
| R6 | Kimi Code 触发真实规划 | 有进度心跳；成功出计划卡并可用卡片正式按钮确认落任务；若超时，保留诊断 JSON + `run.log` 并展示警示样式与“重试规划”按钮 | BUG-06、UX-03 |
| R7 | 左栏与顶栏全局检查 | 左栏只有 1 个项目聊天入口（带状态点），`document.querySelectorAll('[aria-current="page"]').length` 在当前页为 1；顶栏筛选组内无引擎配置文字 | UX-01、UX-02 |
| R8 | 任务抽屉与中文时间格式 | 时间显示 `YYYY/MM/DD HH:mm`（无 AM/PM 美式串）；同步按钮文案统一；产物区只有一个主按钮；角色名全中文 | UX-08、UX-06 |

### 7.4 测试脚本工程注意事项（避免本次证据丢失重演）

- 截图脚本在结束时**不要在断言失败后直接 `rm(profile)`**：把 `try/catch/finally` 改为失败时保留 profile 路径并打印 `run.log` 列表；或将 `dataDir/runs` 下相关规划目录先复制到证据目录再清理。
- 截图前检查：消息流滚动到目标区域且无半透明 loading 遮挡、输入框无残留草稿、筛选 Tab 停在正确项、不要用空列表页冒充筛选内容截图（本次“任务动态”空态截图即因缺少归属内容而未纳入交付图集）。

## 8. 关键测试与代码文件索引（供修复者快速定位）

- 群筛选与消息分组：
  - `src/shared/chat/group-filter.ts` ↔ `src/shared/__tests__/chat-group-filter.test.ts`
  - `src/shared/chat/grouping.ts`、`src/shared/chat/presentation.ts` ↔ `src/shared/__tests__/chat-presentation-grouping.test.ts`
- 任务时间线与审计分类：
  - `src/utility/chat/conversation-message-reader.ts`、`src/utility/db/task-timeline.ts` ↔ `src/utility/__tests__/chat-conversation-reader.test.ts`（约 1012 行已有 filter 用例）
  - `src/utility/db/task-lifecycle.ts`（`action: 'task.transition'` 审计写入处）
- 发送幂等、路由与前端状态：
  - `src/utility/db/team-collaboration.ts`（`routeTeamSend`）、`src/utility/index.ts`（`TEAM_SEND` 分支）
  - `src/utility/bot/runtime.ts`（`sendIdempotent`、`regeneratePlanFromPrompt`）、`src/utility/bot/conversation.ts`（`buildPlanFailureMessage`、`describeCliFailure`）
  - `src/renderer/src/store/useTeamStore.ts` ↔ `src/renderer/src/store/useTeamStore.test.ts`
  - 集成测试：`src/utility/__tests__/v15-05d-d5-e01-project-team.test.ts`、`src/utility/__tests__/v15-05d-d5-e-ipc-integration.test.ts`、`src/utility/__tests__/bot-conversation.test.ts`、`src/utility/__tests__/bot-runtime.test.ts`、`src/utility/__tests__/bot-turn.test.ts`
- 私聊 continuity 与渲染：
  - `src/utility/agent-session/service.ts`（`deriveStartContinuity`）、`src/renderer/src/components/agent-session/direct-binding.ts` ↔ `src/renderer/src/components/agent-session/direct-binding.test.ts`
  - `src/utility/chat/chat-message-projector.ts`（`botBlocks`、`thought` 分支）
  - `src/renderer/src/components/chat/MessageRow.tsx`、`MessageBlockRenderer.tsx`、`Transcript.tsx`
- 导航、面板与任务抽屉：
  - `src/renderer/src/components/LeftSidebar.tsx`（`nav-manager-anchor`）
  - `src/renderer/src/components/board/ProjectTeamChatPanel.tsx` ↔ `src/renderer/src/components/board/ProjectTeamChatPanel.test.ts`
  - `src/renderer/src/components/task-card/meta.ts`（`已产出` 文案、`formatDateTime`）、`src/renderer/src/components/task-card/TaskDiscussionPanel.tsx` ↔ `task-discussion-controller.test.ts`
  - `src/renderer/src/components/agent-session/SessionListSidebar.tsx`（硬编码引擎副标题）
