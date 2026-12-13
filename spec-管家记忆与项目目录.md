# Spec：管家上下文与记忆、Agent 会话标题、项目目录

> 版本 v0.3 · 2026-12-14 · 状态：设计稿，待 Bear 审阅，尚未实施
> 承接：[Bot spec v0.4](spec-项目Bot.md)（§6.4 上下文、§7 记忆）· [Agent 会话层落地设计 v0.2](docs/agent-session-rollout-design.md)（§4.5 换会话、§12 第 4 条）· [设计说明：敏捷开发 + OKR 管理项目制](设计说明-敏捷开发与OKR管理项目制.md)（§12 对记忆用途的修正）
> 调研依据：Orca 源码（本机克隆 `C:\Users\gold3\Code\orca`，2026-12-14 工作区，路径相对该目录）、ZCode 安装包（`resources/glm/zcode.cjs`，2026-12-07 构建）、OpenClaw、Hermes 等官方文档和 Hermes 源码（2026-12-14）、项目文件系统调研（2026-12-14）、本机实测。出处见附录 A，实测、读代码核对和未测项见附录 B。
> 文中的「现状」按 2026-12-14 的代码核对：`feat/ui-orca-zcode-layout` @ `ff5ac82`，核对时工作区没有未提交的源码改动。
> 第 0 节是结论，第 12 节是需要 Bear 决定的事。
> v0.3 是一次带批评的复审，逐条改动和理由见附录 C。最主要的三处：「第一回合」改按原生会话 id 判，新会话先带数据库里的原文摘录，Agent 摘要降为可选（5.1、5.3、5.4）；起名不再进对话记录（8.2）；项目目录下不再写 `AGENTS.md`，Agent 会话直接在项目目录里工作（第 9 节）。迁移按步骤拆开（10.1）。待决策的事项从九条加到十五条，原有九条的默认值都没有改（第 12 节）。
> v0.2 补了检索的决策规则（第 7 节：分词和向量现在都不做）和 Hermes 的调研（3.4）。

## 0. 一页结论

管家的对话现在没有真正的记忆：每回合重发最近 20 条对话，超过窗口一半就换一条新会话，20 条以前的内容在换会话、切 Agent 之后都不复存在。原生会话其实比这更短：闲置 10 分钟进程就被回收，Codex 的线程默认不落盘，回收之后续接不上就新开一条，能带走的同样只有最近 20 条。项目目录的数据模型已经有了，但创建时不问、`MEMORY.md` 建完没人读写、所有 Agent 都在空的临时目录里工作。

本稿把这三件事补齐，原则只有一条：**事实在应用的数据库里，Agent 只负责理解和表达；要跨越会话保留的东西，必须在换会话之前写到数据库或文件里。**

| 部分 | 做法 | 向谁学 |
|---|---|---|
| 管家上下文 | 会话的第一回合带最近的对话，之后每回合只带事实、项目记忆和新消息。「第一回合」按原生会话 id 判：新建、换会话、重启、切 Agent、续接失败后退回新开，都算 | Agent 会话层设计 §12 第 4 条 |
| 第一回合带多少 | 数据库里的原文摘录：至少最近 20 条，合计不超过 8000 字。不花调用，不会失败，不会编造 | Orca 换 Agent 时的摘录 |
| 会话摘要（可选） | 真的走到换会话线时，先让旧会话的 Agent 把这段对话总结成一段话存库，再换。做不做待定 | ZCode、OpenClaw 的「压缩前先落盘」 |
| 项目记忆 | 一条一句话，只有 CEO 和复盘能写；每回合进对话提示词，并导出成项目目录里的 `MEMORY.md` | Bot spec §7、ZCode 的索引、Letta 的记忆块 |
| Agent 会话标题 | `title` 为空就是第一条消息；Agent 起的名记 `model`，CEO 改的名记 `user`。起名不进对话记录 | Orca、ZCode |
| 项目目录 | 创建时可选一个目录；里面放 `MEMORY.md`、素材副本和 Agent 会话写出的文件。Agent 会话直接在这个目录里工作 | Orca 的工作区目录 |
| 历史检索 | 现在不做。要做时按「子串匹配 → 应用侧双字索引 → 向量」逐级来，不引入分词库 | Anthropic、OpenClaw、Claude Agent SDK |

迁移按实施步骤拆开：标题加两列，项目目录加一列；记忆和上下文不改表。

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
- git worktree、文件树、每回合「本轮写入了哪些文件」。它们属于项目文件系统，等定了另起设计（9.4）。
- 执行任务（调研、创意、合规）的输出目录迁进项目目录。本稿只改 Agent 会话的工作目录。
- 迁移已有项目，或清理 Agent 自己留存的原生会话副本。

## 2. 现状（2026-12-14，按代码核对）

### 2.1 管家上下文

- 每条消息都重新拼一份完整的提示词：项目事实、最近 20 条对话（`bot_messages` 里最近的 20 行，含系统发出的卡片和报告，每条截到 300 字）、本条消息、输出约定（`src/utility/bot/context.ts`、`conversation.ts`）。没有差量机制。
- 常驻会话（DSH、Codex、MiniMax Code）里，这些提示词会全部留在原生会话的上下文里。第 N 回合时，同一段「最近 20 条」在上下文里约有 N 份。制定计划的回合也走这同一条会话。
- 换会话的规则：上下文超过窗口一半就换（`src/utility/bot/turn.ts`）。Codex 按驱动报告的用量判断；DSH 和 MiniMax Code 每回合也报用量，但里面没有窗口大小，所以按累计提示词 15 万字符估算。换出来的新会话仍然按「最近 20 条」重建。
- 切换 Agent 或模型就是另一条原生会话（会话按运行时区分；换模型或强度时关旧开新），同样按「最近 20 条」重建。所以能随时切，但切换前的长对话不在了。
- **原生会话比 tk-money 的会话记录更短。** 会话闲置 10 分钟，进程被回收，会话记录仍是 active，下一条消息按原生会话 id 续接。续接失败时两个驱动都直接新开一条原生会话（`codex-app-server-session.ts`、`dsh-acp-client.ts` 里各有一处「失败退回新开」），会话记录不变，界面上也没有提示。Codex 的线程默认不落盘，所以回收之后续接不上，一定新开。
- 没有常驻驱动的运行时（Claude、Gemini、Antigravity、ZCode）每条消息都是一次一次性调用，不存在上下文堆积，也没有换会话。
- 制定计划的提示词不带最近对话，以硬数据为准。本稿不改它。

### 2.2 记忆

- `project_memory` 表：复盘经 CEO 确认后写入（`src/utility/okr/review.ts`），只在目标面板的「记忆」一节显示。它不进任何提示词。
- 复盘经验是由数据按规则拼出来的句子（`src/utility/okr/retro.ts` 的 `buildLessons`），不是模型写的。真实库里现有的 3 条平均 40 字（附录 B）。
- `MEMORY.md`：建项目时按模板写一次（`src/utility/db/projects.ts`），之后没有任何代码读写。模板里有一行「禁用表达与合规红线」，全应用只有这一处出现它，没有提示词或校验用到。
- Bot spec 第 2 波（记忆的增、改、删，「记住：…」，进入对话提示词）未开始。`ProjectMemoryEntry` 里还没有 `source` 字段，写入时也不传它（表里默认 `retro`）。

### 2.3 Agent 会话

- 已提交（`ff5ac82`）：左侧会话列表，标题取第一条用户消息的第一行，最长 40 字，读的时候现算、不存；「新建会话」；点开加载历史，再发消息即续接；删除前要确认。
- 会话与创建时选的 Agent、模型绑定，选择器在已有会话里锁定。
- 存储：`agent_sessions` 加 `agent_session_events`，事件流全量落库；每条会话记一个 `native_session_id`。
- 续接失败时同样悄悄新开（同 2.1）：界面上还显示着历史，Agent 那边是空的。
- 各家 Agent 的原生会话有没有标题、能不能通过接口拿到，实测结果不同（附录 B）：四家里只有 MiniMax Code 能直接拿到。

### 2.4 项目目录与 Agent 的工作目录

