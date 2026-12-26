# 任务卡评论的可达性｜证据文档（V1.5）

规格依据：`docs/TK_MONEY_V1.5_TASK_COMMENT_REACH_SPEC_V0.1.md`（本包未改规格）。

## 基线与提交

- 基线提交：`f1f48ef`（= `dev b113a98` + 本包规格提交），分支 `feat/v1.5-task-comment-reach`，未合并其它分支、未 push。
- 本包提交（英文提交信息，按路径 `git add`）：
  1. `779f799` feat(v1.5): wake manager on user task-card comments with forced immediate processing
  2. `4fae1fd` feat(v1.5): surface task comments to manager context, member prompts and team MCP
  3. `66f9e00` test(v1.5): pin per-place registration of get_task_discussion in B6
- `SCHEMA_VERSION` 仍是 59，本包未写迁移（E1 用例钉死）。

## 改动文件（18 个，1628 增 / 23 删）

代码：

| 文件 | 改动 |
|---|---|
| `src/shared/manager-contracts.ts` | 事件类型联合加 `task_comment_added`；`MANAGER_READ_TOOL_IDS` 加 `get_task_discussion` |
| `src/utility/db/manager-events.ts` | `MANAGER_EVENT_TYPES` 加 `task_comment_added`（无类型列约束，不需迁移） |
| `src/utility/bot/task-comment-wake.ts` | 新文件：`wakeManagerForTaskComment`（§2.2 五步） |
| `src/utility/bot/manager-events.ts` | `renderManagerEventBatch` 加 `task_comment_added` 批指引（§2.2 末尾原文） |
| `src/utility/index.ts` | `IPC_CHANNELS.TEAM_SEND` 分支在 `routeTeamSend` 之后、`triggerAutoTeamPump` 之前 fire-and-forget 调用唤醒；更新两处注释说明唤醒在接口处理函数里 |
| `src/utility/db/team-collaboration.ts` | §2.1 共享查询 `listTaskCommentRows`（source_kind='message' 且 audience IN (team, private)，seq 升序）；`listTaskCommentRowsForMember`（按 `canMemberSeeMessageRow` 过滤，boundTaskId 可传）；导出 `authorInfo`；`routeTeamSend` 注释说明唤醒在接口层 |
| `src/utility/bot/management-context.ts` | `ManagementTaskSummary` 加 `commentCount` / `latestComment{text,createdAt,synced}`（text 截 120 字）；任务行 extra 末尾加「评论 {n} 条，最近：{text}」，0 条时逐字不变 |
| `src/utility/bot/management-tools.ts` | 新只读工具 `get_task_discussion`（strict schema，limit 缺省 20 上限 50；`MANAGEMENT_TOOL_IDS` / 定义 / `MANAGEMENT_TOOLS` / `MANAGEMENT_TOOL_MAP` 登记；任务不存在与跨项目沿用 `MANAGEMENT_TASK_NOT_FOUND`） |
| `src/utility/bot/manager-runtime.ts` | 三处登记：回合输出 JSON Schema 的 `tool` 枚举、`OUTPUT_CONTRACT`「tool 只能是 …」、`READ_TOOL_GUIDE` 加一行（含「任务摘要里有评论数，处理前用它读全，包括没同步的」） |
| `src/utility/bot/manager-read-tools.ts` | 未改：按 `MANAGER_READ_TOOL_IDS` 自动生效，核对通过 |
| `src/utility/db/member-work-turns.ts` | `assignedTaskPromptSuffix` 在派工指令 + 简报之后追加「这个任务上的评论（从旧到新）」段：最近 5 条、单条截 500 字加「…（已截断）」、段总长 ≤1500 字从最旧开始丢、无评论逐字不变；无打开回合仍返回空串 |
| `src/utility/mcp/team-tools.ts` | 新工具 `ade_task_discussion_read`（§2.5）：action / 工具名 / 定义 / `ALLOWED_KEYS` / schema（taskId 必填）/ `executeTeamMcpTool` 分支；沿用 `checkTaskAndRunScope` 与 `HOST_DERIVED_KEYS` 拒绝；`consumptionAdvanced: false` |
| `src/renderer/src/lib/manager-settings-helpers.ts` | `MANAGER_EVENT_TYPE_LABEL` 加 `task_comment_added: 任务卡新评论`（类型为完整 Record，编译器要求） |
| `src/renderer/src/components/task-card/TaskDiscussionPanel.tsx` | §2.6：脚注改为 `TaskCommentFooterHint` 两态文案（勾选/未勾选） |

