# 成员工作简报（第一包）证据文档

规格：`docs/TK_MONEY_V1.5_WORK_BRIEF_SPEC_V0.1.md`（第一包：采集、落库、任务卡、交接）。
分支 `feat/v1.5-work-brief`，基线 `c6e62ae`（规格提交）。本文所有路径相对仓库根。

## 1. 基线与提交

- 基线提交：`c6e62ae`（= 管家写记忆包复核头 `9fd8703` + 本包规格提交）。
- 本包提交（顺序）：
  1. `d07359f` feat(v1.5): add work brief types and member_work_turns.brief_json migration (v59)
  2. `c4486f1` feat(v1.5): collect and persist member work briefs across both executors and closure paths
  3. `12ac29d` feat(v1.5): surface work briefs on task timeline, board summaries and card copy
  4. `ee53aae` test(v1.5): cover work brief collection, facts, timeline, handoff prompts and render card
  5. `f3d8133` fix(v1.5): treat null brief as missing, verify outputs against task-scope versions, export schemas for parity
  6. `e321fd8` docs(v1.5): record work brief evidence for spec sections, tests and pending full-run results
  7. `4f29b57` test(v1.5): include work_brief block in chat presentation exhaustive enumeration（首轮全量暴露的既有枚举用例补样例）
  8. `7c966b1` test(v1.5): strengthen brief card labels and B7 unknown-usage case so M11 and M8 mutations are caught
  9. （本文件的结果回填提交）

改动规模：71 个文件，+2567 / −112 行（不含 node_modules）。

## 2. 规格 §2 各条落点

