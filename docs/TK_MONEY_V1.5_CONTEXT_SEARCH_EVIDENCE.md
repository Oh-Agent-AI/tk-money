# 会话上下文 期二「检索层」证据文档

工作包：会话上下文 期二 检索层（规格《管家会话上下文：少发、能查、不预发 规格 V0.3》的 §6.1–§6.6 与 §6.8）。
本包不做：§6.7 开场简报、两处模型摘要退役、`botSummarize` 退役、代查的两个挂载点接线、§6.6「宿主代查附最相关 3 条」的接线。
分支 `feat/v1.5-context-search`，基线 `e8180de`（`dev 444e429` + 规格快照 + V0.3）。与期一并行，未改 `bot/turn.ts`、`bot/manager-runtime.ts`、`bot/manager-handoff.ts`、`bot/summary.ts`、`bot/structured-repair.ts`、`bot/context.ts` 中的任何一个。

提交（全部在本分支，未 push、未合并）：

| 提交 | 内容 |
|---|---|
| `9416512` | 评测集夹具（120 条查询 / 48 条记录） |
| `b8679f3` | `search/tokenize.ts` 二元词组分词器 + 适配点 |
| `2afc603` | schema 60（`context_search` 表与回填）、`search/context-index.ts`、六个源表写入口同事务写索引、I 组用例、42 个钉子用例升 v60；评测集按两字词语义修订（r04/r22/q013/q016/q022/q034/q054/q064） |
| `b20901f` | `search/context-query.ts`（搜索/取回/闸门/代查）、J/K/N 组用例、代查上限用例 |
| `4f09ee7` | `mcp/context-tools.ts` 两个只读工具、动作 id、执行器登记、K4 与回执上限用例、同源登记用例更新 |
| `faf4f32` | §6.6 超窗提示行 + 用例 |

## 1. 实测 / 读代码得出 / 推断的标注

- **实测**：FTS5 与各分词方案的召回对照（§4，Node 24.22.3 的 `node:sqlite`，仓库外临时目录）；jieba 两个候选的加载与切词（含领域词表）；本机 darwin-x64。
- **读代码得出**：六个源表的全部写入口清单（§3）；闸门的现成口径（`botMessageReadableInTurn`、`isApprovedRetroMemory`、受众列）；工具登记链路（名单→定义→可见面→挂载→执行器→指纹）。
- **推断**：摘要受众映射（project→team、其余→private）的保守取舍；两字词召回门槛 0.9 的取值沿用规格建议值。均已在「解读与待确认」列出。

## 2. 改动文件清单

新增：

- `src/utility/search/tokenize.ts`（分词纯函数 + 适配点 `setContextTokenizer`）
- `src/utility/search/context-index.ts`（索引行的写入/删除/重建/版本键 + 六类源文本渲染）
- `src/utility/search/context-query.ts`（搜索/取回/闸门/`collectRelatedContext`）
- `src/utility/mcp/context-tools.ts`（`ade_context_search`、`ade_context_read` 的定义、参数 schema、回执上限）
- `src/utility/__tests__/fixtures/context-search-eval.json`（评测集：48 条记录、120 条查询）
- `src/utility/__tests__/context-index.test.ts`、`context-query.test.ts`、`context-search-eval.test.ts`、`context-tools.test.ts`（31 条新用例）

修改：

- `src/utility/db/schema.ts`：`SCHEMA_VERSION` 59→60；迁移 `context_search_index_v60`（建表 + 全量回填 + 版本键）；备份后缀 `context-search-index-v60`。
- `src/utility/db/okr.ts`：`createProjectMemory`、`updateProjectMemoryContent`、`deleteProjectMemory` 与索引同事务写/删（`reconfirmProjectMemoryContent` 内容不变，不动索引）。
- `src/utility/db/bot-messages.ts`：`createBotMessage` 同事务写索引（只索引项目聊天里的行）。
- `src/utility/db/team-collaboration.ts`：`insertTeamMessage` 同事务写索引。
- `src/utility/db/team-deliveries.ts`：`insertDeliveryReplyMessage` 同事务写索引。
- `src/utility/db/member-work-turns.ts`：`writeBriefJson` 同事务写索引。
- `src/utility/db/task-handoffs.ts`：`recordTaskHandoff` 同事务写新行索引并撤下被取代行。
- `src/utility/db/team-memory.ts`：`saveTeamDigest`、`transitionTeamDigestState`、`applyForgetToLogicalKeys`、`markTeamDigestsStale` 同事务同步索引。
- `src/utility/memory/prompt-memory.ts`：`renderMemoryPromptSection` 末尾的超窗提示行（§6.6）。
- `src/utility/mcp/bot-tools.ts`：名单并入两个工具名，`ADE_BOT_TOOL_DEFINITIONS` 并入定义，schema/hint 表补两项，`validateAdeBotToolArgs` 分派到同源校验，`AdeBotToolHandlers` 加 `contextSearch`/`contextRead`，`callAdeBotTool` 加两个 case。
- `src/utility/mcp/ade-mcp-credentials.ts`：`AdeMcpToolName` 并入 `AdeContextToolName`（只引类型，避免运行时环）。
- `src/shared/execution-authorization.ts`：`botContextSearch`/`botContextRead` 两个动作 id + 交互式会话授权放行规则。
- `src/utility/bot/tool-handlers.ts`：两个工具的执行器（按当前回合受众过滤，搜索与取回各过一遍查询层闸门）。
- 既有用例（§7 逐条列出）。