测试：

| 文件 | 改动 |
|---|---|
| `src/utility/__tests__/v1.5-task-comment-reach.test.ts` | 新文件，37 条用例（A1–A10、B1–B8、C1–C7、D1–D9、E1–E3；E4 由既有用例覆盖、E5 在界面测试文件） |
| `src/renderer/src/components/task-card/TaskDiscussionPanel.test.ts` | 加 E5：`TaskCommentFooterHint` 两态渲染 + 面板默认（勾选）挂载渲染勾选文案 |
| `src/utility/__tests__/v1.5-work-brief.test.ts` | 改动（见下） |
| `src/utility/__tests__/v15-05d-d5-e04-deliveries.test.ts` | 改动（见下） |
| `src/utility/__tests__/bot-tools.test.ts` | 改动（见下） |

## 规格 §2 落点与关键取舍

- §2.1：`listTaskCommentRows` 在 `team-collaboration.ts`，四处共用（管家摘要、`get_task_discussion`、成员提示词、`ade_task_discussion_read`）。
- §2.2：`wakeManagerForTaskComment` 按 id+project 取行 → 五道判断（行存在 / source_kind='message' / origin_surface='task' / task_id 非空 / 作者为项目负责人或为空）→ 管家开关 → `emitManagerDomainEvent`（eventId=`task_comment_added:<messageId>`，ref=任务 id，occurredAt=行 created_at，stateVersion=`managerTaskStateVersion`，payload 含 messageId/taskId/taskTitle/text(截 2000+「…（已截断）」)/mode/synced/createdAt/author:'用户'）→ 未插入返回 false → 插入则 `await bot.processManagerEvents(projectId, { force: true })`，处理失败记日志不抛。
- §2.4：成员提示词的过滤经 `listTaskCommentRowsForMember`（在 team-collaboration.ts，规格 §2.4 预案的落地形式）：依赖方向是 team-collaboration → team-deliveries（既有），反向引 `canMemberSeeMessageRow` 等会与 team-deliveries → member-work-turns 形成环；member-work-turns → team-collaboration 也是既有方向，故过滤函数放这里并在注释写明原因。可见性只走 `canMemberSeeMessageRow`，未新写规则。
- §2.5：成员工具与成员提示词共用 `listTaskCommentRowsForMember`，boundTaskId 传成员当前上下文绑定的任务（与 `ade_team_read_messages` 同口径）；`checkTaskAndRunScope` 原样沿用（本项目内、非受限放行、受限要授权、跨工单防线）。
- §2.6：两句话按规格原文。

## §3 用例对照（新文件 37 条 + E5）

A 唤醒（经 `wakeManagerForTaskComment` / 接口层）：

| 用例 | 断言摘要 | 结果 |
|---|---|---|
| A1 | 同步评论入队 `task_comment_added:<messageId>`，ref=任务 id，payload 含 messageId/正文/`synced:true`/任务标题；`processManagerEvents(projectId, { force: true })` 被调 | 通过 |
| A2 | 不勾同步同样入队，`synced:false` | 通过 |
| A3 | 经 `IPC_CHANNELS.TEAM_SEND` 处理函数触发（见下节）；`lastProcessedAt` 为现在时评论事件被领走并处理完（status=processed） | 通过 |
| A4 | 项目没开管家：不入队、返回 false、不调 `processManagerEvents` | 通过 |
| A5 | 同 `clientRequestId` 提交两次：表里一条事件，第二次返回 false 且不再触发处理 | 通过 |
| A6 | 成员经 `routeTeamSend`（`ade_team_send_message` 的路径）带 taskId 留言：不入队；直接拿消息 id 唤醒也不入队 | 通过 |
| A7 | 3000 字正文：`payload.text` = 前 2000 字 + 「…（已截断）」 | 通过 |
| A8 | bot 投影行与系统行（挂在任务上的合成行）不入队 | 通过 |
| A9 | 唤醒批提示词含评论正文、任务标题与 §2.2 指引原文 | 通过 |
| A10 | 处理抛错：不抛、返回 true、事件仍 pending | 通过 |