- `Project` 已有 `assetRootDir` 和 `memoryPath`；`CreateProjectInput.assetRootDir` 可选。这两个字段的含义随传不传而变（`src/utility/db/projects.ts`）：
  - 不传：`assetRootDir` 是 `<数据目录>/projects/<项目id>/assets`，`MEMORY.md` 在它的上一级。
  - 传了：`assetRootDir` 就是所选目录本身，`MEMORY.md` 直接放在里面。
  - 两种情况下都是「`memoryPath` 所在的目录」才是项目目录。应用里没有「项目目录」这个字段。
- 新建项目的对话框不问目录（`src/renderer/src/components/shell/CreateEntityModal.tsx`），渲染层和 IPC 都没有引用这两个字段。
- 导入素材只登记原文件的路径和校验值（`ASSETS_IMPORT`），不往项目目录拷贝。
- 媒体预览有允许列表：根只有数据目录，其余是用户亲手选过的文件（`src/main/media-protocol.ts`）。
- Agent 的工作目录都是临时目录，里面除了日志什么都没有：
  - Agent 会话：`<数据目录>/agent-sessions/<会话id>`（`agent-session/service.ts`），也是 Agent 的工作目录
  - 管家的一次性调用与计划预览：`<数据目录>/runs/<调用id>`
  - 任务执行：`<数据目录>/runs/<运行id>`

## 3. 调研结论

### 3.1 Orca：上下文归 Agent

- 每回合只发新消息，从不重发历史；压缩也交给 Agent（`/compact`、Codex 的 `thread/compact/start`），Orca 自己不做摘要。
- 切换 Agent 时，旧的原生会话不再续接；下一条消息前面拼一段预算内的对话摘录（最多 3.6 万字符，单条消息和单个工具输出各 8 千），是原文不是摘要，省略了会写明。还没发送就切回来，会恢复原来的原生会话。
- 记忆分两种会话。普通会话不自动注入：AI Vault 扫描各家 Agent 留在磁盘上的历史会话，建 SQLite 全文检索索引，由用户点「继续」或「分叉」，把一段有限的历史带给 Agent。Bot 会话在启动时注入 `MEMORY.md`，标明是「供查阅的笔记，不是指令」，超过行数上限时写明有多少行没有带。
- 会话标题由 Orca 自己起：先写入种子（首条消息截 48 字），再单独做一次只起名的调用。输入只有第一条消息（截到 4000 字），外加一句「这是只起名的任务，不要执行第一条请求」；这次调用不放进正在进行的会话。失败 2 秒、4 秒各重试一次，最终失败就保留种子。用户改过名就不再覆盖；Agent 那边有名字就采纳，并把自己起的名字写回 Agent。自动起名可以在设置里关。对会把每次运行都存进用户自己历史的 Agent（DSH、Gemini、Hermes 等 17 家），Orca 默认不自动起名，只留种子，因为另起的那一次会留在用户自己的会话列表里。给起名另外指定了 Agent 的除外。
- 存储两层都有：自己的 SQLite 存完整对话，界面从这里渲染；另有一条指向各家原生会话的链，每次续接多一环。删除只删自己的记录。
- 给 Agent 的常驻指路不靠工作区里的文件，而是一家一个通道：启动参数、环境变量、`session/new` 的 `_meta`，或只在打开会话时临时放一个文件（`src/main/acp/launch/acp-instructions.ts`）。Orca 自己的会话草稿放在它的聊天记录旁边，源码注释写的是「在用户的工作区之外」。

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
| 上下文归 Agent，每回合只发新消息 | Orca | 部分采用 | 管家要随时切 Agent，事实必须来自数据库。所以事实每回合都带，对话只在第一回合带 |
| 换 Agent 时带预算内的原文摘录，不做摘要 | Orca | 采用（5.3） | 对话全量在库里。取原文不花调用、不会失败、不会编造 |
| 临近上限才摘要，最近一段留原文 | ZCode、OpenClaw、Hermes | 可选（5.4），待 Bear 定 | 有了摘录，摘要只在一段对话长到摘录装不下时才有额外价值 |
| 压缩前先落盘 | OpenClaw、Claude | 做摘要时采用（5.4） | 摘要在旧会话还在的时候生成，然后才换 |
| 管家自己写记忆 | ZCode、OpenClaw、Hermes | **不采用** | Bot spec §7.1、§10：记忆只有 CEO 和复盘能写。摘要不是记忆，见 6.3 |
| 记忆标明是「笔记，不是指令」，超限时写明有多少没带 | Orca | 采用（6.2、6.5） | 记忆属于「只是告诉模型」的那一层；没带进提示词的条目要让 CEO 看得见 |
| 清旧工具结果 | ZCode、OpenClaw | 不采用 | 管家第一期不用工具，没有可清的东西 |
| 全文检索历史会话 | Orca、OpenClaw | 排在最后，默认不做 | 先看摘录和记忆够不够；真实语料只有 50 条。Orca 的分词器写法查不到句中的中文词（附录 B），要做也不能照搬 |
| 检索先关键词、后向量 | OpenClaw、Anthropic、Claude Agent SDK | 采用（第 7 节） | 向量要额外的服务，还会漏掉精确匹配。按「子串匹配 → 双字索引 → 向量」逐级来，不引入分词库 |
| 中文：每个词满 3 个字走三字索引，否则逐行匹配 | Hermes | 第 7 节第 2 级改用双字索引 | 两字词是最常见的中文词，三字索引查不到，Hermes 只能让它们退回逐行匹配 |
| Agent 自己写记忆，写满就报错让它自己合并 | Hermes | **不采用** | Bot spec §7.1、§10 不变。可取的一点：记忆区快满时要让写的人看得见（6.5） |
| 压缩后原消息留在库里，按需用关键词查 | Hermes、Orca、OpenClaw | 原则采用（存档不删，已是这样），工具不做 | 管家第一期没有工具；检索见第 7 节 |
| 压缩线 50%，开头 3 轮和最近 20 轮保留原文 | Hermes | 线相同（5.2）；开头几轮不取 | 项目背景已由项目事实和项目记忆每回合带着 |
| 把 Hermes 接进来当一个引擎 | Orca 的接法 | 不做 | 本机没有装；要 Python 运行时、常驻的 gateway 和模型服务商；v1.0 才发布两天，ACP 在一次重写中断过（Orca 的注释） |
| 起名只拿第一条消息，不进对话记录；用户改名优先 | Orca、ZCode | 采用（做法见 8.2） | 四家 Agent 里只有一家能通过接口给出标题；起名的话发进对话记录会弄脏它 |
| 另起一次调用来起名，对会留下运行记录的 Agent 默认不做 | Orca | 不采用它的「另起」，保留它的顾虑 | 另起一次是冷启动，还会在 CEO 自己的 Agent 会话列表里多出一条。所以 tk-money 把起名发在同一条原生会话上，只是不记进对话（8.2） |
| 完整对话存自己的库，存档不删 | Orca、ZCode | 已是这样 | `bot_messages`、`agent_session_events` 都存全量 |
| 指向原生会话的链 | Orca | 不采用 | 对话以 tk-money 的记录为准，原生会话只用来续接。续接失败时带摘录（8.4） |
| 工作单元是一个目录 | Orca | 采用 | 字段已有，接通即可 |
| 自己的草稿放在工作区之外 | Orca | 采用（9.2） | tk-money 在会话目录里唯一的文件是自己的日志，留在数据目录 |
| 指路用每家 Agent 自己的通道 | Orca | 部分采用（9.2） | 专用通道要一家一家接，本机版本也没有核实。这一稿用所有 Agent 都适用的通道：新会话的第一条消息 |
| git worktree | Orca、ZCode、Claude Code | 不做 | 它解决的是多方同时改同一棵受版本管理的文本树。tk-money 的并行单位是带版本的产物目录，视频不进 git，用户是运营者（项目文件系统调研） |

## 4. 总体设计

```
项目目录（CEO 选，或应用数据目录下的默认位置）
├── MEMORY.md        项目记忆的导出：管家读，Agent 会话也读
├── assets/          素材副本（导入时勾选才拷贝；做不做待定，第 12 节第 7 条）
└── 其余文件         Agent 会话写出的东西（每次写入都要 CEO 批准），或 CEO 自己放的

应用数据目录
├── agent-sessions/<会话id>/session.log   tk-money 自己的日志，不放进项目目录
├── runs/<调用id>                          一次性调用和任务执行的工作目录（不变）
└── ade.sqlite
    ├── tasks / approvals / objectives …        结构化事实，管家每回合都带
    ├── project_memory                          项目记忆，只有 CEO 和复盘能写 → 导出成 MEMORY.md
    ├── bot_messages                            管家对话全量，不删
    └── agent_sessions / agent_session_events   Agent 会话全量，不删
```

