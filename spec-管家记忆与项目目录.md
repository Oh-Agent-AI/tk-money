# Spec：管家上下文与记忆、Agent 会话标题、项目目录

> 版本 v0.2 · 2026-12-14 · 状态：设计稿，待 Bear 审阅，尚未实施
> 承接：[Bot spec v0.4](spec-项目Bot.md)（§6.4 上下文、§7 记忆）· [Agent 会话层落地设计 v0.2](docs/agent-session-rollout-design.md)（§4.5 换会话、§12 第 4 条）· [设计说明：敏捷开发 + OKR 管理项目制](设计说明-敏捷开发与OKR管理项目制.md)（§12 对记忆用途的修正）
> 调研依据：Orca 源码（本机克隆 `C:\Users\gold3\Code\orca`，2026-12-14 工作区，路径相对该目录）、ZCode 安装包（`resources/glm/zcode.cjs`，2026-12-07 构建）、OpenClaw、Hermes 等官方文档和 Hermes 源码（2026-12-14）、本机实测。出处见附录 A，实测与未测项见附录 B。
> 文中的「现状」按 2026-12-14 的工作区核对：`feat/ui-orca-zcode-layout` @ `db48b98`，加上尚未提交的 Agent 会话重建。
> 第 0 节是结论，第 12 节是需要 Bear 决定的事。
> v0.2 补了检索的决策规则（第 7 节：分词和向量现在都不做）和 Hermes 的调研（3.4），出处与实测见 3.3、3.5、附录 A、附录 B。待决策的事项多了一条（第 12 节第 9 条）；6.5 多了一条记忆用量的显示。

## 0. 一页结论

管家的对话现在没有真正的记忆：每回合重发最近 20 条对话，超过窗口一半就换一条新会话，20 条以前的内容在换会话、切 Agent 之后都不复存在。项目目录的数据模型已经有了，但创建时不问、`MEMORY.md` 建完没人读写、所有 Agent 都在空的临时目录里工作。

本稿把这三件事补齐，原则只有一条：**事实在应用的数据库里，Agent 只负责理解和表达；要跨越会话保留的东西，必须在换会话之前写到数据库或文件里。**

| 部分 | 做法 | 向谁学 |
|---|---|---|
| 管家上下文 | 会话的第一回合带最近 20 条对话，之后每回合只带事实、项目记忆和新消息 | Agent 会话层设计 §12 第 4 条 |
| 会话摘要 | 快到换会话的线时，先让 Agent 把这段对话总结成一段话存库；新会话的第一回合带上它 | ZCode、OpenClaw 的「压缩前先落盘」 |
| 项目记忆 | 一条一句话，只有 CEO 和复盘能写；每回合进对话提示词，并导出成项目目录里的 `MEMORY.md` | Bot spec §7、ZCode 的索引、Letta 的记忆块 |
| Agent 会话标题 | 加 `title` 和 `title_source` 等列；默认取第一条消息，回合结束后让 Agent 起一个名，CEO 可以改名 | Orca、ZCode |
| 项目目录 | 创建时可选一个目录；里面放 `MEMORY.md`、给 Agent 的指路文件、素材副本和 Agent 会话的工作目录 | Orca 的工作区目录 |
| 历史检索 | 现在不做。要做时按「子串匹配 → 应用侧双字索引 → 向量」逐级来，不引入分词库 | Anthropic、OpenClaw、Claude Agent SDK |

数据库升到 v12，一次把要加的列都加上。

## 1. 范围

### 1.1 目标

| # | 目标 | 对应的问题 |
|---|---|---|
| 1 | 换会话、切 Agent 之后，管家仍然知道之前定过什么、进行到哪 | 「上下文窗口大小如何管理？超长的会话如何唤起记忆？」 |
| 2 | CEO 交代的事和复盘经验能被管家记住，CEO 看得见、改得了 | Bot spec 第 2 波（未开始） |
| 3 | Agent 会话的标题尽量是 Agent 起的名，取不到时用第一条消息 | 「标题是不是可以通过 Agent 的 session 数据获取？兜底使用第一条用户消息」 |
| 4 | 项目有一处放资料的地方，CEO 找得到，Agent 读得到 | 「project 创建时是不是应该指定一个目录？」 |

### 1.2 非目标

- 自动向量检索、自动整理或归档记忆。
- 让管家自己写记忆。Bot spec §7.1 和 §10 的规定不变（见 6.3）。
- 在同一条 Agent 会话里切换 Agent。会话与创建时选的 Agent 绑定，这点保持现状。
- 替 Agent 会话管理上下文。Agent 会话里的压缩交给各家 Agent 自己做。
- 执行任务（调研、创意、合规）的输出目录迁进项目目录。本稿只迁 Agent 会话的工作目录。
- 迁移已有项目，或清理 Agent 自己留存的原生会话副本。

## 2. 现状（2026-12-14，按代码核对）

### 2.1 管家上下文

- 每条消息都重新拼一份完整的提示词：项目事实、最近 20 条对话（每条截到 300 字）、本条消息、输出约定（`src/utility/bot/context.ts`、`conversation.ts`）。没有差量机制。
- 常驻会话（DSH、Codex、MiniMax Code）里，这些提示词会全部留在原生会话的上下文里。第 N 回合时，同一段「最近 20 条」在上下文里约有 N 份。
- 换会话的规则：上下文超过窗口一半就换（`src/utility/bot/turn.ts`）。Codex 按驱动报告的用量判断；DSH 不报用量，按累计提示词 15 万字符估算。换出来的新会话仍然按「最近 20 条」重建。
- 切换 Agent 就是另一条原生会话（会话按运行时区分），同样按「最近 20 条」重建。所以能随时切，但切换前的长对话不在了。
- 制定计划的提示词不带最近对话，以硬数据为准。本稿不改它。

### 2.2 记忆

- `project_memory` 表：复盘经 CEO 确认后写入（`src/utility/okr/review.ts`），只在目标面板的「记忆」一节显示。它不进任何提示词。
- `MEMORY.md`：建项目时按模板写一次（`src/utility/db/projects.ts`），之后没有任何代码读写。
- Bot spec 第 2 波（记忆的增、改、删，「记住：…」，进入对话提示词）未开始。`ProjectMemoryEntry` 里还没有 `source` 字段。