A3 的触发层次：测试用 `createUtilityRuntime(...)` 构造完整接口层，经 `util.handleRequest({ method: IPC_CHANNELS.TEAM_SEND, params: {...taskId...} })` 进入 `src/utility/index.ts` 的 TEAM_SEND 分支，由该分支里的 `wakeManagerForTaskComment(store, bot, projectId, receipt.messageId)` 触发——不是直接调内部函数。管家回合引擎为假桩：测试文件 `vi.mock('../runtime/cli-runner')` 替换 `runStructuredCli`，项目绑定非会话驱动的结构化 CLI（`cli_claude`），因此 `sessionPort` 为空、走被 mock 的一次性调用，不打开任何真实会话或进程，不产生任何真实模型调用与费用。等待处理完成用 `vi.waitFor` 轮询库状态（接口不等回合结束）。

B 管家必读：

| 用例 | 断言摘要 | 结果 |
|---|---|---|
| B1 | 3 条评论 commentCount=3，latestComment 为 seq 最大；bot 投影与系统行不计入 | 通过 |
| B2 | 任务行含「评论 3 条，最近：」与摘录；latestComment.text 截 120 字 | 通过 |
| B3 | 没有评论：摘要与任务行与改动前逐字一致（手工拼旧行逐字相等） | 通过 |
| B4 | `get_task_discussion` 返回全部（含未同步与 private），seq 升序，control 不在结果 | 通过 |
| B5 | afterSeq/limit/hasMore/nextAfterSeq 正确；limit 0/-1/51/1.5 被拒 | 通过 |
| B6 | 同源登记：`MANAGER_READ_TOOL_IDS` 遍历 + 新工具五处登记逐项断言 | 通过 |
| B7 | 调用前后 team_messages/manager_events/audit_logs 逐字节不变 | 通过 |
| B8 | 每回合预取仍是三个 | 通过 |

C 成员默认可见：

| 用例 | 断言摘要 | 结果 |
|---|---|---|
| C1 | 打开回合 + 2 条评论：评论段在简报段之后、以最新一条收尾；行格式 `[n] YYYY-MM-DD HH:mm 作者：正文`；简报段仍在 | 通过 |
| C2 | 没有评论：输出与 `buildMemberWorkPrompt` 逐字一致（另有 bot 投影与系统行也不变） | 通过 |
| C3 | 7 条评论只带最近 5 条从旧到新；800 字截 500 + 标记；七条全 800 字时段总长 ≤1500 且从最旧开始丢 | 通过 |
| C4 | private 与 control 行不进提示词 | 通过 |
| C5 | visibility='task'：受限任务（挂工单）授权成员进提示词，撤授权（删授权行 + 清指派）后不进 | 通过 |
| C6 | 无打开回合：返回空串 | 通过 |
| C7 | 一次性推理车道：经 `runTaskExecutor` 夹具取发给引擎的 `prompt`，评论正文与评论段标题都在 | 通过 |

D `ade_task_discussion_read`：

| 用例 | 断言摘要 | 结果 |
|---|---|---|
| D1 | 自己被授权且不受限：返回全部评论含未同步；`consumptionAdvanced:false` | 通过 |
| D2 | 别的未受限任务：只返回已同步的 | 通过 |
| D3 | 受限任务无授权：拒绝（TEAM_TASK_FORBIDDEN），不出数据 | 通过 |
| D4 | 受限任务有授权：返回 | 通过 |
| D5 | private/control 不返回 | 通过 |
| D6 | 跨项目任务：拒绝（CROSS_PROJECT_TASK） | 通过 |
| D7 | 带 projectId/memberId → HOST_DERIVED_FIELD_FORBIDDEN（含 forbiddenKeys）；缺 taskId → INVALID_ARGUMENT | 通过 |
| D8 | 读取不确认消费（lastAppliedChangeSeq 不前进）、除审计外库不变；成功读取不写审计，被拒读取留 execution_authorization 审计行（metadata 含工具 action） | 通过 |
| D9 | `TEAM_MCP_TOOL_NAMES` 含新工具；tools/list 对成员会话可见、对匿名会话不可见（经真实 AdeMcpHost HTTP） | 通过 |