管家的一条长对话由若干段原生会话组成。每段开始时带「事实 + 项目记忆 + 最近的对话摘录」，过程中只带事实和项目记忆。摘录直接取自数据库，换会话之前不需要先写任何东西；做了摘要的话，再带上一条摘要。

## 5. 管家上下文

### 5.1 每回合带什么

| 会话里的位置 | 项目事实 | 项目记忆 | 最近的对话 | 上一段的摘要 | 本条消息 |
|---|---|---|---|---|---|
| 第一回合 | 带 | 带 | 带（5.3 的摘录） | 有就带 | 带 |
| 之后的回合 | 带 | 带 | 不带（原生会话里已有） | 不带 | 带 |

- **「第一回合」按原生会话判，不按回合数判。** 这条会话记录第一次发消息，或者这次的原生会话 id 和上一次发消息时不一样，就是第一回合。新建、换会话、应用重启、切换 Agent 或模型之后的头一条都算；闲置回收后续接失败、驱动退回新开的，也算（2.1）。用 Codex 时，闲置 10 分钟再发消息就会碰到这一种。
- **怎么判**：`runBotTurn` 的占用缓存里，除了占用，再记下上一次用的原生会话 id。`open` 返回的记录里 `nativeSessionId` 和它不一样，就按第一回合装配，并把占用估算清零（旧原生会话里的上下文已经不在了）。
- **只对有常驻驱动的运行时生效**（DSH、Codex、MiniMax Code）。一次性调用的运行时（Claude、Gemini、Antigravity、ZCode）没有常驻会话，每回合照旧带最近 20 条。
- 项目事实每回合都带，因为它会变（任务状态、审批、评分）。输出约定里加一句：项目事实以本回合的上下文为准，之前回合里出现过的数字可能已经变了。
- 制定计划的提示词不变。

### 5.2 什么时候换会话

规则不变：上下文超过窗口一半就换（Codex 按用量，其余按累计 15 万字符估算）。去掉重复之后，每回合的增量从「20 条对话加事实」降到「事实加一条消息」，换会话的次数会明显减少。Codex 的线程默认不落盘，闲置回收之后一定是新会话，多数时候走不到换会话的线。

### 5.3 第一回合带多少：原文摘录

- **规则**：取最近的对话，至少 20 条，合计不超过 8000 字。20 条没用完预算，就继续往前取。每条仍截到 300 字，系统发出的卡片和报告照旧算在内。取法和现状一样，只把「最多 20 条」改成「至少 20 条、总量有上限」。
- **没带全就写明**：更早的对话没带时，摘录开头加一行「[更早的对话没有带]」。Orca 的摘录也标注省略了多少（3.1）。
- **为什么是摘录不是摘要**：对话全量在 `bot_messages` 里，从不删除。取原文不花调用，不会失败，不会编造，CEO 也不用分辨哪一句是 Agent 写的。有了它，换会话、闲置回收、续接失败之后，管家至少带着最近这一段。
- **8000 字是经验值**，和 8.4 的摘录共用同一套上限。按真实数据（平均每条 78 字）大约能带 100 条；20 条都是长消息时就是现状的 6000 字。
- 摘录只进第一回合，不进计划提示词。

### 5.4 可选：换会话前让 Agent 写摘要

做不做由 Bear 定（第 12 节第 2 条）。不做的话，上面三节已经独立成立。

- **触发**：只在真的走到换会话线时（5.2），每段一次。
- **顺序**：先向旧会话发一次只做总结的请求（超时 30 秒），把结果存库；然后换会话。新会话的第一回合在摘录之外再带上这条摘要。
- **代价**：触发换会话的那一条消息要多等一次总结，最长 30 秒。
- **为什么不在后台提前做**：会话服务对同一条会话的发送是排队的。后台的总结和 CEO 的下一条消息排在同一个队列里，总结不结束，消息就发不出去，和「不挡 CEO 的消息」矛盾。挪到换会话这一步做，v0.2 里的「到 80% 提前做」「每段最多一次」「越过线来不及」三种特判都不需要了。
- **谁做**：旧会话自己的 Agent。
- **总结什么**（不超过 500 字，只返回 JSON）：
  1. CEO 的要求和决定
  2. 已确定的目标和约束（预算、时间、账号、SKU）
  3. 进行中的事和下一步
  4. 还在等 CEO 回答的问题
  5. Agent 提过、被 CEO 否定的做法
- **存哪**：`bot_messages` 的一行，`kind = 'summary'`，`generatedBy` 记「Agent · 模型」。对话流里显示成一条细分隔行：「以上对话已整理为摘要（由 Codex · 默认模型 生成）」，点开可看。取最近对话时排除这一种行。
- **新会话怎么带**：前缀写明「以下是上一段对话的摘要，由 Agent 生成，仅供参考；事实以项目上下文为准」。摘要只覆盖到生成它的那一回合，之后的对话由摘录补上。
- **失败**：超时或结果不可用时不重试、不存。换会话照常进行，分隔行如实写「这一段没有生成摘要（原因）」。
- **哪些运行时用得上**：只有常驻会话，也就是 DSH、MiniMax Code，以及落盘的 Codex 线程。Codex 线程默认不落盘，闲置回收后直接新开，走不到换会话的线。一次性的运行时不做。
- **复审意见**：按真实数据估算，还没有一段对话到过换会话的线；摘录已经能带到约 100 条。建议先不做，等出现摘录装不下的长对话再加。

### 5.5 切换 Agent 或模型

新 Agent 的第一条消息按第一回合的规则走：事实、项目记忆、摘录，有摘要就带摘要。旧 Agent 的原生会话不动，闲置 10 分钟后回收。

## 6. 项目记忆

### 6.1 条目

一条记忆就是一句话，不超过 200 字，带来源和时间（Bot spec §7.1）。超长的在保存时就拦下（6.4、6.5）。

| 来源 `source` | 谁写 | 怎么写 |
|---|---|---|
| `ceo` | CEO | 在 Bot 设置面板里添加；或在对话里以「记住：」开头发一条消息 |
| `retro` | 复盘 | CEO 确认复盘后写入（现状） |

### 6.2 使用

- **选哪些进提示词**：按创建时间从新到旧取，最多 30 条，合计不超过 2000 字（Bot spec §7.2）。几个上限冲突时（比如 30 条超过了 2000 字），以字数上限为准，超出的旧条目不进。编辑一条记忆不改变它的顺序。
- **在提示词里的样子**：选中的每条一行，标来源和日期；整段的标题写明「CEO 交代和复盘确认的事」。
- **制定计划**：本稿不改。复盘经验是否进计划提示词，按设计说明 §12 的修正另行实施。
- **`MEMORY.md`**：应用生成，放在项目目录里。它是导出，不是来源：文件开头注明「在这里手动修改不会同步回应用」。
  - 什么时候写：记忆增、改、删之后；项目的名称、市场、品类、预算改了之后；每次启动。内容没变就不写。
  - 升级后第一次启动，会把旧模板全部重写一遍。
  - 写不出来（目录被删、只读、磁盘满）不挡保存：记忆照常存进数据库，状态栏提示「项目记忆文件没有更新」。
- **Agent 会话和执行 Agent**：不自动注入。Agent 会话在项目目录里工作，第一条消息里有一行指路（8.4），需要时自己读 `MEMORY.md`。执行 Agent 的一次性调用不在项目目录里，读不到。

`MEMORY.md` 的样子：

```markdown
<!-- 由 tk-money 根据「记忆」列表生成。手动修改不会同步回应用，请在应用的 Bot 设置里增删。 -->
# 童鞋爆款视频 — 项目记忆

- 市场：SEA　品类：童鞋
- 日预算上限：$80　月预算上限：$2000

## CEO 交代
- （2026-12-08）这个客户不要用 AI 口播。

## 复盘经验
- （2026-12-12）……
```