| 规格条目 | 落点 |
|---|---|
| §2.1 数据：`brief_json TEXT NULL`，迁移 v59 | `src/utility/db/schema.ts`：`SCHEMA_VERSION = 59`，迁移 `member_work_brief_v59`（`addColumnIfMissing`），迁移前备份清单加 `member-work-brief-v59` |
| §2.1 类型放 `src/shared/work-brief.ts` | `WorkBriefOutcome` / `WorkBriefIssueType` / `WorkBrief` / `WorkBriefFacts` / `WorkBriefSelfReport` / `SanitizedWorkBriefSelfReport` / `WORK_BRIEF_SELF_REPORT_LIMITS` / `WORK_BRIEF_INPUT_JSON_SCHEMA` / `parseWorkBrief` |
| §2.1 事实段 `buildWorkBriefFacts` | `src/utility/db/work-brief.ts`：`buildWorkBriefFacts`（runIds 窗口、stopReason 三级来源、产物 20 条从新到旧、outputSummary 500 字、检查点用量合计、hostNote）；`buildWorkBrief`、`buildMinimalWorkBrief`（兜底）、`existingSelfReportOf`、`listBriefRowsForTask`、`listTaskOutputVersions` |
| §2.2 清洗纯函数 | `src/utility/executor/work-brief.ts`：`sanitizeWorkBriefSelfReport`（不读库、合法清单由调用方传 `listTaskOutputVersions` 的结果；截断打标、issues 超 5 留 5、type 不在清单记 other、outputs 剔除计数、全空降级） |
| §2.2 通道（`TransitionTaskInput.memberBrief`） | `src/shared/contracts.ts`（`memberBrief?: SanitizedWorkBriefSelfReport | null`）；`src/utility/db/task-lifecycle.ts` `transitionTask` → `noteTaskMemberWork(store, updated, input.memberBrief)` → `finishMemberWorkTurn` |
| §2.2 推理模式输出契约 | `src/utility/executor/generic-agent.ts`：`GenericDeliverySchema` / `GENERIC_DELIVERY_JSON_SCHEMA` / `GenericMultiDeliverySchema` / `GENERIC_MULTI_DELIVERY_JSON_SCHEMA` 各加可选 `brief`（zod 用 `z.unknown().nullable().optional()` 放行；JSON Schema 用 shared 的 `WORK_BRIEF_INPUT_JSON_SCHEMA`）；`parseGenericDeliveryPayload` 返回 `brief`；运行收尾在产物登记后清洗并随 `transitionTask` 带入（清洗异常按没填处理，不挡交付）；「输出方式」段补一句自述采集说明 |
| §2.2 工作区模式输出契约 | `src/utility/executor/workspace-agent.ts`：`actionSchema` 加 `brief`（z.unknown 放行）；`actionJsonSchema` 同一份 `WORK_BRIEF_INPUT_JSON_SCHEMA`；`finish` 校验只多放行 `brief`（其余字段仍必须留空，`INVALID_FINISH_ACTION` 文案更新）；`finalResult`/返回值带 `brief`；协议行补 brief 字段说明与采集一句话 |
| §2.2 问询与群定向回复不采集 | `src/utility/db/member-work-turns.ts` `pumpMemberWorkInquiries` 四个收口传 `selfReportNotApplicable: true`；`src/utility/db/team-deliveries.ts` `finishDeliveryWorkTurn` / `recordManagerPendingBlocker` 同 |
| §2.3 唯一收口写 `brief_json` | `finishMemberWorkTurn`（`member-work-turns.ts`）：收口 UPDATE 后调 `writeBriefJson`；冲突二次完成（→ uncertain）也写简报，hostNote 写冲突说明；正常路径无新自述时沿用旧回合已有简报的自述 |
| §2.3 各收口路径 | 正常完成：自述来自通道（`noteTaskMemberWork`）；失败/需要你处理：`hostNote` 留空（回合窗口内有运行）或写被挡下的原因（回合窗口内无运行），stopReason 走事实段；改派：见下；停用：见下；被挡下补建回合：`hostNote` = `task.blockedReason || errorMessage`；问询：`not_applicable` |
| §2.3 改派读 `handoffNote` | `src/utility/bot/manager-executor.ts` `performTaskReassign`：收口旧回合时 `hostNote` 写「任务已改派给「X」：<原因>」，`managerNote` = `payload.handoffNote`；登记→停止→重读的顺序不变 |
| §2.3 停用收口回合 | `src/utility/db/team-member-lifecycle.ts` `deactivateTeamMember`：运行改已取消、scope 关闭之后，`listOpenMemberWorkTurnsForMember` 逐个 `finishMemberWorkTurn`（status cancelled，`hostNote` = 「成员被停用：<原因>」）；不转移 scope 与租约，交接策略照旧，停用路径不等执行器收尾 |
| §2.3 兜底与审计 | `writeBriefJson` try/catch：出错写最小简报（只有 outcome 与 `hostNote: '简报生成失败'`）+ 审计 `work_brief.build_failed`（metadata 带 turnId 与错误信息）；审计自身失败也不再抛 |
| §2.4 时间线「简报」条目 | `src/shared/team-contracts.ts`：`kind` 加 `brief`、`TaskTimelineFilter` 加 `brief`、`TaskTimelineItemView.workBrief?`；`src/utility/db/task-timeline.ts` 合并 `brief_json` 非空行（JOIN 成员显示名，`brief_json` 损坏时 `workBrief: null` 走兜底文案）；`src/utility/chat/conversation-message-reader.ts` `readTaskDiscussion` 同（与审计同可见性门禁）；`src/utility/task-audit-kind.ts` 筛选；`src/utility/chat/chat-message-projector.ts` 投影成 `work_brief` block（损坏时 status 兜底） |
| §2.4 简报卡 | `src/shared/chat/contracts.ts` 加 block `{ kind: 'work_brief', brief }`；`src/shared/chat/presentation.ts` blockMeta（structured_card、不可回复）；`src/shared/chat/preview.ts` 摘要「工作简报」；`src/renderer/src/components/chat/WorkBriefCard.tsx`（头：成员/时间/结果；事实：耗时、产物版本、停止原因、宿主说明、成本只在已知时显示、输出摘要；成员自述：五项 + 问题类型标签 + 截断提示；没有自述写「这一轮成员没有留下自述」；管家附言单独一行）；`MessageBlockRenderer` 接线、`MessageRow` structuredOnly 白名单、`TaskDiscussionPanel` 筛选加「简报」 |
| §2.4 看板 | `src/shared/d5d-board-contracts.ts`：`TaskBoardSummaryView` 加 `briefCount` / `hasOpenIssues`；`src/utility/db/task-board-views.ts` `workBriefSummaryOf`（count + 最新一条的问题/需要决定）；`src/renderer/src/components/board/board-work-copy.ts` 文案加「简报 N」「有未解决问题」 |
| §2.5 接手成员提示词 | `src/utility/db/member-work-turns.ts` `assignedTaskPromptSuffix`：派工指令后追加「这个任务最近的工作简报」，最近 3 条从新到旧，`briefPromptItem` 带结果/停止原因/宿主说明/自述全文/管家附言，只标「上一轮成员自述」不带成员姓名；总长 2000 字、超了从最旧开始丢；没有简报时提示词逐字不变 |
| §2.6 不变量 | 见 §3 用例与 §5 变异；简报无修改/删除入口由 F4 断言（`MANAGER_ACTION_TIER`、`parseManagerAction`、`MANAGER_READ_TOOL_IDS`、`MANAGEMENT_TOOL_IDS` 均无 brief 相关项） |