E 不变量：

| 用例 | 断言摘要 | 结果 |
|---|---|---|
| E1 | `SCHEMA_VERSION` 仍为 59 | 通过 |
| E2 | `sessionAdapterFingerprint('cli_dsh').configDigest` 等于不含团队工具的名单摘要；把 `ade_task_discussion_read` 加进种子名单会得到不同摘要（公式敏感、名单未含） | 通过 |
| E3 | 刚处理过的项目上 `task_failed` 不带 force 地 drain → `rate_limited`，事件仍 pending | 通过 |
| E4 | `canMemberSeeMessageRow` 既有用例（`v15-a1-audience-readers`）全部通过 | 通过（33/33） |
| E5 | 留言框两态文案（界面用例，TaskDiscussionPanel.test.ts） | 通过 |

## 改动的既有用例（逐条清单）

1. `src/utility/__tests__/v1.5-work-brief.test.ts` E2「提示词不含聊天内容、私密正文、旧回合的指令原文、旧成员的姓名」：原种子把一条带 taskId 的任务评论（`CHAT-SECRET-TEXT`）当「聊天内容」，评论可达后该行默认进接手提示词。按规格 §5「形状随宿主读出形状变化」处置：群聊行改为不带 taskId 的真项目群消息（仍断言不进提示词），补一条 private 受众的任务评论（仍断言不进），原任务评论行改为断言进评论段（`TASK-COMMENT-TEXT`）。其余断言（旧指令原文、旧成员姓名、简报）未动。
2. `src/utility/__tests__/v15-05d-d5-e04-deliveries.test.ts` 约 1046–1054 行：「四个团队工具」改「五个团队工具」，数组加 `ade_task_discussion_read`，注释同步。
3. `src/utility/__tests__/bot-tools.test.ts` 两处 `tools/list` 精确清单：管家对话清单与「bot 工具未登记」清单各加 `ade_task_discussion_read`（按名字排序位置），各带一行注释说明来源包。
4. `src/renderer/src/components/task-card/TaskDiscussionPanel.test.ts`：原有两条用例未动，新增 E5 describe（无既有断言放宽）。

未改但有核对义务的：`v1.5-work-brief-read.test.ts` E1 枚举九种事件类型（新类型不破坏它，全绿）；F4「id 含 brief 的工具只有 get_task_briefs」（新工具 id 不含 brief，全绿）；`bot-management-context.test.ts` 任务行断言（无评论任务行逐字不变，全绿）；`task-discussion-controller.test` / `task-discussion-publish.test` 未钉旧文案（全绿）。

## 验证命令与结果

环境：Node v24.22.3、pnpm 10.34.10（任务书指定的 PATH 前缀）。并行提醒下未跑全量。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node + web 两段无错误） |
| `pnpm test v1.5-task-comment-reach` | 37/37 通过 |
| `pnpm test task-discussion TaskDiscussionPanel v15-a1-audience-readers` | 33/33 通过 |
| `pnpm test bot-manager-events manager-event-recovery` | 23/23 通过 |
| `pnpm test bot-management-context bot-management-tools bot-manager-read-tools structured-repair` | 31/31 通过 |
| `pnpm test v1.5-work-brief v1.5-work-brief-read` | 61/61 通过 |
| `pnpm test v15-05d-d5-e04-deliveries v15-05d-d5-e-review-fixes bot-tools real-machine-dsh02-ade-mcp rel-04-ade-mcp` | 59 通过 + 1 跳过（real-machine-dsh02 为环境门控 `it.skipIf(!REAL_MACHINE_ENABLED)`，基线即如此，真机项未验证） |
| `pnpm test v16-manager-member-loop` | 6/6 通过 |
| `pnpm run build` | 通过（renderer 产物正常输出） |
| `git diff --check` | 通过（无空白错误） |

变异检查（开跑前树全绿、全部改动已提交；脚本先核对目标文件 md5 == HEAD 版本，备份 → 改 → 跑 → 从备份拷回 → 比对 md5，备份只在脚本退出时清理，结束后 `git diff --quiet` 确认工作树干净）：

