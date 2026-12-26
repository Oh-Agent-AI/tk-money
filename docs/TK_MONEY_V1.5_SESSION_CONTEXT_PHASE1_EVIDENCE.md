# 会话上下文 期一「少发」证据文档

状态：已完成（假端口与临时库验证；真机验收由集成方按规格 §12.2 做）。
规格依据：`docs/TK_MONEY_V1.5_SESSION_CONTEXT_INJECTION_SPEC_V0.1.md`（标题 V0.3），只做 §4.1–§4.3、§5 与 §11 的 A/B/C/D/E/F/H 组。

## 1. 基线与提交

- 基线提交：`e8180de`（`dev 444e429` + 规格快照 + 按审阅修订的 V0.3），`SCHEMA_VERSION` 59 未动。
- 分支：`feat/v1.5-session-context-phase1`，本包提交（按步骤逐笔提交）：
  1. `365bdd3` 台账模块与回合的按块装配（turn-ledger.ts 新建；turn.ts 加 segments 与台账读写；A 组）
  2. `78f3646` buildSessionRepairPrompt（structured-repair.ts；修复说明纯函数用例）
  3. `eeea98a` 换会话真正换新、占用进判定、疑似压缩清账（turn.ts；D 组）
  4. `9a5230c` 对话增量（context.ts 起点参数；H 组）
  5. `af7d5b2` Manager 接线（manager-runtime.ts segments；B/C/E/F 组）

## 2. 改动文件

| 文件 | 改动 |
|---|---|
| `src/utility/bot/turn-ledger.ts`（新） | 台账纯函数与 `app_settings` 读写：`session_context_ledger_v1` 键、块哈希裁剪、指引行与回声行装配、按（会话记录 id，原生会话 id）读写、清账、每项目 20 条保留。不依赖 turn.ts |
| `src/utility/bot/turn.ts` | `BotTurnInput.segments` 与 `BotTurnSegmentsInfo`；`runEnvelopeTurn` 按台账装配与送达记账；`shouldRotateSession` 加占用一路与 20 万 token 上限；换会话的 `open` 带 `fresh`；`rememberSend` 记最高占用并在疑似压缩时清账 |
| `src/utility/bot/manager-runtime.ts` | `buildManagerPrompt` 返回 `segments`（九段，键按 §4.1 的表），`prompt` 由它拼出；会话车道第 1 次调用（或回合内换会话）传九段、之后传三段；对话段按台账起点重取；修复只发两段。一次性车道逐字不变 |
| `src/utility/bot/structured-repair.ts` | 新增 `buildSessionRepairPrompt(issues, previousOutput?)`；既有 `buildRepairPrompt` 改为复用同一个修复说明段构造函数，输出逐字不变（用例断言了这一致性） |
| `src/utility/bot/context.ts` | `collectRecentWindow` 增加起点参数；新增 `collectRecentConversationSlice`（返回窗口行与最新一条消息 id）；起点按消息先后顺序在窗口遍历里比较 |
| `src/utility/__tests__/bot-turn-ledger.test.ts`（新） | 台账纯函数与持久化、A1–A8、D3、H1–H4、H7 |
| `src/utility/__tests__/bot-turn.test.ts` | 新增 D2（占用换会话） |
| `src/utility/__tests__/bot-context.test.ts` | 新增 H5、H6（走真实窗口） |
| `src/utility/__tests__/bot-manager-runtime.test.ts` | 新增 B1–B3、C1、C2、E1/E2、F1 与会话车道第 2 回合增量（走真实装配） |
| `src/utility/__tests__/agent-session-service.test.ts` | 新增 D1（服务层 fresh） |
| `src/utility/__tests__/structured-repair.test.ts` | 新增 buildSessionRepairPrompt 用例 |

未触碰：`src/utility/db/schema.ts`（不升 schema）、`src/utility/search/`、`src/utility/mcp/`、会话适配器指纹、`summarizeBeforeRotate` 与引擎交接（期二才退役）。

## 3. 规格 §5 各条落点

