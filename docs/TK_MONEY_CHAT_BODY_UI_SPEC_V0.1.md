# TK-Money 聊天主体界面方案 V0.1

**状态**　草案，待评审；未进入实现。本轮已落地部分见 §2.1。

**范围**　聊天主体（`ConversationSurface` 内的转录区、实时回合、状态条、输入舱），覆盖项目群、成员跟进/私聊、任务讨论三个入口共用的那一套组件。不含看板、任务抽屉、产物库、设置页。

**依据**
- 现状代码：`src/renderer/src/components/chat/*`、`src/renderer/src/components/agent-session/SessionLiveTurnSlot.tsx`、`src/shared/chat/{contracts,presentation,grouping}.ts`。
- 参考实现（本轮已读源码）：ZCode `zai-org/ZCode`（`docs/chat/assistant-streaming-text-rendering.md`、`docs/chat/reasoning-streaming-auto-collapse.md`、`packages/ui/src/components/ai-elements/reasoning.tsx`、`packages/ui/src/v4/*`）；T3 Code `pingdotgg/t3code`（`apps/server/src/orchestration-v2/assistantStreaming.ts`、`apps/web/src/components/chat/MessagesTimeline.logic.ts`、`ChatMarkdown.tsx`、`MessagesTimeline.tsx`）；Orca（`shared/native-chat/transcript/streaming/native-chat-streaming.ts`、`shared/agent-session/view/structured-agent-session-message-stream.ts`、`renderer/src/components/comment-markdown/*`、`NativeChatMessageList.tsx`）。

---

## 1. 目标与成功判据

**目标**　CEO 在聊天里能一眼分清「谁在说话」「这是正文还是状态」「这是需要我处理的东西」，并且在长回合生成过程中不必等待整轮结束。

**成功判据（可测）**
1. 任意一条消息里，署名、思考、正文、工具行、卡片共用同一条左边界；连续消息正文左边界不跳动。
2. 状态/系统行与结构化卡片在无文字标签的情况下也能区分（状态行无边框，卡片有边框 + 类型色条）。
3. 实时回合与落库后的正式消息视觉同构；落库后不出现两份正文。
4. 思考块收起时只占一行，且不与正文争抢视觉重量。
5. 生成过程中页面无错误、无控制台错误；单帧不出现可感知卡顿（帧预算见 §12，数值待确认）。

---

## 2. 现状

### 2.1 本轮已落地（`feat/chat-live-streaming` 工作树，未提交）

- 三层视觉层级：正文无框、状态是安静文字、卡片才带边框（`SystemNoticeLine.tsx`、`ChatMessageSurface.tsx`、`MessageBlockRenderer.tsx`）。
- 消息行改为「头像列 + 内容列」；头像按身份分色，角色标签去边框（`MessageRow.tsx`、`MessageAuthorRow.tsx`）。
- 思考块重做：单行触发器 + 摘要、展开左轨、流式吸底（新增 `ThoughtDisclosure.tsx`）。
- 卡片统一 3px 类型色条（`ChatCardAccent`，覆盖审批/进展/交接/工单/计划/权限）。
- 实时回合块与正式消息同构（`LiveTurnBlock.tsx`、`SessionLiveTurnSlot.tsx`），项目群实时块显示真实管家名。
- 署名顺延：分组以「思考」开头时，署名落到组内第一条可署名的消息（`Transcript.tsx` 计算 `groupPosition`）。

### 2.2 未落地（本方案要解决的）

| 缺口 | 现状 | 影响 |
|---|---|---|
| Markdown 渲染 | `src/shared/chat/contracts.ts` 有 `format: 'plain' \| 'markdown'`，但 `MessageBlockRenderer.tsx` 只按 `BotTextBody` 的简化解析（粗体/行内代码/项目符号/表格）输出；实时正文是纯文本 | 模型输出的列表、标题、代码块、链接在聊天里退化成纯文本 |
| 流式去重与稳定身份 | 项目群靠 liveTurn 整轮结束清空；Agent 侧用 `reconcileLiveStreamWithTranscript` 做字符串重叠匹配 | 重叠匹配在文本自相似时可能误裁；没有稳定 streaming id |
| 思考时长 | 无数据来源，未显示 | 无法判断「它想了多久」 |
| 工具行组织 | 每条工具一行平铺 | 长回合里工具行会淹没正文 |
| 投递合批 | 每个 delta 直接进 store → React | 频率未实测，收益未验证 |
| 滚动跟随 | 有吸底/上滚暂停/新消息按钮，但流式增长每帧读 `scrollHeight` | 潜在强制布局开销，未量化 |
| 虚拟化 | 无 | 长历史下的渲染成本未验证 |