| 编号 | 变异 | 抓到它的用例 | 结果 |
|---|---|---|---|
| M1 | 唤醒不带 force | A3 | 抓住 |
| M2 | 步骤 1 去掉 source_kind 判断 | A8 | 抓住 |
| M3 | 管家没开也入队（同时去掉唤醒层与 `emitManagerDomainEvent` 内层开关判断；只去一层会被第二层挡住） | A4 | 抓住 |
| M4 | eventId 加时间戳（去重失效） | A5 | 抓住 |
| M5 | 步骤 1 去掉作者判断 | A6 | 抓住 |
| M6 | payload.text 不截断 | A7 | 抓住 |
| M7 | 成员评论过滤放行 private | C4 | 抓住 |
| M8 | 成员提示词不带「最多 5 条」 | C3 | 抓住 |
| M9 | `ade_task_discussion_read` 受限任务不查授权（只查项目归属） | D3 | 抓住 |
| M10 | 漏登记（试了四处） | ① `MANAGER_READ_TOOL_IDS` 去名 → B6；② `READ_TOOL_GUIDE` 去行 → B6；③ 回合输出 JSON Schema 枚举去名 → B6；④ `MANAGEMENT_TOOLS` 注册表去定义 → B6 | 四处全被 B6 抓住 |
| M11 | commentCount 不排除 bot 投影（摘要改用整表行源） | B1 | 抓住 |
| M12 | `ade_task_discussion_read` 完全不做范围检查 | D6 | 抓住 |
| M13 | 去掉事件批指引 | A9 | 抓住 |
| M14 | 成员提示词不走 `canMemberSeeMessageRow`（全部放行） | C4、C5（各跑一次都失败） | 抓住 |

## 实测 / 读代码得出 / 推断的区分

- 实测：上表全部命令与用例、全部变异、E2 指纹对比、D9 的真实 MCP tools/list、A3 的接口层到事件处理完的完整链路。
- 读代码得出：`manager-read-tools.ts` 按 `MANAGER_READ_TOOL_IDS` 自动生效（未改，核对）；团队工具不进 `sessionAdapterFingerprint` 名单（service.ts 只吃 ADE_MCP/ADE_BOT/Workflow 三份名单，另有 E2 实测佐证）；成员工具与 `ade_team_read_messages` 的拒绝与审计共用同一套入口。
- 推断（未实测）：真实模型下管家读到评论批后的行为质量、事件批提示词对回复位置的约束效果——需要真机/真模型验收（规格 §6.6 的四条真机步骤均未执行）。

## 未验证范围

- 真实模型回合（只用了假引擎桩）。
- 真机与真实 Runtime（`real-machine-dsh02-ade-mcp` 环境门控跳过；打包后的真机验收按规格 §6.6 由集成方/验收方执行）。
- 全量回归（按任务书由集成方统一补跑）。

## 解读与待确认