## 3. §3 用例逐条

全部在 `src/utility/__tests__/v1.5-work-brief.test.ts`（28 条）与 `src/utility/__tests__/db-migration-v59.test.ts`（1 条）、`src/renderer/src/components/chat/WorkBriefCard.test.ts`（2 条）。每条断言实际副作用（`brief_json` 内容、任务状态、提示词文本、看板摘要字段、渲染 markup）。

| 用例 | 文件/断言要点 | 结果 |
|---|---|---|
| A1 | 推理单交付带合法 brief：run/task 成功进验收，回合 `selfReport` 逐字段一致、`provided` | 通过 |
| A2 | 多交付同理 | 通过 |
| A3 | 工作区 `finish` 带 brief 不被判非法，自述落回合 | 通过 |
| A4 | brief 为字符串/数组/字段乱写（三种）：交付成功、自述 null、`invalid` | 通过 |
| A5 | 没填 brief：`missing`、交付成功 | 通过 |
| A6 | 超长截断（300/200）标 `truncated`、issues 7 留 5 | 通过 |
| A7 | outputs 引用任务名下真实产物保留、不存在引用剔除且 `outputsDropped=1`（先预置产物再带 brief 跑真实执行器） | 通过 |
| A8 | 问询回合：`not_applicable`，事实段照落（经 `pumpMemberWorkInquiries` + 假驱动） | 通过 |
| A9 | 空正文/缺交付/非 JSON，带 brief 一样被拒、不登记产物 | 通过 |
| A10 | 同源：两份 JSON Schema 的 `brief.properties` 等于 shared 片段且不在 required；zod 与动作 schema 放行可选 brief | 通过 |
| B1 | 正常完成：runIds/起止/时长/本轮产物（id+版本+sha256）/outputSummary 与库一致；无检查点用量时 costUsd/modelCalls/toolActions 均 null；hostNote/managerNote null | 通过 |
| B2 | 失败：outcome failed、stopReason=错误原文、hostNote 留空（回合窗口内有运行） | 通过 |
| B3 | 改派（真实 `reassign_task` 动作）：managerNote=handoffNote 原文、hostNote 含新成员与原因、outcome cancelled | 通过 |
| B4 | 停用（真实 `deactivateTeamMember` cancel 策略）：回合收口 cancelled、hostNote 含停用与原因、runIds 含被取消的运行、run 状态如实 cancelled | 通过 |
| B5 | 未跑先挡下：补建回合有简报、hostNote=被挡下原因原文、runIds 空 | 通过 |
| B6 | `vi.mock` 命中哨兵回合抛错：收口照常完成、最小简报（hostNote=简报生成失败）、审计 `work_brief.build_failed` 恰一条且 metadata 带 turnId 与错误 | 通过 |
| B7 | 两个检查点（一个 costUsd null）合计：cost 0.5、modelCalls 5、toolActions 7（null 项不冒充 0） | 通过 |
| C1 | `db-migration-v59.test.ts`：58 版旧库升级两次，新列存在、旧行 NULL、其它数据保留、备份生成 | 通过 |
| D1 | 时间线混排（评论在简报前）+「简报」筛选只留简报+讨论筛选不受影响 | 通过 |
| D2 | `WorkBriefCard.test.ts` 两条：分区（事实/成员自述/管家附言）、成本未知不显示数字、没有自述的提示语、失败结果与停止原因 | 通过 |
| D3 | `briefCount` 0→1→2、`hasOpenIssues` 随最新简报问题/需要决定翻转 | 通过 |
| D4 | `brief_json` 置回 NULL 的旧回合：无简报条目、不计入 briefCount | 通过 |
| E1 | 最近 3 条从新到旧进提示词，标「上一轮成员自述」，管家附言与问题类型可见 | 通过 |
| E2 | 不含群聊正文、旧回合指令原文、旧成员姓名（真实 team message + 指令标记 + 姓名断言） | 通过 |
| E3 | 三条各约 1200 字：只留最新一条且简报段 ≤2000 字 | 通过 |
| E4 | 无简报：`assignedTaskPromptSuffix` 与 `buildMemberWorkPrompt` 输出逐字相等 | 通过 |
| F1 | 既有 `v1.5-task-control-reassign.test.ts` C2/C3 通过（登记先于停止、新成员提示词无旧指令） | 通过 |
| F2 | 既有 `v15-05d-d5-e03-team-lifecycle.test.ts` 通过（停用交接不转移 scope 与租约） | 通过 |
| F3 | 既有 `v16-manager-member-loop.test.ts` 通过（成员提示词不含群聊窗口与私密正文） | 通过 |
| F4 | 动作清单/解析器/只读工具清单无 brief 项，未知 brief 动作被拒 | 通过 |
| 清洗纯函数补充 | 3 条：null/undefined→missing、乱写字段丢+invalid、缺说明 issue 丢+未知类型归 other+outputs 剔除计数 | 通过 |

