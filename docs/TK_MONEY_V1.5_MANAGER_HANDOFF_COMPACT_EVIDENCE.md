# 证据文档｜管家引擎切换交接压缩（ZCode 式摘要）V0.1

日期：2026-12-25
分支：`feat/v1.5-manager-handoff`（worktree `.worktrees/fix-manager-handoff`）
基线提交：`839c8ba`（规格首版；其父提交 `88bc387` 是宿主拼装版交接摘要）。实现提交 `005fe1a`；复核修正 `d3fef46`（兜底摘要只取管家的话，补用例 C4）；规格修订与本文更新在其后的文档提交。
规格依据：`docs/TK_MONEY_V1.5_MANAGER_HANDOFF_COMPACT_SPEC_V0.1.md`（未修改）；`docs/spec-管家记忆与项目目录.md` §5.4 / §6.2 / §6.3（未修改）

## 1. 改动文件（共 6 个，全部在既定范围内）

| 文件 | 改动 |
|---|---|
| `src/utility/bot/manager-handoff.ts` | 整体重写：`detectManagerEngineHandoff`（上下文键过滤 + 审计幂等 + nativeSessionId 判定）、交接请求文本与 JSON Schema、宽松 zod 解析 `parseManagerHandoffSummary`、渲染 `renderManagerHandoffDocument`（八段 + 宿主补充段）、异步入口 `handoffManagerEngine`（绝不抛出）、`manager.engine_handoff` 审计（metadata 含幂等键） |
| `src/utility/bot/turn.ts` | `openBotTurnSession` 在第一次 `sessions.open` 之前 `await handoffManagerEngine(...)`（外层再兜一层 try）；`BotTurnSessionPort` 加可选 `hasActiveTurn?(sessionId)` |
| `src/utility/bot/summary.ts` | 仅导出 `SUMMARY_TIMEOUT_MS`、`summarizeFailureReason`；`summarizeBeforeRotate` 行为未动 |
| `src/utility/bot/context.ts` | 新增并导出 `renderPreviousSummarySection`（`renderRecentSections` 改为复用它，逐字不变）；导出 `listReadableProjectBotMessages` |
| `src/utility/bot/manager-runtime.ts` | 删除 `recordManagerEngineHandoff` 同步调用及其 import；会话路径 `runBotTurn` 从现成 `prompt` 改为 `buildPrompt(isFirstTurn)`，首回合在 `callPrompt` 末尾追加 `renderPreviousSummarySection(findLatestSuccessfulSummary(...))`；修复调用沿用原 `prompt` |
| `src/utility/__tests__/bot-manager-handoff.test.ts` | 按 §7 重写：实现时 20 条（A1–A5、B1–B6、C1–C3、D1–D4、E1），复核补 C4，共 21 条 |

未触碰：`src/utility/workflow/`（WK01）、数据库 schema 与 `SCHEMA_VERSION`、`project_memory` / `MEMORY.md`、`team-memory-jobs.ts`、渲染层（`SummaryDividerRow` 依赖的 `kind = 'summary'` 行为沿用既有）。

## 2. 规格落点

