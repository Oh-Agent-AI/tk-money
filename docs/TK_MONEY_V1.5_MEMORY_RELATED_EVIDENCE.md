# 证据｜会话上下文 期二后半 包二：记忆超窗的宿主代查

规格依据：`docs/TK_MONEY_V1.5_SESSION_CONTEXT_INJECTION_SPEC_V0.1.md`（V0.4）§6.6 第 ② 点、§11 W 组、§11 变异表 M22 与 M34。本包不升 schema、不写迁移、不新增工具。

## 基线与提交

- 分支 `feat/v1.5-memory-related`，基线 `a83f555`（`origin/dev` `ab83a82` + 规格 V0.4）。
- 本包提交：`1095d35`（代码与用例），其后一笔是本文档。
- 实施顺序：先写用例（6 条全部红）→ 实现 `management-context.ts`（3 条转绿）→ 实现 `management-tools.ts` 与 `manager-runtime.ts`（全部转绿）→ 提交 → 变异检查。

## 改动文件

| 文件 | 改动 |
|---|---|
| `src/utility/bot/management-context.ts` | `BuildManagementContextOptions` 加可选 `relatedQuery`；新增 `RELATED_MEMORY_LIMITS`（3 条 / 200 字 / 800 字符）与 `ManagementRelatedMemories` 结构；`LearningLayer` 加 `relatedMemories`；新增 `selectRelatedMemories` 与 `takeWithinChars`；learning 装配与渲染各加一段（只增不改） |
| `src/utility/bot/management-tools.ts` | `ManagementToolContext` 加可选 `relatedQuery`；`get_project_state` 执行时把它与 `input.options` 合并后交给 `buildManagementContext` |
| `src/utility/bot/manager-runtime.ts` | 只改 `buildManagerPrompt` 里建工具上下文的那一行（原 344 行）：`const ctx` 加 `relatedQuery: input.text`，另在其上加一行中文注释说明为什么 |
| `src/utility/__tests__/v1.5-memory-related.test.ts` | 新用例文件，6 条 |
| `bot-management-context.test.ts` / `bot-management-tools.test.ts` | 未改动：既有的整段文本与结构断言全部原样通过（「结构里多了两个可选字段、文本逐字不变」正好是本包的目标形态，无需按任务书备注更新任何断言） |

并行包一的文件（`bot/turn.ts`、`manager-runtime.ts` 其余部分、`manager-handoff.ts`、`context.ts`、设置四个文件与那些测试文件）一行都没碰。

## 规格 §6.6 各条的落点

| 规格要求 | 落点 |
|---|---|
| 「已批准经验」超上限时，在被挡在外面的记忆里按触发文字代查，取前 3 条附在列表之后 | `management-context.ts`：`selectRelatedMemories(heldOutMemories, options?.relatedQuery)`，池子是 `approvedMemories.slice(memoriesIndex.items.length)`（只含被条数上限挡在外面的部分） |
| 查询词用查询端同一个切词 `contextQueryTerms` | `selectRelatedMemories` 里 `contextQueryTerms(query)`（`search/tokenize.ts`，只调用不改） |
| 记忆侧切法 | `tokenize(memory.content)` 后按空白切成集合，数命中查询词个数（任务书指定的口径） |
| 排序：命中多的在前，一样多时新的在前 | `selectRelatedMemories` 的排序（命中数降序，`compareIsoDesc(createdAt)`） |
| 每条不超过 200 字、合计不超过 800 字符 | `RELATED_MEMORY_LIMITS`（`count: 3, entryChars: 200, totalChars: 800`），按码点计，截断补省略号且省略号算在 200 字内 |
| 写明还有多少条没带 | 渲染时附在「已批准经验」列表之后；N 是附上代查之后仍未带出的条数。还有剩的写「另有 N 条更早的记忆没有带，与这条消息最相关的 K 条如下：」，被挡在外面的全部附上时写「更早的记忆共 K 条，都与这条消息相关，一并列在下面：」（后一句是复核时改的，见文末） |
| 没有触发文字或一条都不命中时只有原有的截断说明 | `selectRelatedMemories` 提前返回空数组；渲染只在 items 非空时加段；其余文本逐字不变（W2 用 `toBe` 逐字比对钉住） |
| 模型经 `reads` 再查 `get_project_state` 时不带代查 | 触发文字只进 `ManagementToolContext.relatedQuery`，不进工具入参 schema（`CONTEXT_OPTIONS_SCHEMA` 是 `.strict()`，模型给这个字段会被拒）；`executeManagerReadCall` 建上下文时只给 `{ store, projectId }`（未改），自然不带代查 |
| 触发文字的入口 | `buildManagerPrompt` 装配工具上下文的那一行带上 `input.text`（CEO 消息或事件说明） |

## §11 用例（W 组）

新文件 `src/utility/__tests__/v1.5-memory-related.test.ts`，全部用内存库，不调模型：