### 6.3 摘要不是记忆

| | 项目记忆 | 会话摘要 |
|---|---|---|
| 谁写 | CEO、复盘 | Agent 生成，系统存档 |
| 能不能改 | CEO 能增、改、删 | 不能改 |
| 算不算事实 | 算 | 不算，只作线索 |
| 进不进新会话 | 进 | 做了摘要才有。进，带「仅供参考」的说明 |
| 进不进计划提示词 | 按 Bot spec §7.2 和设计说明 §12 | 不进 |

所以「Bot 不能写记忆」（Bot spec §10）没有被突破：管家写出来的是对自己这段对话的总结，CEO 看得见，改不了也删不了，也不会被当成事实。

### 6.4 「记住：」

- 只认消息开头的「记住：」或「记住:」这几个字符，后面的内容原样存为一条 `ceo` 记忆，然后回一条系统消息「已记住」。不调用模型，也不做任何语义判断。
- 以「记住：」开头的消息只存记忆，不当作目标、提问或指令处理。
- 冒号后面是空的，回「要记住的内容是空的」，不保存。超过 200 字，回「太长了，没有保存（一条记忆最多 200 字）」，不保存。都不截断，免得记下的是半句话。
- 没有绑定可用的 Agent 时，这条消息和别的消息一样只回「还没有接入 Agent」（Bot spec §6.3）；这时去 Bot 设置面板里加。
- 其余任何状态（空闲、制定计划中、执行中、暂停中）都接受。它不经过会话，所以不用等正在进行的回合。
- 这是界面上的一条命令，不是对自然语言的分类，与 Bot spec §6.1「只经主 Agent 理解消息」不冲突。Bot spec §6.2 把「记住」列在模型判断的意图里，这里改成了前缀命令，取舍见第 12 节第 15 条。

### 6.5 界面

- Bot 设置面板加「记忆」一节（Bot spec §7.3）：列表、新增、编辑、删除。输入框限 200 字。
- 每一条都标明带没带进提示词。一节顶部写：「带进提示词 20 条，共 1,860 字（上限 2,000 字）；另有 5 条因为超出上限没有带」。没带的条目在列表里置灰。Orca 超出上限时也写明有多少行没有带（3.1）。
- 目标面板里现有的「记忆」一节不变，读的是同一份数据。
- 设置 → Agent：「让 Agent 给新会话起标题」，默认开。做了摘要的话，再加「换会话前让 Agent 整理这段对话」，默认开。

## 7. 历史检索（默认不做，排在最后一步）

**分词和向量检索现在都不做。** 依据和升级条件如下。

**现在的体量用不着。** 两个项目的管家对话一共 50 条、3,908 字，平均每条 78 字；而一条提示词里最近 20 条对话最多就有 6000 字（附录 B）。Anthropic 的说法是知识库不到 20 万 token（约 500 页）就直接整段放进提示词，不需要 RAG。摘录（5.3）和项目记忆（第 6 节）两层建好之后，再看还缺不缺。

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
| 1 | Bear 发现管家答不上更早的对话，而摘录、摘要和记忆都补不上 | 发消息前，用这条消息在摘录没带到的更早的 CEO 消息里做子串匹配，取最近 3 条、合计不超过 600 字，作为「更早的对话（仅作线索）」带进提示词 | 无 |
| 2 | 第 1 级在真实数据库上一次查询超过 100 毫秒。实测 10 万条约 300 万字时，逐行匹配是 50–84 毫秒，所以多半到不了这一级 | 应用在入库时把中文按双字切开、英文和数字按整词切开，建 FTS5 索引。两字词 1–2 毫秒，命中与逐行匹配一致 | 无 |
| 3 | 真实的查询记录证明「换了说法就找不到」常发生 | 在第 2 级上加向量，两种结果合并 | 一个 embedding 服务。属于真实的外部调用，默认关，模拟和真实分开 |

**第 1 级还缺一条规则：查询词怎么来。** 一条自然语言的消息不能整句拿去匹配，几乎命中不了；把它切成词，又是这一节不想引入的分词。可行的办法是不加库，把消息切成双字和三字的片段逐个去查。片段一多，逐行匹配就慢，第 1 级在真实数据上多半要直接进第 2 级。这一条留到真要做的时候先定（附录 B）。

**不引入分词库（jieba 一类）。** 在 tk-money 里它要作为原生扩展随 Electron 打包；新词、产品名切错了会直接查不到。双字索引没有这两个问题，也不需要额外的库。

**SQLite 自带的两种分词器不能直接用。** 默认分词器把一整句中文当成一个词：Orca 用的写法（`unicode61 tokenchars '_.-/+'`）下，「分镜脚本已完成」这句话里查「分镜」是 0 条。三字分词器要求查询至少 3 个字，查「分镜」也是 0 条（附录 B）。

## 8. Agent 会话

### 8.1 绑定

保持现状：会话与创建时选的 Agent、模型绑定，中途不能换。要换 Agent 就新建一条会话。

### 8.2 标题

显示时的优先级：**CEO 改的名 > Agent 起的名 > 第一条消息**。

| `title` | `title_source` | 什么时候写 | 说明 |
|---|---|---|---|
| 空 | 空 | 默认 | 显示第一条消息的第一行，最长 40 字（现状，读的时候现算） |
| 起的名 | `model` | MiniMax Code 的 `session/list` 给出原生会话的标题时；或起名成功时 | 引擎给了标题，就不必再起名 |
| 改的名 | `user` | CEO 在会话标题上就地改名时 | 之后任何来源都不再覆盖 |

- **起名的输入只有第一条消息**（截到 2000 字），照 Orca（3.1）。请求是「用不超过 20 个字概括这段对话的主题，只输出标题本身」。
- **起名不进对话记录。** 它不是 CEO 说的话，也不是 Agent 的回复。做法是经这条会话自己的驱动发一次旁路请求：不落事件流，界面上不出现；这一回合里的工具权限请求一律直接拒绝，免得弹出权限卡、卡住队列。
- **为什么不另起一次调用**（Orca 的做法）：另起一次是冷启动，还会在 CEO 自己的 Agent 会话列表里多出一条。Orca 正是因为后一条，对 DSH 等 17 家默认不自动起名（3.1）。代价是这一问一答留在原生会话的上下文里。
- **为什么不直接用 `send` 发进会话**（v0.2 的做法）：会话服务会把发进去的每条消息当成 CEO 的话落进事件流，面板里会多出一条不是 CEO 说的话，消息数也多一条；权限请求还可能让这条会话的队列停 5 分钟。
- **什么时候**：新会话第一条得到回复的消息之后，每条会话最多一次。只在队列里没有别的消息排队时做：CEO 的下一条消息已经排着，这次就先不起，等下一个回合结束、队列空了再做。重启后还没有 Agent 起过名的会话，下次得到回复时再试一次。超时 15 秒，超时或结果不可用就保持原样，不重试。
- **只管面板里的 Agent 会话**。管家自己的回合不起名。
- 会话标题沿用同一个就地编辑样式（Enter 保存，Esc 取消）。
- 设置里一个开关「让 Agent 给新会话起标题」，默认开。
- 升级不用回填：`title` 为空的旧会话自然显示第一条消息。
- **复审意见**：起名让每个新会话多一次模型调用，而且只在面板会话里用得上。Bear 自己的 ZCode 里 65 个标题有 59 个就是第一条消息。可以不做（第 12 节第 5 条）。

### 8.3 存储与删除

- 对话以 `agent_session_events` 为准，全量保存，不删。原生会话只用来让 Agent 接得上。
- tk-money 自己的日志留在数据目录的 `agent-sessions/<会话id>/`，不放进项目目录。
- 删除会话时删 tk-money 这边的记录和日志目录。Agent 自己留存的副本不删（例如 DSH 在 `~/.dsh/sessions` 下按工作目录存的文件）。确认框里写明这一点。

### 8.4 新原生会话的第一条消息

Agent 在一条新的原生会话里是空白的。有两种情况，应用都在它收到的第一条消息前面加上需要的东西：

