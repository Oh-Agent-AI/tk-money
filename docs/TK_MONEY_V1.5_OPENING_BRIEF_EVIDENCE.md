# 会话上下文 期二后半 包一：开场简报与摘要退役 证据文档

包任务书：`.zcode/briefs/v1.5-opening-brief.md`。规格唯一依据：`docs/TK_MONEY_V1.5_SESSION_CONTEXT_INJECTION_SPEC_V0.1.md`（标题 V0.4）。本文只记本包实测过的事；「读代码得出 / 推断」在原处标明。

## 1. 基线与提交

- 基线提交 `a83f555`（`origin/dev` `ab83a82` + 规格 V0.4），分支 `feat/v1.5-opening-brief`。
- 本包提交（按顺序）：

| 提交 | 内容 |
|---|---|
| 1 | 新增 `src/utility/bot/opening-brief.ts` 与 `src/utility/__tests__/opening-brief.test.ts`（简报本体，L2/L3/L8 的简报级断言） |
| 2 | `turn.ts` 的台账判定接简报、删换会话摘要调用；`manager-handoff.ts` 瘦身为检测加审计；删除 `bot/summary.ts`；改写 `bot-manager-handoff.test.ts`、`bot-turn.test.ts` 摘要组 |
| 3 | `manager-runtime.ts` 两条车道接简报与宿主代查；改写 B3/C3、F1→L10，新增 L4 三入口与 L7 |
| 4 | `context.ts` 首回合带简报、退役摘要翻找与渲染；改写 `bot-context.test.ts`、`v15-a1-audience-readers.test.ts` |
| 5 | `botSummarize` 设置退役（contracts / db/settings / utility/index / 设置界面）；改写 `contract-v12-v14.test.ts`，新增 L11 设置半边 |
| 6 | 补强 L8 的相关记录受众闸断言；恢复 handoff D4 的逐字断言 |

- 工作树里的 `node_modules`、`resources` 是指向主检出的软链，未 add、未装依赖。

## 2. 改动文件

新增：

- `src/utility/bot/opening-brief.ts`
- `src/utility/__tests__/opening-brief.test.ts`

删除：

- `src/utility/bot/summary.ts`

修改：

- `src/utility/bot/turn.ts`（`BotTurnSegmentsInfo.openingBrief`；台账无记录时现取简报；删 `summarizeBeforeRotate` 调用）
- `src/utility/bot/manager-handoff.ts`（只剩 `detectManagerEngineHandoff`、幂等查询与 `manager.engine_handoff` 审计）
- `src/utility/bot/manager-runtime.ts`（两条车道接简报与代查；`buildManagerPrompt` 函数体未动）
- `src/utility/bot/context.ts`（`collectRecentExcerpt` 不再翻找摘要行；`renderPreviousSummarySection`、`findLatestSuccessfulSummary` 退役；首回合带简报）
- `src/shared/contracts.ts`（`AppSettings` 去掉 `botSummarize`）
- `src/utility/db/settings.ts`（读写只剩 `agentAutoName`）
- `src/utility/index.ts`（`SETTINGS_UPDATE` 不再读 `botSummarize`）
- `src/renderer/src/components/settings/AgentSessionSettingsSection.tsx`（只剩「让 Agent 给新会话起标题」一个开关，说明文字同步改）
- 测试：`bot-manager-handoff.test.ts`、`bot-turn.test.ts`、`bot-manager-runtime.test.ts`、`bot-context.test.ts`、`v15-a1-audience-readers.test.ts`、`contract-v12-v14.test.ts`

未动（按任务书）：`src/utility/search/**`、`src/utility/mcp/**`、`src/utility/memory/**`、`src/utility/bot/management-context.ts`、`src/utility/bot/management-tools.ts`、`src/utility/db/schema.ts`、规格文档、`bot-turn-ledger.test.ts`。变异检查对 `src/utility/search/context-query.ts` 做过临时变异，「备份 → 改 → 跑 → 还原 → md5 比对」后与 HEAD 逐字节一致（见 §8）。

## 3. 规格 §6.7 各条的落点