- **§4.1 唯一入口**：`turn.ts` `openBotTurnSession`，`handoffManagerEngine` 在第一次 `sessions.open` 之前调用，`turnAudience` 缺省 team 与 `openInput.contextKey` 同源。`manager-runtime.ts` 的同步调用已删。一次性路径（`cliRunner`）不经过会话端口，天然不交接（D4 用例钉住）。
- **§4.2 检测**：`detectManagerEngineHandoff(store, projectId, toRuntimeId, contextKey)`。最近一条 `surface='bot'` / `purpose='interactive'` / `agentRole='coordinator'`、绑定成员为空且 `context_key` 相同的会话（`listAgentSessions` 自带 `last_active_at DESC` 序）；运行时相同返回 null；幂等用 `store.db` 直接按（`project_id` + `action='manager.engine_handoff'`）查 `audit_logs` 并解析 `metadata_json`，键为（旧会话 id，目标运行时）；无 `nativeSessionId` 返回 null（连兜底也不做）。
- **§4.3 交接物**：旧引擎条件 = `botSummarize` 开 + 旧会话 `active|closed` + `hasActiveTurn` 为假 + 请求成功且至少一段非空；`sessions.send(old.id, 请求文本, { timeoutMs: 30_000, outputSchema, phase: 'summarize' })`；超时与失败短语复用 `summary.ts`；请求文本按 §5 固定八行 + `buildConversationContext(recent:'excerpt')` + `renderRecentAsText`（本回合受众可读）。解析 `extractJsonValue` + 宽松 zod（八键 nullish，缺键当空，空串条目过滤），八段全空抛错转兜底；不重试、不修格式。兜底摘要 = 最近 3 条本回合受众可读、`role = 'bot'` 的管家文本各 120 字（`listReadableProjectBotMessages`）+ 宿主补充段（角色过滤是复核修正 `d3fef46`，见 §7 第 5 条）。
- **§4.4 落库**：`appendBotMessage(kind:'summary', generatedBy, audience:回合受众)`（摘要行不投影群聊）+ `store.recordActivity(action:'manager.engine_handoff', eventType:'manager_engine_handoff', decision:'allowed', metadata:{ trigger:'engine_switch', fromSessionId, fromRuntimeId, toRuntimeId, contextKey, source, modelUsed, failureReason?, botMessageId })`。`handoffManagerEngine` 全程 try/catch，绝不抛出。
- **§4.5 消费**：对话理解两条路径走既有 `findLatestSuccessfulSummary` → `renderRecentSections`（复用 `renderPreviousSummarySection`，文字逐字不变）；Manager 会话路径改 `buildPrompt(isFirstTurn)`，首回合在 `callPrompt` 末尾追加同一段文字（`'\n'` 连接），修复调用不变。
- **§4.6 记忆常驻**：不改装配，E1 用例钉住（项目记忆段在、摘录带满 20 条）。

## 3. 验证命令与结果（均在本 worktree 根目录、export 任务书 PATH 后实测）

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（exit 0，node + web 两段 tsc，约 11s） |
| `pnpm test bot-manager-handoff bot-turn bot-context bot-conversation bot-manager-runtime bot-runtime bot-action-mode bot-turn-mode` | 8 个文件、176 条用例全过，0 失败 0 跳过，约 50s |
| `pnpm test v15-d5e v15-05d-d5 v15-a1-audience-readers d5-e-bot-closed-reopen` | 40 个文件、403 条用例全过，0 失败 0 跳过，约 179s |
| `pnpm test src/renderer/src` | 71 个文件、637 条用例全过，0 失败 0 跳过，约 59s |
| `pnpm run build` | 成功（main / preload / renderer 三段，renderer 2103 modules，约 15s） |
| `git diff --check` | 无输出（无空白错误） |

单独复核：`pnpm test src/utility/__tests__/bot-manager-handoff.test.ts` → 20 条全过（约 7s），变异检查后重跑仍 20 条全过。
磁盘：动手前 `df -h /System/Volumes/Data` 可用 3.3Gi（高于 2Gi 下限）；全程未出现 ENOSPC。

### 3.1 复核（集成方，2026-12-25：在 `005fe1a` 上读代码并重跑，修正后在 `d3fef46` 上重跑）