### 2.3 Agent 会话

- 已重建（未提交）：左侧会话列表，标题取第一条用户消息的第一行，最长 40 字；点开加载历史，再发消息即续接；可删除。
- 会话与创建时选的 Agent、模型绑定，选择器在已有会话里只读。
- 存储：`agent_sessions` 加 `agent_session_events`，事件流全量落库；每条会话记一个 `native_session_id`。
- 各家 Agent 的原生会话有没有标题、能不能通过接口拿到，实测结果不同（附录 B）：四家里只有 MiniMax Code 能直接拿到。

### 2.4 项目目录与 Agent 的工作目录

- `Project` 已有 `assetRootDir` 和 `memoryPath`；`CreateProjectInput.assetRootDir` 可选。不传时在应用数据目录下建 `projects/<项目id>/{assets/, MEMORY.md}`。
- 新建项目的对话框不问目录（`src/renderer/src/components/shell/CreateEntityModal.tsx`），渲染层和 IPC 都没有引用这两个字段。
- 导入素材只登记原文件的路径和校验值（`ASSETS_IMPORT`），不往项目目录拷贝。
- Agent 的工作目录都是临时目录，里面除了日志什么都没有：
  - Agent 会话：`<数据目录>/agent-sessions/<会话id>`（`agent-session/service.ts`）
  - 管家的一次性调用与计划预览：`<数据目录>/runs/<调用id>`
  - 任务执行：`<数据目录>/runs/<运行id>`

## 3. 调研结论

### 3.1 Orca：上下文归 Agent

- 每回合只发新消息，从不重发历史；压缩也交给 Agent（`/compact`、Codex 的 `thread/compact/start`），Orca 自己不做摘要。
- 切换 Agent 时，旧的原生会话不再续接；下一条消息前面拼一段预算内的对话摘录（最多 3.6 万字符，单条消息和单个工具输出各 8 千），不是摘要。还没发送就切回来，会恢复原来的原生会话。
- 记忆不做自动注入。AI Vault 扫描各家 Agent 留在磁盘上的历史会话，建 SQLite 全文检索索引；由用户点「继续」或「分叉」，把一段有限的历史带给 Agent。
- 会话标题由 Orca 自己起：先写入种子（首条消息截 48 字），首条消息发出后让同一个 Agent 做一次只起名的请求（失败 2 秒、4 秒各重试一次），最终失败就保留种子。用户改过名就不再覆盖；Agent 那边有名字就采纳，并把自己起的名字写回 Agent。
- 存储两层都有：自己的 SQLite 存完整对话，界面从这里渲染；另有一条指向各家原生会话的链，每次续接多一环。删除只删自己的记录。

### 3.2 ZCode：压缩对话，记忆放在系统提示词里

- 清旧工具结果：用到窗口的 90%，或上一轮结束超过 60 分钟，就把较早的读、搜、改工具的结果换成一行占位，只留最近 5 组，至少省 256 token 才做。
- 自动摘要：阈值是「窗口 − 输出预留 − 1.3 万」，20 万窗口下是 16.6 万（83%）。摘要按固定 9 段写（请求与意图、关键概念、文件与代码、错误与修复、已解决的问题、全部用户消息、待办、当前工作、下一步），安全约束逐字保留，最近一段消息保留原文。连续失败 3 次熔断。
- 模型报上下文超限时，压缩后重发。
- 存档从不删：压缩只改变发给模型的内容。
- 记忆是文件：`MEMORY.md` 是索引，放进系统提示词，每次会话开始和每次压缩后重新注入；一行一条、约 200 字，总量上限 2.5 万。细节在主题文件里，Agent 需要时自己读，自己按规则写。没有自动检索。

### 3.3 OpenClaw、ChatGPT、Claude、Letta：共同的做法

- 到 85% 左右才摘要，最近一段保留原文，摘要按固定结构写（OpenClaw 也是 9 段：目标、待回答、进行中、下一步、已完成、决定、约束、精确标识、未验证）。
- 压缩之前先跑一个静默回合，提醒 Agent 把该记的写进文件（OpenClaw 在阈值前 4000 token 触发）。Claude 在清工具结果之前也会自动提醒保存重要信息。
- 记忆分两层：小而常驻的精选层（`MEMORY.md`、ChatGPT 的「已保存的记忆」、Letta 的记忆块），加大而可查的库（每日笔记、「引用聊天历史」、归档记忆）。常驻层每回合都在，库里的事按需查，查到的少量注入。
- 用户看得见、删得掉。
- 检索不是默认配置。OpenClaw 不配 embedding 服务时只用关键词检索，向量是可选项；Anthropic 的说法是知识库不到 20 万 token（约 500 页）就直接整段放进提示词，不需要 RAG。
- 先关键词，后向量。Anthropic 建议先让 Agent 自己查（grep 一类），语义检索只在需要更快、更多变化时才加（见第 7 节）。

### 3.4 Hermes：Agent 自己写记忆，历史用关键词搜

Hermes Agent 是 Nous Research 的开源个人助理，Python 写的，v1.0 是 2026-12-12 前后才发布的（附录 B）。它的做法和上一组是同一路，有三个自己的特点：

- 记忆是两个有上限的文件：`MEMORY.md`（Agent 的笔记，2,200 字符，约 800 token）和 `USER.md`（用户画像，1,375 字符），会话开始时整体注入系统提示词，会话中途写的不进本会话。写入超过上限会报错，由 Agent 自己合并或删条目后再写；用到 80% 时提示词头部会提醒它先整理。记忆文件本身不做检索。
- 历史用关键词搜：所有会话存在一个 SQLite 库里，Agent 用 `session_search` 工具查（FTS5，文档写约 20 毫秒，不调模型，返回原消息）。压缩之前的原消息也留在库里，搜得到。
- 压缩线是窗口的 50%，与本稿 5.2 换会话的线相同。压缩时中间的轮次被总结，开头 3 轮和最近 20 轮保留原文；做总结的模型可以换成更便宜的。

