# 管家引擎切换交接压缩 规格 V0.1

状态：规格已定稿，待开发。基线：`feat/v1.5-manager-handoff` 的 88bc387（宿主拼装版交接摘要）之上。

## 1. 定位

CEO 在 AgentSwitcher 里换掉管家引擎后，新引擎看不到旧引擎的原生会话。本规格把「换引擎」做成一次有边界的**上下文压缩**：打开新引擎会话之前，让旧引擎按固定结构写一份交接摘要，落成一条一等摘要记录，新引擎首回合整篇带入。

做法参照 ZCode 的自动压缩（ZCode 源码 `compact/prompt.ts` 的固定分段摘要、`compact/manual.ts` 的压缩边界记录）。落到 TK-Money 时遵守两条既有规格：

- **摘要不是记忆。** `docs/spec-管家记忆与项目目录.md` §6.3 与第 12 节：记忆只有 CEO 和复盘能写；会话摘要由 Agent 生成、仅供参考、不进计划提示词。交接摘要因此走 `bot_messages` 的 `kind = 'summary'` 行，**不写 `project_memory`，不改 `MEMORY.md`**。需要长期保留的决定，仍走既有 `propose_memory`（CEO 批准）。
- **同属会话压缩，不是团队记忆提炼。** D5-E E7（`team-memory-jobs.ts`）是成员侧的团队记忆，有自己的门禁与预算。本规格不碰 E7，不产生 TeamDigest。

### 1.1 与此前口头方案的三处差异

| 原方案 | 本规格 | 原因 |
|---|---|---|
| 摘要由宿主写入项目记忆层 | 改为 `kind = 'summary'` 摘要行 + 审计里的边界记录 | 见上：Agent 文本进 `project_memory` 会污染带权威语义的记忆段并导出到 `MEMORY.md` |
| AgentSwitcher 确认切换时触发 | 打开新运行时会话之前懒检测 | 切换器没有确认步骤（选运行时即保存）；懒检测同时覆盖切换器、Bot 设置面板、恢复全局默认三条路径 |
| 保证项目记忆索引常驻 | 不新增，只加回归钉 | TK-Money 已每回合带项目记忆（spec 6.2）；缺的是 Manager 会话路径首回合的摘要注入 |

## 2. 88bc387 的四处缺陷（读代码得出，未真机复现）

1. **时序错位。** 摘要在 `createManagerTurnRunner.run` 开头同步写入。交互路径先跑 `interpret`（打开新引擎会话、装配首回合提示词），再跑 Manager 回合，所以新引擎的第一轮看不到交接摘要。
2. **只有宿主拼装。** 取最近 3 条管家文本各 120 字，摘录以外的决定与结论全部丢失。
3. **受众越界。** 待审批标题被写进 team 受众消息；D-1 规则是公开回合不带待审批明细（`buildConversationContext` 的 `includeControlDetails`）。摘要原文取自 `listBotMessages`，不过滤受众。
4. **检测不看上下文。** 只取「最近一条 bot 会话」，可能把私密线程的旧会话总结进 team。

## 3. 目标与非目标

目标：

- 换引擎后的第一次模型调用之前，旧引擎按固定八段写交接摘要（一次真实调用，30 秒超时）。
- 旧引擎不可用时宿主按库内记录兜底，CEO 的消息照常处理，绝不因交接失败而失败。
- 交接摘要是一等记录：一条摘要行 + 一条审计边界记录；可幂等、可审计。
- 新引擎首回合整篇带入交接摘要，不被 300 字截断；项目记忆照常每回合都在。

非目标：

- 不改数据库结构，不升 `SCHEMA_VERSION`。
- 不改渲染层。摘要行沿用既有分隔线（`SummaryDividerRow`）。
- 不改换会话摘要（`summarizeBeforeRotate`）的行为与用例。
- 不做两级压缩、不做记忆提取子代理、不碰 E7。
- 不做「整理并交接」的手动入口。

## 4. 设计

### 4.1 唯一入口

`src/utility/bot/turn.ts` 的 `openBotTurnSession`，在第一次 `sessions.open(openInput)` **之前**调用 `await handoffManagerEngine(...)`。对话理解（信封与动作两种模式）、计划预览、Manager 回合都经过这里，所以任何一条路径打开新运行时的管家会话之前都会先交接。

`manager-runtime.ts` 里 88bc387 的同步调用删除。一次性调用路径（`cliRunner`）不经过会话端口，不交接：它每回合都带最近 20 条，本来就没有原生会话可丢。

### 4.2 检测（`detectManagerEngineHandoff`）

输入：`store`、`projectId`、`toRuntimeId`、`contextKey`（本回合 `orchestratorContextKey(turnAudience)`）。依次判断，任一条不满足返回 `null`：