| 情况 | 加什么 | 界面 |
|---|---|---|
| 新建会话 | 一行固定的指路：「你在项目「X」的目录 <路径> 里工作。项目记忆在同目录的 `MEMORY.md`，先读它再回答；素材在 `assets/`。不要修改 `MEMORY.md`。」 | 不另显示 |
| 续接失败，驱动退回新开 | 同一行指路，再加这段会话之前的对话摘录：只有 CEO 的话和 Agent 回复的文字，从最近的往前取，每条不超过 2000 字，合计不超过 8000 字，没带全时写明。开头注明「以下是你在这个会话里之前的对话，你现在在一个新的会话里」 | 状态行「已在新会话中继续」 |

- 怎么认出来：同 5.1 的判法。会话服务在驱动启动后发现原生会话 id 和记录里的不一样，就知道是新开的。这个标记记在内存里就够：它和下一条消息在同一次发送里产生、消费。
- 落库的 `user` 事件只存 CEO 的原话。状态行由一条 `notice` 事件落库，重开面板还在。
- 管家的回合走 5.1，不经过这里。

## 9. 项目目录

### 9.1 创建时选目录

- 新建项目的对话框加一项「项目目录」，可选：填路径，或点「选择」打开系统的目录选择框。
- 不选就用现在的默认位置（应用数据目录下 `projects/<项目id>`），对话框里写明这个位置。
- 选目录就是授权：对话框里写明「Agent 会话会在这个目录里工作」。
- 选的目录不为空、且里面没有 `MEMORY.md` 时提示：「这个目录里已经有其他文件，tk-money 只会在里面新增 `MEMORY.md`」（做了素材拷贝，再加上 `assets/`）。
- 创建前验证：必须是绝对路径，并且可写（写一个临时文件再删掉）。不可写就报错，不创建项目。
- 从这里起统一含义：`MEMORY.md` 在项目目录里，`assetRootDir` 是项目目录下的 `assets/`。2.4 里两种含义不一样的问题一并了结。

### 9.2 目录里有什么，Agent 在哪里工作

| 路径 | 谁写 | 说明 |
|---|---|---|
| `MEMORY.md` | 应用 | 6.2。记忆或项目的基本信息变了才重写 |
| `assets/` | 应用 | 导入素材时勾选「同时拷贝一份到项目目录」才拷贝，登记的是副本的路径。不勾选就是现状（只登记原路径）。做不做见第 12 节第 7 条 |
| 其余文件 | Agent 会话（每次写入都要 CEO 批准），或 CEO | tk-money 不读、不删 |

- **Agent 会话直接在项目目录里工作。** 这是项目文件系统调研的建议，也是 Orca、ZCode 的默认做法。新建的会话以项目目录为工作目录，它写出的文件就在 CEO 找得到的地方。Codex 的会话仍是只读沙箱，读得到、写不了（第 12 节第 13 条）。
- **不在项目目录里再建每个会话一个的子目录。** tk-money 在会话目录里唯一的文件是自己的日志，留在数据目录（`<数据目录>/agent-sessions/<会话id>/session.log`，位置不变）。Orca 的草稿也放在工作区之外（3.1）。这一条和调研笔记里「草稿仍放 `sessions/<id>/`」不同，理由如上。
- **指路放在消息里，不写 `AGENTS.md`。** 各家 Agent 读不读工作目录里的 `AGENTS.md` 没有核实过：已知 Claude Code 读 `CLAUDE.md`、Gemini 读 `GEMINI.md`，DSH 和 MiniMax Code 未知（附录 B）。Orca 也不靠工作区里的文件（3.1）。这一稿用所有 Agent 都适用的通道：Agent 在新的原生会话里收到的第一条消息，前面带一行固定的指路（8.4）。少一个文件，也不会干扰这个目录里 CEO 自己用的编码 Agent。
- 每条会话记下自己的工作目录（10.1 的 `work_dir`），旧会话仍在原来的目录里续接。

### 9.3 之后

- Bot 设置面板加一行「项目目录」：路径、「打开」（用资源管理器打开）、「更换」。
- 目录被删掉或移走时：启动后发现项目目录不存在，状态栏出一条提示，设置里那一行标红并提供「更换」。Agent 会话启动前再检查一次，不存在就报错，不悄悄重建到别处。
- 更换目录时不搬文件：旧目录里拷贝过的素材仍登记在原处，旧会话仍在旧目录续接。
- 删除项目不动项目目录。自选的目录本来就是 CEO 的；ZCode 也这样做。
- 已有的项目：目录仍在默认位置。之后新建的会话就在这个目录里工作，已有会话仍用原来的工作目录。

### 9.4 这一稿不做的

项目文件系统调研还提了三样，都等 Bear 定（第 12 节第 12、14 条），定了另起设计：

- 每回合一行「本轮写入 N 个文件」：对项目目录做一次前后的清单对比得出，和用哪家 Agent 无关。
- 右栏的「文件」页：文件树、预览、在资源管理器里显示。
- git worktree。

## 10. 数据与接口

### 10.1 数据（迁移按步骤拆开）

不再一次升到 v12。每一步用自己的迁移，号在动手时取当时的下一个（别的会话也在占号）。

| 步 | 迁移 | 表 | 字段 |
|---|---|---|---|
| 1 记忆 | 不改表 | `project_memory` | `source` 列 v8 已经有了（默认 `retro`），这次只是开始写 `ceo` |
| 2 上下文 | 不改表 | `bot_messages` | 做摘要的话，多一种 `kind = 'summary'` 的行，不改结构 |
| 3 标题 | 加两列 | `agent_sessions` | `title`（可空）、`title_source`（`model` 或 `user`，可空）。都为空就是第一条消息，所以不用回填 |
| 4 项目目录 | 加一列 | `agent_sessions` | `work_dir`（可空）：这条会话启动 Agent 时用的目录。空表示升级前的旧路径 `<数据目录>/agent-sessions/<会话id>`，所以旧会话也不用回填 |

v0.2 里的 `project_memory.updated_at` 和 `agent_sessions.title_updated_at` 去掉了：编辑记忆不改顺序（6.2），会话列表按最近活动排序，两列都没有读的地方。

### 10.2 类型（`src/shared/contracts.ts`）

- `AgentSession`：加 `title`、`titleSource`、`workDir`（`AgentSessionSummary` 随之带上）。
- `ProjectMemoryEntry`：加 `source`（`ceo` 或 `retro`）。
- `BotMessageKind`：做摘要时加 `'summary'`。
- `AgentSessionEventType`：加 `'notice'`。
- `FilePickerOptions`（`src/shared/ipc.ts`）：加 `directory?: boolean`。
- `Project`：加 `projectDir`（由 `memoryPath` 算出，不加列）；`CreateProjectInput`：加 `projectDir?`。

### 10.3 接口

| 接口 | 作用 |
|---|---|
| `dialog.pickFiles({ directory: true })` | 复用现有的文件选择框，加一个目录选项。选目录时不把路径加进媒体允许列表 |
| `projects.setDirectory(projectId, directory)` | 更换项目目录，验证可写，更新 `memoryPath` 和 `assetRootDir`，重建 `MEMORY.md`。不搬文件 |
| `memory.list(projectId)` / `add` / `update` / `remove` | 项目记忆的增、改、删。只接受渲染层的调用，和 Bot spec §10 一致 |
| `agentSession.rename(sessionId, title)` | CEO 改会话标题，`title_source` 记为 `user` |
| `shell.openPath(path, true)` | 已有，用来「打开」项目目录 |

### 10.4 后端改动点

- `src/utility/bot/turn.ts`：占用缓存里记原生会话 id，变了按第一回合处理（5.1）；做摘要时，在换会话那一步先总结（5.4）。
- `src/utility/bot/context.ts`：按 5.1 装配；摘录（5.3）；加项目记忆一节；做摘要时排除 `kind = 'summary'` 的行。
- `src/utility/bot/conversation.ts`：输出约定加上「事实以本回合为准」。
- `src/utility/bot/runtime.ts`：「记住：」放在绑定检查之后、调用 Agent 之前（6.4）。
- `src/utility/agent-session/service.ts`：`rename`；起名（旁路请求：不落事件、这一回合的权限请求一律拒绝）；工作目录取项目目录、日志留在数据目录；原生会话 id 变化时的指路和摘录（8.4）、`notice` 事件；删除和清理孤儿目录改读 `work_dir`。
- `src/utility/db/agent-sessions.ts`：标题的写入；`work_dir`。
- `src/utility/db/okr.ts`：`createProjectMemory` 写 `source`；记忆的改、删。
- `src/utility/db/projects.ts`、新增 `src/utility/memory/memory-file.ts`：`MEMORY.md` 的生成；目录验证；`projectDir`。
- `src/main/index.ts`：目录选择框。做了素材拷贝的话，自选目录下的副本要加进媒体允许列表，否则预览不出来。
- `src/utility/index.ts`、`src/preload/index.ts`：新接口的接线。