## 3. 源表写入口清单（逐个核对的全部非测试写入口）

以基线 `e8180de` 全仓搜 `INSERT INTO / UPDATE / DELETE FROM` 六张源表逐一核对（含修订、软删、取代、状态变化）：

**project_memory**

| 写入口 | 位置 | 索引动作 |
|---|---|---|
| `createProjectMemory`（INSERT） | `db/okr.ts` | 写入索引行（包了一层 `withTransaction`，与源写入同事务） |
| `updateProjectMemoryContent`（UPDATE content，清批准哈希） | `db/okr.ts` | 重写索引行（同样包事务） |
| `reconfirmProjectMemoryContent`（UPDATE approved_content_hash） | `db/okr.ts` | 不动：content 未变，批准状态由查询时现算 |
| `deleteProjectMemory`（DELETE） | `db/okr.ts` | 删索引行（包事务） |
| 历史迁移 v16 对 `project_memory` 的 UPDATE | `db/schema.ts` | 属历史迁移，迁移后的 v60 回填覆盖，不需要同步钩子 |

**team_messages**

| 写入口 | 位置 | 索引动作 |
|---|---|---|
| `insertTeamMessage`（INSERT，全部消息的唯一插入函数） | `db/team-collaboration.ts` | 插入后写索引行 |
| `insertDeliveryReplyMessage`（INSERT，成员投递回复） | `db/team-deliveries.ts` | 插入后写索引行 |
| `retractRowFromProject`（UPDATE visibility/published_to_project_at） | `db/team-collaboration.ts` | 不动：body 未变 |
| `publishTeamMessageReference` 内的 UPDATE（visibility → project） | `db/team-collaboration.ts` | 不动：body 未变 |
| `touchBotMessageTeamProjection`（UPDATE revision） | `db/team-collaboration.ts` | 不动：body 未变 |
| 群发路由里占位行的 UPDATE source_id | `db/team-collaboration.ts` | 不动：body 未变 |
| `recordManagerPendingBlocker` 相关 UPDATE manager_pending_reason | `db/team-deliveries.ts` | 不动：body 未变 |
| 历史迁移 v52/v54 对 team_messages 的 UPDATE/INSERT | `db/schema.ts` | 属历史迁移，v60 回填覆盖 |

**bot_messages**

| 写入口 | 位置 | 索引动作 |
|---|---|---|
| `createBotMessage`（INSERT，唯一插入函数；`appendBotMessage`→`appendManagerMessage` 都经它） | `db/bot-messages.ts` | 写入索引行（包事务）；`conversation_key` 不是项目聊天的行不进索引 |
| `markBotMessageActed`（UPDATE acted_at） | `db/bot-messages.ts` | 不动：text 未变 |
| 历史迁移 v54 对 bot_messages 的 UPDATE | `db/schema.ts` | 属历史迁移，v60 回填覆盖 |

**member_work_turns**

| 写入口 | 位置 | 索引动作 |
|---|---|---|
| `createMemberWorkTurn`（INSERT，brief_json 为 NULL） | `db/member-work-turns.ts` | 不动：还没有简报可索引 |
| `writeBriefJson`（UPDATE brief_json，唯一收口函数的两个收口路径都经它） | `db/member-work-turns.ts` | 写/重写索引行 |
| `finishMemberWorkTurn` 里冲突收口的 UPDATE（status='uncertain'） | `db/member-work-turns.ts` | 随后经 `writeBriefJson` 同步 |
| `noteTaskMemberWork` / `replayUnconfirmedMemberWorkTurns` / `markMemberWorkTurnsConfirmed` / 问询泵的 UPDATE（status、confirmation_status） | `db/member-work-turns.ts` | 不动：brief_json 未变 |
| `member-execution-control.ts` / `member-execution-pause-query.ts` 的 UPDATE status | `db/member-execution-*.ts` | 不动：brief_json 未变 |
| `finishDeliveryWorkTurn` 的 `UPDATE member_work_turns SET id = ?`（把回合 id 改成投递 id） | `db/team-deliveries.ts` | 不动：此刻 brief_json 仍为 NULL，简报随后的收口按新 id 落索引 |