中文检索它没有用分词库，也没有用向量。读它的源码（`persistence/sqlite/conversation/_store/search.py`）：查询里每个中文词都满 3 个字才走三字索引，否则退回逐行子串匹配（`LIKE`）。三字索引是它库里最大的一张表，源码注释写约为其他索引的 2.6 倍，所以只给非工具消息建。

接入方式：`hermes acp` 把它作为 ACP 服务运行，Orca 就是这样接的（附录 A）。它要 Python 运行时和一个常驻的 gateway 进程，模型要另外配置服务商。

### 3.5 取与不取

| 做法 | 来源 | 本稿 | 理由 |
|---|---|---|---|
| 上下文归 Agent，每回合只发新消息 | Orca | 部分采用 | 管家要随时切 Agent，事实必须来自数据库。所以事实每回合都带，对话历史只在新会话的第一回合带 |
| 临近上限才摘要，最近一段留原文 | ZCode、OpenClaw | 采用 | 换会话前先生成摘要；最近 20 条仍然原文保留 |
| 压缩前先落盘 | OpenClaw、Claude | 采用 | 摘要在换会话的线之前生成，不等换会话那一刻 |
| 管家自己写记忆 | ZCode、OpenClaw | **不采用** | Bot spec §7.1、§10：记忆只有 CEO 和复盘能写。摘要不是记忆，见 6.3 |
| 清旧工具结果 | ZCode、OpenClaw | 不采用 | 管家第一期不用工具，没有可清的东西 |
| 全文检索历史会话 | Orca、OpenClaw | 第 5 步，默认关 | 先看摘要和记忆够不够；真实语料只有 50 条。Orca 的分词器写法查不到句中的中文词（附录 B），要做也不能照搬 |
| 检索先关键词、后向量 | OpenClaw、Anthropic、Claude Agent SDK | 采用（第 7 节） | 向量要额外的服务，还会漏掉精确匹配。按「子串匹配 → 双字索引 → 向量」逐级来，不引入分词库 |
| 中文：每个词满 3 个字走三字索引，否则逐行匹配 | Hermes | 第 7 节第 2 级改用双字索引 | 两字词是最常见的中文词，三字索引查不到，Hermes 只能让它们退回逐行匹配 |
| Agent 自己写记忆，写满就报错让它自己合并 | Hermes | **不采用** | Bot spec §7.1、§10 不变。可取的一点：记忆区快满时要让写的人看得见（6.5） |
| 压缩后原消息留在库里，按需用关键词查 | Hermes、Orca、OpenClaw | 原则采用（存档不删，已是这样），工具不做 | 管家第一期没有工具；检索见第 7 节 |
| 压缩线 50%，开头 3 轮和最近 20 轮保留原文 | Hermes | 线相同（5.2）；开头几轮不取 | 项目背景已由项目事实和项目记忆每回合带着 |
| 把 Hermes 接进来当一个引擎 | Orca 的接法 | 不做 | 本机没有装；要 Python 运行时、常驻的 gateway 和模型服务商；v1.0 才发布两天，ACP 在一次重写中断过（Orca 的注释） |
| 自己起标题，用户改名优先 | Orca、ZCode | 采用 | 四家 Agent 里只有一家能通过接口给出标题 |
| 完整对话存自己的库，存档不删 | Orca、ZCode | 已是这样 | `bot_messages`、`agent_session_events` 都存全量 |
| 指向原生会话的链 | Orca | 不采用 | 对话以 tk-money 的记录为准，原生会话只用来续接。续接失败时带摘录（8.4） |
| 工作单元是一个目录 | Orca | 采用 | 字段已有，接通即可 |

## 4. 总体设计

```
项目目录（CEO 选，或应用数据目录下的默认位置）
├── MEMORY.md        项目记忆的导出：管家读，Agent 会话也读
├── AGENTS.md        给 Agent 的指路文件：告诉它项目记忆和素材在哪
├── assets/          素材副本（导入时勾选才拷贝）
└── sessions/        Agent 会话的工作目录，一会话一个子目录

应用数据库（事实的来源）
├── tasks / approvals / objectives …   结构化事实，每回合都带
├── project_memory                     项目记忆，只有 CEO 和复盘能写 → 导出成 MEMORY.md
├── bot_messages                       管家对话全量，不删；其中 kind = summary 的行是会话摘要
└── agent_sessions / agent_session_events   Agent 会话全量，不删
```

管家的一条长对话由若干段原生会话组成。每段开始时带「事实 + 项目记忆 + 最近 20 条 + 上一段的摘要」，过程中只带事实和项目记忆，快满时先生成这段的摘要，再换下一段。

## 5. 管家上下文

### 5.1 每回合带什么

| 会话里的位置 | 项目事实 | 项目记忆 | 最近 20 条对话 | 上一段的摘要 | 本条消息 |
|---|---|---|---|---|---|
| 第一回合 | 带 | 带 | 带 | 有就带 | 带 |
| 之后的回合 | 带 | 带 | 不带（原生会话里已有） | 不带 | 带 |

- 「第一回合」指这条原生会话收到的前一条消息为零：新建、换会话、应用重启、切换 Agent 之后的头一条都算。判别办法是在 `runBotTurn` 现有的会话占用缓存里记一个回合数。
- 项目事实每回合都带，因为它会变（任务状态、审批、评分）。输出约定里加一句：项目事实以本回合的上下文为准，之前回合里出现过的数字可能已经变了。
- 制定计划的提示词不变。

### 5.2 什么时候换会话

规则不变：上下文超过窗口一半就换（Codex 按用量，其余按累计 15 万字符估算）。去掉重复之后，每回合的增量从「20 条对话加事实」降到「事实加一条消息」，换会话的次数会明显减少。

### 5.3 换会话之前先生成摘要

