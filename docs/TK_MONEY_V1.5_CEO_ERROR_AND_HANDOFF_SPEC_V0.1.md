# CEO 看得懂的错误与不再误报的「结果待核对」 规格 V0.1

状态：规格定稿，待开发。开发基线：`dev b113a98`。本文行号以 `b113a98` 为参照，动手前以实际代码为准。

## 0. 一页看懂

**依据**（方案文档 §5 的 D3，取其中两件；第三件「会话解析不静默回落」另行确认后再做）：

1. **CEO 看到运维词汇**（管-15）：管家事件自动处理耗尽时给的暂停卡，把底层错误原样透传——真机上 CEO 直接读到 `DEEPSEEK_API_KEY`、「缺少必填字段 summary 和 body」。
2. **已交付的任务上一直挂着「结果待核对」**：真机截图里出现过，来源此前没查清。

**现状（读代码与真实库）**：

- 暂停卡只有一个拼装点：`postManagerEventBlockedCard`（`src/utility/bot/manager-events.ts:496-508`），`原因：` 那一行直接写 `event.lastError`。仓库里没有任何面向管家错误的翻译层。
- 「结果待核对」由任务交接视图即时重算：`buildHandoffCore`（`src/utility/db/task-handoffs.ts:60-170`）把这个任务的全部运行检查点里 `external_requests_json` 中状态为 `unknown` / `reserved` 的条目逐个列成「外部请求结果待核对」，不看检查点状态。真实库里（2026-12-26 只读查询）这些条目**全部是管家自己的模型调用**（检查点范围 `manager_event`、状态 `completed`，条目 id 形如 `manager_model_call:…`，费用未知、预占 0、无回执）。回合早已结束，没有任何动作在途；费用未知是 CLI 引擎的常态，不是待对账的账。这个清单只有任务卡在用（`TaskDiscussionPanel.tsx:285-292`），没有任何逻辑拿它做阻断。

**本包做两件事**：

1. 暂停卡先说人话：按错误文本的特征给一句 CEO 能懂的原因与建议，原文降为「技术细节（排查用）」一行。
2. 回合已经结束的管家模型调用不再算作在途未知；业务动作、费用预占、停止未核实的未知照旧保留。

**不做的**：不改错误的产生与重试逻辑；不改 Manager 事件设置页里的原文展示；不改交接视图的其它来源；不改「未知费用保持未知」的任何记账；不升 `SCHEMA_VERSION`。

## 1. 目标与非目标

目标：

- CEO 读暂停卡时第一眼看到的是「出了什么事、该做什么」，而不是引擎的报错原文。
- 技术原文不丢：排查的人仍然拿得到。
- 任务卡不再因为管家自己的模型调用而显示「结果待核对」。

非目标：

- 不翻译任务卡、看板、工单等其它出口的错误原文（清单已在方案文档，另包处理）。
- 不对管家模型调用做费用对账。
- 不处理检查点范围 `worker_workspace` 的任何条目。

## 2. 设计

### 2.1 错误解释

新文件 `src/utility/bot/manager-error-explainer.ts`，纯函数：

```ts
export interface ExplainedManagerError {
  /** 给 CEO 看的一句话 */
  summary: string
  /** 可操作的建议；没有为 null */
  hint: string | null
  /** 需要保留给排查的原文；不需要为 null */
  detail: string | null
}
export function explainManagerError(raw: string | null | undefined): ExplainedManagerError
```

判定顺序（先命中先赢）：

| 顺序 | 条件 | summary | hint | detail |
|---|---|---|---|---|
| 1 | 原文为空 | 自动处理失败 | null | null |
| 2 | 原文含「缺少必填字段」 | 管家引擎返回的内容不符合宿主约定的格式 | 这是引擎输出与宿主约定不匹配，不是你的操作问题。可以在项目设置里重试；仍失败就给管家换一个引擎 | 原文 |
| 3 | 原文含两个及以上汉字 | 原文（截到 300 字） | null | null |
| 4 | 命中「登录 / 密钥」：`api key`、`no api key`、`unauthorized`、`401`、`403`、`not logged in`、`login required`、`missing_auth`、`token expired`（不分大小写） | 管家引擎缺少登录授权或密钥 | 到设置里给这个引擎重新登录，或给管家换一个引擎 | 原文 |
| 5 | 命中「额度」：`quota`、`rate limit`、`429`、`usage limit`、`billing`、`credit` | 管家引擎的额度用完了 | 等额度恢复，或给管家换一个引擎 | 原文 |
| 6 | 命中「超时」：`timeout`、`timed out`、`ETIMEDOUT` | 管家引擎响应超时 | 可以在项目设置里重试 | 原文 |
| 7 | 命中「引擎不可用」：`RUNTIME_`、`ENOENT`、`not found`、`no such file`、`executable`、`runtime` | 管家引擎当前不可用 | 到设置里检查这个引擎的安装与验证状态 | 原文 |
| 8 | 命中「格式」：`schema`、`json`、`parse`、`unexpected token`、`invalid_type`、`required field`、`validation` | 管家引擎返回的内容不符合宿主约定的格式 | 同第 2 行 | 原文 |
| — | 以上都不命中 | 自动处理失败（引擎返回了无法识别的错误） | null | 原文 |