### 10.5 前端改动点

- `CreateEntityModal.tsx`：项目目录一项。
- Bot 设置面板：记忆一节、项目目录一行、起名的开关（做了摘要再加一个）。
- 对话流：「已记住」等系统消息；摘要分隔行（做摘要时）。
- `AgentSessionPanel.tsx`：标题就地改名；「已在新会话中继续」状态行；删除确认框的文案。
- 导入素材的对话框：「同时拷贝一份到项目目录」（做拷贝时）。

## 11. 与现有文档的关系

| 文档 | 原文 | 本稿 |
|---|---|---|
| Bot spec §6.2 | 「记住：…」列在模型判断的意图里 | 改成代码按前缀执行的命令（6.4）。两种做法的取舍在第 12 节第 15 条 |
| Bot spec §6.4 | 每回合都带最近 20 条对话 | 收窄：只有会话的第一回合带（即 Agent 会话层设计 §12 第 4 条，这里定下来）。带的是「至少 20 条、总量有上限」的摘录 |
| Bot spec §6.4 | 项目记忆（第 2 波起） | 实施 |
| Bot spec §7.1、§7.4、§10 | Bot 不能写记忆；不自动整理 | 不变。新增的会话摘要不是记忆（6.3） |
| Bot spec §7.2 | 记忆进对话提示词，不进计划提示词 | 对话部分不变；计划部分按设计说明 §12 的修正另行实施 |
| Bot spec §7.2 | 最近 30 条，合计不超过 2000 字 | 不变。补上冲突时谁优先、没带的怎么显示（6.2、6.5） |
| Agent 会话层设计 §4.5 | 上下文太长时新开会话，不用 `thread/compact/start` | 不变。「第一回合」的判法补上原生会话 id（5.1） |
| Agent 会话层设计 §12 第 7 条 | Bot 的 Codex 线程要不要落盘 | 仍未定。不落盘的话，闲置回收后会新开，靠 5.3 的摘录接上 |
| Agent 会话重建（`ff5ac82`） | 列表标题取第一条消息；会话与 Agent 绑定；删除只删本方的记录 | 标题加两列（8.2）；绑定与删除的规则不变 |

## 12. 待 Bear 决策

不回复的按默认值做，随时可改。标了「复审意见」的行，默认值没有改，只是说明这一条为什么值得再想一下。

| # | 问题 | 默认值 |
|---|---|---|
| 1 | 管家上下文改成「第一回合带最近的对话，之后只带事实和项目记忆」 | 同意（5.1） |
| 2 | 换会话前让 Agent 生成摘要，每段多一次模型调用 | 做，可在设置里关（5.4）。复审意见：有了第一回合的原文摘录，摘要只在一段对话长到摘录装不下时才有用；按真实数据估算还没出现过这样的一段。建议先不做。默认值没有改，等你定 |
| 3 | 要不要让管家「建议记住」，由 CEO 点同意后才写入 | 不做。Bot spec §10 不变 |
| 4 | `MEMORY.md` 手动修改要不要同步回应用 | 不同步。表是来源，文件是导出 |
| 5 | Agent 会话标题让 Agent 起名，每个新会话多一次调用 | 做，可在设置里关（8.2）。复审意见：起名让每个新会话多一次模型调用，只在面板会话里用得上；你自己的 ZCode 里 65 个标题有 59 个就是第一条消息，Orca 对 DSH 这类会留下运行记录的 Agent 也默认不起名。可以不做。默认值没有改，等你定 |
| 6 | 创建项目时目录是可选还是必选 | 可选，不选用默认位置（9.1） |
| 7 | 导入素材时默认勾不勾「拷贝到项目目录」 | 勾上，可取消（9.2）。复审意见：拷贝要多做两样——勾选项和媒体允许列表；素材多是视频，文件大；现在只登记原路径，Agent 也读得到。建议这一稿不做拷贝。默认值没有改，等你定 |
| 8 | 更早的对话检索 | 暂不做（第 7 节） |
| 9 | 历史检索要不要上分词库或向量 | 都不上。按第 7 节的级别，用真实数据决定进不进下一级 |
| 10 | Agent 会话直接在项目目录里工作，还是只用一个自己的子目录 | 直接在项目目录里（9.2）。项目文件系统调研的建议 |
| 11 | 给 Agent 的指路写进新会话的第一条消息，不在项目目录里写 `AGENTS.md` | 写进消息（9.2） |
| 12 | git worktree | 不做（9.4） |
| 13 | Agent 会话里 Codex 的写权限（现在是只读沙箱） | 这一稿不改，保持只读（9.2） |
| 14 | 文件功能：每回合「本轮写入 N 个文件」、右栏「文件」页 | 这一稿不做，另起设计（9.4） |
| 15 | 「记住：」由代码按前缀执行，还是交给模型判断（Bot spec §6.2 的写法） | 代码按前缀执行（6.4） |

## 13. 实施顺序与验收

每一步都能单独上线。

| 步 | 内容 | 退出标准 |
|---|---|---|
| 1 记忆 | 记忆的增、改、删（不改表）；「记住：」；进对话提示词；`MEMORY.md` 导出 | CEO 说的话出现在记忆列表和下一回合的提示词里；超出上限的条目在界面上标出来；`MEMORY.md` 与列表一致；手改 `MEMORY.md` 后，下次生成按列表重写，手改的内容不保留 |
| 2 上下文 | 5.1–5.3：第一回合按原生会话 id 判；原文摘录 | 同一段会话的第 2 回合起，提示词里不再有最近的对话；闲置回收后新开的原生会话，第一条消息带摘录；切 Agent 后的第一条消息带摘录 |
| 3 标题 | 8.2–8.4 | 第一条回复之后标题换成 Agent 起的名；改名后不再被覆盖；关闭开关时保持第一条消息；续接失败后 Agent 仍答得上之前的内容，面板上有「已在新会话中继续」 |
| 4 项目目录 | 9.1–9.3；Agent 会话在项目目录里工作；素材拷贝（第 12 节第 7 条） | 选目录创建后 `MEMORY.md` 在所选目录里；不选则落在默认位置；Agent 会话写出的文件出现在项目目录里；旧会话仍在原目录续接；勾选拷贝后副本在 `assets/` 里，能预览 |
| 5 摘要 | 5.4（第 12 节第 2 条） | 到换会话线时库里出现一行摘要；换会话后的第一回合带摘要；摘要失败时照常换会话并如实标注 |
| 6 检索 | 第 7 节，升级条件满足时另议 | — |

每一步的验证分两层，都通过才算完：

- **单元测试**（假驱动）：原生会话 id 变了按第一回合处理、占用估算清零；摘录的条数下限和字数上限；标题来源的优先级、起名失败路径；记忆的选取、字数上限和超长拦截；`MEMORY.md` 生成、内容没变不写、写失败不挡保存；目录验证。
- **真实运行**（本机真实配置，DSH 为主）：在 Bear 的真实项目上走一遍「记住 → 隔 10 分钟再发消息，新会话仍记得 → 切 Agent 仍记得 → Agent 会话起名和改名」。造出来的测试数据事后删除。

第 2 步上线前在界面上对照一次改动前后的提示词长度，确认重复堆叠确实消失。

## 14. 风险与对策