1. 取本项目 `surface = 'bot'`、`purpose = 'interactive'`、`agentRole = 'coordinator'`、未绑定成员、`contextKey` 相同的会话里最近的一条（`listAgentSessions` 已按 `last_active_at DESC` 排序）。没有则不交接：这个上下文里没有上一任引擎。
2. 该会话 `runtimeId === toRuntimeId`：同运行时（含续接）不交接。
3. 幂等：审计里已有「该旧会话 → 该目标运行时」的交接记录则不交接。幂等键是 **（旧会话 id，目标运行时）**，用 `store.db` 直接查 `audit_logs`（`project_id` + `action` 过滤后解析 `metadata_json`），不要用带条数上限的列表扫描。没有这一条，新引擎起不来时 CEO 每发一次消息都会再付一次旧引擎的调用。
4. 旧会话没有 `nativeSessionId`：不交接。那台引擎从没跑起来过，没有东西可交。

### 4.3 交接物

| 来源 | 条件（全部成立才走旧引擎） | 摘要行的 `generatedBy` | 审计 `source` |
|---|---|---|---|
| 旧引擎压缩 | 设置 `botSummarize` 为开；旧会话 `status` 是 `active` 或 `closed`；旧会话不在回合中；请求成功且至少一段非空 | `runtimeDisplayName(旧运行时, modelUsed)` | `old_engine` |
| 宿主兜底 | 其余全部情况 | `tk-money 宿主` | `host`，并记 `failureReason` |

**旧引擎请求。** 向旧会话 `sessions.send(old.id, 请求文本, { timeoutMs: 30_000, outputSchema, phase: 'summarize' })`。超时常量与失败原因短语复用 `summary.ts`（把 `SUMMARY_TIMEOUT_MS`、`summarizeFailureReason` 导出；`summarizeBeforeRotate` 行为不变）。请求文本见 §5，附本回合可读的最近对话摘录与上一段摘要（`buildConversationContext(recent: 'excerpt')` + `renderRecentAsText`）：旧会话续接失败退成空上下文时，仍有据可依。端口层无法禁用工具，只能靠提示词约束；工具调用导致最终文本不是 JSON 时按失败处理。

**解析。** `extractJsonValue` 后过宽松的 zod：八个键都 `nullish`，缺键当作空。八段全空算失败。不做格式修复，不重试。

**宿主补充段。** 两种来源都在文末追加当前项目状态：待你处理（`needs_you` / `failed` / `review`）、进行中（`running`）；待审批**只在回合受众是 `control` 或 `private` 时**列出。数量为 0 的行不写。

**兜底摘要**沿用 88bc387 的「最近结论与决定」：最近 3 条管家文本各 120 字，但必须取自本回合受众可读的行（`context.ts` 的 `listReadableProjectBotMessages` 导出复用），再接宿主补充段。

### 4.4 落库

- `appendBotMessage(store, { projectId, kind: 'summary', text, generatedBy, audience: 回合受众 })`。摘要行只落 bot 行、不投影群聊（既有行为）。
- `store.recordActivity({ action: 'manager.engine_handoff', eventType: 'manager_engine_handoff', decision: 'allowed', metadata: { trigger: 'engine_switch', fromSessionId, fromRuntimeId, toRuntimeId, contextKey, source, modelUsed, failureReason?, botMessageId } })`。这是 TK-Money 的压缩边界记录。

`handoffManagerEngine` **绝不抛出**：请求失败、解析失败、写库失败都只影响摘要行本身，回合照常打开新会话。

### 4.5 新引擎消费

- 对话理解两条路径：既有通道。`kind = 'summary'` 且 `generatedBy` 非空的行会被 `findLatestSuccessfulSummary` 取到，首回合经 `renderRecentSections` 以【上一段对话的摘要】整篇带入，并带「仅供参考」前缀。
- Manager 回合（`manager-runtime.ts` 会话路径）：现在传的是现成 `prompt`，不看是不是首回合。改为 `buildPrompt: (isFirstTurn) => …`，首回合在 `callPrompt` 末尾追加同一段摘要文字；之后不带。修复调用沿用原 `prompt`，不变。摘要段文字从 `context.ts` 导出的 `renderPreviousSummarySection(summary)` 来，`renderRecentSections` 改为调用同一个函数，文字逐字不变。

### 4.6 记忆常驻

不改记忆的装配，只加回归钉（§7 的 C9）：带交接摘要的首回合提示词里项目记忆段仍在，摘要不挤占摘录的 20 条下限。

## 5. 提示词与结构

请求文本（旧引擎）：