- **§5.1 唯一入口**：`runEnvelopeTurn`。`BotTurnInput` 新增 `segments?: (info) => BotPromptSegment[]`；给了 `segments` 就忽略 `buildPrompt` 与 `prompt`。对话理解与计划预览继续走 `buildPrompt(isFirstTurn)`，行为不变。
- **§5.2 块的划分与首回合逐字不变**：`buildManagerPrompt` 返回九段（顺序与键和 §4.1 的表一致；`skills`/`readToolCatalog`/`outputContract`/`payloadGuide`/`readGuide` 带键，平台规则、经营上下文、CEO 这条消息无键，`conversation` 是增量块），`prompt === segments.join('\n\n')`。台账裁剪在 `runEnvelopeTurn`（回合层）做。
- **§5.3 回合内第 2 次调用起**：Manager 的 `callModel` 第 2 次起只传回声、`renderHistory`、调用序号三段；回合内换了会话（`isFirstTurn` 为真）重新传九段再接历史与调用序号。
- **§5.4 格式修复**：会话路径修复只发两段（回声 + `buildSessionRepairPrompt` 的修复说明）；既有 `buildRepairPrompt` 留给一次性车道。
- **§5.5 换会话**：`openBotTurnSession` 换会话时 close 之后的 `open` 带 `fresh: true`；`shouldRotateSession` 增加 `contextOccupancy` 一路，阈值 `min(窗口 × 0.5, 200_000)` token，没有占用数据沿用 15 万字符；续接的会话在首次发送前没有占用，不误判（进程内存估算清零的既有行为不变）。
- **§5.6 压缩的推断**：`rememberSend` 按（会话记录）记本进程见过的最高 `contextOccupancy.used`；本次发送后 `used` 低于最高值的 60% 判为疑似压缩，清台账，且这一回合裁掉的块不记（下一回合整包、全窗）。
- **§5.7 提示词形态**：`assembleSegmentsForSend` 实现——省掉任何说明块时在平台规则之后插指引行；本次发送不带输出约定块（被裁掉或没传）时给第一段补「只返回一个 JSON 对象，不要输出任何其他内容。」；一块都没省（新会话第一次发送）两样都不加。
- **§5.8 对话增量**：`collectRecentWindow`/`collectRecentConversationSlice` 按起点只取新消息（20 条、每条 300 字不变；起点按消息先后顺序比较，不按窗口位置；起点不在可读集合里发完整窗口）；Manager 会话车道按 `info.conversationCursor` 重取对话段，没有新消息整段不发；送达才把窗口最后一条 id 记进台账。

## 4. §11 用例清单（期一部分）