| 风险 | 对策 |
|---|---|
| 摘要写错或编造 | 摘要永远标「由 Agent 生成，仅供参考」；事实只来自数据库；不进计划提示词；CEO 看得到原文 |
| 多出来的调用（摘要、起名）慢或失败 | 起名是会话里的旁路请求，摘要在换会话那一步做，都有超时，失败就保持原样，不重试。超时值不放宽：本机实测 Codex 冷启动的一次回合用了 122 秒，超时就算失败 |
| 原生会话悄悄换了（闲置回收、续接失败） | 5.1 按原生会话 id 判，换了就按第一回合带摘录；面板上写明「已在新会话中继续」（8.4） |
| 新会话只带摘录，更早的上下文丢了 | 摘录最多 8000 字，按真实数据约 100 条；加上每回合都在的项目记忆。不够时再做摘要（5.4）或检索（第 7 节） |
| Agent 会话在项目目录里写坏文件 | 每次写入都要 CEO 批准（现状）；Codex 只读；`MEMORY.md` 写明不要改，应用会重写。不做 git，所以没有回退，第 12 节第 10、12 两条要一起看 |
| CEO 选的目录不安全（盘符根目录、同步盘、可移动盘、含空格或中文的路径） | 创建前验证可写；应用只写 9.2 列出的东西；目录丢失时提示而不重建 |
| DSH 按工作目录存放原生会话，换目录后续接可能失败 | 每条会话记下自己的 `work_dir`，旧会话不迁移（未测，见附录 B） |
| `MEMORY.md` 写不出来 | 不挡保存，记忆照常进数据库；状态栏提示 |
| `MEMORY.md` 被手改后与列表不一致 | 文件开头写明不同步；设置里显示「以应用里的列表为准」 |
| 自选目录里的素材副本预览不出来 | 媒体允许列表加上项目目录（做了拷贝才需要） |
| 几个会话同时改同一批文件 | 本稿的改动集中在 `bot/`、`agent-session/`、`db/`，动手前与其他会话对一下各自在写哪些文件 |

## 15. 不做的事

- 自动的向量检索、自动归档、自动合并记忆。
- 为历史检索引入分词库（jieba 一类）。要用索引时在应用里按双字切（第 7 节）。
- 管家自动写记忆，或在对话里主动「回忆」。
- 同一条 Agent 会话里切换 Agent。
- 指向原生会话的链、把 tk-money 的标题写回 Agent。
- 清理 Agent 自己留存的原生会话副本。
- 在项目目录里写 `AGENTS.md`，或在项目目录下建每个会话一个的子目录。
- git worktree、文件树、「本轮写入了哪些文件」（9.4）。
- 执行任务的输出目录迁入项目目录，以及已有项目的目录迁移。

## 附录 A：出处索引

Orca（路径相对 `C:\Users\gold3\Code\orca`，行号是 2026-12-14 工作区的位置）：