- 第 3 行的道理：宿主自己写的中文说明本来是给人看的（「费用授权已撤销」「CLI 超时」），不要再套一层翻译。
- `detail` 一律截到 300 字，超出加「…」。
- 不改写、不脱敏原文（脱敏另有机制）；只是换个位置。

### 2.2 暂停卡

`postManagerEventBlockedCard` 的文本改成：

```
Manager 事件处理已暂停，需要你处理。
事件：{eventId}（{type}，关联 {ref}）
原因：{summary}
建议：{hint}                      ← hint 为 null 时没有这一行
技术细节（排查用）：{detail}       ← detail 为 null 时没有这一行
已自动尝试 {attemptCount} 次。处理完原因后，前往项目看板的「项目设置」重试。
```

- 原文为空、或命中第 3 行（本来就是中文）时，卡片文本与改动前逐字一致。
- 其余各行（事件行、重试行、动作）不变。

### 2.3 交接视图

`buildHandoffCore` 遍历检查点条目的循环（`task-handoffs.ts:129-139`）加一个跳过条件：**条目 id 以 `manager_model_call:` 开头，且这一行检查点的状态是 `completed`、`cancelled` 或 `superseded`** 时，不进 `unknownInFlight`。

- 其它一切不变：不带这个前缀的条目（业务外部请求）、费用预占表里 `reserved` 的行、停止未核实、未释放的租约，照旧列出。
- 检查点状态是 `active`、`waiting`（管家回合还在进行或崩溃后未收口）时，管家模型调用的未知照旧列出。
- 不写库：这是读的时候不把它算作在途未知，不是把它标记成已对账。检查点里的原始记录一个字不动。

### 2.4 不变量

1. **纯函数**：解释器不读库、不读时钟；同样的输入逐字相同。
2. **原文不丢**：需要翻译的错误，原文完整地留在 `detail` 里（截 300 字），并且仍在 Manager 事件设置页与数据库里。
3. **本来就是中文的不变**：命中第 3 行时卡片逐字不变。
4. **未知仍是未知**：本包不把任何未知标成已对账；只缩小「算作在途」的范围。
5. **指纹与 schema 不变**。

## 3. 用例（必交）

新测试文件 `src/utility/__tests__/v1.5-ceo-error-handoff.test.ts`。

**A. 解释器**

- A1 空值 → 「自动处理失败」，hint 与 detail 都是 null。
- A2 `DEEPSEEK_API_KEY is not set` → 第 4 行的 summary、hint，detail 是原文。
- A3 `no API key for provider route` → 同上。
- A4 `429 Too Many Requests: quota exceeded` → 第 5 行。
- A5 `Request timeout after 60000ms` → 第 6 行，hint「可以在项目设置里重试」。
- A6 `缺少必填字段 summary 和 body` → 第 2 行（先于第 3 行命中）。
- A7 `RUNTIME_UNAVAILABLE: cli_dsh` → 第 7 行。
- A8 `Unexpected token < in JSON at position 0` → 第 8 行。
- A9 `费用授权已撤销`、`CLI 超时`、`MANAGER_ACTION_STALE_VERSION：任务状态已变化，请重试`（含汉字的宿主说明）→ summary 是原文，hint 与 detail 都是 null。
- A10 `flaky failure` → 「自动处理失败（引擎返回了无法识别的错误）」，detail 是原文。
- A11 500 字的原文 → detail 截到 300 字并带标记。
- A12 同时命中登录与额度（先写登录）→ 登录那条赢。
- A13 连续调用两次结果逐字相同。

**B. 暂停卡**

- B1 `lastError` 是 A2 的原文 → 卡片文本有「原因：管家引擎缺少登录授权或密钥」「建议：」「技术细节（排查用）：DEEPSEEK_API_KEY…」三行，顺序如 §2.2。
- B2 `lastError` 是 `费用授权已撤销` → 与改动前逐字一致，没有「建议」「技术细节」行。
- B3 `lastError` 为空 → 与改动前逐字一致。
- B4 事件行、重试行、关联任务时的动作不变。
- B5 `lastError` 是「缺少必填字段 summary 和 body」→ 原因行是人话，原文在技术细节行。

**C. 交接视图**