| 组 | 用例 | 文件 | 断言要点 |
|---|---|---|---|
| A | A1 | bot-turn-ledger.test.ts | 第 1 次发送等于装配段落原文、无指引行；台账五个块 + 无对话进度 |
| A | A2 | 同上 | 第 2 回合五块省掉、带指引行/平台规则/经营上下文/CEO 消息 |
| A | A3 | 同上 | 只改技能：只有 skills 重发，台账里只有 skills 哈希变 |
| A | A4 | 同上 | 原生会话 id 变：全量重发，台账记在新 id 下 |
| A | A5 | 同上 | send 抛错或 stopReason 为 timeout/cancelled/unknown 不记账；end_turn 才记 |
| A | A6 | 同上 | 台账读不出按空台账处理，发整包，回合照常完成 |
| A | A7 | 同上（台账读写一节） | 另开库连接读出同样已给状态；清账后此项不存在 |
| A | A8 | 同上 | 重启续接：isFirstTurn 为真但台账有记录，五块省掉、带指引行，上一段摘要照首回合规则带 |
| B | B1 | bot-manager-runtime.test.ts | 3 次迭代：第 1 次九段，第 2、3 次三段；台账五个块；回声三次都在 |
| B | B2 | 同上 | 第 2 次发送 < 第 1 次的 1/3（固定夹具：>20000 与 <1000 字符两个具体断言） |
| B | B3 | 同上 | 占用过阈值回合内换会话：open 带 fresh，第 2 次调用重发九段并接历史与调用序号 |
| C | C1 | 同上 | 会话路径修复两段：平台规则开头、含不合格项与上次原文、无说明块与经营上下文；台账不重记 |
| C | C2 | 同上 | 两次都不合格：报错带「让它改了一次仍不对」，修复发送仍是两段 |
| D | D1 | agent-session-service.test.ts | close 后带 fresh 新建记录、原生 id 不同；不带 fresh 仍续接 |
| D | D2 | bot-turn.test.ts | 只有 contextOccupancy 时 used 超过 min(窗口一半, 20 万) 换会话；不超不换；小窗口按窗口一半 |
| D | D3 | bot-turn-ledger.test.ts | 占用从高点回落超 40%：台账清账、待送达不记账、下一回合全量；恰好 40% 不清 |
| D | D4 | bot-turn.test.ts 既有用例 | 按窗口一半换会话、按累计字符换会话、设置关闭跳过摘要三条既有用例原样保留且全绿（夹具窗口 10 万 token，20 万上限不起作用；D2 另加小窗口占用断言） |
| E | E1 | bot-manager-runtime.test.ts | 首回合 + 3 次迭代 + 一次修复共 5 次发送拼起来，五个说明块与经营上下文各完整出现一次 |
| E | E2 | 同上 | 每次发送含平台规则；且含 CEO 消息、调用序号或修复说明之一 |
| F | F1 | 同上 | cliRunnerOverride 下 4 次调用提示词与基线公式逐字相同（含 buildRepairPrompt 的修复） |
| H | H1 | bot-turn-ledger.test.ts | 第 2 回合只发 2 条新消息，台账记新的最后一条 id |
| H | H2 | 同上 | 没有新消息不带【近期项目对话】，其它段照常 |
| H | H3 | 同上 | 新原生会话发完整窗口（25 条夹具取最近 20 条） |
| H | H4 | 同上 | 上回合非 end_turn：id 没记，本回合重发同一批新消息 |
| H | H5 | bot-context.test.ts | team 窗口不含 private/control 消息 |
| H | H6 | 同上 | 起点不在本次受众可读窗口（受众变了）发完整窗口；collectRecentWindow 起点参数同一语义 |
| H | H7 | bot-turn-ledger.test.ts | team 与 private 两条原生会话台账各记各的；private 回合不影响 team 增量 |

## 5. 改动的既有用例清单

没有改任何既有用例的断言。既有测试文件的改动全部是加法：

1. `bot-context.test.ts` 的 `seedMessage` 夹具：返回值从 `void` 改为 `{ id }`、新增可选 `audience` 参数（H5/H6 需要按受众铺消息）。既有调用点与断言逐字未动。
2. `bot-turn.test.ts`、`bot-manager-runtime.test.ts`、`agent-session-service.test.ts`、`structured-repair.test.ts`：只新增 `it` 用例与 import。
3. `structured-repair.ts` 里 `buildRepairPrompt` 改为复用修复说明段构造函数：`structured-repair.test.ts` 既有用例原样全绿，新用例另断言 `buildRepairPrompt(原提示词, issues, 输出) === 原提示词 + '\n\n' + buildSessionRepairPrompt(issues, 输出)`。

## 6. 开发时的 sha256 核对

「重构没有改变提示词」的核对（开发时一次性做，不做成常驻用例）：