---

## 3. 设计原则（来自三家源码的共识）

1. **单一权威正文来源**。任一时刻只有一份正文：落库前是实时预览，落库后是消息本身。UI 不得生成第二份正文，也不得用计时器改写最终文本；结束态必须与落库内容逐字一致。（ZCode 把它写成硬约束）
2. **正文是文档流，不是卡片**。只有需要用户动作或承载结构化数据的东西才配边框。（T3 的状态/分隔行、Orca 的行与卡片分离）
3. **身份与内容绑在一行**。头像列 + 内容列，名字、思考、正文共用左边界。
4. **思考默认收起成一行**。收起态给摘要，展开态吸底，完成态给时长。（ZCode）
5. **流式期间不做昂贵派生**。只在终态消费的派生（语法高亮、图表）不进入流式帧；纯追加用前缀复用。（ZCode）
6. **投递按 Markdown 边界合批，不按字符**。避免半截列表/半截代码围栏闪烁。（T3）

---

## 4. 信息架构

### 4.1 三层视觉层级

| 层 | 用途 | 容器 | 字号 |
|---|---|---|---|
| L1 文档流 | 助手正文、报告、复盘 | 无边框、无底色 | `--chat-text-body` 14px / 1.65 |
| L2 安静行 | 状态、系统提示、工具行、思考触发器、产物标签 | 无边框；需要归组时用 2px 左轨 | `--chat-text-label` 12px / `--chat-text-caption` 11px |
| L3 卡片 | 计划、审批、工单、进展、交接、权限请求 | 边框 + `bg-chat-card` + 3px 类型色条 | 卡片内 12–14px |

判定规则：**这一行需要用户做决定或承载结构化数据吗？** 是 → L3；只是叙述 → L1；只是告知 → L2。

### 4.2 消息行解剖

```
[头像 24px]  名字 · 角色 · #shortId ······················ 时间
             › 思考 · 摘要（收起态，一行）
             工具 · 状态（安静行，可折叠成一组）
             正文 / 引用 / 卡片 / 产物标签
             定位任务 · 回复 · 打开跟进继续讨论 · 复制（悬停或聚焦时出现）
```

- 用户消息：右对齐气泡（唯一实现 `UserMessageBubble.tsx`），上方一行发送者名。
- 助手消息：头像列 + 内容列；同发送者连续消息保留空头像列。
- 卡片-only 消息（计划、审批等）：不占头像列，横跨内容轨道（与 T3 的 lane 做法一致）。
- 系统消息：安静行，横跨内容轨道。

### 4.3 间距节奏

- 不同发送者之间 12px；同发送者连续消息 4px；块之间 6px。
- 日期分隔、未读分隔、摘要分隔：细线 + 居中小字，不占卡片层级。

---

## 5. 块级规范

| 块 | 层级 | 默认 | 关键交互 | 降级/边界 |
|---|---|---|---|---|
| `text`（用户） | 气泡 | — | 悬停操作、回复、引用 | — |
| `text`（助手） | L1 | — | 悬停操作、复制 | `format: 'markdown'` 目前走简化解析，见 §9 |
| `thought` | L2 | 收起 | 点击展开/收起；流式摘要跟随最新一行；展开吸底、上滚暂停 | 空文本不渲染；完成态时长待数据源（§16-4） |
| `tool_activity` | L2 | 展开（建议改为按回合折叠，见 §16-2） | 悬停显示原始标题 | 无标签时显示 Agent 报的原始标题 |
| `status` / `timeline_event` | L2 | — | 无 | 错误态用 danger 色 + 图标；不可点击时不加 hover 底色 |
| `summary` | 分隔 | 收起 | 展开看摘要原文 | 无 generatedBy 时显示未生成原因 |
| `quoted_message` | L2 | — | — | 无权限时显示「引用消息当前不可见」，不泄露原文 |
| `artifact_refs` | L2 | — | 点击打开产物（待确认） | — |
| `plan` / `approval` / `work_order` / `progress` / `handoff` / `runtime_permission` | L3 | — | 卡片内动作按钮；已处理后显示结果 | 关联原记录缺失时降级为安静行，不留空卡片 |
| `report` / `retrospective` | L1 + 类型标签 | — | 复制、动作按钮 | — |

**卡片类型色条**：审批/工单/权限 = warning；进展/计划 = info；交接 = neutral；错误态 = danger。