## 4. 改动的既有用例逐条（含迁移名与版本号处置）

升 `SCHEMA_VERSION` 58→59 后按惯例同步的既有用例（全部是「把钉住的当前版本号与迁移清单补到最新」，无断言放宽）：

1. 版本号 `toBe(58)` → `toBe(59)` 或 `MAX(version)`/`at(-1)` 断言 58→59：`db-migration-v33/34/35/36/37/38/39/40/41/42/44/45/46/47/48/49/50/51/52/53/54/56/57/58`（24 个文件）、`agent-session-store`、`bot-manager-cost`、`contract-v12-v14`、`core-02-profile-planner`、`manager-task-contract`、`runtime-executor-integration`、`v15-05d-d5-a01-migration`（7 个文件）。
2. 迁移名清单补 `{ version: 59, name: 'member_work_brief_v59' }`：`db-migration-v23`、`db-migration-v29`、`contract-v12-v14`、`manager-task-contract`；`db-migration-v42` 的 `migrationRows(reopened).at(-1)` 断言改指 v59 行。
3. 新契约字段带来的夹具补齐（新增必填字段 `briefCount`/`hasOpenIssues`、blockMeta 新 kind 的样例，不改既有断言）：`board-work-copy.test.ts`、`chat-components.test.ts`（加 `workBriefSample()` 与 `work_brief` 样例）、`d5d-board-store.test.ts`。

既有交付解析、成员提示词、交接与看板用例（`generic-agent-delivery-parity`、`workspace-agent`、`v16-manager-member-loop`、`v1.5-task-control-*`、`v15-05d-d5-d-team-handoff`、`v15-05d-d5-d-board-views`、`chat-conversation-reader`、`chat-message-projector` 等）原样保留并通过。