- 改前采样：改动前对同一夹具（内存库 + 一个项目 + 一个账号 + `buildManagerPrompt({store, projectId, text})`）量得 `prompt` 的 sha256 为 `773cd42888106a387d3a7abcf26fe530ed5a228c51211e60ab2b2c443cc74e7e`，25751 字符。
- 重要更正：夹具里的项目 id 与自动创建的成员 id 是运行期随机生成的，会渲染进经营上下文文本，**跨进程的 sha256 没有可比性**（每次运行都不同）。
- 因此最终核对改为同进程逐字比对：在同一进程、同一库上按改动前的装配公式（九段各自原样、近期对话一行由 `collectRecentWindow` 直接拼）重建一份提示词，与重构后的 `buildManagerPrompt().prompt` 比较——**逐字相同**（采样 sha256 `66dba17ec9e49e38a24e4a7198556dd0728d9e129033a087d32dddcf51c77edb`，25751 字符）。唯一的装配差异点（近期对话一行）单独断言了与旧表达式相等。
- 会话车道第一次发送的逐字不变另有一层实测：改动前用假会话端口探得基线第一次发送等于 `[bundle.prompt, '【本回合第 1 次模型调用】…'].join('\n\n')`；期一实现保持这一形状（见「解读与待确认」第 3 条）。

## 7. 数值常量清单（规格 §14 第 12 项：各自有名字，按建议值实现）

| 常量 | 值 | 出处 |
|---|---|---|
| `ROTATE_PROMPT_CHARS`（turn.ts，既有） | `150_000` | 没有占用数据时沿用 15 万字符（§14 第 2 项） |
| `ROTATE_OCCUPANCY_TOKEN_CAP`（turn.ts，新） | `200_000` | 换会话阈值上限 `min(窗口 × 0.5, 200_000)`（§14 第 2 项建议值，请确认） |
| `SUSPECTED_COMPACTION_KEEP_RATIO`（turn.ts，新） | `0.6` | 疑似压缩：used 低于最高占用的 60% 清账（§14 第 3 项，宁可多发，请确认） |
| `LEDGER_MAX_SESSIONS_PER_PROJECT`（turn-ledger.ts，新） | `20` | 每项目只留最近更新的 20 条原生会话（§4.2） |
| `LEDGER_CHANNEL_TRANSCRIPT`（turn-ledger.ts，新） | `'transcript'` | 期一恒为 transcript（§4.2） |
| `STRUCTURED_CLI_RAW_OUTPUT_LIMIT`（cli-runner.ts，既有） | `12_000` | 修复说明里上次原文的上限，沿用（§5.4） |

## 8. 验证命令与结果（实测）

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck          # node + web 两份 tsc 全过
pnpm test bot-turn-ledger bot-turn bot-manager-runtime bot-context bot-conversation bot-runtime bot-manager-handoff bot-turn-mode agent-session-service d5-e-bot-closed-reopen structured-repair
                            # 11 个文件、241 个用例全部通过（其中含本包新增 41 个）