| §6.7 条目 | 落点 |
|---|---|
| `buildOpeningBrief(store, projectId, turnAudience)` 纯函数、只读库、不调模型 | `opening-brief.ts` 的 `buildOpeningBrief`（`options.now` 供测试固定预览过期判断）；对外入口 `openingBriefText` 包了 try/catch，取数或渲染出错返回 null（不带简报、回合照常） |
| 指针清单：每项一行、带记录 id、合计 4,000 字符 | 各节构造函数逐节写行，行内带目标/Sprint/计划 token/任务/审批/否决/消息 id；`renderOpeningBrief` 末尾按 `OPENING_BRIEF_MAX_CHARS` 截断 |
| 节表（目标 2 行 / 计划 5 行 / 任务 10 行 / 待决 5 行 / 否决 3 行 / 预算 1 行 / CEO 原话 5 条各 200 字 1,000 字符 / 末行 1 行） | 同名的 `BRIEF_*` 常量逐节收口（§6 常量清单）；空节整节省略（L2） |
| 用在哪：首回合、换会话、换引擎同一份；后续回合不带；清账后重发；原生 id 为空每次都带 | `turn.ts` `runEnvelopeTurn`：`readSessionLedgerEntry` 为 null 才给 `info.openingBrief`；`saveSessionLedgerDelivery` / `clearSessionLedgerEntry` 不动，清账后条目消失自然重带（L5 用例钉住） |
| 按台账判定，不看 `isFirstTurn`；经 segments 的 info 交给调用方 | `BotTurnSegmentsInfo.openingBrief: { text, hasToolChannel } | null`；`isFirstTurn` 只保留原有的「传不传首回合段」职责 |
| 取代什么：`handoffManagerEngine` 模型调用与 `summarizeBeforeRotate` 退役；审计边界保留（标明由宿主生成）；库里已有摘要行保留可检索 | `manager-handoff.ts` 瘦身（审计 `source: 'host'`、`modelUsed: null`、`botMessageId: null`，reason 写明宿主生成）；`bot/summary.ts` 删除；摘要行不再生成、检索层与窗口过滤照旧跳过它们 |
| 对话理解与计划预览：`collectRecentExcerpt` 不再翻找摘要行、`renderPreviousSummarySection` 退役、首回合带同一份简报、沿用原有首回合判定 | `context.ts`：`recent: 'excerpt'` 时 `openingBrief` 现取；`renderRecentSections` 在原摘要位置渲染简报；window/none 模式为 null |
| 兜底模式：简报后附宿主代查【相关记录】，末行指向只读查询 | `manager-runtime.ts`：`fullAssemblySegments` 的尾段在简报后附 `renderRelatedContextSection(collectRelatedContext(...))`（查询为 `input.text`、受众为本回合受众、空命中不附）；一次性车道在整包末尾附同一段（L10）；简报末行两种写法按 `hasToolChannel` 切换 |

## 4. §11 L1–L11 用例对照

| 用例 | 文件与用例名 | 断言要点 |
|---|---|---|
| L1 | `bot-manager-handoff.test.ts` B1、A1；`bot-turn.test.ts` L11 | 换引擎的事件序只有 open + 本回合 interpret；整个回归里没有任何 `phase: 'summarize'` 的发送（换会话、换引擎都一样） |
| L2 | `opening-brief.test.ts` L2 | 七节在夹具有对应数据时都出现且带记录 id；空项目除预算外全部省略 |
| L3 | `opening-brief.test.ts` L3 | 各节行数、CEO 原话条数与字符、渲染总量、渲染层截断都在上限内 |
| L4 | `bot-turn.test.ts` L4；`bot-manager-runtime.test.ts` L4 两条；`bot-manager-handoff.test.ts` D1 | 首回合带简报；同一原生会话第 2 回合不带；应用重启后续接（isFirstTurn 真、台账有记录）不带；回合内换会话与换引擎入口（走真实 `createManagerTurnRunner`）都带 |
| L5 | `bot-turn.test.ts` L5 | 占用回落触发清账后的下一回合重新带简报 |
| L6 | `bot-manager-handoff.test.ts` B1、A4、A4b；`bot-manager-runtime.test.ts` L4 入口三 | 换引擎写一条 `manager.engine_handoff` 审计，`source: 'host'`、`modelUsed: null`、`botMessageId: null`、reason 写明宿主生成；同一对（旧会话 id，目标运行时）只写一条 |
| L7 | `bot-manager-runtime.test.ts` L7 | 兜底模式简报后附【相关记录】；8 条命中、每条摘录 200 字的夹具只带 3 条（800 字符收口）；查询是本次触发文字；没有命中不附；有工具通道不附且末行改指检索工具 |
| L8 | `opening-brief.test.ts` L8 | team 回合的简报不含待审批明细、不含 private/control 消息；private 回合都带；相关记录同口径（team 查不到 private 消息，private 查得到） |
| L9 | `bot-context.test.ts` L9、跨页摘录用例；`v15-a1-audience-readers.test.ts` 默认窗口用例 | 对话理解首回合带开场简报；成功与失败的旧摘要行既不进摘录也不注入；window/none 模式不带简报 |
| L10 | `bot-manager-runtime.test.ts` L10（原 F1） | 一次性车道无命中时每次调用提示词与基线逐字相同（含修复公式）；有命中时整包之后多一段【相关记录】，其余不变 |
| L11 | `bot-turn.test.ts` L11；`contract-v12-v14.test.ts` 设置两条 | 换会话不再向旧会话发摘要请求、新会话首回合带简报；`SETTINGS_UPDATE` 传 `botSummarize` 不再起作用、读回对象没有它；库里的旧设置行不动、不迁移；设置界面只剩一个开关（组件改了，没有组件测试文件） |