| 命令 / 检查 | 结果 |
|---|---|
| 提交结构 | `005fe1a` 的父提交是 `839c8ba`；7 个文件都是普通文件（软链 `node_modules` 未入库）；工作树干净 |
| 逐条对规格读实现（§4.1–§4.6、§5） | 一处不符：兜底摘录没有过滤消息角色，取的是任意 `kind = 'text'` 行。真实流程里 CEO 的新消息在回合开始前已经落库，「最近结论与决定」的第一条会是 CEO 自己刚发的那句话。先写用例 C4 复现（在 `005fe1a` 上失败，输出里第一条就是 CEO 的消息），再修 |
| `pnpm run typecheck`（`d3fef46`） | 通过，exit 0 |
| `pnpm test bot-manager-handoff bot-turn bot-context bot-conversation bot-manager-runtime bot-runtime bot-action-mode bot-turn-mode`（`d3fef46`） | 8 个文件、177 条全过（实现时 176 + C4），约 48 秒 |
| 独立重跑变异 M3 / M4 / M6，新增 M8（去掉角色过滤） | 各自只有预期的那一条失败：C1 / A4 / D2 / C4；还原后 md5 一致，`git status` 只剩预期的两处改动 |
| 冻结全量 `pnpm test`（`8389d8d`，带磁盘守护：可用低于 600MiB 自动停跑） | 353 个文件、3260 条：0 失败 / 3252 通过 / 8 跳过，810 秒。无 ENOSPC，守护未触发，跑前跑后工作树干净。比 dev `d732fc4` 的 352 文件 / 3239 条正好多 1 个文件、21 条（`bot-manager-handoff.test.ts`），别处没有增减。其后只有文档提交，代码树不变 |

分支状态：`feat/v1.5-manager-handoff`；2026-12-25 已随 `dd05cf0` 合并进 dev 并推送到 origin（2026-12-26 补记）。真机验收（规格 §8.1）未做。

## 4. 用例清单（`bot-manager-handoff.test.ts`，21 条，全部断言实际副作用）

- **A1** 无会话不交接：0 摘要行、0 审计、0 条 summarize 发送；open 的 contextKey = `orchestrator:main_chat`。
- **A2** 同运行时（active 与 closed 续接）不交接：0 summarize、0 行、0 审计。
- **A3** 旧会话无 `nativeSessionId`：0 summarize、0 行、0 审计（连兜底也不做）。
- **A4** 幂等：交接后 `open` 抛错再发一条 → summarize 仍只有 1 次、1 行、1 审计；审计 metadata 的 `fromSessionId`/`toRuntimeId`/`trigger` 逐项断言。
- **A4b** A→B→A 各交接一次：2 行、2 审计，审计 `fromSessionId` 序为 [A, B]（listAuditLogs 从新到旧），summarize 目标序为 [A, B]。
- **A5** 私密线程旧会话不触发 team 回合交接；并用 `detectManagerEngineHandoff` 直测两个上下文键的取舍。
- **B1** 事件序 `send:<旧会话>:summarize → open:cli_zcode → send:<新会话>:interpret`；summarize 带 `phase/timeoutMs=30_000/outputSchema(8 个 required)`，请求文本含「交接摘要」「最近的对话」与摘录内容；摘要行 kind/generatedBy(`DSH · old-model`)/audience、标题行、八个标题、宿主补充段齐备；不投影 `team_messages`；审计 metadata 含 `fromSessionId/fromRuntimeId/toRuntimeId/contextKey/source:'old_engine'/modelUsed/botMessageId`；假端口 open 在库里写了新引擎会话行。
- **B2** 超时 / 非 JSON / 八段全空三种各自兜底：仍 1 行、`generatedBy = tk-money 宿主`、来源行写明原因、审计 `source:'host'` + `failureReason`；新引擎回合照常完成（open 与 interpret 发送在场）。
- **B3** `botSummarize = false`：0 summarize，兜底原因含「设置已关闭」。
- **B4** 旧会话 `failed` 或 `hasActiveTurn=true`：0 summarize，兜底，来源行 / failureReason 分别写「旧会话状态不可用（failed）」「旧会话正在回合中」。
- **B5** 纯函数解析：缺键、多出键、null 值均渲染；空段写「（本段没有记录）/- （无）」；单值 300 字、每段 6 条、每条 160 字的截断（含「…」）逐字符断言。
- **B6** 兜底摘要在无未决事项时输出宿主补充段标题但不输出数量为 0 的行。
- **C1** team 回合：行 audience='team'、含「待你处理 1 项」、不含待审批标题；审计 contextKey = main_chat。
- **C2** control 回合：audience='control'、含「待审批 1 项 + 标题」；contextKey = control。
- **C3** private 受众的管家文本不进 team 回合兜底摘要（`botSummarize=false` 路径）。
- **C4**（复核补入）兜底摘要只取管家的话：回合开始前已落库的 CEO 消息不进【最近结论与决定】，管家文本仍在。
- **D1** 对话理解（`interpretWithRuntime` + 假端口）：首回合提示词含【上一段对话的摘要】与交接摘要全文（>300 字整篇在场）；同一条原生会话第二回合不再带、也不再交接。
- **D2** Manager 会话路径（`createManagerTurnRunner` + 假端口）：首回合 interpret 发送含摘要段；第二回合不含；格式修复那次发送不含摘要（与既有行为一致）。
- **D3** `collectRecentWindow` 不含交接摘要行。
- **D4** 一次性路径：提示词与 `buildManagerPrompt` 现行装配逐字相同（`toBe`），无【管家引擎交接】、0 行、0 审计。
- **E1** 22 条历史 + ceo 记忆 + >2000 字交接摘要的首回合提示词：记忆段标题与内容在场、22 条摘录全部在场、摘要整篇在场。