```
你要卸任本项目经理了：CEO 把管家换成了另一个 Agent，它看不到你的原生会话。请把到目前为止的工作整理成一份交接摘要，交给接手的 Agent。
依据：你在这段会话里知道的事，以及下面附的「最近的对话」和「上一段摘要」（如有）。
要求：
1. 只写对话里真实发生的事，不推测、不编造。CEO 说的话才算决定；你自己的建议写成建议。
2. 逐条写，一条一句话；提到任务、产物或文件时带上名称或编号。
3. decisions、pending、nextStep 三项必须给出；确实没有就写空数组或空字符串。
4. 不要调用任何工具。全文 800 字以内。
只返回一个 JSON 对象，不要输出任何其他内容：
{ "intent": "CEO 的主要要求与意图", "decisions": ["CEO 已做的决定"], "rejected": ["你提过、被 CEO 否定的做法"], "progress": ["已完成的事与结论"], "inProgress": ["进行中的事与当前状态"], "pending": ["未决事项：待办、还在等 CEO 回答的问题、待审批"], "nextStep": "建议接手后先做的事", "refs": ["接手的人需要知道的文件、产物与任务"] }

【上一段摘要】
…
【最近的对话】
…
```

输出结构：八个键全部列在 JSON Schema 的 `required` 里，`additionalProperties: false`。zod 侧宽松（`nullish`）。

落库文本（稳定标记，用例按它断言）：

```
【管家引擎交接】cli_dsh → cli_zcode
由上一任管家（DSH · 默认模型）整理，供接手的 Agent 参考；事实以项目上下文为准。
【CEO 的主要要求】…
【CEO 已做的决定】
- …
【被 CEO 否定的做法】
- …
【已完成的事与结论】
- …
【进行中】
- …
【未决事项】
- …
【建议的下一步】…
【需要知道的文件、产物与任务】
- …
【宿主补充：当前项目状态】
- 待你处理 2 项：…；…
- 进行中 1 项：…
```

- 兜底来源行：`上一任管家（cli_dsh）的引擎这次不可用（超时 30 秒），以下由 tk-money 宿主按库内记录拼装；事实以项目上下文为准。` 之后是【最近结论与决定】与宿主补充段。
- 空段：单值写 `（本段没有记录）`，列表写 `- （无）`。
- 上限：`intent`、`nextStep` 各 300 字；列表每段最多 6 条、每条 160 字；超出截断并加「…」。
- 标题行保持首行、保持原样（`【管家引擎交接】<from> → <to>`）。

## 6. 改动清单

| 文件 | 改动 |
|---|---|
| `src/utility/bot/manager-handoff.ts` | 检测加 `contextKey` 与幂等；新增请求、Schema、解析、渲染；`handoffManagerEngine`（异步、绝不抛出）；纯函数 `parseManagerHandoffSummary`、`renderManagerHandoffDocument` 供用例直接调用 |
| `src/utility/bot/turn.ts` | `openBotTurnSession` 在首次 `open` 之前交接；`BotTurnSessionPort` 加可选 `hasActiveTurn?(sessionId): boolean` |
| `src/utility/bot/summary.ts` | 导出 `SUMMARY_TIMEOUT_MS`、`summarizeFailureReason`；其余不动 |
| `src/utility/bot/context.ts` | 导出 `renderPreviousSummarySection`、`listReadableProjectBotMessages`；`renderRecentSections` 复用前者，文字不变 |
| `src/utility/bot/manager-runtime.ts` | 删除同步交接调用；会话路径改 `buildPrompt(isFirstTurn)` |
| `src/utility/__tests__/bot-manager-handoff.test.ts` | 按 §7 重写 |

依赖方向：`turn.ts → summary.ts → conversation.ts → turn.ts` 的环已经存在且可用，`manager-handoff.ts` 照 `summary.ts` 的写法从 `conversation.ts` 取 `runtimeDisplayName` 即可。

## 7. 用例（必交）

新文件或重写都放在 `src/utility/__tests__/`，沿用 `bot-turn.test.ts` 的假会话端口写法；假端口记一份合并事件序（`send:<id>:summarize`、`open:<runtime>`），顺序断言靠它。

**A. 检测与幂等**

- A1 首回合（本上下文没有 bot 会话）不交接：无摘要行、无审计、`send` 未被调用。
- A2 同运行时不交接；同运行时的 closed 记录续接也不交接。
- A3 旧会话没有 `nativeSessionId` 不交接。
- A4 幂等：交接后让新会话 `open` 抛错，CEO 再发一条 → 不再调用旧引擎、不重复摘要行与审计。A → B → A 各交接一次，共两条。
- A5 不同上下文：私密线程的旧会话不触发 team 回合的交接。

**B. 生成**

