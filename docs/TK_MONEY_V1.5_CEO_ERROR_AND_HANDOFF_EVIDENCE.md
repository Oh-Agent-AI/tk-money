# 证据｜CEO 看得懂的错误与不再误报的「结果待核对」

对应规格：`docs/TK_MONEY_V1.5_CEO_ERROR_AND_HANDOFF_SPEC_V0.1.md`（未改动）。

## 基线与分支

- 基线提交：`3f2bf4b`（规格提交，位于规格所述开发基线 `b113a98` 之上一个提交），分支 `feat/v1.5-ceo-error-handoff`。
- 本包提交：`38290f7`（代码与用例）+ 证据文档提交。未合并任何其它分支，未 push。
- `SCHEMA_VERSION` 仍为 59，无迁移。

## 改动文件

| 文件 | 改动 |
|---|---|
| `src/utility/bot/manager-error-explainer.ts` | 新增。错误解释器纯函数（规格 §2.1） |
| `src/utility/bot/manager-events.ts` | `postManagerEventBlockedCard` 文本按解释器输出拼装（规格 §2.2） |
| `src/utility/db/task-handoffs.ts` | `buildHandoffCore` 的检查点条目循环加跳过条件（规格 §2.3） |
| `src/utility/__tests__/v1.5-ceo-error-handoff.test.ts` | 新增。规格 §3 用例 |
| `docs/TK_MONEY_V1.5_CEO_ERROR_AND_HANDOFF_EVIDENCE.md` | 新增。本文件 |

未动的相关文件（核对过）：`src/renderer/src/components/settings/ManagerEventsSection.tsx`（仍显示 `event.lastError` 原文）、`src/utility/index.ts` 的 `PROJECT_MANAGER_EVENTS_BLOCKED` / `TASKS_HANDOFF` 出口、`src/utility/db/schema.ts`、`src/utility/db/manager-events.ts`（错误的产生与重试逻辑）。

## 规格 §2 各条落点

- **§2.1 解释器**：`explainManagerError(raw)` 位于 `src/utility/bot/manager-error-explainer.ts`。判定顺序按规格表：空 → 「缺少必填字段」→ 含两个及以上汉字原样返回 → 登录/密钥 → 额度 → 超时 → 引擎不可用 → 格式 → 兜底。`detail`（及第 3 行的 `summary`）按 Unicode 字符截到 300 字、超出补「…」。不改写、不脱敏原文；不读库、不读时钟。
- **§2.2 暂停卡**：`postManagerEventBlockedCard`（`src/utility/bot/manager-events.ts`）。行为 `原因：{summary}`，`hint` 非空才有 `建议：` 行，`detail` 非空才有 `技术细节（排查用）：` 行，末行重试说明不变。原文为空或命中第 3 行时与改动前逐字一致（B2、B3 用基线公式逐字比对）。
- **§2.3 交接视图**：`buildHandoffCore`（`src/utility/db/task-handoffs.ts`）。条目 id 以 `manager_model_call:` 开头且所在检查点状态为 `completed` / `cancelled` / `superseded` 的条目不再进 `unknownInFlight`；其余来源（业务外部请求、费用预占、停止未核实、未释放租约）照旧。纯读路径：不写库、不把任何未知标成已对账。
- **§2.4 不变量**：由 §3 用例覆盖（见下）。

## §3 用例（新文件 28 个 it）

文件：`src/utility/__tests__/v1.5-ceo-error-handoff.test.ts`。测试种子全部使用假 id。

- **A. 解释器（13）**：A1 空值（null/undefined/空字符串均给「自动处理失败」，hint/detail 为 null）；A2 `DEEPSEEK_API_KEY is not set` 命中登录行、原文留 detail；A3 `no API key for provider route` 同上；A4 额度行；A5 超时行、建议「可以在项目设置里重试」；A6 「缺少必填字段 summary 和 body」先于含汉字规则命中格式行；A7 `RUNTIME_UNAVAILABLE: cli_dsh` 引擎不可用行；A8 `Unexpected token < in JSON…` 格式行；A9 三个含汉字宿主说明（`费用授权已撤销`、`CLI 超时`、`MANAGER_ACTION_STALE_VERSION：任务状态已变化，请重试`）原样返回；A10 `flaky failure` 兜底行；A11 500 字原文 detail 截 301 字符（300 字 + 「…」）且是原文前缀；A12 登录与额度同时命中时登录赢；A13 两次调用逐字相同（纯函数）。
- **B. 暂停卡（5）**：B1 英文原文卡片三行「原因/建议/技术细节（排查用）」依次出现；B2 中文原因与改动前逐字一致、无建议与技术细节行；B3 lastError 为 NULL 逐字一致；B4 事件行、重试行、关联任务的 `taskId` 与 `open_task` 动作不变；B5 「缺少必填字段」原因行是人话、原文降为技术细节。
- **C. 交接视图（8）**：C1 completed 检查点上的 `manager_model_call` unknown 不进清单；C1b（规格外补充，对应 §2.3 规则）cancelled / superseded 同样跳过；C2 active / waiting 照旧列出（label「{provider} 结果待核对」）；C3 completed 检查点上的业务请求（非 `manager_model_call` 前缀）仍在；C4 `production_cost_reservations` 的 `reserved` 行「费用预占待对账」仍在；C5 停止未核实「停止结果未核实」仍在；C6 调用 `getTaskHandoff` 前后 `run_checkpoints` 的 `external_requests_json`/`status`/`scope` 逐字不变、五张表行数不变（不写库）；C7 `done` 任务带真实形状种子（一条 completed 管家检查点、两个 `manager_model_call` unknown）→ `unknownInFlight` 为空数组。
- **D. 不变量（2）**：D2 `SCHEMA_VERSION === 59` 且 `sessionAdapterConfigDigest` 对固定输入返回钉住的摘要值（输入名单或拼装方式一变即失败）；D3 `listManagerEventsNeedingManual` 返回的 `lastError` 仍是原文（设置页与 IPC 共用该字段，读代码得出 IPC 为直传）。
- **D1** 不在新文件里：它就是「既有用例仍通过」，由下文验证命令与结果直接给出（实测）。