## 5. 改动的既有用例逐条清单

格式：原来断言什么 → 现在断言什么 → 为什么必须改。

`bot-manager-handoff.test.ts`（整文件改写为简报口径）：

1. A1–A5、A4b（检测与幂等 6 条）：原来「无审计、无 summarize 发送；摘要行条数 0/1/2」→ 现在「无审计（或恰一条）、无 summarize 发送、不落摘要行」，A4/A4b 的摘要行断言换成审计 metadata 断言（含 `source: 'host'`）→ 交接不再产生摘要行，检测与幂等的行为面不变，断言对象从摘要行换成只写审计。
2. B1：原来「先 summarize（30 秒、八段 outputSchema）后 open，摘要行与审计齐备，generatedBy 记旧引擎模型」→ 现在「无任何发往旧会话的请求，审计 `source: 'host'`、`botMessageId: null`、reason 写明宿主生成」→ 模型调用退役（§6.7）。
3. D1：原来「对话理解首回合整篇带交接摘要、第二回合不带」→ 现在「换引擎后的首回合带开场简报、第二回合不带、库里的旧摘要行不注入」→ 首回合的附加内容从模型摘要换成宿主简报（§6.7）。
4. D4：断言不变（一次性路径提示词与基线逐字相同、不交接）；期望提示词的注释补了「夹具无命中、代查不附段」→ 公式本身没有变。

`bot-turn.test.ts`：

5. 四处夹具行 `store.updateAppSettings({ botSummarize: false })` 删除（换会话机制三条、计划回合一条）：它们只是把摘要关掉以保持 send 序列干净 → 退役后没有 summarize 发送可关，断言全部未变。

`bot-manager-runtime.test.ts`：

6. B3、C3：删除夹具里的 `store.updateAppSettings({ botSummarize: false })` → 同上，断言未变。
7. F1 → L10：原来钉「cliRunnerOverride 下每次调用提示词与基线逐字相同（含修复）」→ 现在钉两半：无命中时逐字相同（原断言逐条保留）、有命中时整包之后多一段【相关记录】→ 一次性车道只增不改（§6.4），有命中是新行为，需要新断言。

`bot-context.test.ts`：

8. 「摘要查找跨页」→「跨页摘录无重复无遗漏；深处的旧摘要行不进摘录也不再注入」：摘录的全部断言保留，`ctx.previousSummary` 断言换成「旧摘要不注入 + 【开场简报】在场」→ `findLatestSuccessfulSummary` 退役（§6.7）。
9. 「summary 行不算在摘录里；最近一条成功的摘要单独带」→ L9 用例：摘录排除断言保留；摘要注入断言换成开场简报断言（含节位置在最近对话之前）→ 同上。
10. 「window 模式照旧固定 20 条，不带摘要；none 模式整节不带」→ 「window 模式照旧固定 20 条、不带简报」：`previousSummary` 断言换成 `openingBrief` 为 null；【上一段对话的摘要】换成【开场简报】→ 同上。

`v15-a1-audience-readers.test.ts`：

11. 「默认 team 窗口排除旧私聊归档、control 和 private」：窗口与受众断言全部保留；`excerpt.previousSummary` 与 `findLatestSuccessfulSummary` 两条断言换成 `openingBrief` 三条断言（简报在场、不含 team 不可读的 private/旧摘要内容）→ 函数退役，它保护的「team 读不到 private 行」由 L8 与本用例的简报断言接住。

`contract-v12-v14.test.ts`：

12. 「应用设置默认均为 true，支持部分改写与持久化」→ 去掉 `botSummarize` 形状断言，`agentAutoName` 的部分改写与持久化断言保留 → 设置项退役（§14 第 5 项）。
13. RPC 用例的 SETTINGS_UPDATE 段：结果形状去掉 `botSummarize`，并新增「params 传 `botSummarize` 不再起作用、读回对象里没有它」→ 同上。