**task_handoffs**

| 写入口 | 位置 | 索引动作 |
|---|---|---|
| `recordTaskHandoff` 的 UPDATE（旧 current → superseded） | `db/task-handoffs.ts` | 被取代行撤出索引 |
| `recordTaskHandoff` 的 INSERT（status='current'） | `db/task-handoffs.ts` | 新行写索引；索引文本含任务标题（见「解读与待确认」第 3 条） |

**team_memory_digests**

| 写入口 | 位置 | 索引动作 |
|---|---|---|
| `saveTeamDigest` 的 UPDATE（同 logical_key 的 current/proposed → superseded） | `db/team-memory.ts` | 被取代行撤出索引 |
| `saveTeamDigest` 的 INSERT | `db/team-memory.ts` | 新行写索引（state='current' 才进；proposed 不进） |
| `transitionTeamDigestState` 的 UPDATE（state 变更 + 同键取代） | `db/team-memory.ts` | 按行同步（离开 current 即撤出） |
| `applyForgetToLogicalKeys` 的 UPDATE（state='forgotten'） | `db/team-memory.ts` | 按 id 撤出索引 |
| `markTeamDigestsStale` 的 UPDATE（current → superseded/stale） | `db/team-memory.ts` | 离开 current 的行撤出索引 |

## 4. 评测集与分词方案的召回对照（实测）

**评测集**：`src/utility/__tests__/fixtures/context-search-eval.json`，48 条手写的电商经营场景中文记录（覆盖记忆/群消息/管家对话/简报/交接/摘要六种 kind），120 条查询，每条带应命中与不应命中的记录、覆盖标签。覆盖规格点名的九类情形：两字词（73 条）、三字词、中英混排、产品名与型号（SKU-2048、A1-Pro 等）、带否定词的句子、同义说法、长词包含短词（玩具厂/玩具）、词典外行业词（达人、挂车）、文件名与英文型号（product_intro.txt、TK-Money）。不含真实业务数据。

**指标**：recall@10（应命中记录出现在前 10 的比例，宏平均）、两字词召回（tags 含 two-char 的查询）、top3（前三位里应命中记录的覆盖比例）、miss 混入数。

**对照表（实测，Node 24.22.3 `node:sqlite` FTS5，仓库外临时目录脚本，jieba 装在临时目录、未进仓库依赖）**：

| 方案 | recall@10 | 两字词召回 (n=73) | top3 | miss 混入 |
|---|---|---|---|---|
| substring（现状 `search_resources` 口径：整句小写子串） | 0.9417 | 0.9863 | 0.9417 | 0 |
| substring-and（按空白切词、全部命中的公平化子串基线） | 1.0000 | 1.0000 | 1.0000 | 0 |
| trigram（FTS5 `tokenize='trigram'`，两端不分词） | 0.3250 | **0.0000** | 0.3250 | 0 |
| **bigram（本包选定，两端二元词组）** | **1.0000** | **1.0000** | **1.0000** | **0** |
| jieba-exact（jieba 精确切词，两端同切法） | 0.9597 | 0.9338 | 0.9625 | 0 |
| jieba-search-idx（搜索模式建索引、精确模式查询） | 0.8556 | 0.8174 | 0.8556 | 0 |
| jieba-mixed（jieba 词 + 二元词组混合，两端对称） | 0.9958 | 0.9932 | 0.9958 | 0 |

**生产路径的实测**（常驻用例 `context-search-eval.test.ts` 走真实 store、真实写入口、真实 `searchContext`）：48 条记录经 `sendTeamMessage` 落库并索引，120 条查询全量跑，每条查询的应命中记录全部出现在前 10（recall@10 = 1.0000，两字词召回 = 1.0000），不应命中的记录零混入，top3 ≥ 0.9 断言通过。

**jieba 候选的实测补充**：

- jieba-wasm 2.4.0 与 @node-rs/jieba 2.0.4 都能在 Node 24 直接加载（darwin-x64）；@node-rs/jieba 2.0.4 需要 `Jieba.withDict(dict)` 显式装词典（词典来自包内 `dict.txt`，本机实测装词典 142 毫秒）。对中文切分两者一致。
- 词典缺口实测：`达人` 切成 `达/人`、`差评` 切成 `差/评`；`差评说` 里 `评说` 优先于 `差评`。这就是纯 jieba 方案两字词召回掉到 0.93 以下（search-idx 0.8174）的原因。
- 领域词表实测：给 jieba-wasm `add_word` 补「达人、挂车、差评、停投、完播率、小黄车」后，`玩具厂的达人挂车差评完播率小黄车` 全部切对；但 `捏捏乐的差评说味道大` 仍切出 `差/评说`（与 `评说` 的切分歧义没有根治）。领域词表能补大部分缺口，代价是要维护词表并随版本重装。

