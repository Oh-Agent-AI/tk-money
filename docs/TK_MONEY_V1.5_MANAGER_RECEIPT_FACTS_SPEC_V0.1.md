# 回执事实栏 规格 V0.1（宿主列出本回合动作的真实结果）

状态：规格定稿，待开发。开发基线：`dev b113a98`。本文行号以 `b113a98` 为参照，动手前以实际代码为准。

## 0. 一页看懂

**依据**（方案文档 §3 管-14 与 §5 的 C4）：宣称靠事后关键词核对——`creation-claim.ts` 只覆盖成员、计划、记忆三类，命中后追加说明、不改原文。每加一种动作都要再写一个核对器。

**现状（读代码）**：管家一轮结束时，展示给 CEO 的消息是纯文本：模型写的叙述，后面跟几个宿主补充的小节（【需要你确认】【需要说明】等）。**动作回执从不进这条消息**——回执是宿主执行器写的、每一份都如实记着「生效 / 被拒 / 等确认 / 版本冲突」，CEO 却看不到，只能读模型的转述。

**本包做一件事**：宿主把本回合每个动作的真实结果确定性地列在叙述后面。模型只写叙述（它做了什么、为什么、接下来等什么），「哪些真的生效了」由宿主说。关键词核对原样保留，作为纵深。

**不做的**：不改回执的生成与执行器；不改宣称核对的检测与文案；不做结构化的回执卡片（消息仍是文本）；不升 `SCHEMA_VERSION`。

## 1. 目标与非目标

目标：

- CEO 在每一轮管家消息里直接看到哪些动作生效、哪些没生效及原因，不用依赖模型的转述。
- 清单是确定性的：同样的回合结果，渲染出同样的文本。
- 模型自己贴的回执仍被剥掉（既有行为不变），模型知道宿主会附清单。

非目标：

- 不翻译回执里的技术措辞（另一个包做）。
- 不改账本与审计。
- 不把只读查询的回执展示给 CEO。

## 2. 设计

### 2.1 事实栏

在 `renderTurnMessage(result)`（`src/utility/bot/manager-runtime.ts:439-459`）里，叙述正文之后、【需要你确认】之前，加一段：

```
【本回合宿主记录】
- team_member_invite → proj_xxx：已生效（成员「小王」（#ab12，ID tmm_xxx）：disposition=created，Runtime=cli_dsh，…）
- task_update → task_xxx：未执行（执行契约要求 Runtime cli_agy，角色 copywriter 当前绑定 cli_dsh。…）
- team_member_deactivate → tmm_yyy：已生效，等在跑的回合结束后生效
- goal_propose → proj_xxx：等你确认（…）
```

- **数据来源**：本回合的全部动作回执——`result.receipts` 与各步骤的回执（`steps[].receipts`）合并，按 `actionId` 去重，保持首次出现的顺序。动手前先确认 `result.receipts` 是否已经聚合了各步骤的回执，避免重复列；结论写进证据文档。
- **只列动作回执**：只读查询的回执（`readReceipts`）不进这一段。
- **每行的标签**：按 `actionId` 在本回合的提案里找到 `kind` 与 `targetRef`，写成 `{kind} → {targetRef}`；找不到提案时只写 `动作 {actionId}`，不抛错。
- **状态词**：

  | 回执情况 | 状态词 |
  |---|---|
  | `status` 是 `applied` | 已生效 |
  | `applied`，且是等 CEO 拍板的提案：审批请求；没有自动确认的计划（`data.autoConfirmed` 为假）；只登记了待确认的记忆提案（`data.kind` 不是 `memory_write`）。按提案种类与结构化字段判断，不解析原因文本 | 等你确认 |
  | `applied` 且 `data.outcome === 'waiting'` | 已生效，等在跑的回合结束后生效 |
  | `approval_required` | 等你确认 |
  | `rejected` | 未执行 |
  | `conflict` | 未执行（版本已变） |

- **原因**：`receipt.reason` 有内容时跟在状态词后面的括号里，截到 300 字并加「…」。它是宿主执行器写的，原样引用，不改写。
- `receipt.issues` 不进这一段。
- **上限**：最多 20 行；超出的写「另有 N 条未列出」。每行其余部分不超过 400 字。
- **没有动作回执的回合不渲染这一段**，消息文本与改动前逐字一致。
- 纯函数：不读库、不读时钟。

### 2.2 宣称核对的位置不变

`guardMemberClaimReply`（`:476-525`）在渲染后的文本末尾追加【宿主核对】说明。本包不改它。结果是：叙述 → 【本回合宿主记录】→【需要你确认】→ … →【宿主核对】。模型宣称「已创建成员」而没有生效回执时，CEO 同时看到模型的说法与宿主的记录（这一段要么不出现，要么写着未执行）。

### 2.3 提示词

在管家提示词的输出约定里加一句（放在 `OUTPUT_CONTRACT` 附近，不改动其中被既有用例逐字钉住的句子）：

> 宿主会把本回合每个动作的真实结果附在你的回复后面，CEO 看得到。不要自己罗列回执；写你做了什么、为什么、接下来等什么。

`stripMachineReceiptText`（`:413-430`）照旧剥掉模型自己贴的【管理动作回执】段。

### 2.4 不变量

1. **确定性**：纯函数，同样的输入逐字相同。
2. **宿主生成**：每一行都只来自回执与提案，不来自模型文本。
3. **无回执时逐字不变**。
4. **宣称核对不变**：三类检测、三段说明文案与追加位置不变。
5. **指纹与 schema 不变**：不碰 MCP 工具名单，`SCHEMA_VERSION` 仍是 59。