- **触发**：一段会话里，占用达到换会话线的 80%，且这段会话已经不少于 4 回合，在当前回合结束后在后台做一次，每段最多一次。
- **谁做**：这段会话自己的 Agent，在同一个原生会话里发一次只做总结的请求，不占 CEO 这条消息的等待时间。界面上显示「正在整理这段对话」。
- **总结什么**（不超过 500 字，只返回 JSON）：
  1. CEO 的要求和决定
  2. 已确定的目标和约束（预算、时间、账号、SKU）
  3. 进行中的事和下一步
  4. 还在等 CEO 回答的问题
  5. Agent 提过、被 CEO 否定的做法
- **存哪**：`bot_messages` 的一行，`kind = 'summary'`，`generatedBy` 记「Agent · 模型」。对话流里显示成一条细分隔行：「以上对话已整理为摘要（由 Codex · 默认模型 生成）」，点开可看。
- **新会话的第一回合**带上最近一条摘要，前缀写明：「以下是上一段对话的摘要，由 Agent 生成，仅供参考；事实以项目上下文为准」。
- **接着上一段写**：总结的请求里带上上一段的摘要（如果有），新的摘要把它仍然有效的要点并进来。这样不管换了多少次会话，最新的一条摘要始终覆盖整段对话的脉络，不会只记得最后一段。
- **失败怎么办**：超时（30 秒）或结果不可用时不重试。换会话照常进行，分隔行如实写「这一段没有生成摘要（原因）」，新会话只带最近 20 条。绝不为了摘要挡住 CEO 的消息。
- **一次跳过线的情况**：某个回合直接越过了换会话线、来不及生成摘要时，同样按上面的办法处理。

### 5.4 切换 Agent

新 Agent 的第一条消息按第一回合的规则走：事实、项目记忆、最近 20 条、最近一条摘要。旧 Agent 的原生会话不动，闲置 10 分钟后由现有机制回收。

## 6. 项目记忆

### 6.1 条目

一条记忆就是一句话，不超过 200 字，带来源和时间（Bot spec §7.1）。

| 来源 `source` | 谁写 | 怎么写 |
|---|---|---|
| `ceo` | CEO | 在 Bot 设置面板里添加；或在对话里以「记住：」开头发一条消息 |
| `retro` | 复盘 | CEO 确认复盘后写入（现状） |

### 6.2 使用

- **对话提示词**：最近 30 条，合计不超过 2000 字，每条标来源和日期（Bot spec §7.2）。
- **制定计划**：本稿不改。复盘经验是否进计划提示词，按设计说明 §12 的修正另行实施。
- **`MEMORY.md`**：应用在每次记忆变化、项目事实变化时重新生成，放在项目目录里。它是导出，不是来源：文件开头注明「在这里手动修改不会同步回应用」。
- **Agent 会话和执行 Agent**：不自动注入。Agent 的工作目录在项目目录之下，`AGENTS.md` 指路，它们需要时自己读 `MEMORY.md`。

`MEMORY.md` 的样子：

```markdown
<!-- 由 tk-money 根据「记忆」列表生成。手动修改不会同步回应用，请在应用的 Bot 设置里增删。 -->
# 童鞋爆款视频 — 项目记忆

- 市场：SEA　品类：童鞋
- 日预算上限：$80　月预算上限：$2000
- 更新时间：2026-12-14

## CEO 交代
- （2026-12-08）……

## 复盘经验
- （2026-12-12，第 3 个周期）……

## 禁用表达与合规红线
- 严禁夸大功效、虚构剧情或直接复用竞品原片画面。
```

### 6.3 摘要不是记忆

| | 项目记忆 | 会话摘要 |
|---|---|---|
| 谁写 | CEO、复盘 | Agent 生成，系统存档 |
| 能不能改 | CEO 能增、改、删 | 不能改 |
| 算不算事实 | 算 | 不算，只作线索 |
| 进不进新会话 | 进 | 进，带「仅供参考」的说明 |
| 进不进计划提示词 | 按 Bot spec §7.2 和设计说明 §12 | 不进 |

所以「Bot 不能写记忆」（Bot spec §10）没有被突破：管家写出来的是对自己这段对话的总结，CEO 看得见，改不了也删不了，也不会被当成事实。

### 6.4 「记住：」

- 只认消息开头的「记住：」或「记住:」这几个字符，后面的内容原样存为一条 `ceo` 记忆，然后出一张系统卡片「已记住」。不调用模型，也不做任何语义判断。管家处于任何状态（空闲、制定计划中、执行中、暂停中）都接受。
- 冒号后面是空的，出卡片「要记住的内容是空的」，不保存。
- 这是界面上的一条命令，不是对自然语言的分类，与 Bot spec §6.1「只经主 Agent 理解消息」不冲突。

### 6.5 界面

- Bot 设置面板加「记忆」一节（Bot spec §7.3）：列表、新增、编辑、删除。
- 这一节显示「带进提示词的记忆：N 条 / 2000 字」。合计超过 2000 字时，旧的条目不进提示词（6.2），要让 CEO 看得见。Hermes 在用到 80% 时提醒 Agent 先整理，是同一个意思（3.4）。
- 目标面板里现有的「记忆」一节不变，读的是同一份数据。
- 设置 → Agent：一个开关「换会话前让 Agent 整理这段对话」，默认开。

## 7. 历史检索（第 5 步，默认不做）

**分词和向量检索现在都不做。** 依据和升级条件如下。

**现在的体量用不着。** 两个项目的管家对话一共 50 条、3,908 字，比一条提示词还短（附录 B）。Anthropic 的说法是知识库不到 20 万 token（约 500 页）就直接整段放进提示词，不需要 RAG。摘要（5.3）和项目记忆（第 6 节）两层建好之后，再看还缺不缺。

**业界的默认是关键词，向量是可选项：**