**结论与理由**：选**纯二元词组（方案 4）**。理由：本评测集上召回与 top3 全部 1.0；两字词召回 1.0 ≥ 门槛 0.9；无依赖（不碰 `package.json` / lockfile，这是本包的硬约束）；对词典外行业词与长词包含短词天然免疫；可随时全量重建。jieba 系方案要么两字词召回不达标（exact/search-idx），要么召回贴近但仍是依赖（mixed 0.9932 < 1.0），且 `@node-rs/jieba` 的原生 `.node` 文件在其它平台的打包与 asar 外置（规格 §13 第一条）未验证。要不要换 jieba 由集成方在真机语料上重评后再定，`setContextTokenizer` 适配点已留好，换方案只需递增 `contextIndexVersion` 并全量重建。

## 5. schema 60 与索引一致性

- 迁移 `context_search_index_v60`：建 FTS5 表（默认 unicode61 分词器；`kind/ref_id/project_id/audience/at/source_hash/task_id/member_id` 为 UNINDEXED，按项目、种类、受众过滤不必取正文），随后 `backfillContextIndex` 从六个源表全量回填，版本键 `contextIndexVersion = bigram-v1` 写进 `app_settings`。回填在迁移自身的事务里（`applyMigrations` 以 BEGIN 包住每个迁移）。升级前备份后缀 `context-search-index-v60`。
- 索引是派生物：源表是唯一事实。行级维护走「同键先删后写」，`source_hash`（源文本 sha256）没变就跳过。查询入口 `searchContext` 每次核对版本键，对不上就全量重建（`rebuildContextIndex` 幂等：清空 → 回填，两次行数相同，I3 钉住）。
- 取回（`ade_context_read`）不走索引正文：按 kind+refId 回源表现读，正文、状态、批准状态都以源表此刻的值为准；索引只用于定位。
- 索引行比源表多的列：`task_id`、`member_id`（J4 的过滤需要它们，规格注明字段清单实现时可调）。

## 6. 规格 §6 各条落点

| 条 | 落点 | 用例 |
|---|---|---|
| §6.1 索引什么 | `context_search` 六个 kind；`agent_session_events`、产物文件、技能知识不进索引；每行带 project_id / audience / at / source_hash（另加 task_id / member_id） | I1 |
| §6.2 分词与索引 | `tokenize.ts`（含中文切成二元词组、不含中文原样返回）；索引表默认分词器；适配点 `setContextTokenizer` | context-index 分词用例 |
| §6.3 评测集先行 | 夹具 + 常驻用例 N1；对照表见 §4 | N 组 |
| §6.4 两个工具 | `mcp/context-tools.ts` 定义 + 参数 schema + 回执上限；执行器在 `bot/tool-handlers.ts`；`matched` 如实标注；摘录 ≤200 字 | J3/J7/J8、context-tools |
| §6.4 代查 | `collectRelatedContext`（≤5 条、≤800 字硬上限；调用方给更大值也按上限收）；**两个挂载点未接线**（随开场简报那一包做） | 代查上限用例 |
| §6.5 闸门 | 项目范围、受众（`readableAudiences` 口径）、批准状态（`isApprovedRetroMemory` 现算，`approvedOnly` SQL 级过滤）、状态（handoff 只 current、digest 只 current）、可见面（`isAdeBotToolName` 同一分支）、不写审计 | K1/K2/K3/K4/K5/K6 |
| §6.6 超窗提示行 | `renderMemoryPromptSection` 末行「另有 N 条记忆未列出，用 ade_context_search 查。」；**只加提示行，未做代查附 3 条** | context-tools 提示行用例 |
| §6.6 更早的聊天 | `ade_team_read_messages` 游标翻页未动；搜索侧 `kind = 'team_message'` 可达 | J6 |
| §6.8 schema 与一致性 | 迁移 + 版本键 + `rebuildContextIndex` 幂等；同事务写索引 | I1–I5 |

## 7. 42 个钉子用例文件的改动清单（本树实测数）

任务书写 43 个，是把并行包（按档案给成员选引擎）算进去之后的数；本基线 `e8180de` 实测搜到 **42 个**（全仓搜 `member_work_brief_v59` 与 `toBe(59)` 的并集）。集成时那个包带来的第 43 个文件由集成方处理。

改动规则：24 个只断言版本号的文件把 `59` 改成 `60`（`SCHEMA_VERSION`、`MAX(version)`、`toMatchObject` 三种形态）；17 个逐个列迁移名的文件在名单末尾补 `{ version: 60, name: 'context_search_index_v60' }`（成对列表则补 `[60, 'context_search_index_v60']`），或把「最后一行迁移」断言改成 v60；`db-migration-v59.test.ts` 保留它对 v59 自身迁移行的断言，只把版本号与 MAX 改成 60。没有放宽任何断言。