---

## 6. 流式与实时回合

### 6.1 身份与去重

- 实时回合使用**稳定 id**，同一回合内不随内容增长或锚点补全而改变：
  - Agent 会话面板：`SessionLiveStreamText.streamKey`。锚点已知时为 `streaming:<sessionId>:attempt:<attemptId>`（无 attemptId 用 `:turn:<turnId>`），锚点未知时为 `streaming:<sessionId>:turn`；unknown → known 时保留首次生成的 key。`SessionLiveTurnSlot` 暴露 `data-live-stream-key` 等属性。
  - 项目群 / Bot：`LiveTurnState.streamKey = streaming:<sessionId>:<startedAt>`，同一回合恒定；`LiveTurnBlock` 根元素暴露 `data-live-turn-key` 与 `data-live-turn-id` / `data-live-turn-attempt-id` / `data-live-turn-attribution`，调用点（`ChatStream` / `ProjectTeamChatPanel`）以它作 React key。
- **Agent 面板路径（已实施，锚点优先）**：`ChatMessage.turnAnchor` 由投影器从 `agent_session` 事件 payload 的 `turnId` / `attemptId` / `attribution` 填写（payload 完全缺省时为 `null`，`attribution` 缺省按 `unknown`；其它投影不填）。
  - 实时侧与落库侧锚点均可核对（`attribution === 'known'` 且有 id）且 transcript 存在同锚点条目（attemptId 非空按 attemptId 比，否则按 turnId 比）：`turn-end` 已到则**直接隐藏实时预览（返回 `null`），不做任何字符串比较**；仍在途则只用同锚点条目做**严格前缀裁剪**，落库文本不是实时文本前缀时不裁剪，保留完整预览。
  - 任一侧锚点 unknown / 缺失时退化为兼容兜底：整页非用户 agent 条目拼接 + 严格前缀守卫——落库文本是实时文本前缀则裁掉该前缀；实时文本是落库文本的非空后缀则视为已全部到达、隐藏该通道；其它情况一律不裁剪，返回 `reconcile: 'unverified'` 标记为未经锚点核对。
  - 实时文本发生过尾部截断（`truncated: true`，text > 40,000 或 thought > 20,000 字符）时**不做前缀裁剪**，在途保留完整预览，终态依赖锚点命中隐藏收口；长回合被截断后在途重复显示的风险仍在。
  - `turn-end` 仍清空该 session 实时流；若迟到 delta 在刷新窗口内重新建立流，刷新以 `turnEnded` 标记按锚点命中隐藏。
- **项目群 / Bot 路径（限制）**：`BotMessage` 只有 `runId` / `conversationKey`，没有 turnId / attemptId 锚点；按 ZCode 口径不得用「最近一条 assistant」或数组下标推断归属，因此该路径**未实现锚点隐藏或新增字符串裁剪**，仅记录记录级锚点与稳定 key，实时块仍由现有「send 收尾 / 状态离开 planning」清空。
- 同一回合的思考与正文分属两个通道，互不覆盖。

### 6.2 投递

- 传输侧按 Markdown 边界（列表、标题、代码围栏、空行）合批，**建议值**：最多每 400ms 投递一次，空闲 800ms 强制 flush 全文；已投递文本不得回溯变短。（T3 口径，数值待确认）
- 渲染端不再二次节流；纯追加时用 `next.startsWith(prev)` 复用前缀派生结果。

### 6.3 实时回合的呈现

- 与正式消息同构：头像列 + 署名 + 阶段安静行 + 思考触发器 + 正文文档流 + 工具行。
- 阶段文案与 `data-stage` / `data-phase` / `data-repair` 保持一致；格式修复回合要能被看出是修复。
- 取消、错误、租约失效：安静行 + 明确可操作按钮（「核对结果」），不弹模态。

### 6.4 结束态

- 落库消息与实时预览必须逐字一致；不一致视为缺陷。
- Agent 面板：锚点命中且 `turn-end` 已到直接隐藏实时预览（不再比字符串）；锚点未知的兼容兜底仅在严格前缀 / 后缀守卫下裁剪并带 `reconcile: 'unverified'` 标记；实时文本被截断时不做前缀裁剪。
- 项目群 / Bot：无回合锚点，未实现「已到达即隐藏」；结束态依赖现有 send 收尾 / 状态离开 planning 清空实时块，以及后续落库消息替换。
- 回合结束后实时块移除，不留残影。

---

## 7. 滚动与阅读位置