- OpenClaw 不配 embedding 服务时只用关键词检索（SQLite FTS5 的 BM25）；设 `provider: "none"` 就是有意只用关键词。
- Anthropic 建议先让 Agent 自己查（grep 一类），语义检索只在需要更快、更多变化时才加。Claude Agent SDK 的文章说语义检索「通常更快，但更不准、更难维护、更不透明」。
- 向量会漏掉关键词能查到的东西。Anthropic 自己的数据：向量检索会漏掉精确匹配，错误码 `TS-999` 这类。一份金融文本加表格的基准（T2-RAGBench，23,088 个查询）里，BM25 的 Recall@5 是 0.644，text-embedding-3-large 是 0.587，差距来自公司名、代码这类精确词。
- 两者合起来最好（Anthropic：检索失败率从 5.7% 降到 2.9%），所以下面第 3 级是在关键词之上加向量，不是换成向量。
- Hermes 也没有用分词库和向量：中文查询里每个词都满 3 个字才走三字索引，否则退回逐行匹配（3.4）。

管家第一期没有工具，所以不是让 Agent 自己 grep，而是应用在发消息前查好，带进提示词。

**升级路线。** 满足条件才进下一级，每一级都先在真实数据上量：

| 级 | 什么时候做 | 做法 | 新增依赖 |
|---|---|---|---|
| 1 | Bear 发现管家答不上更早的对话，而摘要和记忆都补不上 | 发消息前，用这条消息在最近 20 条之外的 CEO 消息里做子串匹配（`LIKE`），取最近 3 条、合计不超过 600 字，作为「更早的对话（仅作线索）」带进提示词 | 无 |
| 2 | 第 1 级在真实数据库上一次查询超过 100 毫秒。实测 10 万条约 300 万字时是 50–84 毫秒，所以多半到不了这一级 | 应用在入库时把中文按双字切开、英文和数字按整词切开，建 FTS5 索引。两字词 1–2 毫秒，命中与 `LIKE` 一致 | 无 |
| 3 | 真实的查询记录证明「换了说法就找不到」常发生 | 在第 2 级上加向量，两种结果合并 | 一个 embedding 服务。属于真实的外部调用，默认关，模拟和真实分开 |

**不引入分词库（jieba 一类）。** 在 tk-money 里它要作为原生扩展随 Electron 打包；新词、产品名切错了会直接查不到。双字索引没有这两个问题，也不需要额外的库。

**SQLite 自带的两种分词器不能直接用。** 默认分词器把一整句中文当成一个词：Orca 用的写法（`unicode61 tokenchars '_.-/+'`）下，「分镜脚本已完成」这句话里查「分镜」是 0 条。三字分词器要求查询至少 3 个字，查「分镜」也是 0 条（附录 B）。

## 8. Agent 会话

### 8.1 绑定

保持现状：会话与创建时选的 Agent、模型绑定，中途不能换。要换 Agent 就新建一条会话。

### 8.2 标题

显示时的优先级：**CEO 改的名 > 起的名（本稿让 Agent 起的，或引擎自己给的）> 第一条消息**。

| `title_source` | 什么时候写 | 说明 |
|---|---|---|
| `first_message` | 第一条用户消息落库时 | 第一条消息的第一行，最长 40 字（现状） |
| `model` | 第一回合成功结束后 | 同一条原生会话里发一次只起名的请求：「用不超过 20 个字概括这段对话的主题，只输出标题本身」。超时 15 秒或结果不可用就保持原样，不重试 |
| `agent` | 引擎能免费给出原生会话的标题时 | 目前只有 MiniMax Code 的 `session/list` 带 `title`。已有 `model` 标题时不覆盖 |
| `user` | CEO 在会话标题上就地改名时 | 之后任何来源都不再覆盖 |

- 起名在回合结束后的后台做，不增加 CEO 等待回复的时间。设置里一个开关「让 Agent 给新会话起标题」，默认开。
- 会话标题沿用同一个就地编辑样式（Enter 保存，Esc 取消）。
- 已有的会话在升级时按第一条消息回填 `title`。

### 8.3 存储与删除

- 对话以 `agent_session_events` 为准，全量保存，不删。原生会话只用来让 Agent 接得上。
- 删除会话时删 tk-money 这边的记录和工作目录。Agent 自己留存的副本不删（例如 DSH 在 `~/.dsh/sessions` 下按工作目录存的文件）。确认框里写明这一点。

### 8.4 续接失败时带摘录

续接旧的原生会话失败、Agent 另起了一个新会话时，Agent 是空白的，而界面上还显示着历史。这时在下一条消息前面带上这段会话之前的对话摘录：只有 CEO 的话和 Agent 回复的文字，从最近的往前取，每条不超过 2000 字，合计不超过 8000 字，开头注明「以下是你在这个会话里之前的对话，你现在在一个新的会话里」。界面上的状态行写「已在新会话中继续」。

## 9. 项目目录

### 9.1 创建时选目录

- 新建项目的对话框加一项「项目目录」，可选：填路径，或点「选择」打开系统的目录选择框。
- 不选就用现在的默认位置（应用数据目录下 `projects/<项目id>`），对话框里写明这个位置。
- 选的目录不为空、且里面没有 `MEMORY.md` 时提示：「这个目录里已经有其他文件，tk-money 只会在里面新增 `MEMORY.md`、`AGENTS.md` 和子目录」。
- 创建前验证：必须是绝对路径，并且可写（写一个临时文件再删掉）。不可写就报错，不创建项目。

### 9.2 目录里有什么

| 路径 | 谁写 | 说明 |
|---|---|---|
| `MEMORY.md` | 应用 | 6.2。每次记忆或项目事实变化时重新生成 |
| `AGENTS.md` | 应用，只写一次 | 不存在时才写；已有就不动（目录可能本来就是一个代码仓库）。内容只有几行：这是哪个项目的目录，项目记忆在 `./MEMORY.md`，素材在 `./assets/`，请先读记忆 |
| `assets/<年-月>/` | 应用 | 导入素材时勾选「同时拷贝一份到项目目录」才拷贝，登记的是副本的路径。不勾选就是现状（只登记原路径） |
| `sessions/<会话id>/` | 应用 | Agent 会话的工作目录。旧的会话仍在原来的位置（见 10.1 的 `work_dir`） |

### 9.3 之后