## 改动的既有用例

**无。** 逐条核对结论：

- `manager-event-recovery.test.ts` 约 440–447 行：卡片种子错误为 `CLI 超时：120 秒内没有返回`，含汉字命中第 3 行原样返回，卡片文本不变；`flaky`、`CLI 超时`、`已自动尝试 3 次`、`open_task` 断言实测通过，未改。
- `manager-cost-gate.test.ts` 约 180–185 行：卡片种子错误为费用门禁拒绝文本（`[费用码] 项目的自动化费用授权已撤销…`，中文为主），命中第 3 行原样返回；`已自动尝试 1 次`、`费用授权已撤销` 断言实测通过，未改。同文件 130–131 行断言的是回合消息（`createManagerTurnRunner` 产物），不是暂停卡，本包不触及（读代码得出）。
- 交接视图既有用例（`v15-05d-d5-d-team-handoff.test.ts` BD20 等）：种子检查点是 `worker_workspace` 范围、条目 id 无 `manager_model_call:` 前缀，实测通过，未改。
- 全仓库检索 `postManagerEventBlockedCard` 与卡片文本：拼装点唯一，无其它断言原文紧跟「原因：」的用例。

## 验证命令与结果（全部实测）

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck                    # 通过（node + web 两个 tsconfig 均无错误）
pnpm test v1.5-ceo-error-handoff      # 1 file / 28 tests passed
pnpm test bot-manager-events manager-event-recovery manager-cost-gate
                                      # 3 files / 35 tests passed
pnpm test task-handoff task-discussion
                                      # 2 files / 23 tests passed（匹配 task-discussion-controller、task-discussion-publish）
pnpm test v15-05d-d5-a08-a10-artifact-handoff v15-05d-d5-b01-b05-manager-loop
                                      # 2 files / 39 tests passed