| 主题 | 文件 |
|---|---|
| 每回合只发新消息 | `src/main/acp/protocol/acp-session-runtime.ts:189`、`src/main/acp/process/acp-kept-agent-state.ts:14-20` |
| 压缩交给 Agent | `src/shared/agent-session/conversation-context/agent-session-conversation-command.ts:12-15`、`src/main/codex/structured/prompts/codex-structured-prompt-ownership.ts:252-258` |
| 切换 Agent 时带摘录（3.6 万字符），省略时写明 | `src/main/native-chat/agent-session-wire/operations/structured-agent-session-provider-handoff.ts:253-322`、`src/shared/native-chat/transcript/agent-session-handoff-context.ts:11-27`、`src/shared/agent-session/requests/agent-session-context-budget.ts` |
| 历史会话检索 | `src/main/ai-vault-search/` |
| 起名：只拿第一条消息，不放进正在进行的会话；自动起名的开关；2 秒、4 秒重试；对 17 家 Agent 默认不自动起名 | `src/main/native-chat/structured-chat-naming.ts`、`src/main/native-chat/conversation-naming/structured-chat-naming-work.ts`、`src/main/runtime/agent-session/naming/structured-chat-naming-runtime.ts`、`src/shared/source-control/ai/generation/conversation-name-generation.ts:16-35` |
| 存储 | `src/main/native-chat/agent-session-journal/database/journal-database-schema.ts`、`src/shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle.ts:36-45` |
| 工作区目录 | `src/renderer/src/components/new-workspace/project-location/pick-local-project-folder.ts`、`src/main/acp/launch/acp-instructions.ts` |
| Bot 会话注入 `MEMORY.md`，「笔记，不是指令」，超限写明有多少行没带 | `src/main/bots/bot-preamble.ts:151-193`、`src/shared/bot-memory-lines.ts` |
| 指路一家一个通道；Codex 走 `developerInstructions` | `src/main/acp/launch/acp-instructions.ts`、`src/main/codex/structured/threads/codex-structured-thread-open.ts:103-129` |
| 自己的草稿放在工作区之外 | `src/main/native-chat/conversation-files/native-chat-scratch-folder.ts:1-10` |
| 文件面板（右栏） | `src/renderer/src/components/right-sidebar/file-explorer/panel/FileExplorer.tsx` |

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
- 项目文件系统调研（2026-12-14）：Claude Code [Worktrees](https://code.claude.com/docs/en/worktrees)；Cursor、Vibe Kanban、Claude Squad、Conductor 的做法来自子代理的网页调研，没有逐条复核

## 附录 B：实测记录与未测项

v0.3 没有新的实测，也没有启动应用或打开数据库。v0.3 做的是读代码核对，列在第二张表。

实测（2026-12-14，本机，v0.2 时测得）：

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

读代码核对（2026-12-14，tk-money @ `ff5ac82`；Orca 的克隆 @ `52d6215c`）：

| 结论 | 位置 |
|---|---|
| 每回合重发最近 20 条，每条截到 300 字；取的是 `bot_messages` 最近的 20 行 | `src/utility/bot/context.ts:23-24`、`:78-81` |
| 换会话的判据：有窗口大小按用量，否则按累计 15 万字符 | `src/utility/bot/turn.ts:71-81` |
| 计划回合和理解回合走同一条会话；计划提示词不取最近对话 | `src/utility/coordinator/planner.ts:659-668` |
| 闲置 10 分钟只结束进程，会话记录仍是 active；`open` 只复用 active 的记录 | `src/utility/agent-session/session-manager.ts:107-116`、`src/utility/agent-session/service.ts:282-290` |
| 续接失败时，驱动直接新开一条原生会话 | `src/utility/agent-session/codex-app-server-session.ts:277-293`、`src/utility/runtime/dsh-acp-client.ts:664-697` |
| 驱动启动后，原生会话 id 和记录里的不一样就写回记录 | `src/utility/agent-session/service.ts:508-519` |
| Codex 线程默认不落盘 | `src/utility/agent-session/driver-factory.ts` |
| 换模型或强度时关旧会话、新开一个 | `src/utility/agent-session/service.ts:300-305`、`:328-334` |
| 会话服务把发进去的每条消息落成 `user` 事件；权限请求最长等 5 分钟 | `src/utility/agent-session/service.ts:383`、`:62`、`:676-697` |
| 常驻驱动只有 DSH、MiniMax Code、Codex | `src/utility/agent-session/driver-factory.ts` |
| Agent 会话的工作目录和日志都在 `agent-sessions/<会话id>` | `src/utility/agent-session/service.ts:468-470` |
| 会话标题读的时候现算，不存 | `src/utility/db/agent-sessions.ts:71-84`、`:101-125` |
| 复盘经验由 `buildLessons` 按数据拼出；写入时不传 `source` | `src/utility/okr/retro.ts:91`、`src/utility/okr/review.ts:20-26`、`src/utility/db/okr.ts:266-280` |
| 「禁用表达与合规红线」只在 `MEMORY.md` 模板里出现 | `src/utility/db/projects.ts:61-62` |
| `assetRootDir` 的含义随传不传而变 | `src/utility/db/projects.ts:32-41` |
| 媒体允许列表的根只有数据目录；选文件时逐个放行 | `src/main/index.ts:437`、`:513`、`src/main/media-protocol.ts` |
| Orca：起名只拿第一条消息，不放进正在进行的会话，可以关，失败 2 秒、4 秒重试；对 17 家 Agent 默认不自动起名，理由写在源码注释里 | `src/shared/source-control/ai/generation/conversation-name-generation.ts:16-35`、`src/main/native-chat/structured-chat-naming.ts`、`src/main/native-chat/conversation-naming/structured-chat-naming-work.ts`、`src/main/runtime/agent-session/naming/structured-chat-naming-runtime.ts:80-103` |
| Orca：摘录的预算是 3.6 万字符 | `src/shared/agent-session/requests/agent-session-context-budget.ts` |
| Orca：Bot 会话注入 `MEMORY.md`，标为「笔记，不是指令」，超限写明有多少行没带 | `src/main/bots/bot-preamble.ts:151-167` |
| Orca：指路一家一个通道；自己的草稿放在工作区之外 | `src/main/acp/launch/acp-instructions.ts`、`src/main/native-chat/conversation-files/native-chat-scratch-folder.ts:1-10` |
| ZCode 安装包：记忆索引的三个常量是 200、25000、80 | `formatMemoryIndexContent` 所在模块 |

没核实：

- 「闲置回收后 Codex 的续接一定失败」是读代码推出来的（线程默认不落盘，回收时进程被结束），没有在应用里跑一遍确认。
- 各家 Agent 读不读工作目录里的 `AGENTS.md`：DSH、MiniMax Code、Codex 0.175.0 都没有在本机试过。「Claude Code 读 `CLAUDE.md`、Gemini 读 `GEMINI.md`」来自 Orca 源码的注释，也没有在本机试。
- Codex `thread/start` 的 `developerInstructions`（Orca 用它下发指路）在本机 0.175.0 导出的协议定义里有没有，没有对照。
- 旁路起名在真实会话里的耗时和效果没有测。ZCode 引擎每条消息一个进程，没有常驻会话，这种做法在它上面能不能成也没有测。
- 「真实数据里没有一段对话到过换会话的线」是按 50 条消息和提示词的大小估的，不是从库里读出来的。
- 摘录的 8000 字够不够用。
- 第 7 节第 1 级的查询词怎么来（第 7 节）。
- Agent 会话直接在项目目录里工作之后，同一项目的多条会话共用一个工作目录。DSH 按工作目录分文件夹存放原生会话，有没有影响没有测。
- DSH 在工作目录变了之后还能不能续接旧的原生会话（10.1 的 `work_dir` 就是为了不依赖这一点）。
- MiniMax Code 给出的标题质量。
- 真实的查询里「换了说法就找不到」占多少。没有查询记录，第 7 节第 3 级的条件现在判断不了。
- Hermes 的全部行为。本机没有安装，它的压缩、记忆、ACP 都只是读了文档和源码。
- Hermes 许可证的附加条款，以及 README 里关于会话检索是否带模型摘要的一句（与记忆文档的说法不一致）。
- Hermes 的注释说默认分词器把中文切成单字，与本机实测（整句算一个词）不同。原因没有查。
- 用 DSH 和 Codex 真实生成摘要、起名的效果和耗时。
- 带中文或空格的项目目录下各家 Agent 能否正常工作。
- 本稿的全部行为都还没有实现，第 13 节的验收都还没有做。
- v0.3 没有重读的部分：3.2 里 ZCode 的阈值和摘要结构（只复核了记忆索引的三个常量）；3.3、3.4 的外部文档和 Hermes 源码；项目文件系统调研里 Cursor、Vibe Kanban、Claude Squad、Conductor 的结论。

## 附录 C：v0.3 修订记录

v0.3 是一次带批评的复审。每个设计决定都问了三句：要解决的问题是真的吗（代码里有没有证据），出处是不是真的支持它，有没有更省的做法。

| 改了什么 | 为什么 | 在哪 |
|---|---|---|
| 「第一回合」从按回合数判改成按原生会话 id 判 | 闲置回收后续接失败时，驱动悄悄新开原生会话，会话记录和回合数都不变。按回合数判会把这条当成第 N 回合，不带最近对话，而原生会话是空的 | 2.1、5.1 |
| 第一回合从「最近 20 条」改成「至少 20 条、合计不超过 8000 字」的原文摘录 | 对话全量在库里，取原文不花调用、不会失败、不会编造。Orca 换 Agent 时也是带原文摘录 | 5.3 |
| Agent 摘要从「到 80% 在后台做」改成「走到换会话线时、换会话之前做」，并降为可选 | 后台做会和 CEO 的下一条消息排在同一个队列里；挪到换会话这一步，三种特判都不需要。有了摘录，摘要只在很长的对话里才有额外价值。做不做仍由 Bear 定 | 5.4、第 12 节第 2 条 |
| 写明管家的上下文新规则和摘要只对常驻会话生效 | 一次性调用的运行时没有常驻会话，不存在上下文堆积，也没有地方做摘要 | 5.1、5.4 |
| 起名不再用 `send` 直接发进会话，输入改成只有第一条消息 | Orca 只拿第一条消息，也不放进正在进行的会话，v0.2 把出处写错了。直接发进会话会把起名提示词当成 CEO 的话落进事件流，还可能被权限请求卡住队列。和 Orca 不同的是仍发在同一条原生会话上：另起一次调用会在 CEO 自己的 Agent 列表里多出一条，Orca 对 DSH 等 17 家正是因此默认不起名 | 3.1、3.5、8.2 |
| 标题的来源从四种并成三种；`title` 为空就是第一条消息，不再回填；去掉 `title_updated_at` | `agent` 和 `model` 都是机器起的名，分不出谁优先。空值本身就表示「还没有别的名」。那一列没有读的地方 | 8.2、10.1 |
| 记忆的选取写明谁优先；没带进提示词的条目在界面上置灰并计数；一条记忆超过 200 字不保存 | v0.2 的三条上限打架时没有说谁优先，「N 条 / 2000 字」看不出哪些没带，「记住：」没有限长度 | 6.1、6.2、6.4、6.5 |
| `MEMORY.md` 的重写时机收窄，内容没变不写，写失败不挡保存；示例去掉「更新时间」和固定的合规一节 | 文件里只有项目的基本信息和记忆，「项目事实变化」不是它的触发条件。时间戳每次都让文件变。那一节不来自记忆列表，那行字全应用也只有模板里有 | 2.2、6.2 |
| 「记住：」在没有可用 Agent 时不再生效；写明它和 Bot spec §6.2 的出入 | 没有可用的 Agent 时 Bot 不工作，是现行规则。改成前缀命令是 v0.2 做的决定，当时没有列进待决事项 | 6.4、第 12 节第 15 条 |
| 迁移从一个 v12 拆成按步骤的三个，记忆和上下文不改表；去掉 `project_memory.updated_at` | `source` 列 v8 就有。标题和项目目录分属不同的实施步骤，没有理由绑在一起。编辑记忆不改顺序，用不上 `updated_at` | 10.1 |
| 第 9 节对齐项目文件系统调研：Agent 会话直接在项目目录里工作；去掉项目目录下的 `sessions/` 和 `AGENTS.md`；指路放进第一条消息；新增 9.4 | 调研的建议是让 Agent 在项目目录本身工作。tk-money 在会话目录里只有自己的日志。各家 Agent 读不读 `AGENTS.md` 没有核实，Orca 也不靠它 | 8.4、9.2、9.4 |
| 「项目目录」定义为 `memoryPath` 所在的目录，并统一 `assetRootDir` 的含义 | 两个字段的含义随传不传而变，v0.2 没有发现 | 2.4、9.1 |
| 补上素材拷贝要用到的媒体允许列表；补充「更换目录不搬文件」「删除项目不动目录」 | v0.2 漏了预览会失败这一处，也没说这两件事 | 9.2、9.3、10.4 |
| 第 7 节改掉「比一条提示词还短」，写明第 1 级缺「查询词怎么来」 | 一条提示词里最近 20 条最多就有 6000 字。整句消息不能当子串去查 | 第 7 节 |
| 3.1 更正两处：Orca 起名的做法；Orca 的 Bot 会话会注入记忆 | 对过 Orca 源码。v0.2 写错了前一处，漏了后一处 | 3.1、3.5 |
| 现状按 `ff5ac82` 重写；2.1、2.2、2.4 各补一条 | 核对期间 v0.2 和 Agent 会话重建都已提交 | 文首、第 2 节 |
| 待决事项从九条加到十五条；第 2、5、7 条加了复审意见 | 新增的都来自项目文件系统调研和这次复审。原有九条的默认值没有改 | 第 12 节 |
| 附录 B 分成「实测」「读代码核对」「没核实」三部分 | v0.3 没有新的实测，核对都是读代码；哪些是推出来的要写明 | 附录 B |