文档处置（原句保留，各加一行注明）：`docs/TK_MONEY_V1.5_D5D_DYNAMIC_BOARD_COLLABORATION_SPEC_V1.1.md` §2.4 末尾加「简报」条目说明；`docs/TK_MONEY_V1.5_MANAGER_TASK_CONTROL_SPEC_V0.1.md` §2.2 改派步骤加 `handoffNote` 缺口已补的注记（该缺口原句在 `TK_MONEY_V1.5_MANAGER_TASK_CONTROL_EVIDENCE.md` §134/§144，未改动）。

## 5. 变异检查（M1–M11）

变异前先确认 HEAD 干净、全部定向测试通过。每个变异：核对目标文件 md5 = HEAD 版本 → 备份 → 改 → 跑指定用例（应失败）→ 从备份拷回 → md5 与 HEAD 一致；备份只在脚本退出时清理。

| 编号 | 变异 | 预期抓到的用例 | 实测结果 |
|---|---|---|---|
| M1 | workspace `finish` 把 `brief` 计入非法字段 | A3 | 抓到（A3：1 failed / 27 skipped） |
| M2 | 清洗把类型不对的 brief 抛错/判失败 | A4 | 抓到（A4：1 failed / 27 skipped） |
| M3 | 不截断超长内容 | A6 | 抓到（A6：1 failed / 27 skipped） |
| M4 | outputs 不核对归属 | A7 | 抓到（A7：1 failed / 27 skipped） |
| M5 | 收口函数不写 `brief_json` | A1、B1 | 抓到（A1 与 B1 各 1 failed） |
| M6 | 改派不读 `handoffNote` | B3 | 抓到（B3：1 failed / 27 skipped） |
| M7 | 停用时不收口回合 | B4 | 抓到（B4：1 failed / 27 skipped） |
| M8 | 未知成本记成 0 | B1、B7 | 抓到（B1：1 failed；B7 在补「空用量对照」断言后复测 1 failed） |
| M9 | 接手提示词不带简报 | E1 | 抓到（E1：1 failed / 27 skipped） |
| M10 | 接手提示词带上旧回合的指令原文 | E2 | 抓到（E2：1 failed / 27 skipped） |
| M11 | 简报卡把自述显示成事实（分区对调/去掉标注） | D2 | 抓到（D2 在补「可见分区标签 `>成员自述</p>`」断言后复测 1 failed） |

变异过程如实记录：M8（B7 侧）与 M11 初版变异未被对应用例抓到——原因是用例断言不够贴（B7 只测了「有已知值」侧；D2 的 `toContain('成员自述')` 被组件 aria-label 满足，去掉可见标注抓不到）。处置是**加强用例**（B7 补一段「检查点存在但无任何已知值 → 全 null」对照；D2 改为断言可见标签 `>成员自述</p>` / `>事实</p>`，提交 `7c966b1`），未放宽任何既有断言；加强后复测均抓到，未变异树保持全绿。每次变异前后都核对目标文件 md5 与 HEAD 一致，备份只在脚本退出时清理（脚本与日志在仓库外的临时目录，不入库）。