## 6. 退役用例表

| 用例 | 它原来钉的是什么 | 仍然成立的部分由谁接住 |
|---|---|---|
| handoff B2（超时/非 JSON/八段全空→宿主兜底） | 旧引擎失败时宿主按库内记录拼摘要 | 无（兜底摘要整体退役）；「换引擎仍写审计」由 B1 接住 |
| handoff B3（botSummarize=false→兜底） | 换会话摘要的设置开关 | 无；「设置传了不再起作用」由 L11 设置半边接住 |
| handoff B4（旧会话 failed/回合中→兜底） | 旧会话不可用时的特例 | 无（不再向旧会话发请求，特例随之消失） |
| handoff B5（八段解析与截断） | `parseManagerHandoffSummary` / `renderManagerHandoffDocument` | 无（两个函数随功能退役） |
| handoff B6（兜底摘要空段不输出行） | 兜底文档的空节处理 | 无 |
| handoff C1（team 回合摘要行不含待审批标题） | 交接摘要的 D-1 受众规则 | L8（opening-brief.test.ts）在简报上接住同一规则 |
| handoff C2（control 回合摘要行含待审批标题） | 同上（control 侧） | L8 的 private 半边接住；control 侧复核时在 L8 里补了直接断言（见 §12） |
| handoff C3（private 管家文本不进 team 兜底摘要） | 兜底摘录的受众过滤 | L8（简报与相关记录的受众过滤） |
| handoff C4（CEO 刚发的消息不进「最近结论与决定」） | 兜底摘录只取管家的话 | 无（该节随兜底摘要退役；CEO 原话节本来就取 user 行） |
| handoff D2（Manager 会话路径首回合带摘要段、修复那次不追加） | 会话路径首回合的摘要消费 | 修复不追加由 manager-runtime 既有 C1 接住；首回合内容由 L4 接住 |
| handoff E1（带交接摘要的首回合记忆段仍在、摘录带满 20 条） | 首回合附加内容不挤掉记忆与摘录 | bot-context 摘录用例与 manager-runtime B1 接住（首回合附加物换成简报后同样不挤占） |
| bot-turn「成功：换会话前先发 summarize」 | 换会话前的摘要请求与存库 | L11 接住「不再发请求」；「新会话按第一回合装配」由 L11 的简报断言接住 |
| bot-turn「失败：不重试、不换方式」 | 摘要失败的如实记录行 | 无（失败不再产生任何请求或记录） |
| bot-turn「设置关闭：跳过摘要」 | 设置开关的跳过行为 | L11 设置半边接住「设置不再存在」 |

## 7. 数值常量清单

`src/utility/bot/opening-brief.ts`：

| 常量 | 值 | 来源 |
|---|---|---|
| `OPENING_BRIEF_MAX_CHARS` | 4,000 | §6.7 的表 |
| `BRIEF_OBJECTIVE_MAX_LINES` | 2 | §6.7 的表 |
| `BRIEF_PLAN_MAX_LINES` | 5 | §6.7 的表 |
| `BRIEF_TASK_MAX_LINES` | 10 | §6.7 的表 |
| `BRIEF_PENDING_MAX_LINES` | 5 | §6.7 的表 |
| `BRIEF_REJECTED_MAX_LINES` | 3 | §6.7 的表 |
| `BRIEF_CEO_QUOTE_MAX_ITEMS` | 5 | §6.7 的表 |
| `BRIEF_CEO_QUOTE_CHARS` | 200 | §6.7 的表 |
| `BRIEF_CEO_QUOTE_MAX_CHARS` | 1,000 | §6.7 的表 |
| `BRIEF_TASK_BRIEF_CLAUSE_CHARS` | 80 | 规格未定，实现取值（§9 待确认） |
| `BRIEF_TASK_COMMENT_CLAUSE_CHARS` | 60 | 同上 |
| `BRIEF_REJECTED_REASON_CHARS` | 120 | 同上 |

复用（检索层已有、本包未改，代查上限由 `collectRelatedContext` 收口）：`RELATED_CONTEXT_MAX_ITEMS` 5、`RELATED_CONTEXT_MAX_CHARS` 800、`CONTEXT_EXCERPT_CHARS` 200。任务节排序（running → review → failed → todo）与「待确认的计划预览只列在计划状态节」见 §9。

## 8. 变异检查