补了 v60 迁移名的 17 个：

1. `contract-v12-v14.test.ts`
2. `manager-task-contract.test.ts`
3. `db-migration-v23.test.ts`
4. `db-migration-v29.test.ts`（两处：末行断言 + 全量名单）
5. `db-migration-v30.test.ts`
6. `db-migration-v31.test.ts`
7. `db-migration-v32.test.ts`
8. `db-migration-v33.test.ts`
9. `db-migration-v34.test.ts`
10. `db-migration-v35.test.ts`
11. `db-migration-v36.test.ts`
12. `db-migration-v37.test.ts`
13. `db-migration-v38.test.ts`
14. `db-migration-v39.test.ts`
15. `db-migration-v40.test.ts`
16. `db-migration-v41.test.ts`
17. `db-migration-v42.test.ts`（两处）

只改版本号的 25 个：

18. `db-migration-v44.test.ts`
19. `db-migration-v45.test.ts`
20. `db-migration-v46.test.ts`
21. `db-migration-v47.test.ts`
22. `db-migration-v48.test.ts`
23. `db-migration-v49.test.ts`
24. `db-migration-v50.test.ts`
25. `db-migration-v51.test.ts`
26. `db-migration-v52.test.ts`
27. `db-migration-v53.test.ts`
28. `db-migration-v54.test.ts`
29. `db-migration-v56.test.ts`
30. `db-migration-v57.test.ts`
31. `db-migration-v58.test.ts`
32. `db-migration-v59.test.ts`（v59 迁移名断言保留，版本号与 MAX 改 60）
33. `agent-session-store.test.ts`
34. `bot-manager-cost.test.ts`
35. `core-02-profile-planner.test.ts`
36. `runtime-executor-integration.test.ts`（另有迁移版本全集数组补 60）
37. `v1.5-ceo-error-handoff.test.ts`
38. `v1.5-manager-receipt-facts.test.ts`
39. `v1.5-manager-team-roster.test.ts`
40. `v1.5-runtime-capability-profile.test.ts`
41. `v1.5-task-comment-reach.test.ts`
42. `v15-05d-d5-a01-migration.test.ts`

## 8. 改动的其它既有用例（钉子 42 个之外）逐条清单

| 文件 | 改动 | 原因 |
|---|---|---|
| `mcp 同源登记：bot-tools.test.ts` | 「五个工具定义齐全」的定义清单补两个名字并改名「九个工具定义齐全」；管家对话 tools/list 清单补 `ade_context_read`、`ade_context_search`；两条用例标题同步 | 工具面同源展开（§6.4 挂载与可见面同其它管家级工具） |
| `v1.5-runtime-capability-profile.test.ts` E1 | 三个名单的并集基线补两个工具名，注明指纹变化是预期内、真机要重新握手 | `ADE_BOT_TOOL_NAMES` 并入两个工具名 → `sessionAdapterConfigDigest` 输入变化 |
| `cmo-phase1-manager-tools.test.ts` | `AdeBotToolHandlers` 测试桩补 `contextSearch: unused`、`contextRead: unused` | 接口新增两个方法 |

除此之外没有改任何既有断言；`search_resources` 的语义未动。

## 9. 新用例清单（31 条）

`context-index.test.ts`（8）：分词纯函数两条（含适配点换装与复位）、I1 六个种类写入后索引行与分词文本、I2 源事务回滚索引无行、I3 重建两次幂等、I4 记忆删除/交接取代/摘要取代/简报重写的索引同步、I5 旧库升级（回填行数 = 可索引源行数、六表逐字节不变、`schema_migrations` 末行 v60、备份存在）、索引文本渲染（简报/交接/摘要/解析失败）。

`context-query.test.ts`（14）：J1 两字词与长词包含短词、J2 中英混排与型号、J3 全部词命中在前与 matched 标注、J4 since/until/taskId/kinds/memberId 过滤、J5 相关度与时间排序、J6 limit+offset 翻页不重不漏（25 条）、J7 摘录为原文切片、取回分页（8,000 字与 nextOffset）、K1 受众、K2 批准状态与 approvedOnly、K3 项目范围、K5 被取代记录、K6 不写审计、代查上限（≤5 条 ≤800 字、更大参数也收口、无命中）。

`context-search-eval.test.ts`（2）：N1 评测集全量走生产路径（两字词召回 ≥ 0.9 门槛、整体召回与 top3 达标、miss 零混入）+ 覆盖面检查（九类情形标签齐全）。