- **W1** 用例 1「超窗且命中时附最相关的代查记忆」：23 条已批准经验挡在外面 3 条，触发文字命中其中 2 条，断言代查结果按命中数排序（5 词命中的在前）、结构与文本各就各位、写明「另有 1 条更早的没有带」、截断说明逐字不变、已列出的不重复。
- **W1（上限）** 用例 2「代查受上限约束」：6 条命中的被挡记忆（含一条 250 码点的已批准复盘经验，走 `createRetrospective` + `setRetrospectiveReview` + 带 `sourceRetrospectiveId` 的记忆写入造出，因为 CEO 与管家写入强制单条 200 字），断言最多 3 条、每条 ≤ 200 码点（超长的截断且省略号算在内）、合计 ≤ 800、命中相同是新在前、`remainingCount` 是 3。
- **W2** 用例 3：没有触发文字、触发文字一条都不命中、没超窗（`memoryLimit: 30`）、项目没有记忆四种情形都不附；其中「不命中」与「没有触发文字」两次渲染 `toBe` 逐字相等，截断说明与列表头逐字断言。
- **W3** 用例 4：已列出的最新一条也含查询词，断言它不进代查（按 id 与按出现次数各断一次）；未批准复盘记忆进不了代查与文本；`executeManagerReadCall` 再查 `get_project_state`（`includeText: true`）时 `relatedMemories.items` 为空、文本没有代查段。
- **W3（工具面）** 用例 5：宿主上下文带 `relatedQuery` 时 `get_project_state` 附代查；模型在 `options` 里塞 `relatedQuery` 被 strict schema 以 `MANAGEMENT_TOOL_INVALID_INPUT` 拒掉；上下文没有 `relatedQuery` 时只有模型给的 `options`，不带代查。
- **W1（真实装配）** 用例 6：走真实 `buildManagerPrompt`（仓库真实 skills 目录），触发文字命中被挡在外面的一条时提示词里出现代查段与该条内容；换无关触发文字则两处都不出现。

## 改动的既有用例

无。`bot-management-context.test.ts`（4 条）、`bot-management-tools.test.ts`（11 条）一行没改、原样通过；没有放宽任何断言，也没有 `it.skip`。

## 数值常量

`management-context.ts` 里新增一个具名常量，全部来自规格 §6.6：

| 常量 | 值 | 含义 |
|---|---|---|
| `RELATED_MEMORY_LIMITS.count` | 3 | 代查最多附的条数 |
| `RELATED_MEMORY_LIMITS.entryChars` | 200 | 每条内容字数上限（按码点计，截断补的省略号算在内） |
| `RELATED_MEMORY_LIMITS.totalChars` | 800 | 代查内容合计字符上限（按码点计） |

「已批准经验」的 20 条沿用既有 `MANAGEMENT_CONTEXT_LIMITS.memories`，未动；「另有 N 条」的句式与既有截断说明同风格。

## 验证命令与结果（全部实测）

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"

pnpm test v1.5-memory-related
#   Test Files  1 passed (1)，Tests  6 passed (6)

pnpm test v1.5-memory-related bot-management bot-manager-read-tools management-skills v1.5-manager-memory-write v1.5-manager-team-roster v1.5-task-comment-reach
#   Test Files  10 passed (10)，Tests  144 passed (144)

pnpm test bot-manager-runtime bot-manager-handoff bot-context contract-v12-v14
#   额外补跑：本包动了 buildManagerPrompt 建上下文的一行，这几个文件钉提示词形态。
#   Test Files  4 passed (4)，Tests  68 passed (68)