pnpm run build              # 主进程、preload 与 renderer 构建通过
git diff --check            # 无输出（无空白错误）
```

变异检查（开变异前先确认未变异的树全绿、改动全部提交；脚本备份→改→跑→从备份拷回→比对 md5，`finally` 里清备份，子进程显式 PATH；替换用 node 做并断言内容变了）：

| 编号 | 变异 | 抓到它的用例（文件） | 同文件另有的失败数 |
|---|---|---|---|
| M1 | 去掉台账裁剪，每次都发说明块 | A2（bot-turn-ledger.test.ts） | 7 |
| M2 | 送达在 send 之前记账 | A5、H4（bot-turn-ledger.test.ts） | 0 |
| M3 | 首回合也加指引行 | A1（bot-turn-ledger.test.ts） | 5 |
| M4 | 第 2 次迭代仍带经营上下文 | B1（bot-manager-runtime.test.ts） | 1 |
| M5 | 修复仍带原提示词全文 | C1（bot-manager-runtime.test.ts） | 2 |
| M6 | fresh 的换新效果被去掉（服务层不再丢弃已找到的记录、续接不再被 fresh 挡住） | D1（agent-session-service.test.ts） | 2 |
| M7 | `shouldRotateSession` 不看 `contextOccupancy` | D2（bot-turn.test.ts） | 0 |
| M8 | 去掉疑似压缩的清账 | D3（bot-turn-ledger.test.ts） | 0 |
| M9 | 台账只按会话记录 id，不按原生会话 id（存取都固定同一把键） | A4（bot-turn-ledger.test.ts） | 7 |
| M10 | 回声行不随第 2 次迭代发送 | B1（bot-manager-runtime.test.ts） | 1 |
| M11 | 第 2 次调用起不看 `isFirstTurn`，一律只发三段 | B3（bot-manager-runtime.test.ts） | 0 |
| M12 | 对话窗口不按增量，每次发全窗 | H1（bot-turn-ledger.test.ts） | 3 |
| M13 | 新原生会话也只发增量（无台账时增量为空） | H3（bot-turn-ledger.test.ts） | 4 |
| M25 | 按 `isFirstTurn` 而不是台账决定说明块省不省 | A8（bot-turn-ledger.test.ts） | 0 |
| M26 | 对话起点按它在窗口里的位置（起点不在第一页可见集合就当作已在最顶） | H6（bot-context.test.ts） | 0 |
| M27 | 台账不分原生会话（读侧按项目内第一条记录回落） | A4、H7（bot-turn-ledger.test.ts） | 2 |
| M28 | 台账写入不跟 `end_turn` 走，超时/取消也记 | A5（bot-turn-ledger.test.ts） | 1 |

变异后逐文件与 HEAD 比对 md5，全部一致；工作树在变异检查前后都只有本包的已提交改动。

## 9. 未验证范围

- **真实模型与真机**：全部用例用假会话端口与内存库/临时库，未拉起真实引擎、未调用付费服务。规格 §12.2 的真机验收（连发三条 CEO 消息、二次调用、占用换会话、质量对照）由集成方执行；改前基线数字（§2.1）引用规格，本包未复测。
- `stopReason === 'end_turn'` 作为送达口径：各驱动正常结束都归一为 `end_turn` 是读代码得出（codex-app-server-session、cli-resume-session；服务层另有 timeout/cancelled/unknown/error），未真机核对。
- `usage.contextOccupancy` 在会话路径确有值：按 contracts.ts 的字段注释与规格 §13 的说明读代码得出，实现按「可能没有」处理（没有就回落字符估算），未真机核对。
- H6 的「被删了」半边没有测：库里没有删除 bot 消息的 API，只测了「受众变了」半边（起点 id 不在可读集合 → 完整窗口）。两条路径走同一分支。
- 换会话时 `fresh` 打开撞上「回合中」会抛错（服务层既有语义），本包未为它加用例：Manager 的回合由事件租约串行，正常流程不会撞上。
- 台账 20 条保留在「同一毫秒内连续写多条」时顺序不保证（`updatedAt` 精度是毫秒）：用例用显式旧时间戳钉住语义；真机上写入间隔远大于毫秒，被挤掉的条目只会导致一次整包重发，方向安全。

## 10. 解读与待确认

1. **`segments` 回调的 `info` 增加了 `conversationCursor` 字段。** 规格 §5.1 的签名只写了 `{ isFirstTurn: boolean }`；对话增量需要把台账里的「已发到的最后一条消息 id」交给调用方重取窗口，加字段是对该签名的兼容扩展。请确认。
2. **`BotPromptSegment` 增加了可选 `lastMessageId` 字段。** 规格 §5.1 的形状只有 `key`/`text`；对话段用它把「本次窗口最后一条 id」带回回合层，`end_turn` 才记进台账。同样是加法扩展。请确认。
3. **第 1 次模型调用的发送 = 九段 + 调用序号（首回合另有上一段摘要，接在调用序号之后、与既有 buildPrompt 拼法逐字一致）。** 这是实测出的改动前形状，按「只改投递次数，不改信息集合」与 §0「新会话的第一次发送与基线逐字相同」实现。§5.7 的「第 1 次调用」示例没有画出调用序号与摘要两行，按示例省略号处理。请确认。
4. **技能发送记录**：`skillTraces` 语义未动（仍是本回合装配进提示词的技能）。被台账省掉的那一次没有另立「发送记录」——期一里技能块的送达状态只存在于台账的哈希里，AGENTS.md 要求的推荐/发送/实际读取区分在期一没有新的落点。
5. **原生会话 id 为空时不读也不写台账**，整包照发（§4.2「对不上就全量」的落地）。驱动不给原生 id 的会话永远整包，少发不生效但方向安全。
6. **台账 JSON 形状**：`项目 id → 会话记录 id → 原生会话 id → { blocks, lastMessageId, updatedAt }`。结构不对按**整份**空台账处理（不逐条降级），退化只会整包重发。
7. **疑似压缩在 `rememberSend` 里检测**（动作模式与会话路径共用）：动作模式自己不写台账块，但压缩清账对它同样生效——动作回合的发送也会推进占用缓存，回落照常清账。
8. **回声行的确切文本**取 §5.7 示例（「只返回一个 JSON 对象，不要输出任何其他内容。」句号结尾），与输出约定块首行（冒号结尾）不同字；指引行逐字取 §5.7。
9. **回合内换会话的例外**按 §5.3 实现：`isFirstTurn` 为真的第 2 次调用重新传九段再接历史与调用序号；此时对话段走新会话的完整窗口（新记录没有台账），首回合摘要照带。
10. **文件落点与 §10 的建议表有两处偏差**：D3（疑似压缩清账）放在 bot-turn-ledger.test.ts 而非 bot-turn.test.ts——它的断言需要 segments 装配；H6 的窗口级用例放在 bot-context.test.ts（规格 §10 已建议），H1–H4、H7 的回合级用例与 A/B/C/E/F 一起放在 bot-turn-ledger.test.ts。
11. **换会话阈值与 60% 回落比例**按 §14 第 2、3 项的建议值实现（常量名单见 §7），真机对照后要调只改常量。
12. **`saveSessionLedgerDelivery` 在没有任何待记内容时不写库**（一次 send 至多写一次；没有就不写），修复发送（不带说明块、不带对话）因此不产生第二次写。

## 11. 复核记录（集成方，2026-12-26）

在工人交付的头 `ebaa644` 上做的，都是实际运行：

- 重跑 `pnpm run typecheck`、`pnpm run build`（在 `ebaa644` 上都通过）、`git diff --check`（干净）；任务书的 11 个定向文件全过。第一次重跑时已经加上了 C3，所以看到的是 242 条（工人的 241 条加 1 条）；后来在未变异的树上排除 R1、R2 再跑一次，同样是 242 条全过。
- 通读五个源文件的改动与全部新增用例。既有用例的改动只有 `bot-context.test.ts` 的 `seedMessage` 夹具（返回 id、新增可选 `audience`，缺省仍是 `team`），没有断言被放宽，没有新增跳过标记，新增行里没有本机路径与真实 id。
- 独立做了 12 个变异（N 组；备份 → 改 → 跑 → 拷回 → 比对 md5，还原后全绿），全部被抓到，见下表。
- 核过两件容易出事的地方（读代码）：`app_settings` 的加载器只读它自己那两个键，台账这个键不会串进应用设置；`skillTraces` 在非测试代码里只被赋值与返回，没有落库的「发送记录」，所以被台账省掉的那一次不会留下一条「已发送」的假记录。

复核中追加的修正（`100b10e`）：

1. **修复之前回合内换了会话时，修复不再只发两段。** 这是本包引入的回归。会话车道的修复只发回声与修复说明，而修复那次 `runBotTurn` 会重新打开会话：第 1 次发送把占用顶过换会话阈值时，这次打开会先换会话，两段就发进了一条什么都没收到过的新会话，模型不知道在修什么。改动之前修复带原提示词全文，新会话也修得了。现在修复的装配也看 `isFirstTurn`：为真时按 §5.3 的例外先发九段、历史与调用序号，再接修复说明；这次带上的说明块照常记进新会话的台账。用例 C3 在未修时先复现（发送以平台规则开头、不含五个说明块），修后通过。规格 §5.4 需要补上这一条例外。

补的用例（`49f6081`），不改实现：

2. **Manager 自己的对话增量接线原先没被钉住。** H1–H4、H7 走的是 `runBotTurn` 加一份测试里照着 Manager 写的装配函数；`manager-runtime.ts` 里「按台账起点重取对话、把新的最后一条 id 带回、没有新消息整段不发」这三处真实接线，只有一条夹具很弱的用例经过（窗口里只有一条消息，完整窗口与增量正好相同）。补了 R1（连续三个回合，每回合只带上一回合之后的新消息，台账起点跟着管家自己的回复前移）与 R2（没有新消息时不带对话段，对话进度不动）。实测：把这三处分别改坏（下表 N5、N7、N3），任务书的 11 个文件在排除 R1、R2 之后 242 条全绿；带上 R1、R2 之后都被抓到。R2 的「没有新消息」是把失败提示改到别的会话键上模拟的，因为真实的 Manager 回合成功与失败收场都会往项目聊天里追加一条消息。

| 编号 | 变异 | 抓到它的用例 |
|---|---|---|
| N1 | 输出约定块自己发的时候也补回声行 | A1（另有 A4、A6 与一条纯函数用例） |
| N2 | 疑似压缩的那一次也把待送达记进台账 | D3 |
| N25 | 回合层不把台账里的对话起点交给调用方 | R1、R2 |
| N5 | Manager 装配无视起点，每次发装配时的完整窗口 | R1、R2（补之前存活） |
| N7 | 重取的对话段不带最后一条 id | R1（补之前存活） |
| N3 | 没有新消息仍发完整窗口 | R2（补之前存活） |
| N9 | 修复一律只发两段 | C3 |
| N13 | 每项目保留 21 条 | 「每个项目只留最近更新过的 20 条」 |
| N14 | 回落比例改成 0.9 | 「回落正好四成不算压缩」 |
| N15 | 走到起点只跳过那一条，继续往旧翻 | H1、H4、H7 与 bot-context 的两条 H6 |
| N17 | 指引行挪到发送末尾 | 纯函数「紧跟平台规则加指引行」 |
| N18 | 平台规则与回声行之间空一行 | 同上与「只有三段」 |

修正后的验证（`49f6081` 上，全部实际运行）：类型检查通过；11 个定向文件 244 条全过（工人的 241 条加 C3、R1、R2）；构建通过；`git diff --check` 干净。全量回归由集成方在集成分支上跑，本包没有跑。

复核时认可、没有改的：

- 解读 1、2（`segments` 回调的 `info` 加 `conversationCursor`、对话段加 `lastMessageId`）：认可。§5.8 的增量起点必须由回合层交给调用方、再由对话段带回，两处都是加法，不影响其它调用方。
- 解读 5（原生会话 id 为空时不读也不写台账）：认可，方向是多发。
- 解读 7（压缩的推断放在动作模式与会话路径共用的 `rememberSend` 里）：认可。动作回合不写台账块，清账对它只是多一次整包。
- 解读 9（回合内换会话的第 2 次调用重新传九段）：与 §5.3 一致。第 1 条修正把同一条例外补到了修复上。
- 解读 3、6、8、10、11、12：与规格或既有行为一致，无需改动。

已知边界（读代码得出，没有改）：

- **应用关闭期间引擎压缩过，检测不到。** §5.6 的推断以本进程见过的最高占用为基线，重启后的第一次发送只建立基线、不做比较。这段时间里如果引擎压缩了，台账仍有「已送达」记录，常驻块会被省掉，直到下一次换会话或块内容变化。可行的补法是台账条目记下送达后的占用，续接后的第一次发送低于它的 60% 就清账；这要改 §4.2 的条目形状与 §5.6，待 CEO 定。
- `assembleSegmentsForSend` 在调用方只传说明块且全部已给过时会装配出空文本。Manager 的装配永远带没有键的段（平台规则、CEO 这条消息、调用序号），到不了这里。
- H6 的「被删了」半边仍然没有测（工人已写明原因）。
- §12.2 的真机验收没有做：连发三条 CEO 消息看第二次发送的体积与回复质量、占用过阈值后的换会话、真实引擎下 `stopReason` 是否归一为 `end_turn`、`usage.contextOccupancy` 是否有值。