- B1 旧引擎可用：事件序是先 `send` 旧会话（`phase: 'summarize'`、`timeoutMs: 30_000`、带 `outputSchema`、文本含「交接摘要」与最近的对话），后 `open` 新运行时。摘要行 `kind`、`generatedBy`、`audience` 正确；文本含标题行、八个标题、宿主补充段；审计一条，`metadataJson` 含 `fromSessionId`、`toRuntimeId`、`"source":"old_engine"`、`botMessageId`。
- B2 旧引擎超时、返回非 JSON、八段全空，三种各自落到宿主兜底：仍是一条摘要行，来源行写明原因，`generatedBy` 是 `tk-money 宿主`，审计 `source` 是 `host` 且有 `failureReason`；新引擎回合照常完成。
- B3 `botSummarize = false`：不发 `summarize`，宿主兜底，原因写明设置已关闭。
- B4 旧会话 `failed` 或在回合中（`hasActiveTurn` 返回 true）：不发 `summarize`，宿主兜底。
- B5 解析：缺键、多出键、值为 `null` 都能渲染，缺的段写「本段没有记录」；条目、单值、条数超限按 §5 截断。
- B6 兜底摘要在没有任何未决事项时不输出对应行。

**C. 受众**

- C1 team 回合：摘要行 `audience = 'team'`，文本不含待审批的标题。
- C2 control 回合：`audience = 'control'`，含待审批标题。
- C3 库里有 private 受众的管家文本时，team 回合的兜底摘要不含它的内容。

**D. 消费**

- D1 对话理解首回合的提示词含【上一段对话的摘要】与交接摘要全文；摘要超过 300 字时断言全文完整出现。同一条原生会话的第二回合不再带。
- D2 Manager 会话路径：首回合 `send` 的文本含摘要段；同原生会话的第二回合不含。格式修复那次发的文本与现在一致。
- D3 交接摘要不进 `collectRecentWindow`（修复后的行为与其它摘要行一致）。
- D4 一次性调用路径（`cliRunnerOverride`）的提示词与基线逐字相同。

**E. 记忆常驻**

- E1 带交接摘要的首回合提示词里，项目记忆段仍在；摘要长于 2000 字时，摘录仍带满 20 条。

每条用例都要断言实际副作用（摘要行数、审计条数、`send` 次数与目标会话、`open` 顺序），不能只断言文本。**变异检查必做**，逐项写进证据文档：

| 编号 | 变异 | 应失败的用例 |
|---|---|---|
| M1 | 把交接调用挪到 `sessions.open` 之后 | B1 |
| M2 | 去掉 `contextKey` 过滤 | A5 |
| M3 | 去掉待审批的受众判断 | C1 |
| M4 | 去掉幂等判断 | A4 |
| M5 | 旧引擎失败时向外抛出 | B2 |
| M6 | Manager 路径每回合都带摘要 | D2 |
| M7 | `generatedBy` 留空 | D1 |

变异脚本必须 `finally` 还原，并给子进程显式 `PATH`；开变异前先确认未变异的树全绿。

## 8. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm test bot-manager-handoff bot-turn bot-context bot-conversation bot-manager-runtime bot-runtime bot-action-mode bot-turn-mode
pnpm test v15-d5e v15-05d-d5 v15-a1-audience-readers d5-e-bot-closed-reopen
pnpm test src/renderer/src
pnpm run build
git diff --check
```

全量 `pnpm test` 由集成方在定稿的树上跑。

## 9. 未验证范围与留给后续

- 真实 Agent 的交接质量与耗时（DSH / Codex / ZCode 各一次）、真机上分隔线的观感：本包不验证，只用假端口。
- 旧引擎那次调用沿用换会话摘要的既有口径：只受 `botSummarize` 控制，不过费用门禁、不记账。是否应当过门禁见 §10。
- 交接会让新引擎的首回合多等一次旧引擎调用（最长 30 秒）。界面上目前没有「正在让旧引擎整理交接」的提示。
- 旧会话被回收后续接失败时，会话服务照常把那条记录标成 `failed`（既有行为）。之后再切回旧运行时，`open` 不复用 `failed` 记录，会新开一条。
- 设置项文案仍是「换会话前让 Agent 整理这段对话」，实际同时控制换引擎；文案调整不在本包。
- 两级压缩（旧委派回执不逐字回灌）与回合结束时的记忆提取：未评估，不在本包。
- 成员侧的换 Runtime 交接（E7 的 `TeamContinuityRecord`）与本规格是两套机制，是否统一留给后续。

## 10. 解读与待确认

1. **「写入项目记忆层」改为摘要行。** 依据既有规格 §6.3，未另行确认。
2. **旧引擎调用不过费用门禁。** 与 `summarizeBeforeRotate` 一致。若要求过门禁，需要单独立项。
3. **幂等键放在审计里**而没有新增表或设置项，是为了不升 schema。审计被清理后会再交接一次。
4. **旧会话没有 `nativeSessionId` 时不交接**（连兜底也不做）：那台引擎没有跑过，没有东西可交。