前置：全部改动已提交；变异前整棵树的定向回归全绿（§9 第 2 条）。脚本流程逐条：「核对目标文件 md5 等于 HEAD → 备份 → node 字符串替换（断言替换后内容变了）→ 跑定向用例（断言指定用例失败）→ 从备份拷回 → 比对 md5」；备份在脚本最后退出时清理；子进程用显式 PATH。结果：`ALL-MUTATIONS-CAUGHT`。

| 编号 | 变异 | 抓到它的用例 |
|---|---|---|
| M8 | 去掉疑似压缩的清账（`rememberSend` 不再 `clearSessionLedgerEntry`） | bot-turn L5；bot-turn-ledger D3 |
| M20 | 开场简报里调用模型（构建简报前向会话发一次 `phase: 'summarize'` 请求） | bot-manager-handoff B1；bot-turn L11 |
| M21 | 换引擎不再写审计边界（`recordActivity` 被 `if (false)` 短路） | bot-manager-handoff B1 |
| M22 | 代查不受条数与字符上限约束（`collectRelatedContext` 的钳制与默认上限一起去掉） | bot-manager-runtime L7 |
| M29 | 不看台账，按 `isFirstTurn` 决定简报 | bot-turn L4（重启续接半边） |
| M30 | 换会话前仍向旧会话发摘要请求（close 之前插 summarize 发送） | bot-turn L11 |
| M31 | 代查不过受众闸（`audienceFilter` 恒返回全部受众） | opening-brief L8；context-query K1 |
| M32 | team 回合的简报列出待审批明细（受众条件去掉） | opening-brief L8 |
| M33 | 对话上下文仍注入库里的旧摘要行（首回合把最新一条 summary 行拼回简报） | bot-context L9；v15-a1 默认窗口用例 |

## 9. 验证命令与结果（实测）

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck        # 通过（node 与 web 两份配置均无错误）
pnpm test opening-brief bot-manager-handoff bot-turn bot-turn-ledger bot-manager-runtime bot-context bot-conversation bot-runtime v15-a1-audience-readers contract-v12-v14 agent-session-service
                          # 12 个文件 231 条用例全部通过（关键词额外匹配到 bot-turn-mode.test.ts）