- C1 检查点范围 `manager_event`、状态 `completed`、条目 `manager_model_call:…` 为 `unknown` → `unknownInFlight` 里没有它。
- C2 同一条目、检查点状态 `active` → 仍在 `unknownInFlight`。
- C3 检查点状态 `completed`、条目 id 是别的（例如一次发布请求）为 `unknown` → 仍在。
- C4 `production_cost_reservations` 有一行 `reserved` → 「费用预占待对账」仍在。
- C5 停止未核实 → 「停止结果未核实」仍在。
- C6 调用前后库不变（检查点的 `external_requests_json` 逐字不变）。
- C7 一个 `done` 任务带着真实数据那样的种子（一条 `completed` 的管家检查点、两个 `manager_model_call` 未知）→ `getTaskHandoff` 返回的 `unknownInFlight` 是空数组。

**D. 不变量**

- D1 既有的 `manager-event-recovery.test.ts`（约 440–447 行）与 `manager-cost-gate.test.ts`（约 130–131、180–185 行）仍通过。
- D2 `sessionAdapterConfigDigest` 的输入名单不变；`SCHEMA_VERSION` 仍是 59。
- D3 Manager 事件设置页返回的 `lastError` 仍是原文（没有被解释器改写）。

**变异检查必做**。脚本每次从备份拷回并比对 md5，备份只在最后退出时清理；开变异前先确认未变异的树全绿。

| 编号 | 变异 | 应失败 |
|---|---|---|
| M1 | 去掉第 3 行（含汉字原样返回） | A9、B2 |
| M2 | 第 2 行排到第 3 行之后 | A6 |
| M3 | 卡片不输出技术细节行 | B1 |
| M4 | 卡片不输出建议行 | B1 |
| M5 | 跳过条件去掉「状态已结束」（所有管家模型调用都跳过） | C2 |
| M6 | 跳过条件去掉「条目前缀」（已结束检查点的所有条目都跳过） | C3 |
| M7 | 跳过的实现改成写库（把条目改成 settled） | C6 |
| M8 | 原文为空时抛错 | A1、B3 |

## 4. 验证

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck
pnpm test v1.5-ceo-error-handoff
pnpm test bot-manager-events manager-event-recovery manager-cost-gate
pnpm test task-handoff task-discussion
pnpm test v15-05d-d5-a08-a10-artifact-handoff v15-05d-d5-b01-b05-manager-loop
pnpm run build
git diff --check
```

这个包不升 schema。全量由集成方统一补跑；工人不跑全量。

## 5. 既有测试与文档的处置

- `manager-event-recovery.test.ts` 与 `manager-cost-gate.test.ts` 里对卡片文本的断言是片段包含（`flaky`、`CLI 超时`、`费用授权已撤销`、错误码）：按本设计应仍通过。若有用例的种子是英文技术原文且断言 `原因：` 后面紧跟原文，按「形状随宿主读出形状变化」逐条改并写进证据文档。
- 交接视图的既有用例（grep `unknownInFlight`、`结果待核对`）：种子里若有已结束检查点上的 `manager_model_call` 条目，期望要随之改，逐条写进证据文档。
- 文档：`docs/TK_MONEY_AGENT_CAPABILITY_GAP_AND_MCP_PLAN_V0.1.md`（未入库的方案草案）不动。

## 6. 解读与待确认

1. **技术原文仍留在卡片上**。只是降到最后一行并加了标签。要不要彻底从卡片上去掉、只留在设置页，是产品选择；本包取保守做法，排查的人不用换地方找。
2. **「含两个及以上汉字就原样返回」是粗规则**。宿主自己写的中文说明绝大多数是给人看的；代价是个别中英混杂的引擎报错（例如 `cli_dsh: DEEPSEEK_API_KEY 未设置`）不会被翻译。「缺少必填字段」单独提到前面，因为真机上见到的就是它。
3. **只缩窄展示，不改记账**。管家模型调用的费用未知仍然未知；要给它做对账是另一件事（CLI 引擎多数不回报单次费用）。
4. **第三件事没放进本包**：会话解析在「配置的引擎不支持会话」时静默回落到 `cli_dsh`（`src/utility/agent-session/service.ts:1375-1377`）。去掉它会改变现有环境的行为——角色绑定的引擎不支持会话时，成员会话会从「悄悄用 DSH 打开」变成报错或带提示。怎么做等用户确认后另行开工。
5. **未验证范围**：CEO 读了新的原因行之后是否真的知道该做什么，只能真机看。
6. **真机验收**（打包后）：
   1. 在 Manager 事件设置页对一条已暂停的事件点重试，让它再失败 → 暂停卡第一行原因是人话，建议可操作，技术细节在最后一行。
   2. 打开此前挂着「结果待核对」的已交付任务 → 不再显示；若有费用预占待对账的任务 → 仍显示。

   截图放 `artifacts/`，不入库。

## 7. 与其它包的关系

与第一批三个包及回执事实栏并行：任务卡评论包在 `manager-events.ts` 的事件批指引处加几行（约 488 行），本包改同一文件约 496–508 行的暂停卡，区域相邻但不重叠，合并时若有冲突由集成方处理。会话解析那件事与「契约钉能力形态」相关，排在其后。