- Bot 设置面板加一行「项目目录」：路径、「打开」（用资源管理器打开）、「更换」。
- 目录被删掉或移走时：启动后发现项目目录不存在，状态栏出一条提示，设置里那一行标红并提供「更换」。Agent 会话启动前再检查一次，不存在就报错，不悄悄重建到别处。
- 已有的项目不变：目录仍在默认位置，已有会话仍用原来的工作目录。

## 10. 数据与接口

### 10.1 数据（schema v12）

迁移 `memory_titles_and_workdir_v12`：

| 表 | 变化 | 字段 |
|---|---|---|
| `agent_sessions` | 加列 | `title`（可空）、`title_source`（默认 `first_message`）、`title_updated_at`、`work_dir`（这条会话实际使用的工作目录） |
| `project_memory` | 加列 | `updated_at`。`source` 在 v8 已经加上（默认 `retro`），只是写入方和类型里都没有体现，这次补上 |
| `bot_messages` | 不改结构 | 新增 `kind = 'summary'` 的行 |

- 已有的 `agent_sessions` 行：`title` 按第一条用户消息回填；`work_dir` 回填为旧路径 `<数据目录>/agent-sessions/<id>`，这样旧会话还能在原来的目录里续接。

### 10.2 类型（`src/shared/contracts.ts`）

- `AgentSession`、`AgentSessionSummary`：加 `title`、`titleSource`。
- `ProjectMemoryEntry`：加 `source`（`ceo` 或 `retro`）、`updatedAt`。
- `BotMessageKind`：加 `'summary'`。
- `FilePickerOptions`：加 `directory?: boolean`。

### 10.3 接口

| 接口 | 作用 |
|---|---|
| `dialog.pickFiles({ directory: true })` | 复用现有的文件选择框，加一个目录选项 |
| `projects.setDirectory(projectId, assetRootDir)` | 更换项目目录，验证可写，重建 `MEMORY.md` 和 `AGENTS.md` |
| `memory.list(projectId)` / `add` / `update` / `remove` | 项目记忆的增、改、删。只接受渲染层的调用，和 Bot spec §10 一致 |
| `agentSession.rename(sessionId, title)` | CEO 改会话标题，`title_source` 记为 `user` |
| `shell.openPath(path, true)` | 已有，用来「打开」项目目录 |

### 10.4 后端改动点

- `src/utility/bot/turn.ts`：回合数、摘要的触发与执行（`phase` 加一个 `'summarize'`）、新会话第一回合的标记。
- `src/utility/bot/context.ts`：按 5.1 装配；加项目记忆一节；最近的 20 条里排除 `kind = 'summary'` 的行，摘要单独整段带。
- `src/utility/bot/conversation.ts`：处理「记住：」；输出约定加上「事实以本回合为准」。
- `src/utility/db/agent-sessions.ts`：`title` 的写入和回填；续接失败时标记需要带摘录。
- `src/utility/agent-session/service.ts`：`rename`；第一回合后的起名；工作目录改到项目目录下的 `sessions/`；续接失败后的摘录。
- `src/utility/db/projects.ts`、新增 `src/utility/memory/memory-file.ts`：`MEMORY.md` 的生成；目录验证。
- `src/utility/index.ts`、`src/main/index.ts`、`src/preload/index.ts`：新接口的接线。

### 10.5 前端改动点

- `CreateEntityModal.tsx`：项目目录一项。
- Bot 设置面板：记忆一节、项目目录一行、摘要开关。
- 对话流：「已记住」卡片、摘要分隔行、「正在整理这段对话」。
- `AgentSessionPanel.tsx`：标题就地改名；删除确认框的文案。
- 导入素材的对话框：「同时拷贝一份到项目目录」。

## 11. 与现有文档的关系

| 文档 | 原文 | 本稿 |
|---|---|---|
| Bot spec §6.4 | 每回合都带最近 20 条对话 | 收窄：只有会话的第一回合带（即 Agent 会话层设计 §12 第 4 条，这里定下来） |
| Bot spec §6.4 | 项目记忆（第 2 波起） | 实施 |
| Bot spec §7.1、§7.4、§10 | Bot 不能写记忆；不自动整理 | 不变。新增的会话摘要不是记忆（6.3） |
| Bot spec §7.2 | 记忆进对话提示词，不进计划提示词 | 对话部分不变；计划部分按设计说明 §12 的修正另行实施 |
| Agent 会话层设计 §4.5 | 上下文太长时新开会话，不用 `thread/compact/start` | 不变，之前多一步生成摘要 |
| Agent 会话重建（未提交） | 列表标题取第一条消息；会话与 Agent 绑定；删除只删本方的记录 | 标题改成可升级的两列（8.2）；绑定与删除的规则不变 |

## 12. 待 Bear 决策

不回复的按默认值做，随时可改。

| # | 问题 | 默认值 |
|---|---|---|
| 1 | 管家上下文改成「第一回合带 20 条，之后只带事实和项目记忆」 | 同意（5.1） |
| 2 | 换会话前让 Agent 生成摘要，每段多一次模型调用 | 做，可在设置里关（5.3） |
| 3 | 要不要让管家「建议记住」，由 CEO 点同意后才写入 | 不做。Bot spec §10 不变 |
| 4 | `MEMORY.md` 手动修改要不要同步回应用 | 不同步。表是来源，文件是导出 |
| 5 | Agent 会话标题让 Agent 起名，每个新会话多一次调用 | 做，可在设置里关（8.2） |
| 6 | 创建项目时目录是可选还是必选 | 可选，不选用默认位置（9.1） |
| 7 | 导入素材时默认勾不勾「拷贝到项目目录」 | 勾上，可取消 |
| 8 | 更早的对话检索 | 暂不做（第 7 节） |
| 9 | 历史检索要不要上分词库或向量 | 都不上。按第 7 节的级别，用真实数据决定进不进下一级 |

## 13. 实施顺序与验收