- 吸底：距底 `NEAR_BOTTOM_PX`（现状 80px）内自动跟随；用户上滚即暂停跟随，并显示「有新消息」。
- 跟随重挂阈值：**建议值** 40px（T3 口径，待确认）。
- 流式增长期间，`scrollHeight` 读取按帧合并（每帧最多一次），避免每个 delta 触发强制布局。
- 加载更早消息保持阅读锚点（现状已实现）。
- 实时回合块替换为正式消息时，不应产生跳动。

---

## 8. 交互

- **悬停/聚焦操作**：定位任务、回复、打开跟进继续讨论、复制。键盘聚焦时同样出现（现状已支持 `group-focus-within`）。
- **回复与引用**：回复预览显示「回复 某某」，原文不可见时只显示占位，不泄露 id 或标题（现状已满足，需保留）。
- **展开与收起**：思考、工具组、摘要都是可点击触发器，带 `aria-expanded`。
- **复制**：流式期间不提供复制（避免复制到半截内容）。
- **键盘**：Enter 发送、Shift+Enter 换行、IME 组合中不发送（现状已实现，需保留）。

---

## 9. Markdown 渲染

**现状**　`format` 字段已存在但未实现；`BotTextBody` 只解析粗体、行内代码、项目符号、表格。

**选型（2026-12-24 改定）**　与 ZCode 同款：`streamdown@2.8.4`（`streamdown/core` 入口）+ `@streamdown/cjk@1.0.8` + `remark-gfm@4` + `remark-breaks@4`（软换行转 `<br>`，保持既有「每行一段」观感）。`react-markdown` 不再直接引用（依赖已装入 devDependencies 并提交于 `8292138`，本次改选型后移除）。

**本阶段范围（P1 第一项）**
- 落库正文与实时正文共用同一渲染器，避免「生成时一个样、落库后另一个样」；`streaming` 只打标记，不改变任何渲染结果。
- 安全：禁用原始 HTML（默认转义，不引入 rehype-raw）；链接协议白名单（http/https/mailto），允许的链接带 `target="_blank"` 与 `rel="noopener noreferrer"`；远程图片不自动加载，改为带 alt 文案的链接。
- 表格横向滚动、代码块等宽且可横向滚动；标题按聊天密度收敛；GFM 任务列表复选框只读。
- 历史文本兼容：复用 `chat-helpers` 的【管理动作回执】措辞改写；行首 `•` 转 `- `；无分隔行的旧管道表格补一行 GFM 分隔行（不改围栏代码块内部）。
- 迁移：各调用点由 `BotTextBody` 换成 `ChatMarkdown`；`parseBotRichBlocks` / `parseBotText` / `parseInlineSegments` 保留，既有测试不改。

**本阶段不做（留 P2）**
- 传输侧按 Markdown 边界合批（Streamdown 只负责渲染端）。
- 语法高亮与图表（终态才开；Streamdown 的 code/math/mermaid 插件本阶段不启用）。

**说明**　按块切分与记忆化改由 Streamdown 内置承担（`parseMarkdownIntoBlocks` + `Block`），不再自行实现。

**实测结论（2026-12-24，本机 vitest node 环境 + `renderToStaticMarkup`）**
- `streamdown/core` 可直接 SSR 渲染；该入口不注册 `rehype-raw`，原始 HTML 保持转义（`<script>` 不产出）。
- **传 `remarkPlugins` 会替换默认插件**：必须显式传 `[remark-gfm, remark-breaks]`，否则表格与删除线失效。
- **落库与实时必须用同一套 props**（`mode: 'streaming'` + `parseIncompleteMarkdown: true`）：实测 `mode: 'static'` 与 `mode: 'streaming'` 对同一文本的标记不一致（4750 vs 4743 字节）。
- 默认组件必须覆盖，否则不符合本仓口径：
  - `a` 默认渲染成 `<button data-href>`，不是真实链接；
  - `img` 默认自动加载远程图并注入 `<link rel="preload" as="image">`；
  - `strong` 默认渲染成 `<span class="font-semibold">`；
  - 围栏代码块默认带复制/下载按钮、行号与 `content-visibility`；
  - `thead`/`tbody`/`tr` 默认带 `bg-muted/80`、`divide-border` 等非本仓令牌；`h1`–`h6` 默认页面级字号。