pnpm run typecheck   # node 与 web 两份 tsc --noEmit 都通过
pnpm run build       # main / preload / renderer 构建成功
git diff --check     # 无空白问题
```

未跑全量（按任务书由集成方统一补跑）。

## 变异检查（提交之后、还原后 md5 比对通过）

| 编号 | 变异 | 结果 | 抓到它的用例 |
|---|---|---|---|
| M22 | 代查不受条数与字符上限约束：删掉条数上限的 break、把字符配额改成不设限 | 被杀（1 failed / 5 passed） | 「W1 代查受上限约束：最多 3 条、每条 200 字（省略号算在内）、合计 800 字符」 |
| M34 | 记忆代查不排除已经列出的记忆：代查池从 `slice` 之后改成全部已批准记忆 | 被杀（5 failed / 1 passed；除 W3 外，W1 两条、W2、buildManagerPrompt 用例也因排名与条数变化连带失败） | 「W3 已经列出的记忆不进代查；未批准复盘记忆也进不来；reads 再查 get_project_state 不带代查」 |

流程：开跑前核对目标文件 md5 等于 HEAD 版本 → 备份 → node 字符串替换（断言替换后内容变了）→ 跑 `pnpm test v1.5-memory-related` → 从备份拷回 → md5 与备份一致 → 清理备份（脚本退出时 trap 完成）。未变异的树先全绿再开变异。

## 未验证范围

- 真实模型与真机：代查段对管家回答质量的实际影响没有验证（本包全部用内存库，不调模型、不拉引擎）。
- DSH / 信封车道的端到端：`runEnvelopeTurn` 如何把 `buildManagerPrompt` 的段发进会话属包一改动范围，本包只保证装配入口带上触发文字。
- `relatedMemories` 里 `approved_retro` 条目的「复盘经验」标签渲染：结构里有这类条目（上限用例），渲染断言里出现的是 CEO 交代条目；标签逻辑与列表行共用同一段代码。
- 800 字符合计上限在真实数据下很难触顶（单条本就 ≤ 200 字、最多 3 条，合计至多 600），现由超长复盘经验的夹具钉住。

## 解读与待确认

1. **`selectMemoryForPrompt` 没选进来的那一层不代查。** 「被挡在外面」有两层：30 条 / 2000 字的提示词选取挡掉的，和「已批准经验」20 条上限挡掉的。本包只对后一层代查（`index.total > index.items.length` 时从 `slice` 之后的部分选），前者是既有行为，一行没动。
2. **`remainingCount` 的口径是「附上代查之后仍未带出的条数」。** 工人交付时句式不分情况，被挡在外面的记忆全部附上时会写出「另有 0 条更早的没有带」。复核时把行文按剩余数分成两句，并补了用例，见文末。
3. **「合计 800 字符」按码点计。** 规格对每条写「200 字（按码点计）」、对合计写「800 字符」，口径没写明；取与每条相同的码点口径（中文一字算一，对模型窗口是最保守的估计）。
4. **代查条目的结构与渲染都沿用「已批准经验」的行格式。** 条目是完整的 `ManagementMemorySummary`（含 id、来源复盘 id 与批准哈希，供模型引用）；日期沿用本节现有的 `createdAt` 原样写法，没有另起日期格式。
5. **`relatedQuery` 的合并是「上下文优先于模型 options」。** `get_project_state` 执行时 `{ ...input.options, relatedQuery: ctx.relatedQuery }`；由于入参 schema 是 `.strict()` 的，模型本就给不了这个字段，这条合并主要是把「字段只走宿主上下文」钉进类型与用例。
6. **触发文字原样作为查询，不做截断。** `buildManagerPrompt` 的 `input.text` 原样进上下文；切词后词集去重，超长消息的代价是多几个查询词，不做额外裁剪（规格没有给截断口径，选不改行为的做法）。

## 复核记录（集成方，2026-12-26）

在工人交付的头 `3c58307` 上做的，都是实际运行：

- 重跑类型检查、任务书的定向用例（10 个文件 144 条）与工人额外补跑的 4 个文件 68 条，全过；`git diff --check` 干净。
- 通读三个源文件的改动与新用例。实现与任务书的口径一致：代查只从被 20 条上限挡在外面的已批准记忆里选，排序按查询词命中数，触发文字只走宿主上下文、不进工具入参（入参 schema 是 strict 的，模型塞这个字段会被拒，有用例）。
- 独立做了 5 个变异（备份 → 改 → 跑 → 拷回 → 比对 md5；还原后 8 条全绿），全部被抓到。

复核中追加的修正（`7436b1b`）：

1. **行文按剩余数分成两句。** 被挡在外面的记忆全部附上时不再写「另有 0 条更早的没有带」，改写「更早的记忆共 K 条，都与这条消息相关，一并列在下面：」；条数写成确数，不再写「几条」。
2. **「命中多的在前」原先没被钉住。** 工人的夹具里命中多的那条恰好也更新，按新旧排出来顺序一样——把命中数排序整段删掉，工人原有的 6 条用例全绿（实测）。补了「命中多的排在前面，哪怕它更旧」。
3. 补了「全部附上时不写另有 0 条」；代查里已批准复盘经验的「复盘经验」标签原先没有断言，补上了。

| 编号 | 变异 | 抓到它的用例 |
|---|---|---|
| V2 | 不按命中数排序，只按新旧 | 「命中多的排在前面，哪怕它更旧」（补之前存活） |
| V1 | 命中数相同时旧的在前 | 「代查受上限约束」 |
| V6 | 截断不把省略号算进上限 | 「代查受上限约束」 |
| V8 | 全部附上时仍写「另有 N 条」 | 「不写另有 0 条」与「宿主工具上下文带 relatedQuery」 |
| V4 | 管家回合不把触发文字带进上下文 | 「走真实 buildManagerPrompt」 |

修正后的验证（`7436b1b` 上）：类型检查通过；本包 8 条与其余 13 个文件共 214 条全过；`git diff --check` 干净。全量回归由集成方在集成分支上跑。

复核时认可、没有改的：

- 解读 1（`selectMemoryForPrompt` 没选进来的那一层不代查）、3（800 字符按码点计）、4（行格式沿用）、5（上下文优先）、6（触发文字不截断）：认可。其中第 1 条与第 6 条仍待 CEO 确认。
- 英文与数字的比对区分大小写：查询词与记忆词都出自同一对切词函数，彼此一致；与检索工具（unicode61 不区分大小写）略有差别，中文场景下不影响，记为已知差异。