pnpm run build            # 通过（主进程、preload、renderer 均构建成功）
git diff --check          # 干净
node <变异脚本>            # ALL-MUTATIONS-CAUGHT（9/9）
```

没有跑全量 `pnpm test`（按任务书留给集成方）。没有跳过用例、没有放宽断言；每一步提交前都跑过当时的定向回归。

## 10. 未验证范围

- 真实模型与真机：简报能否顶替八段交接摘要（§13 的「意图带对话语气」只能靠目标与 CEO 原话近似）、换引擎时「从 CEO 发消息到首次模型调用之间最多 30 秒的等待」是否消失、§12.3 第 3 步的开场简报实测、DSH 真机占用回落清账的真实触发——全部未测，留给集成方。
- MCP 工具通道下的简报（`hasToolChannel: true` 的末行写法）只有假端口用例（端口上的 `hostToolsAttached` 恒真），没有真机验证。
- 渲染层只改了设置组件的开关与文案，没有组件测试文件可跑；桌面交互未实测。

## 11. 解读与待确认

1. **待确认的计划预览只列在「计划状态」节**：§6.7 的节表与「等 CEO 决定」的数据来源都提到它，为避免同一份索引重复，只在计划状态节列出（每项带 token 与生成日期）。要改回两处都列，改 `pendingSection` 即可。
2. **「进行中的任务」的口径**：`running / review / failed / todo` 进入任务节（running 优先），`needs_you` 归「等 CEO 决定」节，`done / cancelled` 不列。§6.7 没写死状态集合。
3. **任务行简报句 / 评论句 / 否决理由的截断（80 / 60 / 120 字）**：规格未定，取「一行放得下标题、执行人、阻塞、简报、评论」的值；调整只动常量。
4. **节标题与末行文案自定**：全文以【开场简报】开头；有工具通道的末行用 §6.7 的表原文；兜底末行指向只读查询 `reads`（`tool = search_resources`）——兜底车道只有 reads 通道，没有 MCP 工具可指。（复核时改了兜底末行的文案，见 §12。）
5. **简报取数失败时不带简报**：`openingBriefText` 捕获一切异常返回 null，回合照常（少带一份索引，方向安全）。规格未写失败语义。
6. **会话车道尾段的连接符**：调用序号、简报、相关记录之间用 `\n\n`（期一的摘要是 `\n` 连接）。逐字基线断言只覆盖一次性车道（F1/L10）；会话车道首回合的内容由 §6.7 重新定义，无逐字基线可对。
7. **D-1 受众规则的落实**：待审批明细只在 `control / private` 回合列出（沿用交接兜底 `renderHostSupplement` 的口径）；private 回合按 `readableAudiences` 同时可读 control 与 team 内容。CEO 原话与相关记录走 `readableAudiences` 过滤，team 回合天然看不到 private/control 行。
8. **一次性车道的代查位置**：整包最末（调用序号之后）；格式修复那次沿用扩展后的 prompt（原 F1 的 `buildRepairPrompt` 公式不变）。
9. **`buildOpeningBrief` 的 `options.now`**：只用于计划预览的过期判断（测试固定时钟）；生产路径现取当前时间。
10. **M22 的变异对象在「不要改」清单里**（`src/utility/search/context-query.ts`）：变异是脚本内的临时行为，跑完即从备份还原并断言 md5 与 HEAD 一致；交付树里该文件与基线逐字节相同。
11. **`ManagerEngineHandoffResult` 收窄**：`document` 字段删除（不再渲染文档），`source` 收窄为恒 `'host'`、`botMessageId` 恒 `null`。唯一调用方 `openBotTurnSession` 一直忽略返回值（读代码得出）。

## 12. 复核记录（集成方，2026-12-26）

在工人交付的头 `22ef5bf` 上做的。下面的命令都实际运行过。

### 12.1 重跑与通读

- 类型检查、构建、`git diff --check`：在 `22ef5bf` 上通过。
- 定向回归 `pnpm test opening-brief bot-manager-handoff bot-turn bot-turn-ledger bot-manager-runtime bot-context bot-conversation bot-runtime v15-a1-audience-readers contract-v12-v14 agent-session-service bot-action-mode bot-turn-mode d5-e-bot-closed-reopen`：在 `22ef5bf` 上 14 个文件 256 条全过。
- 通读 `turn.ts`、`manager-handoff.ts`、`manager-runtime.ts`、`context.ts` 的改动与 `opening-brief.ts` 全文。
- §5 的 13 条改动的既有用例逐条对了 diff：`bot-context`、`v15-a1`、`contract-v12-v14` 里摘录、窗口、受众与持久化的断言都原样保留，只把摘要断言换成了简报断言；`bot-manager-runtime` 与 `bot-turn` 删掉的是「把摘要关掉」的夹具行，断言没动。没有放宽，没有 `it.skip`。
- §6 退役表里「仍然成立的部分由谁接住」逐条核过。有一处对不上：handoff C2（control 回合带待审批标题）写的是「L8 的 private 半边接住」，而 L8 当时只测了 team 与 private，control 回合没人测——复核时补了（见 12.2）。

### 12.2 复核中改掉的（`c3fab0e`）

1. **简报超 4,000 字符时是硬截，末行会被截掉。** 节表把末行列为必带的一行，硬截之后模型既看不到「去哪查细节」，被截的还可能是半行。改成：从最后一行起整行少带，末行之前加一句「简报到了长度上限，后面的条目没有带全」，末行永远保留。节表自下而上去，先少带的是 CEO 原话与预算。
2. **CEO 原话改成最新的排在最前。** 原来是按时间正序（旧的在前），配合从后面少带会先丢掉最新的几条；反过来排，少带的是更旧的。
3. **标题没有长度上限。** 经营目标、Sprint、任务、审批、成员工作回合的标题在库里没有上限，一个长标题就能把后面的节挤出 4,000 字符。加 `BRIEF_TITLE_CHARS = 80`（经营目标、Sprint 名称与目标、任务、审批、成员工作回合的标题）与执行人 40 字的截断。
4. **兜底末行文案误导。** 原文是「细节用只读查询 reads 查（tool = search_resources），更早的聊天也在项目对话记录里」。`search_resources` 查的是任务、产物、记忆，不查审计、审批与聊天；这条车道上也取不到更早的聊天。改成点名信封车道里真能提交的四个（`get_project_state`、`get_task_briefs`、`get_task_discussion`、`search_resources`），并照实写「更早的聊天这条车道查不了，缺了就照实说」。规格 §6.7 的兜底末行同步改成这句。
5. **会话车道每次模型调用都白查一次代查。** 一次性车道用的那份 `prompt` 每次调用都会先跑一遍 `collectRelatedContext`，而会话车道根本不发这份文本。改成只在一次性车道里查。
6. **`HandoffManagerEngineInput.sessions` 没人用了。** 删掉这个入参与 `turn.ts` 调用点上的实参。
7. **规格与实现不一致。** 规格 §6.4 与 §6.7 写的是一次性车道把【相关记录】插在「历史段与调用序号之前」，工人实现放在整包最末（调用序号之后），与会话车道兜底模式的位置一致。保留实现，把规格那两句改成「整包、历史段与调用序号之后」；规格 §6.7 另加一条「超限怎么少带」，与 12.2 第 1、2 点一致。
8. 一条用例的标题写着「三个入口」，正文只测了首回合（另两个入口在下一条用例里）——标题改成与正文一致。

### 12.3 补的用例（`c3fab0e`、`dabb20e`）

| 用例 | 钉的是什么 | 补之前的状态 |
|---|---|---|
| L2「CEO 原话最新的排在最前；标题与执行人截到一行放得下」 | 原话的顺序；四个节的标题都截到 80 字，没有哪一行带着没截断的标题 | 新行为，原先没有 |
| L3「全量超过上限时从最后一行起整行少带」 | 末行永远在、说明在末行之前、只少带整行、没有带光的节标题、只少带到 CEO 原话（前面的节都在）、留下的是最新的几条、没超限不加说明 | 新行为，原先没有 |
| L2 首条用例的末行断言 | 兜底末行里的工具名都在 `MANAGER_READ_TOOL_IDS` 里，并写明更早的聊天查不了 | 原先只断言含「细节用只读查询 reads 查」 |
| L8 加 control 回合 | control 回合带待审批明细与 control 原话、不带 private 原话；相关记录里 control 消息 team 查不到、control 查得到 | control 侧没人测（见 12.1） |
| L7「代查只在用得上的地方查」 | 有工具通道的会话车道一次都不查；兜底模式只在带简报的那次发送查一次（查询是触发文字、受众是本回合受众）；一次性车道每次调用查一次 | 12.2 第 5 点的行为原先没钉 |
| bot-turn L8「回合层：简报按本回合受众取」 | private 回合的简报带私密原话，team 回合看不到 | **这条接线原先没有任何用例**：回合层把 `input.turnAudience` 传给简报这一步写错（比如恒按 private 取）时，全量回归是绿的——实测见 12.4 的 V8b |
| L7 里的私密记录断言 | 命中触发文字的 private 消息不进兜底发送，也不进一次性车道的提示词 | 同上，兜底与一次性两处代查的受众接线原先没有用例（V10、V11） |

### 12.4 独立变异

锚点都选在 §8 没变异过的位置。流程同 §8：未变异的树先全绿（5 个文件 87 条），每个变异「核对目标文件 md5 等于 HEAD → 备份 → 字符串替换（断言锚点恰好出现 1 次且内容变了）→ 跑定向用例 → 从备份拷回 → md5 与 HEAD 比对」。结果：`ALL-MUTATIONS-CAUGHT`（16/16），还原后工作树干净。

| 编号 | 变异 | 抓到它的用例 |
|---|---|---|
| V1 | 超限退回硬截 | L3 全量超过上限时… |
| V2 | 兜底末行退回旧文案 | L2 首条用例 |
| V3 | 会话车道每次模型调用也查一次代查 | L7 代查只在用得上的地方查 |
| V4 | CEO 原话旧的排在最前 | L2 原话顺序；L3 全量超过上限时… |
| V5 | control 回合不列待审批明细 | L8 |
| V6 / V6b | 任务行 / 待决节的标题不截断 | L2 标题截断 |
| V7 | 对话上下文在 window 模式也带简报 | bot-context「window 模式…不带简报」 |
| V8a | 回合层取简报不看本回合受众（恒按 team） | bot-turn L8 回合层 |
| V8b | 回合层取简报恒按 private（群聊回合会带出私密原话） | bot-turn L8 回合层 |
| V9 | 有工具通道时也附代查 | L7 兜底模式；L7 代查只在用得上的地方查 |
| V10 | 兜底代查的受众恒按 private | L7 代查只在用得上的地方查 |
| V11 | 一次性车道代查的受众恒按 private | L7 代查只在用得上的地方查 |
| V12 | 少带时不加说明 | L3 全量超过上限时… |
| V13 | 对话上下文取了简报但不渲染 | bot-context L9 两条 |
| V14 | 不看台账，每次都带简报 | bot-turn L4；L5 |

### 12.5 修正后的验证

```
pnpm run typecheck   # 通过（node 与 web）
pnpm run build       # 通过（c3fab0e 上跑的；dabb20e 只动了用例文件）
git diff --check     # 干净
pnpm test opening-brief bot-manager-handoff bot-turn bot-turn-ledger bot-manager-runtime bot-context bot-conversation bot-runtime v15-a1-audience-readers contract-v12-v14 agent-session-service bot-action-mode bot-turn-mode d5-e-bot-closed-reopen
                     # dabb20e 上 14 个文件 260 条通过（工人交付时 256 条，加上 12.3 的新用例 4 条）