- 传 `rehypePlugins: []` 可去掉默认的 sanitize/harden，协议白名单改由我们自己的 `a`/`img` 覆盖实现（保留 harden 时非法链接会被渲染成英文 `[blocked]`）。Markdown 只能产出 `a`/`img` 两类带 URL 的元素，两者都被覆盖。
- CJK 插件可用：`plugins: { cjk }`（`import { cjk } from '@streamdown/cjk'`）。
- **打包体积（实测 2026-12-24）**：渲染层主包 2,326.24 KiB → 3,282.73 KiB（+956.49 KiB，+41.1%），gzip 435.77 KiB → 648.94 KiB（+213.17 KiB，+48.9%）；CSS 88,227 → 88,729 字节（+502 字节）。基线为 `f97f641`（无 `ChatMarkdown` 源码）独立工作树构建，两侧同一 electron-vite 版本。
- **样式影响（实测）**：主包 CSS 只新增 8 条规则——7 条来自本仓组件覆盖类（`my-0.5` / `my-2` / `align-middle` / `whitespace-pre` / `italic` / `line-through` / `text-[length:var(--chat-text-body)]`），1 条 `:where(.divide-border > :not(:last-child))` 来自 Streamdown 默认类。Tailwind 确实扫描到了 `node_modules/streamdown`，但只有本仓令牌存在的类会生成，`bg-muted/80` 因缺 `--color-muted` 未生成。本阶段组件全量覆盖，不依赖 Streamdown 自带样式；P2 若启用其自带代码块按钮 / 语法高亮 / 图表，需先补令牌或显式 `@source`。
- **真机验收（2026-12-24，隔离 profile 真实 Electron + `cli_mcode` Runtime，两轮，产物在 `artifacts/chat-markdown-2026-12-24/`，不入库）**
  - 第 1 轮：实时与落库都渲染出 `ul` / `table`（落在 `overflow-x-auto` 容器）/ `pre`；`https` 链接带 `target="_blank"` + `rel="noopener noreferrer"`；`javascript:` 链接降级为纯文本；无 `img`、无 `link[rel=preload]`、无 `script`；页面与控制台零错误。
  - 第 2 轮：`h2` / `strong` / `ol` / `ul` / `blockquote` / `del` / 任务列表复选框 / 表格 / 围栏代码块全部产出；`mailto:` 放行、`javascript:` 降级、远程图片降级为带 alt 的链接（无 `img`、无 preload）；**实时预览与落库正文 `innerText` 与 `textContent` 逐字一致**（133 字符）；实时根带 `data-streaming="true"`，落库根无该属性。
  - 流式增量：200ms 轮询观测到正文长度 2 → 28 → 70 → 133，`h2` 先出现、`strong` 与表格/代码块随后出现。粗粒度观测，**不构成帧预算结论**。
  - 代码块无复制/下载按钮与行号（组件覆盖所致）；整条消息的悬停复制仍在。
  - 落库正文外层还有 `ChatMessageSurface` 的 `chat-body` 包裹（既有实现），DOM 中 `.chat-body` 会嵌套两层，不是重复渲染。
- **未验证**：真机未观测 `data:` / `file:` 链接与原始 HTML 注入（由 `chat-markdown.test.ts` 16 项 SSR 用例覆盖）；长文本截断边界（>64KB）与流式帧预算未压测；本轮未重跑全量 `pnpm test`（合并回归已单独定性）。

**风险**　新增依赖与包体积；与现有 `chat-components.test.ts` 的静态渲染断言需要复核。

---

## 10. 密度、主题与响应式

- 三个入口共用一套组件，密度通过 `compact` 变体区分（任务讨论区用 compact）。
- 暗/亮两套令牌已存在（`--chat-*`）；新增元素只允许使用既有令牌，不引入硬编码颜色。
- 正文轨道最大宽度 `--chat-content-max-width`（现状 780px）；窄面板下卡片与正文同宽。
- 字号阶梯：正文 14px、标签 12px、说明 11px、徽标 10px。

---

## 11. 状态与边界

| 状态 | 呈现 |
|---|---|
| 空态 | 入口自带的引导文案，不用卡片 |
| 首次加载 | 居中「消息加载中…」 |
| 加载更早 | 顶部按钮，加载中禁用 |
| 会话错误 | 状态条（danger，左侧色条）+ 可关闭 |
| 引用无权限 | 安静行占位，不显示原文 |
| 关联原记录缺失 | 降级为安静行说明原因 |
| 超长文本 | 实时正文保留头部 64KB、思考保留尾部 16KB（现状），并在 UI 上不显示截断痕迹 |

---

## 12. 性能预算（建议值，待确认）