1. **实现与用例同批完成**：任务书建议「先写用例看失败再实现」；实际按模块边实现边写用例，未能提供「改动前用例失败」的记录。变异检查 M1–M14 从失败侧验证了每条用例的敏感性，作为替代证据。
2. **M3 的两层开关判断**：「管家没开也入队」在代码上有两道闸（唤醒模块步骤 2 与 `emitManagerDomainEvent` 内层）。变异同时去掉两道才构成该变异；只去一道时 A4 仍通过（第二道兜底）。这符合「没开就不入队」的双保险设计，已在变异表中注明。
3. **成员侧过滤函数的位置**：规格 §2.4 允许「把过滤放进 team-deliveries.ts 导出的一个小函数」；实际放在 team-collaboration.ts（`listTaskCommentRowsForMember`），因为 team-deliveries 已被 team-collaboration 引用，放 team-deliveries 反而引入环。成员提示词与成员工具共用它，未新写可见性规则。
4. **D8 的「审计里有这次读取」**：成功读取不写审计（与既有 `ade_team_read_messages` 同口径）；被拒的读取写 `execution_authorization` 审计行。D8 断言为「成功读取除审计外库不变 + 被拒读取留审计」。若产品期望成功读取也留审计，需要另行决定（本包不扩）。
5. **E5 的验证方式**：`renderToStaticMarkup` 无法触发交互，未勾选态通过对 `TaskCommentFooterHint` 组件直接渲染两个状态覆盖；面板挂载初始（控制器默认勾选）断言渲染勾选文案。整面板的点击切换未做浏览器级测试。
6. **任务行「评论 …」放在括号列表末尾**：规格说「任务行末尾加，评论 {n} 条，最近：{text}」；实现把它作为任务行括号内 extra 列表的最后一项（与执行人、简报等同一逗号序列），0 条时整项为空、行逐字不变。
7. **`ManagerEventType` 的界面标签**：renderer 的 `MANAGER_EVENT_TYPE_LABEL` 是 `Record<ManagerEventType, string>`，新增类型必须补标签，加了「任务卡新评论」。规格未提这一处，属编译器逼出的最小改动。
8. **`latestComment.text` 的截断**：120 字截断沿用任务摘要简报的截断方式（截到 120 字、不加省略标记）；若需要与唤醒文本一样加「…（已截断）」，是一处一行的小改动，待确认口径。
9. **A3 的等待方式**：接口层的唤醒是 fire-and-forget，测试用 `vi.waitFor` 轮询库内事件状态（超时 20 秒）；没有引入任何后台轮询进程。

## 复核记录（集成方，2026-12-26）

对 `779f799` + `4fae1fd` + `66f9e00` + `fc65ad1` 复核后追加一笔修正。以下是复核方实际运行与实际测得的。

**复核项与结果**

- 类型检查通过；任务书列出的七组定向一起跑：18 个文件通过、1 个按环境门控跳过，251 个用例通过、1 个跳过。
- 改了的既有用例逐条看过：四个团队工具改五个、两处 tools/list 清单加新工具、留言框用例只新增 E5——都没有放宽。`v1.5-work-brief.test.ts` E2 的改法更严：原来当作「聊天内容」的种子其实是一条带任务 id 的任务评论，现在换成真正的项目群消息，并补了一条 private 受众的任务评论，两者都要求继续挡在接手提示词之外，普通任务评论则要求出现。
- 独立重跑两个工人报的变异：唤醒不带 `force` → A1、A3 失败；成员可见性过滤被绕过 → C4、C5、D2、D5 失败。都从备份拷回并比对 md5。
- 交付的改动里没有本机绝对路径、真实项目 / 成员 / 任务 / 消息 id。

**修掉的一处：评论摘要在每个任务上各查一次库**

- 交付版本里 `buildManagementContext` 对项目里的每个任务各调一次 `listTaskCommentRows`（在条数截断之前就全部执行）。这份摘要每回合都预取进管家提示词，任务多的项目每轮会多出与任务数相同的查询；同一处的简报摘要是一次查询建映射。
- 改法：`team-collaboration.ts` 新增 `listProjectTaskCommentRows`（判定条件与按任务取的那份是同一个常量，口径不分叉）；`management-context.ts` 改成一次取齐后在内存里按任务归并，行按 `seq` 升序，每个任务最后见到的那条就是最近一条。
- 用例：新增 B9——两个任务各有评论时，项目状态装配只对 `team_messages` 查询一次，两个任务的条数、最近一条与同步标记仍各自正确。变异（实测）：改回逐任务查询 → 只有 B9 失败。
- 修正后的验证：`pnpm run typecheck` 通过；`v1.5-task-comment-reach` 38 个用例全绿（多出的 1 条是 B9）。

**口径对齐**

- D8：成功读取不写库也不记审计（与 `ade_team_read_messages` 同口径），被拒的读取留审计。规格原文写的是「审计里有这次读取」，已按实现改正；要不要给成功读取也留审计是产品决定，本包不扩。

**如实记录的一件事（来自工人的最后回复）**

- 工人在调试早期触发过一次真实的 Codex 调用（A3 的引擎当时还没换成假桩），随后改为 `vi.mock('../runtime/cli-runner')` 的桩方案。最终树上不会发生：复核的各轮变异运行里 A3 的耗时正常，M1 那一轮的 20 秒是不带 `force` 时的等待超时，不是真实调用。这次调用没有计入本证据的任何结论。