`context-tools.test.ts`（7）：同源登记（名单/定义/动作 id/工具说明含「这只是检索所得」）、K4 非 bot 会话拒绝理由与 `ade_project_read` 一致、`callAdeBotTool` 分派与参数透传、参数校验与两条校验路径同源、J8 搜索回执 ≤6,000 字符（含信封）、J8 取回回执 ≤8,000 字符 + nextOffset、§6.6 超窗提示行。

## 10. 验证命令与结果（全部实际运行）

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node + web 两个 tsconfig，exit 0） |
| `pnpm test context-search-eval context-index context-query context-tools` | 4 文件 31 用例全绿 |
| `pnpm test db-migration v15-05d-d5-a01-migration` | 32 文件 55 用例全绿（覆盖 42 个钉子文件里的全部迁移用例） |
| `pnpm test bot-tools rel-06-session-adapter-verification v15-05d-d4-fingerprint dsh-acp-antigravity` | 4 文件 49 用例全绿 |
| `pnpm test v1.5-manager-team-roster v1.5-runtime-capability-profile v1.5-task-comment-reach v1.5-manager-receipt-facts v1.5-ceo-error-handoff v1.5-host-policy-defaults` | 6 文件 169 用例全绿 |
| `pnpm test memory-approval memory-file bot-management-tools` | 4 文件 26 用例全绿 |
| `pnpm test agent-session-store bot-manager-cost contract-v12-v14 core-02-profile-planner manager-task-contract runtime-executor-integration` | 6 文件 29 用例全绿（钉子文件中不在上面几批里的补跑） |
| `pnpm run build` | 通过（main/preload/renderer 三个产物都出） |
| `git diff --check` | 干净 |

全量 `pnpm test` 由集成方统一补跑（本包按约定不跑全量）。以上之外，运行过程中为定位问题还跑过：`bot-context`、`bot-conversation`、`bot-runtime`、`planner`、`core-02-profile-planner`（71 用例全绿，验证超窗提示行不破坏既有提示词断言）。

## 11. 变异表（备份 → 改 → 跑 → 从备份拷回 → 比对 md5，抓到变异的用例实测列出）

| 编号 | 变异 | 应失败的用例（规格 §11） | 实际抓到（定向命令内首条 FAIL） |
|---|---|---|---|
| M14 | `tokenize()` 原样返回（入库不分词） | J1 | J1（另 J3/J4/J5 同挂） |
| M15 | `contextQueryTerms()` 整段原样返回（查询端不分词，只入库分词） | J1 | J1（另 J3/J7 同挂） |
| M16 | `audienceFilter` 返回全部受众（搜索不过滤受众） | K1 | K1 |
| M17 | 项目过滤参数拼错（按错误项目过滤） | K3 | K3（另 J1/J2/J3 同挂，共 13 条失败） |
| M18 | 命中结果不带批准状态（flags 恒空） | K2 | K2 |
| M19 | `withTransaction` 的保存点不回滚（索引行在源事务之外生效） | I2 | I2 |
| M22 | 代查的条数与字符上限不再收口 | L7（本包为代查上限单元用例） | 「不超过 5 条、合计不超过 800 字符；调用方给更大的值也按上限收」 |

脚本要点（按任务书要求执行）：开变异前树全绿且全部提交（`git status` 干净）；每次变异先核对目标文件 md5 等于 HEAD 版本；替换用 node 并断言「替换后内容变了」；定向用例必须失败才算抓到；从备份拷回后 md5 与 HEAD 比对一致；备份目录在脚本退出时清理；子进程用显式 PATH。七个变异全部抓到、全部还原，工作树最终干净。

## 12. 未验证范围

- **真实模型**：工具的实际调用质量（模型会不会用、查询词质量）未测——本包不调真实付费服务，不拉起真实引擎。
- **真机适配器握手**：`ADE_BOT_TOOL_NAMES` 并入两个工具名后，`sessionAdapterConfigDigest` 的输入变化，已验证的会话适配器记录要按新指纹重新握手；这是预期内的（见 E1 用例注释），由集成方在真机重做一次。
- **其它平台的分词器**：jieba 候选只在 darwin-x64 实测加载；`@node-rs/jieba` 的原生 `.node` 在其它平台与 asar 外置未验证（本包主线不用它，风险在将来换方案时才出现）。
- **正式库语料上的搜索实测**（规格 §12.3 第 2、3 步）：需要正式库副本与真机，集成方做。
- **全量 `pnpm test`**：由集成方在冻结树上跑。
- **代查的两个挂载点**（兜底模式开场简报之后、一次性管家调用）与「宿主代查附最相关 3 条」：属后续包，本包只交函数与上限用例。

## 13. 解读与待确认