| 步 | 内容 | 退出标准 |
|---|---|---|
| 1 记忆 | v12 迁移；记忆的增、改、删；「记住：」；进对话提示词；`MEMORY.md` 导出 | CEO 说的话出现在记忆列表和下一回合的提示词里；`MEMORY.md` 与列表一致；手改 `MEMORY.md` 后，下次生成按列表重写，手改的内容不保留 |
| 2 上下文 | 5.1–5.4；摘要分隔行 | 同一段会话的第 2 回合起，提示词里不再有最近对话；到 80% 后库里出现一行摘要；换会话后的第一回合带摘要；摘要失败时照常换会话并如实标注 |
| 3 项目目录 | 9.1–9.3；`AGENTS.md`；素材拷贝；Agent 会话的工作目录迁到 `sessions/` | 选目录创建后目录结构齐全；不选则落在默认位置；Agent 在 `sessions/<id>` 里能读到上一级的 `MEMORY.md`；旧会话仍在原目录续接 |
| 4 标题 | 8.2–8.4 | 第一回合后标题变成 Agent 起的名；改名后不再被覆盖；关闭开关时保持第一条消息；续接失败后 Agent 仍答得上之前的内容 |
| 5 检索 | 第 7 节第 1 级，升级条件满足时另议 | — |

每一步的验证分两层，都通过才算完：

- **单元测试**（假驱动）：第一回合与之后回合的提示词差异、摘要触发条件、摘要失败路径、标题来源的优先级、`MEMORY.md` 生成、目录验证、回填。
- **真实运行**（本机真实配置，DSH 为主）：在 Bear 的真实项目上走一遍「记住 → 换会话 → 新会话记得 → 切 Agent 仍记得 → Agent 会话起名和改名」。造出来的测试数据事后删除。

第 2 步上线前在界面上对照一次改动前后的提示词长度，确认重复堆叠确实消失。

## 14. 风险与对策

| 风险 | 对策 |
|---|---|
| 摘要写错或编造 | 摘要永远标「由 Agent 生成，仅供参考」；事实只来自数据库；不进计划提示词；CEO 看得到原文 |
| 多出来的两次调用（摘要、起名）慢或失败 | 都在后台做，有超时，失败就保持原样，不挡 CEO 的消息。本机实测 Codex 冷启动的一次回合用了 122 秒，所以超时值不放宽，超时就算失败，也不重试 |
| 新会话只带 20 条，较早的上下文丢了 | 每段都有摘要接力，加上每回合都在的项目记忆。第 13 节要求真实运行验证「新会话记得」 |
| 原生会话悄悄丢了历史（续接失败） | 8.4：带摘录，界面写明「已在新会话中继续」 |
| CEO 选的目录不安全（盘符根目录、同步盘、可移动盘、含空格或中文的路径） | 创建前验证可写；Agent 只在 `sessions/` 子目录里工作；应用只写 9.2 列出的文件；目录丢失时提示而不重建 |
| DSH 按工作目录存放原生会话，换目录后续接可能失败 | 每条会话记下自己的 `work_dir`，旧会话不迁移（未测，见附录 B） |
| `MEMORY.md` 被手改后与列表不一致 | 文件开头写明不同步；设置里显示「以应用里的列表为准」 |
| 几个会话同时改同一批文件 | 本稿的改动集中在 `bot/`、`agent-session/`、`db/`，动手前与其他会话对一下各自在写哪些文件 |

## 15. 不做的事

- 自动的向量检索、自动归档、自动合并记忆。
- 为历史检索引入分词库（jieba 一类）。要用索引时在应用里按双字切（第 7 节）。
- 管家自动写记忆，或在对话里主动「回忆」。
- 同一条 Agent 会话里切换 Agent。
- 指向原生会话的链、把 tk-money 的标题写回 Agent。
- 清理 Agent 自己留存的原生会话副本。
- 执行任务的输出目录迁入项目目录，以及已有项目的目录迁移。

## 附录 A：出处索引

Orca（路径相对 `C:\Users\gold3\Code\orca`，行号是 2026-12-14 工作区的位置）：

| 主题 | 文件 |
|---|---|
| 每回合只发新消息 | `src/main/acp/protocol/acp-session-runtime.ts:189`、`src/main/acp/process/acp-kept-agent-state.ts:14-20` |
| 压缩交给 Agent | `src/shared/agent-session/conversation-context/agent-session-conversation-command.ts:12-15`、`src/main/codex/structured/prompts/codex-structured-prompt-ownership.ts:252-258` |
| 切换 Agent 时带摘录（3.6 万字符） | `src/main/native-chat/agent-session-wire/operations/structured-agent-session-provider-handoff.ts:253-322`、`src/shared/native-chat/transcript/agent-session-handoff-context.ts:11-17` |
| 历史会话检索 | `src/main/ai-vault-search/` |
| 起名 | `src/main/native-chat/structured-chat-naming.ts`、`src/main/runtime/agent-session/naming/structured-chat-naming-runtime.ts`、`src/shared/source-control/ai/generation/conversation-name-generation.ts:16-35` |
| 存储 | `src/main/native-chat/agent-session-journal/database/journal-database-schema.ts`、`src/shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle.ts:36-45` |
| 工作区目录 | `src/renderer/src/components/new-workspace/project-location/pick-local-project-folder.ts`、`src/main/acp/launch/acp-instructions.ts` |

ZCode（`resources/glm/zcode.cjs`，函数名在压缩后的代码里保留着）：

| 主题 | 位置 |
|---|---|
| 清旧工具结果 | `maybeLocalMicrocompactMessages`、`resolveMicrocompactTrigger` |
| 自动摘要的阈值与判断 | `shouldAutoCompact`、`getAutoCompactThreshold`、`autoCompactIfNeeded` |
| 超限后压缩重发 | `reactiveCompactAfterContextExceeded` |
| 摘要提示词 | `buildCompactPrompt`、`buildCompactSummaryMessage` |
| 记忆索引 | `formatMemoryIndexContent`（`MEMORY.md`，每行 200，总量 25000） |

Hermes Agent（文档与源码，2026-12-14 读取）：