```

本地标识扫描：`git diff a83f555..HEAD` 的新增行里没有本机路径、`/tmp` 路径、真实项目/任务/消息 id 与密钥样式（实际跑过 grep）。全量回归由集成方在集成分支上跑（结果写在会话上下文的集成证据里）。

### 12.6 复核时新增的解读与待确认

1. **超限怎么少带**是我定的：整行少带、节表自下而上去、CEO 原话最新的在前。理由写在规格 §6.7「超限怎么少带」里。要换成「按节的比例一起缩」或别的顺序，只动 `renderOpeningBrief`。
2. **标题 80 字、执行人 40 字**与工人的 80 / 60 / 120 一样是规格没定的数值，待确认。
3. ~~**动作回合不带开场简报。**~~ **这句写错了，已更正（见 12.7）。** 复核时我只看了 `runActionTurn` 用的是 `action.buildPrompt(isFirstTurn)`，没有往下看装配函数渲染了什么，就写了「动作回合不带开场简报」。实际上动作回合的首回合提示词带【对话摘录（只读）】，简报就在这一段里，一直带着；真正的缺口是末行——这条路径取简报时把「有没有工具通道」写死成 false，末行指了这条车道上并不存在的只读查询 `reads`。CEO 回「可以带」之后写了用例：修正前简报在场、末行是兜底写法（红），修正后末行指检索工具（见 12.7）。
4. 工人 §11 的解读 1–11 都看过：第 3 条（80 / 60 / 120）、第 4 条（末行文案，已改）仍待确认；第 6 条（尾段用 `\n\n` 连接）与第 8 条（一次性车道的位置，规格已对齐）认可；其余认可。

### 12.7 跟进：动作回合的简报末行（`90d288c`）

CEO 对 12.6 第 3 条回「可以带」之后做的。先写用例再改代码，命令都实际运行过。

- **修正前（红，实测）**：`bot-action-mode.test.ts` 的新用例里，简报在场的三条断言（在【对话摘录（只读）】里、排在【CEO 这条消息】之前）都通过，只有末行那条失败——动作回合首回合的提示词里简报一直在，末行是兜底写法「细节用只读查询 reads 查…」。对照用例（工具没挂上、走信封模式）末行指 `reads`，通过。也就是说 12.6 第 3 条原先写的「不带」是错的，错在只看了 `runActionTurn` 的入口、没看 `action.buildPrompt` 里 `renderRecentAsText` 渲染了什么。
- **改法**：`BuildConversationContextOptions` 加 `openingBriefToolChannel`，`buildConversationContext` 取简报时按它选末行；`conversation.ts` 里动作模式的装配传 `true`（动作回合只在挂上了宿主工具时才走），信封模式不传、沿用缺省。
- **末行点名的工具在这条车道上确实有**（读代码得出）：`ade_context_search`、`ade_context_read` 在 `ADE_BOT_TOOL_NAMES` 里；`ade_team_read_messages` 是团队工具，宿主 MCP 的 `tools/list` 按 `adeMcpToolVisibility` 给出，管家 bot 会话经 `resolveMcpTeamPrincipal` 解析成默认团队的管理员身份。用例里钉了前两个在工具清单里、第三个在团队工具名单里。
- **规格**：§6.7 加「动作回合」一条，§11 加 L12 与 M35，§12.1 的定向清单补 `bot-action-mode`。
- **验证**：类型检查通过；`bot-action-mode`、`bot-context`、`v15-a1-audience-readers`、`bot-turn`、`bot-conversation`、`bot-manager-runtime`、`opening-brief` 七个文件 139 条通过；`git diff --check` 干净。
- **变异**（流程同 12.4，未变异的树先全绿 36 条）：全部被抓到，还原后工作树干净。

| 编号 | 变异 | 抓到它的用例 |
|---|---|---|
| M35 | 动作模式的装配不传工具通道（末行退回指 `reads`） | L12 首回合 |
| M36 | 对话上下文无视选项，末行恒按没有工具通道写 | L12 首回合；bot-context L9 |
| M37 | 对话上下文无视选项，末行恒按有工具通道写（信封车道被指去用没有的工具） | L12 对照；bot-context L9 |

没做的：真机上动作回合首回合的简报效果（本节全部是假端口与内存库）；动作回合与信封回合一样按 `isFirstTurn` 判、不走台账（规格 §7.5 留给期三）。