1. **两字词召回门槛按规格建议值 0.9 执行**（§14 第 12 项）。本评测集上选定方案实测 1.0；真机语料上要重测，常驻用例的门槛常量 `TWO_CHAR_RECALL_THRESHOLD = 0.9` 就是为调整准备的。
2. **索引受众键的映射**（规格只说「取源记录的受众」）：记忆、简报、交接 → `team`（这些在所有回合都注入或可读）；群消息、管家对话 → 源记录的 `audience` 列；团队记忆摘要 → `audience_ref` 为 project 的记 `team`，其余记 `private`（宁可不可搜、不可越权搜）。待确认。
3. **交接索引文本带任务标题**（快照里没有标题，同步与回填时从 `tasks` 表补读）：交接快照的各节标签单独拿出来几乎是样板话（例如「从任务入口启动或等待上游依赖满足后执行」），不带标题的交接基本搜不到。任务标题后来改动时索引不会自动重写（源哈希未变），`rebuildContextIndex` 会带上新标题。待确认。
4. **管家消息只索引项目聊天里的行**（`conversation_key = 'group:' || project_id`）：这是 `botMessageReadableInTurn` 的既有口径——对不上 conversation_key 的行任何回合都读不到，索引它们只会产生「搜得到、读不到」的鬼行。待确认。
5. **`approvedOnly` 只过滤未批准的 retro 记忆**（ceo/manager 来源不受它影响），依据 K2 的表述「未批准的复盘记忆……approvedOnly 把它过滤掉」。过滤用「未批准记忆 id 的 NOT IN」做在 SQL 层，保证 total/hasMore 与翻页一致。待确认。
6. **群消息的可见性列（visibility）不进索引闸门**，只有受众列（audience）进：规格 §6.5 的清单里消息类只提受众；任务内评论（visibility='task'）与已发布消息在索引里同等可达，受众是唯一口径。若集成方认为任务内评论不该被搜到，加一道 `visibility` 过滤即可（查询层一处改动）。
7. **搜索回执上限在执行器里裁剪**：上限针对的是整个回执 JSON（含工具名与 requestId），实现按「结果对象 ≤5,800 字符 + 信封 ≤6,000」执行；取回按「正文页 8,000 字（码点）+ 信封兜底 ≤8,000」。裁掉条数时置 `hasMore=true` 并写 `truncatedByLimit`，不静默丢弃。
8. **J8 的落点**：6,000/8,000 的断言放在工具层（`context-tools.test.ts`），查询层自身不设上限（翻页上限 offset ≤ 200 是规格的入参约束）。
9. **会话适配器指纹会变**：`ADE_BOT_TOOL_NAMES` 从 7 个变 9 个，指纹 digest 随之变化；管家提示词里的工具清单（`bot/conversation.ts` 从 `ADE_BOT_TOOL_DEFINITIONS` 取）也会多两行。E1 基线用例已按新名单更新并注明原因。
10. **jieba 评测的临时目录已删**：两个 jieba 候选装在仓库外的临时目录里，评测完成后已删除；仓库的 `package.json` / `pnpm-lock.yaml` 未动（`git diff` 为空佐证）。
11. **来源与端口事实**：`node:sqlite` 的 FTS5、bm25 排序在 Node 24.22.3 上为实测；Electron 运行时里的表现沿用规格 §6.2 的实测结论（同一编译选项），未在本包重复验证。

## 14. 复核记录（集成方，2026-12-26）

在工人交付的头 `247b3d5` 上做的，都是实际运行：

- 重跑 `pnpm run typecheck`（通过）与任务书的五组定向用例：31/31、55/55、49/49、169/169、26/26，与工人所报一致；`pnpm run build` 通过，`git diff --check` 干净；全仓没有残留的 `toBe(59)`。
- 独立重做 3 个变异（备份 → 改 → 跑 → 从备份拷回 → 比对 md5；还原后 31 条恢复全绿）：M14 被 I1、J1 等抓到；M16 被 K1 抓到；M17 被 K3 等抓到。
- 不变量：期一的六个文件零改动；`package.json`、`pnpm-lock.yaml` 零改动；新增行里没有本机路径与真实 id；没有新增跳过标记。
- 逐个核对了六张源表的全部非测试写入口（INSERT / UPDATE / DELETE 共 34 处）：18 处只改状态列、可见性列、修订号、关联 id 或批准哈希，不动进索引的正文，不需要同步；其余 16 处改动正文的都接了同事务同步，状态离开 current、取代、忘记、过期这些路径也在内。投影到群里的管家消息行正文为空，不进索引，不会与 `bot_message` 重复。
- 检索式的边界输入（纯标点、单字、运算符、引号）在 FTS5 上都不会抛错（临时探针实测，探针已删）。

复核中追加的修正（`8d64103`、`8da9de6`、`d274e20`）：