| 主题 | 出处 |
|---|---|
| 记忆文件的上限、注入时机、`memory` 工具、`session_search` | [Memory](https://hermesagent.com/docs/user-guide/features/memory) |
| 压缩线 50%，保留开头 3 轮和最近 20 轮，压缩模型可换，`/context` | [CLI](https://hermesagent.com/docs/user-guide/cli) |
| 指路文件的优先级；`.hermes.md` 向上找到 git 根目录 | [Context files](https://hermesagent.com/docs/user-guide/features/context-files) |
| `hermes acp`、`--format stream-json`、`hermes gateway`、`--resume` 按标题续接 | [CLI commands](https://hermesagent.com/docs/reference/cli-commands) |
| 中文检索的路由（三字索引或 `LIKE`）；三字索引只给非工具消息建 | 仓库 `NousResearch/hermes-agent` 的 `persistence/sqlite/conversation/_store/search.py`、`persistence/sqlite/_schema_ddl.py` |
| 压缩前的原消息仍可搜 | 同上，`tools/session_search_tool.py` |
| 仓库事实：Python，271,502 star，许可证显示为 Other，v1.0.3 发布于 2026-12-12（UTC） | GitHub API：`repos/NousResearch/hermes-agent` 及其 `releases` |
| Orca 的接法 | `src/main/hermes/hermes-acp-launch-spec.ts`（`hermes acp`，最低版本 0.23.0）、`src/main/acp/acp-dialects/hermes-dialect.ts`（`/compress`）、`src/main/acp/launch/acp-instructions.ts:193-199` |

外部文档：

- OpenClaw：[Compaction](https://docs.openclaw.ai/concepts/compaction)、[Memory](https://docs.openclaw.ai/concepts/memory)、[Session](https://docs.openclaw.ai/concepts/session)、[Session pruning](https://docs.openclaw.ai/concepts/session-pruning)、[Memory config](https://docs.openclaw.ai/reference/memory-config)、[Memory built-in](https://docs.openclaw.ai/concepts/memory-builtin)、[Memory search](https://docs.openclaw.ai/concepts/memory-search)
- Anthropic：[Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)、[Memory tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool)、[Context editing](https://platform.claude.com/docs/en/build-with-claude/context-editing)、[Introducing Contextual Retrieval](https://www.anthropic.com/news/contextual-retrieval)
- Claude Agent SDK：[Building agents with the Claude Agent SDK](https://claude.com/resources/articles/building-agents-with-the-claude-agent-sdk)（先让 Agent 自己查，语义检索按需再加）
- 检索基准：[From BM25 to Corrective RAG: Benchmarking Retrieval Strategies for Text-and-Table Documents](https://arxiv.org/html/2604.01733v1)（在 T2-RAGBench 上评测，Strich 等，EACL 2026）
- SQLite：[SQLite FTS5](https://www.sqlite.org/fts5.html)（三字分词器要求查询至少 3 个字）
- OpenAI：[Memory FAQ](https://help.openai.com/en/articles/8590148-memory-faq)、[Unrolling the Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop)
- Letta：[Memory blocks](https://docs.letta.com/v1-sdk/memory/memory-blocks)
- OpenCode：[Compaction](https://opencode.ai/docs/compaction)

## 附录 B：实测记录与未测项

实测（2026-12-14，本机）：

| 项目 | 结果 |
|---|---|
| MiniMax Code 0.8.8 的 `session/list` | 20 条会话都带 `title` |
| DSH 的 `session/list` | 19 条，只有 `sessionId` 和 `cwd`，没有 `title`。它自己的缓存里有标题，但接口不给 |
| Codex 0.175.0 的新线程 | 发一条消息后等 20 秒，没有 `thread/name/updated`，`name` 为空。这一回合用了 122 秒 |
| ZCode 的会话表 | `title_source` 在本机 65 条里：59 条 `first_input`、5 条 `generated`、1 条 `custom` |
| ZCode 压缩后的存档 | 本助手自己的一个会话压缩一次后仍有 801 条消息 |
| SQLite 全文检索 | 应用自带的 SQLite 是 3.50.4，支持 FTS5；三字分词对两字中文词查不到（「分镜」「预算」都是 0 条），默认分词不切中文；`LIKE` 能查到 |
| 真实语料（库的副本上只数条数） | 两个项目的管家消息 50 条、3,908 字，最长一条 477 字；项目记忆 3 条、120 字；Agent 会话事件 5 条、7,483 字 |
| 检索基准（10 万条合成中文消息，约 300 万字，内存库） | `LIKE` 50–84 毫秒，命中正确；三字分词 `LIKE` 查四字词 0.11 毫秒，查两字词退回逐行扫描 85–100 毫秒；应用侧双字索引查两字词 1–2 毫秒，命中与 `LIKE` 一致；建索引 1.5 秒对 10.7 秒 |
| Orca 的分词器写法（`unicode61 tokenchars '_.-/+'`，3 行样本） | 「分镜脚本已完成」里查「分镜」「分镜脚本」都是 0 条；`TS-999`、`config.yaml` 能整词命中。在 `src/main/ai-vault-search` 里没找到入库前切词的代码 |
| Hermes 的中文检索（读源码，没有运行） | 查询里每个中文词满 3 个字才走三字索引，否则退回 `LIKE`。源码注释举的例子是「广西 OR 桂林 OR 漓江」每词 2 个字，三字索引返回 0 条 |

未测：

- DSH 在工作目录变了之后还能不能续接旧的原生会话（10.1 的 `work_dir` 就是为了不依赖这一点）。
- MiniMax Code 给出的标题质量。
- 真实的查询里「换了说法就找不到」占多少。没有查询记录，第 7 节第 3 级的条件现在判断不了。
- Hermes 的全部行为。本机没有安装，它的压缩、记忆、ACP 都只是读了文档和源码。
- Hermes 许可证的附加条款（子代理读到的），以及 README 里关于会话检索是否带模型摘要的一句（与记忆文档的说法不一致）。README 当时没有取到。
- Hermes 的注释说默认分词器把中文切成单字，与本机实测（整句算一个词）不同。原因没有查，两边的结果都只对各自的运行环境负责。
- 用 DSH 和 Codex 真实生成摘要、起名的效果和耗时。
- 带中文或空格的项目目录下各家 Agent 能否正常工作。
- 本稿的全部行为都还没有实现，第 13 节的验收都还没有做。