pnpm run build                        # 通过（main + preload + renderer 均构建成功）
git diff --check                      # 干净
```

补充说明：

1. 规格验证命令里的过滤器 `v15-d5e-a08-a10-artifact-handoff` 与实际文件名 `v15-05d-d5-a08-a10-artifact-handoff.test.ts` 不一致（`v15-d5e…` 不是其子串），按实际文件名补跑通过。若集成方照抄规格命令，该文件不会被选中。
2. 额外补跑（不在规格清单、与改动直接相关）：`pnpm test TaskDiscussionPanel`（2 passed，unknownInFlight 的渲染消费方；过滤器 `task-discussion` 因大小写不匹配它）；`pnpm test bot-manager-handoff v15-05d-d5-d-team-handoff`（45 passed）。
3. TDD 顺序留痕：先写用例（解释器模块缺失导致整文件红）→ 实现解释器（A 组绿，B、C 红）→ 改暂停卡（B 组绿，C 组剩 4 条红）→ 改交接视图（全绿）。
4. 全量回归未跑（规格与任务书均不要求，由集成方统一补跑）。

## 变异表 M1–M8（实测）

脚本流程：核对目标文件 md5 等于 HEAD → 备份 → 精确替换注入变异 → 跑 `pnpm test v1.5-ceo-error-handoff` → 从备份拷回 → 比对 md5 → 下一个；备份只在脚本退出时清理，结束后四个文件均与 HEAD 逐字一致（md5 核对通过）。变异前未变异的树已全绿。

| 编号 | 变异 | 抓到它的用例（实测失败清单） | 规格预期 |
|---|---|---|---|
| M1 | 去掉第 3 行（含汉字原样返回） | A9、B2 | A9、B2 |
| M2 | 第 2 行排到第 3 行之后 | A6、B5 | A6 |
| M3 | 卡片不输出技术细节行 | B1、B5 | B1 |
| M4 | 卡片不输出建议行 | B1 | B1 |
| M5 | 跳过条件去掉「状态已结束」 | C2 | C2 |
| M6 | 跳过条件去掉「条目前缀」 | C3 | C3 |
| M7 | 跳过改成写库（条目改 settled） | C6 | C6 |
| M8 | 原文为空时抛错 | A1、B3、A13 | A1、B3 |

M2 的 B5、M3 的 B5、M8 的 A13 是规格预期之外的额外捕获，方向一致（同一路径的其它断言），视为增强信号。

## 未验证范围

- **真实模型**：所有用例用桩或直接构造记录，未调用任何真实付费服务。
- **真机**：CEO 实际读到新卡片后的理解与操作（规格 §6.6 真机验收两项）未做；截图验收待打包后进行。
- **真实库**：交接视图的跳过规则未在真实历史库上回放（规格基于 2026-12-26 只读查询的真实数据形状设计，测试用同形状假 id 种子替代）。
- 会话解析静默回落（规格 §6.4）不在本包范围，未动。

## 解读与待确认

1. **关键词归一化（推断，A2 用例的唯一自洽实现）**：规格第 4–8 行未写明大小写口径，而 A2 的 `DEEPSEEK_API_KEY is not set`（下划线）按字面不含关键词 `api key`（带空格）。实现取「原文与关键词同样归一：小写、`_`/`-` 视为空格」，使 A2 命中第 4 行、`missing_auth`、`RUNTIME_` 等关键词按同口径匹配。若产品本意是严格字面匹配，A2 与关键词表需二选一修改。
2. **「原文为空」的口径**：解释器按 null / undefined / 纯空白处理。lastError 为 NULL 时卡片与改动前逐字一致（B3 实测）；lastError 为空字符串时旧卡片会出现「原因：」空行，新卡片显示「原因：自动处理失败」——方向是改善而非回归。读代码得出：`failManagerEvents` 的调用方都传非空 reason，空字符串路径现实中难以到达（未实测）。
3. **截断按 Unicode 字符（码点）计**：300 字指 300 个字符，不是 UTF-16 码元；第 3 行的 summary 与各行的 detail 同口径截断（规格写「原文（截到 300 字）」与「detail 一律截到 300 字」）。
4. **规格过滤器笔误**：见上文验证说明第 1 条，建议集成方用实际文件名。
5. **C1b 为规格外补充用例**：直接来自 §2.3 跳过条件中的 `cancelled` / `superseded`，规格用例清单未单列，补上以钉住 M5 的两个分支。
6. **与并行包的关系**：本包在 `manager-events.ts` 只改 `postManagerEventBlockedCard`（约 496–508 行区域），未触碰事件批指引（约 488 行）等相邻区域；合并冲突由集成方处理。

## 复核记录（集成方，2026-12-26）

对 `38290f7` + `4a279e6` 复核后追加一笔修正。以下是复核方实际运行与实际测得的。

**复核项与结果**

- 在交付的头上重跑：`pnpm run typecheck` 通过；9 个定向文件 127 个用例全绿。
- 没有既有用例被改（工人所报属实：两个钉住卡片文本的既有文件的种子都是中文为主，命中「含汉字原样返回」）。
- 工人的解读第 1 条（关键词归一化：小写、下划线与连字符当空格）成立——不归一化的话规格 A2 的 `DEEPSEEK_API_KEY` 命中不了「api key」。
- 交付的改动里没有本机绝对路径、真实 id。

**修掉的一处（规格的毛病，不是工人的）**

- 规格 §2.1 把状态码写成子串关键词（`401`、`403`、`429`）。照字面实现时，「prompt used 14290 tokens」会命中 `429` 被翻译成「额度用完了」，「request id 14031」会命中 `403` 被翻译成「缺少登录授权」——原因是复核时读代码看出来的，用例 A14 把它钉住。
- 改法：纯数字关键词只在作为独立数字出现时才算（前后不是数字）。新增 A14：三个长数字里的状态码都不触发翻译，仍落兜底行；`HTTP/401`、`403:`、`status 429,` 这类独立出现的照常翻译。
- 变异（实测）：把数字边界去掉 → 只有 A14 失败；去掉交接视图跳过条件里的状态判断 → 只有 C2 失败；去掉「含汉字原样返回」→ A9、B2 失败。每次从备份拷回并比对 md5。
- 规格验证命令里的过滤器写错了（`v15-d5e-a08-a10-artifact-handoff`，实际文件名带 `05d`），已按工人指出改正。

**修正后的验证**：`pnpm run typecheck` 通过；同一组 9 个文件 128 个用例全绿（多出的 1 条是 A14）。