假端口说明（§7 要求的写法）：`open` 与真实会话服务一致——同上下文同运行时的 active 行直接复用（含种子行），换运行时先把同上下文旧会话标 closed 再写新行（受 `ux_agent_sessions_active_owner` 唯一索引约束，也与 `AgentSessionService.open` 的既有行为一致），`close` 把 active 行标 closed；send 按 `phase` 脚本化；合并事件序 `send:<id>:summarize` / `open:<runtime>` 供顺序断言。

## 5. 变异检查表（M1–M7，全部实测）

前置：未变异的树 `bot-manager-handoff.test.ts` 20 条全绿。脚本 `/tmp/tk-money-mutations/run-mutations.sh`（仓库外）：每个变异 `cp` 备份 → python 精确替换（找不到目标文本即中止）→ 跑 `pnpm test src/utility/__tests__/bot-manager-handoff.test.ts` → `finally` 从备份还原并 md5 核对；子进程显式 `PATH`。7 项均无 RESTORE-MISMATCH，结束后 `git status` 与 `git diff --stat` 与变异前一致，重跑 20 条全过。

| 编号 | 变异内容 | 应失败用例 | 实际结果 |
|---|---|---|---|
| M1 | `turn.ts`：把 `handoffManagerEngine` 调用挪到 `sessions.open` 之后 | B1 | exit 1，B1 失败（事件序颠倒）；A4/A4b/B2–B4/C1–C3/D1/D2/E1 一并失败（交接晚写后首回合拿不到摘要，符合预期连锁） |
| M2 | `manager-handoff.ts`：检测去掉 `contextKey` 过滤 | A5 | exit 1，仅 A5 失败 |
| M3 | `manager-handoff.ts`：待审批受众判断改为恒真 | C1 | exit 1，仅 C1 失败 |
| M4 | `manager-handoff.ts`：幂等判断短路为 false | A4 | exit 1，仅 A4 失败 |
| M5 | `manager-handoff.ts`：旧引擎请求失败改为向外抛出 | B2 | exit 1，仅 B2 失败 |
| M6 | `manager-runtime.ts`：删去 `if (!isFirstTurn) return callPrompt`（每回合都带摘要） | D2 | exit 1，仅 D2 失败 |
| M7 | `manager-handoff.ts`：`generatedBy` 恒为 null | D1 | exit 1，D1 失败（`findLatestSuccessfulSummary` 只认 `generatedBy` 非空，首回合带不上摘要）；B1–B4/D2/E1 因同样断言 `generatedBy` 一并失败 |
| M8 | `manager-handoff.ts`：兜底摘录去掉 `message.role === 'bot'`（取任意文本行） | C4 | exit 1，仅 C4 失败（复核方实测；M3 / M4 / M6 复核方重跑，结果与上表一致） |

## 6. 未验证范围（本包不做）与留给后续