## 6. 验证命令与结果

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck          # 通过（node + web）
pnpm test v1.5-work-brief generic-agent-delivery-parity workspace-agent   # 3 文件 57 用例通过
pnpm test v1.5-task-control v15-05d-d5-e03 v16-manager-member-loop quote-reply-manager-control v1.5-manager-defaults   # 11 文件 101 用例通过
pnpm test chat-conversation-reader v15-05d-d5-d-team-handoff v15-05d-d5-d-board-views chat-message-projector   # 4 文件 72 用例通过
pnpm test db-migration ade-db-maintenance agent-session-store bot-manager-cost contract-v12-v14 core-02-profile-planner manager-task-contract runtime-executor-integration cost-authorization   # 40 文件 101 用例通过
pnpm test src/renderer/src  # 672 用例通过
pnpm run build              # 通过
git diff --check            # 干净
```

全量回归（必交项）：见 §7。

## 7. 全量回归

共三轮，全部满足「磁盘可用高于 3Gi、1 分钟负载低于 12、无并发 vitest」三项启动条件后才启动，运行期间不改任何文件：

1. 第一轮（提交 `e321fd8` 冻结树）：**1 个既有用例失败**——`src/shared/__tests__/chat-presentation-grouping.test.ts` 的 blockMeta 穷尽枚举没有列入新 block kind `work_brief`（该文件不在定向验证清单里，首轮全量暴露）。其余 368 文件 / 3451 用例通过。处置：给该枚举补上 `work_brief` 样例并断言其呈现（提交 `4f29b57`），无断言放宽。
2. 第二轮（提交 `4f29b57` 冻结树）：**全绿**——Test Files 369 passed | 4 skipped (373)，Tests 3453 passed | 8 skipped (3461)，0 失败，时长 892s。跳过项全部是既有真机验收用例（real-d5e-runtime-acceptance、real-machine-adapter-probe、real-machine-dsh02-ade-mcp、real-manager-orchestrator-acceptance）。
3. 第三轮（最终 HEAD `7c966b1` 冻结树，变异加强用例后）：**全绿**——Test Files 369 passed | 4 skipped (373)，Tests 3453 passed | 8 skipped (3461)，0 失败，时长 908.5s。跳过项同上（4 个文件 / 8 个用例，均为既有的真机测试，本环境跑不了）。

**必交全量以第三轮为准（与最终代码一致）**：373 个测试文件，369 通过 / 4 跳过；3461 个用例，3453 通过 / 8 跳过 / 0 失败。

## 8. 未验证范围与解读待确认

### 未验证范围

- 真实模型会不会好好填 `brief`、填得准不准：只能真机看（规格 §6.7）。最坏情况是不填或乱填，清洗后等于没有自述，事实段与交付不受影响。
- 真机验收五步（规格 §6.8，打包后）：派工出简报卡、看板「简报 1」、返工后接手提示词带自述、改派附言、停用收口——本环境未跑。
- Electron 主进程手动操作（任务卡时间线 UI 的真实交互）未在真机点过，界面行为以渲染测试（renderToStaticMarkup）为准。

### 解读与待确认（规格没说清处，取最保守做法）

1. **`brief: null` 视为「没填」（missing）而不是 invalid**：JSON Schema 的片段允许 `null`（`type: ['object','null']`），语义是「没有就留空」；解析层把缺省和显式 null 统一成 missing。若产品上想把显式 null 记成 invalid，改 `sanitizeWorkBriefSelfReport` 一处即可。
2. **「字段乱写」的 invalid 判定**：brief 是对象但识别字段类型全错（如 `{done: 42}`）→ 清洗后全空且存在乱写值 → invalid（对应 A4）；全是空白字符串/空数组 → missing。brief 是对象但只写了不认识的键（如 `{foo:'bar'}`）→ 忽略未知键，按 missing（最保守：模型随手多写的键不该污染状态）。
3. **outputs 合法清单取「本任务名下全部真实产物版本」**（`listTaskOutputVersions`），不是「本轮登记的」：规格 §2.2 说「是这个任务名下真实存在的产物版本才保留」，成员引用上一轮的产物也应保留。本轮刚登记的产物在同一事务里已入库，自然包含。
4. **outputs 超过 10 个**：超出的真实引用剔除并计入 `outputsDropped`，但不标 `truncated`（规格只对文本超限与 issues>5 说「标 truncated」）。
5. **重复引用同一产物版本**：保留两条（规格未禁止，剔除反而丢信息）；只有不存在的引用才剔除计数。
6. **E3 的 2000 字上限**：按整段简报区（含标头与 `[n]` 序号）计长；单条就超限时截断最新一条到上限内，多条超限从最旧的开始整条丢弃。
7. **失败且回合窗口内无运行**（含补建回合）的 `hostNote` 写被挡下原因；窗口内有运行的失败按规格「hostNote 留空」，原因走 `stopReason`。两种都用事实段的 runIds 窗口判定，不在收口路径上区分调用方。
8. **冲突二次收口（→ uncertain）也写简报**：规格表没列这条路径，但不变量 5 要求「每种收口路径都留简报」；自述沿用旧简报已有的，hostNote 写冲突说明。
9. **停用收口覆盖该成员项目内全部未结束回合**（含问询回合，问询记 `not_applicable`）：工作包说「成员被停用时收口它的回合」；停用后成员不会再回来收尾，任务与问询一起收口最保守。
10. **`writeBriefJson` 在收口事务内执行**：简报与回合收口同事务、同生同灭；生成失败的兜底（最小简报+审计）也在同一事务内，审计自身失败被吞掉，保证收口永不被简报拖垮。
11. **zod 侧不限制 tool 动作的 `brief` 字段**：工作区协议里 `brief` 加在共享的动作 schema 上（tool 与 finish 共用），finish 校验只放行 brief；tool 动作带 brief 不拒绝也不采集（按铁律「简报不能让交付失败」，新增拒绝反而可能挡交付）。
12. **推理模式的 `outputs`（单交付的原有字段）与本包的 `brief.outputs` 无关联**：前者是交付键的路径声明，后者是自述里的产物引用，互不影响。

## 9. 集成方复核（在 `e75c2b0` 上）

| 项 | 怎么做的 | 结果 |
|---|---|---|
| 提交面 | 读 `c6e62ae..e75c2b0` 的全部非测试改动清单；细读两个执行器的输出契约与解析、清洗纯函数、收口函数的各条路径、停用收口、接手提示词；对新增行扫描本机路径与真实项目 id | 与规格 §2 一致。铁律落实在两层：zod 侧只放行、清洗在执行器里包着 try/catch（异常按没填处理），`finish` 的校验只多豁免 `brief`。清洗是纯函数、不抛错，每条路径都有降级。扫描无命中 |
| 铁律的钉子 | 把多交付那份 `.strict()` schema 里的 `brief` 改成拒绝任何取值 | A2、A10 失败（见下表）：多交付路径上一个合法的简报被拒，用例抓得住 |
| 改动的既有测试 | 把 39 个既有测试文件里**所有被删掉的行**去重计数，逐类核对 | 几乎全是版本号 58→59 与迁移清单末行；另有两行是追加（补一个逗号加新样例、穷举枚举的下标多一个）。没有任何断言被放宽或删掉 |
| 工人加强过的用例 | 读 §5 关于 M11 与 M8 的记录 | 初版 D2、B7 抓不住对应变异，工人加强用例后复测抓到，并在证据里如实写明。接受 |
| 上面 12 条解读 | 逐条核对 | 都成立，没有偏离规格意图的。第 8、9 条比规格的字面略宽（冲突二次收口也落简报；停用时收口该成员名下全部未结束回合），方向是「每种收口路径都留记录」，接受 |
| 定向自跑 | `pnpm test v1.5-work-brief generic-agent-delivery-parity workspace-agent v1.5-task-control v15-05d-d5-e03 v16-manager-member-loop quote-reply-manager-control v1.5-manager-defaults chat-conversation-reader v15-05d-d5-d-team-handoff v15-05d-d5-d-board-views chat-message-projector db-migration-v59 db-migration-v58 WorkBriefCard` | 21 个文件、234 条全部通过（实测） |
| 变异抽查 | 四处，脚本先核对目标文件与 HEAD 一致，改后跑用例，`finally` 里从备份拷回并再次比对 HEAD | 见下表，四处都被对应用例抓到，跑完工作树干净（实测） |
| 全量回归 | 没有重跑 | §7 第三次在冻结的 `7c966b1` 上、0 失败；之后只有证据文档的提交。规格写的是跑一次，工人因为首轮暴露了一条枚举用例又加强了两条用例，共跑了三次，过程在 §7 如实记录 |

| 变异 | 抓到它的用例 |
|---|---|
| 多交付路径上一个合法的 `brief` 导致交付失败 | A2、A10 |
| 收口函数不写 `brief_json` | A1–A8、B1–B4 等 20 条 |
| 成员停用时不收口回合 | B4 |
| 接手提示词不带简报 | E1、E2、E3 |

没有产生修正提交。