## 3. 用例（必交）

新测试文件 `src/utility/__tests__/v1.5-manager-receipt-facts.test.ts`。造回合结果照 `bot-manager-runtime.test.ts` 与 `v1.5-team-lifecycle-claim-guard.test.ts` 的写法。

**A. 渲染**

- A1 一个生效回执 → 文本里有【本回合宿主记录】与一行「kind → targetRef：已生效（原因）」。
- A2 四种状态各一个 → 四行的状态词与 §2.1 的表一致，顺序与回执顺序一致。
- A3 `applied` 且 `data.outcome === 'waiting'` → 「已生效，等在跑的回合结束后生效」。
- A4 没有动作回执 → 与改动前逐字一致（没有这一段）。
- A5 25 个回执 → 20 行加「另有 5 条未列出」。
- A6 `reason` 是 500 字 → 截到 300 字并带标记。
- A7 找不到提案的 `actionId` → 行里是「动作 {actionId}」，不抛错。
- A8 同一个 `actionId` 出现在 `result.receipts` 与某个步骤里 → 只列一次。
- A9 只读查询回执不出现。
- A10 段落位置：在叙述之后、【需要你确认】之前；`guardMemberClaimReply` 追加的说明在整段之后。
- A11 连续渲染两次，文本逐字相同。
- A12 模型叙述里自己写了【管理动作回执】段 → 仍被剥掉；宿主记录照常出现。

**B. 提示词**

- B1 `buildManagerPrompt` 的文本里有 §2.3 那句。
- B2 既有被逐字钉住的输出约定句子不变（跑 `v1.5-team-lifecycle-prompt.test`）。

**C. 不变量**

- C1 三段【宿主核对】说明的文案与追加位置不变（既有四个文件的逐字用例仍通过；因本段插入而变化的用例逐条写进证据文档）。
- C2 `sessionAdapterConfigDigest` 的输入名单不变。
- C3 `SCHEMA_VERSION` 仍是 59。

**变异检查必做**。脚本每次从备份拷回并比对 md5，备份只在最后退出时清理；开变异前先确认未变异的树全绿。

| 编号 | 变异 | 应失败 |
|---|---|---|
| M1 | 只列生效的回执 | A2 |
| M2 | 没有回执也渲染标题 | A4 |
| M3 | `waiting` 不标注 | A3 |
| M4 | 超过 20 条不截断 | A5 |
| M5 | 把只读回执也列进去 | A9 |
| M6 | 段落放到【需要你确认】之后 | A10 |
| M7 | 去掉按 `actionId` 去重 | A8 |
| M8 | 去掉提示词那一句 | B1 |

## 4. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm test v1.5-manager-receipt-facts
pnpm test bot-manager-runtime v1.5-team-lifecycle-claim-guard v1.5-manager-memory-write v1.5-plan-auto-confirm
pnpm test v1.5-manager-defaults manager-settings quote-reply-manager-control v1.5-team-lifecycle-prompt
pnpm test bot-management-turn bot-management-tools bot-manager-read-tools
pnpm run build
git diff --check
```

这个包不升 schema。全量由集成方统一补跑；工人不跑全量。

## 5. 既有测试与文档的处置

- 逐字断言「回复 + 说明」的用例（`v1.5-team-lifecycle-claim-guard.test.ts` 约 186 / 253 / 410 行、`v1.5-manager-memory-write.test.ts` 约 648 / 673 / 756 行、`v1.5-plan-auto-confirm.test.ts` 约 931 / 967 / 1028 行）：回合里有动作回执的会多出【本回合宿主记录】一段，按「形状随宿主读出形状变化」逐条改，并逐条写进证据文档；没有动作回执的必须逐字不变。
- `manager-settings.test.ts` 约 430 行与 `quote-reply-manager-control.test.ts` 约 496–524 行断言消息不含【管理动作回执】：新段的标题不同，应仍通过。
- `bot-manager-runtime.test.ts` 约 169–179 行是小节级包含断言，应仍通过。
- 文档：`docs/TK_MONEY_AGENT_CAPABILITY_GAP_AND_MCP_PLAN_V0.1.md`（未入库的方案草案）不动。

## 6. 解读与待确认

1. **「等待」有两类**。回执状态里没有 `waiting`。一类是停用成员时等在跑的回合结束（`data.outcome === 'waiting'`）；另一类是账本按 `applied` 记、事情本身还等 CEO 拍板的提案（审批请求、没自动确认的计划、开着确认的记忆提案），写成「等你确认」（复核时补上的，见证据文档）。
2. **原因原样引用**。回执里的 `reason` 有时带技术措辞（例如引擎 id）。翻译是另一个包的事。
3. **不做结构化卡片**。消息还是一条文本；以后要做成卡片时，这一段的渲染函数可以直接复用。
4. **未验证范围**：CEO 读了这一段之后，对管家宣称的信任会不会变化，只能真机看。
5. **真机验收**（打包后）：让管家做两件事（建一个成员、改派一个任务）→ 消息里出现【本回合宿主记录】，两行都是「已生效」；再让它做一件会被拒的事（给不存在的成员派工）→ 那一行写着「未执行」与原因。截图放 `artifacts/`，不入库。

## 7. 与其它包的关系

与第一批三个包（运行时能力档案、管家团队名册、任务卡评论）并行：它们改 `manager-runtime.ts` 的工具登记清单（约 153 / 194 / 251 行），本包改 `renderTurnMessage` 与输出约定里的新增一句，区域不重叠。「管家回合瘦身」会重排提示词，排在本包之后。