1. **索引定位改经映射表按行号。** FTS5 表的 `kind`、`ref_id` 是 UNINDEXED 列，工人的实现按它们查是全表扫描：独立测量同形查询在 6 万行时约 61 毫秒，而每写一条消息要定位一到两次。现在加一张带主键的映射表 `context_index_keys`（种类、记录 id → 源哈希、FTS 行号），与索引表同事务维护，写入、删除、重建都成对。用真实实现实测（6 万行）：源文本没变的判定 0.05 毫秒，新写一条 0.3 毫秒，删除 0.4 毫秒，不随行数增长。
2. **取回补上会话口径的闸。** `ade_context_read` 读管家消息时只查了项目与受众，没查 `conversation_key`；规格 §6.5 要求沿用 `botMessageReadableInTurn` 的口径（项目聊天之外的行任何回合都读不到）。已补齐。
3. **读不到源的命中不返回。** 索引行过期、状态离开 current、源记录受众变了的时候，搜索原来返回一条摘录为空的结果；现在这样的命中直接不返回。
4. **取回裁剪改为按字留满。** 原实现对半砍，一页 8,000 字的正文只会回来 4,000 字，长记录要翻一倍的页数；现在二分到放得下的最多字数，`nextOffset` 按码点接上。
5. **中英粘在一起的一段两半都算查询词**（`SKU-2048库存` → `SKU-2048` 与 `库存`）。原来会丢掉型号，只拿中文约束，把所有提到库存的记录都捞回来；纯标点不算词。
6. **I6 用例的第一版是空的**：它断言的是测试自己手写的一条查询的计划，与实现没有绑定——把定位改回全表扫描，它照样通过（变异 Md 存活）。已改成监听实现真正准备的语句，拒绝任何按种类或记录 id 找 FTS 表行的语句；重跑 Md、Md2（删除改回扫描）都被抓到。
7. **摘要标记过期时状态更新与索引撤出进了同一个保存点。** `markTeamDigestsStale` 本身没有外层事务，原来的两条语句各自自动提交，中间断开会留下一条已过期却还能被搜到的索引行（读的时候有状态核对，读不到，但会占一个命中位）。已包进同一个保存点。其余写入口都核过：调用点都在外层事务里。这条撤出路径原先没有任何用例覆盖，补了 I7：来源变化后摘要撤出索引、映射行一并删除；撤出中途失败时状态更新跟着回滚（摘要仍是 current、索引行仍在），重试后两者一致。
8. **两个新工具补上中文标签**（集成到 dev `6b0a7b9` 上之后的全量回归抓到的）。`ade_context_search`、`ade_context_read` 进了管家级工具定义，但没登记到 `shared/ade-tool-labels.ts`，`ade-tool-labels.test.ts` 的两条同源校验失败（「工具 ade_context_search 缺少中文标签」「工具数应为 16 实为 14」）。这个文件不在任务书的定向清单里，工人与本轮复核的定向重跑都没经过它。已补「检索记录」「读取记录」；引用工具名表与标签表的 12 个测试文件连同它共 188 条全过。另一处集成改动在期一那个包之外：A3 包的 `v1.5-member-runtime-by-profile.test.ts` 钉的是绝对版本 59，第 60 号迁移合入后改成「59 起只有 `member_work_brief_v59` 与 `context_search_index_v60` 两条」。

修正后的验证（`d274e20` 上，全部实际运行）：类型检查通过；检索层四组 36 条（原 31 条加 I6、I7、J9、K7 与取回留满各 1 条）全过；引用 `team-memory` 的另外七个文件（受众读取、v48/v49 迁移、D5-E 复盘修正、记忆任务、记忆索引、费用默认值）连同检索层共 108 条全过；其余四组 55、49、169、26 与钉子文件补跑 38 条全过（`8da9de6` 上跑的，I7 的保存点改动不触及它们）；构建通过；`git diff --check` 干净。针对修正的变异 Ma（取回不查会话键）被 K7 抓到，Mb（读不到源照样返回）被 J9 抓到，Mc（裁剪改回对半砍）被取回留满的用例抓到，Md、Md2 被 I6 抓到，Me（查询侧丢掉型号）被 J2 抓到，Mf（去掉保存点）被 I7 抓到（摘要变成 stale），Mg（标记过期时不撤出索引）被 I7 抓到。Mf 的第一版写法有语法副作用（上一行的字符串与紧随的括号被当成函数调用），失败原因不对，已重做。

复核时认可、没有改的：

- 解读 6（群消息的 `visibility` 不进闸，只看受众）：认可。管家是协调者，任务内评论本来就必须对它可见；两类消息的受众列照常生效。
- 解读 2、3、4、5（受众键映射、交接带任务标题、只索引项目聊天里的管家消息、`approvedOnly` 只管复盘记忆）：认可，仍待 CEO 确认。
- 搜到的总数 `total` 仍是 FTS 的命中数；其中读不到源的条目不进 `items`，所以个别情况下 `items` 会比 `total` 少。