- **未实测（读代码 / 推断得出）**：真实 Agent（DSH / Codex / ZCode）的交接质量与耗时、真机上分隔线观感——规格 §9 明确本包不做，只用假端口。`AgentSessionService.hasActiveTurn` 与 `sendOnce` 对已关闭会话的续接是既有公开行为（读代码确认：`service.ts` 的 `hasActiveTurn` 与 `sendOnce`），未在本包真机走通。
- 界面上「正在让旧引擎整理交接」的提示、交接 30 秒等待的观感：留给后续（规格 §9）。
- 设置项文案（「换会话前让 Agent 整理这段对话」实际同时控制换引擎）：留给后续（规格 §9）。
- 旧引擎调用不过费用门禁（与 `summarizeBeforeRotate` 同口径）：如需过门禁另立项（规格 §10.2）。
- 全量 `pnpm test` 由集成方在定稿树上跑，本包未跑（按任务书约束）。

## 7. 解读与待确认

1. **请求文本里的摘录标题**：规格 §5 的请求模板末尾画了【上一段摘要】/【最近的对话】两个示意标题，而 §4.3 点名用 `buildConversationContext(recent:'excerpt')` + `renderRecentAsText`。按 §4.3 逐字采用 `renderRecentAsText` 的实际输出（标题为【上一段对话的摘要】/【最近对话】，含「仅供参考」前缀），把 §5 的两个标题理解为示意位。B1 按「文本含『交接摘要』与『最近的对话』」断言通过。
2. **宿主补充段标题恒在**：§4.3 说「两种来源都在文末追加当前项目状态」「数量为 0 的行不写」，故实现为标题恒在、数量为 0 的行省略（全为 0 时标题下没有内容行）。如产品希望全空时连标题也省，改 `renderHostSupplement` 一处即可。
3. **摘要行写库失败时的审计**：`botMessageId` 置 null 仍写审计（幂等键在审计里，避免下一回合再付一次旧引擎调用）；审计写失败才放弃（返回 null，不挡回合）。§4.4 未写明这一组合，取了保守侧。
4. **`modelUsed` 的归属**：旧引擎没报模型名时退回旧会话记录上的 `modelOverride`（再退 null），来源行与审计都用它；summarizeBeforeRotate 用的是当回合 binding，但交接场景 binding 是新引擎的，取旧会话行上的覆盖更准确。
5. **兜底摘录取数**：88bc387 用 `listBotMessages(projectId, 8)` 不过滤受众（规格点名的缺陷 #3）；实现改为 `listReadableProjectBotMessages` 按受众翻页凑 3 条，顺序沿用「最新在前」。**本条原写「3 条管家文本」，与 `005fe1a` 的代码不符**：当时没有过滤消息角色，CEO 的新消息会被当成第一条结论；复核发现后补了 `role = 'bot'`（`d3fef46`，用例 C4）。
6. **幂等键的粒度**：按规格 §4.2 是（旧会话 id，目标运行时），不是（from, to）全序；A→B→A 用例按此实现并各交接一次。
7. **Manager 首回合摘要的选取**：`findLatestSuccessfulSummary` 取最近一条成功摘要（可能是换会话摘要而非交接摘要），与对话理解路径同源同段文字（§4.5 的「同一段摘要文字」）。
8. **旧会话 `failed` 的原因短语**：规格表格只列了 `active|closed` 之外都兜底，短语「旧会话状态不可用（failed）」为本包拟定；`disposed` / `retired_legacy` 走同一短语。
9. **既有用例改动**：无。四个既有宿主拼装版用例随文件按 §7 重写（规格 §6 改动清单要求重写该测试文件），其余测试文件未动、断言未放宽。
10. **`hasActiveTurn` 的接线**：`BotTurnSessionPort` 加的是可选方法，`AgentSessionService` 结构上已满足，生产传参即生效；本包未在生产接线处加显式断言，依赖结构类型。
11. **兜底原因短语的全部取值**（来源行括号里那一句）：`摘要设置已关闭`、`旧会话正在回合中`、`旧会话状态不可用（<status>）`；请求或解析失败时是 `summarizeFailureReason` 给出的 `超时 30 秒`、`返回的内容不是约定的 JSON`、`返回的内容不符合约定格式`、`出错：<错误首行，最多 120 字>`（八段全空时是 `出错：manager handoff summary is empty`）。