- 单帧渲染预算：**待确认**（建议先实测再定，不预设数值）。
- delta 合批窗口：见 §6.2。
- 虚拟化门槛：消息条数超过 **待确认** 阈值才启用；实时回合块不进虚拟列表（ZCode 做法）。
- 派生缓存：行级投影复用未变 row 的稳定引用（Orca 做法）。

**未验证前提**　本轮没有实测 delta 到达频率，也没有量化 `scrollHeight` 强制布局开销；§6.2 与 §12 的数值都是待确认建议，不是观测结论。

---

## 13. 组件与文件落点

| 职责 | 现状 | 目标 |
|---|---|---|
| 消息行 | `MessageRow.tsx` | 保持；新增 `groupPosition`（已做） |
| 署名/头像 | `MessageAuthorRow.tsx` | 保持 |
| 思考块 | `ThoughtDisclosure.tsx`（新增） | 增加完成时长（需数据源） |
| 工具行 | `MessageBlockRenderer.tsx` 内联 | 抽成 `ToolActivityGroup.tsx`，支持按回合折叠 |
| 正文渲染 | `BotTextBody.tsx` | 新增 `ChatMarkdown.tsx`，`BotTextBody` 逐步退役 |
| 实时回合 | `LiveTurnBlock.tsx` / `SessionLiveTurnSlot.tsx` | 保持；接入稳定 id 与去重 |
| 滚动 | `Transcript.tsx` | 按帧合并布局读取、跟随阈值参数化 |

---

## 14. 分期与验收

### P0（已完成，需评审确认）
三层层级、消息行、思考块、实时块同构、卡片色条、署名顺延。
**验收**　9 个聊天相关测试文件 104 项通过；真机脚本确认状态行 `border-width: 0px`、署名每组一次、页面与控制台零错误。

### P1（建议下一批）
1. Markdown 渲染（落库 + 流式同一渲染器）。**已完成（2026-12-24）**：16 项 SSR 用例 + 两轮真机脚本，逐字一致与安全不变量均通过，见 §9。
2. 稳定 streaming id + 「已到达即隐藏」去重，保留重叠裁剪兜底。**已实施（2026-12-24，部分）**：Agent 面板完成锚点优先隐藏（锚点命中 + turn-end 直接隐藏）、在途严格前缀裁剪与 unknown 兼容兜底（`reconcile: 'unverified'`）、稳定 `streamKey`；项目群 / Bot 完成稳定 `streamKey` 与记录级锚点，但因 `BotMessage` 无回合锚点**未实现锚点隐藏**，仍由现有收尾机制清空。验证：`tsc --noEmit`（web / node）退出码均为 0；指定 3 个回归文件 60 项通过（投影器 11、live-turn 38、review-stream-and-direct 11）；聊天 / agent-session / board 目录 24 个测试文件 235 项通过。真机 DOM 脚本未运行（待补）。
3. 工具行按回合折叠。
4. 滚动：按帧合并布局读取、跟随阈值参数化。

**验收**　每项各有一条 DOM 断言 + 一条真机脚本断言；落库正文与实时预览逐字一致；无回归。

### P2（需先实测再决定）
1. 传输侧按 Markdown 边界合批。
2. 虚拟化。
3. 语法高亮 / 图表（终态才开）。
4. 思考时长（依赖宿主提供 duration）。

---

## 15. 风险与明确不做

**风险**
- Markdown 引入依赖会改变打包体积与既有静态渲染测试。
- 去重从「重叠裁剪」改成「已到达即隐藏」，需要覆盖乱序与迟到事件。
- 工具折叠会隐藏信息，需保留「本回合共 N 次工具调用」的可见提示。

**明确不做**
- 不做富文本编辑器、不做消息编辑/删除。
- 不引入第二套主题令牌。
- 不把管理动作的执行权交给模型（那是契约变更，另案）。

---

## 16. 待确认的产品选择

1. **Markdown 渲染器**：已定为 Streamdown（`streamdown@2.8.4` + `@streamdown/cjk` + `remark-gfm` + `remark-breaks`），见 §9；打包体积已实测（渲染层 gzip +213.17 KiB）。是否需要按需拆包以缩小首屏体积，待定。
2. **工具行**：默认折叠成「本回合 N 次工具调用」，还是保持平铺？
3. **虚拟化**：是否纳入 P2？取决于典型会话的消息量级（当前无观测数据）。
4. **思考时长**：是否需要？若需要，宿主要提供每段思考的 duration。
5. **正文最大宽度**：保持 780px，还是按面板宽度自适应？
