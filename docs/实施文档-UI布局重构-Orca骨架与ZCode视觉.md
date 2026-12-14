# TK-Money UI 架构与布局重构实施文档（全局总览 × 项目工作空间双层架构 + ZCode/Orca 融合规范）

版本：v1.2（定稿：确立「项目外全局看板 & 全局资料库 × 项目内管理铁三角」对称架构）  
日期：2026-12-12  
适用范围：`tk-money` 桌面端 Electron 渲染层壳体重构与可选无边框窗控改造

---

## 1. 背景与重构目标

### 1.1 现状痛点

当前 `tk-money` 采用「系统标题栏 + 52px SaaS 品牌顶栏 + 固定 280px 左栏 + 中栏传统气泡聊天 + 被动触发的 540px 单视图右栏」布局，存在以下体验瓶颈：

1. **顶栏与层级错位**：顶栏胶囊 Tab（`对话 | 看板 | 待你处理`）位于左栏项目下拉框上方，导致“全局顶栏受限于局部项目选择”的心智倒置；`待你处理` 本质为中断通知队列，却占据一级页面 Tab。
2. **左栏过载且不可折叠**：项目依赖 `<select>` 切换，多项目状态不可见；新建项目/添加账号/添加 SKU 三个内联表单、管家 Bot、OKR、账号卡片、SKU 折叠组全堆在 280px 窄列里；非空项目下「素材工坊」入口深藏在默认折叠的 `SKU 与素材` 底部。
3. **重型页面视野局促**：四列任务看板与素材复刻工坊（目前被锁在固定 540px 右栏）横向空间严重不足；右栏缺少顶部视图切换条与拖拽调宽能力。
4. **对话区视觉噪点高**：深蓝黑底色（`slate-950`）叠加高饱和靛蓝与大量 `border-slate-800` 嵌套卡片框；Bot 长执行报告与计划被关在深色气泡中，且对话顶部额外多出一条独立的 `AgentSwitcher` 横条。

### 1.2 重构目标与设计选型

结合 `C:\Users\gold3\Code\orca`、`zai-org/ZCode` 源码研究结论，以及 [设计说明-敏捷开发与OKR管理项目制.md](设计说明-敏捷开发与OKR管理项目制.md) 的领域模型（**`Project = Workspace`：OKR 管 30 天方向，敏捷冲刺管 7 天交付**），采用 **「项目工作空间树形归属 + 中/右栏职责正交 + ZCode 视觉 Token 与输入舱 + Orca 顶/底栏机制」** 方案：

* **信息架构层（「项目外管全局资产与总盘进展 × 项目内管单项目铁三角闭环」）**：
  * **项目外（第 0 层全局总控）**：左栏顶部设两个跨项目一级入口——**`📊 全局看板`**（站在 CEO 视角横评所有项目的 OKR 达成率、Bot 运行态与跨项目全量任务进展）与 **`🗂️ 素材与资料库`**（跨项目复用的实拍、商品图、竞品分镜蓝图与成片产物总库）；顶栏右侧常驻 **`🔔 待你处理小铃铛`**（跨所有项目聚合审批、阻塞与待验收事项，标明所属项目）。
  * **项目内（第 1~2 层 `Project = Workspace`）**：竞品拆解、分镜生成、视频合成全部回归为看板上的 **Agent Task**（不再把半手工的“素材工坊”作为项目一级主导航）；每个项目展开后只保留最纯粹的**管理铁三角**——`💬 项目管家`（指挥）、`🎯 目标与考核`（30 天 OKR 方向）、`📋 项目看板`（本项目 7 天冲刺与任务交付），配合该项目的 `🌐 账号轨道` 与 `🏷️ 主推 SKU`。
  * **中/右栏正交协同（第 3 层辅助环境）**：右栏协同副屏专注承载 `🌍 账号隔离浏览器`、`📦 本项目选品与资产`、`🤖 管家配置`（以及按需点开的 `🎬 分镜蓝图微调器`），与中栏主画布严格正交、绝不同屏双开同一页面。
* **视觉与交互层（取 ZCode 与 Orca 之精华）**：纯中性炭黑/清爽浅灰双主题语义色板（`Zai Dark` / `Zai Light`）、4px 间距网格与圆角逐级递减规范、Bot 无气泡文档流、底部 `rounded-2xl` 一体化悬浮输入舱（内嵌模型与 Agent 选择器）、4px 透明拖拽分隔条、右栏一键铺满（`⤢`）、底部 `24px` Orca 同款引擎与预算状态栏、以及可选 Windows 无边框自绘窗控。

### 1.3 严格不变边界（零功能破坏红线）

> [!IMPORTANT]
> 本次改造定位为 **UI 壳层、导航信息架构与视觉样式重构**，严守以下不改动边界：
> 1. **`src/utility/` 全量不动**：SQLite Schema、Bot 对话与运行循环、OKR 评分复盘、Coordinator 规划、素材复刻流水线、发布审批与护栏、外部 CLI 检测执行器均零修改。
> 2. **`src/shared/contracts.ts` 与所有既有业务 IPC 不动**：不改变任何业务数据结构与 IPC 签名。
> 3. **既有业务 Store 动作与单测 100% 兼容**：`useBotStore`、`useOkrStore` 与 `useAdeStore` 的全部业务 action 保持原样；`setCenterView`、`setPrimaryView`、`closeRightPanel` 保留签名并桥接到新布局状态，确保全部既有按钮跳转与单元测试零断链。
> 4. **隔离浏览器沙盒内核不动**：`src/main/browser/account-browser-manager.ts` 与 WebRTC/代理隔离机制零修改，仅加固渲染层 `nativeViewSuppressed` 遮挡守卫。

---

## 2. 目标信息架构与四区正交布局规范

### 2.1 「项目外全局 × 项目内闭环」对称层次规范

| 层级 | 作用域 | 核心模块 | 解决的核心问题 |
| :--- | :--- | :--- | :--- |
| **第 0 层：全局总控层**<br>（项目外 · 跨所有项目） | 全公司 / 全盘 | 1. **`📊 全局看板`**（左栏顶部）<br>2. **`🗂️ 素材与资料库`**（左栏顶部）<br>3. **`🔔 待你处理小铃铛`**（顶栏常驻）<br>4. **`⚙️ 全局设置` & `24px 状态栏`** | • CEO 一眼横评所有项目的 OKR、Bot 运行态与全局任务流转<br>• 实拍、商品图、爆款钩子蓝图与成片跨项目共享复用<br>• 任何项目出现待审批/缺素材阻塞都能第一时间在铃铛响应 |
| **第 1 层：项目空间层**<br>（`Project = Workspace`） | 单个业务项目 | 手风琴式项目树（默认仅展开当前活跃项目，折叠行透出运行呼吸灯与待处理数） | 隔离不同市场/类目的预算、管家记忆、OKR 周期与账号渠道，10+ 项目也不拥挤 |
| **第 2 层：项目铁三角**<br>（独占「中栏主画布」） | 当前项目内 | 1. **`💬 项目管家`**（指挥与卡片）<br>2. **`📋 项目看板`**（本项目冲刺与 Task；顶部带本周期目标，页签内含 **`🎯 目标与考核`** 30 天 OKR——2026-12-14 起并入，原独立入口取消）<br>3. **`🧪 Agent 会话`**（项目内直接调用外部 Agent 的工作会话，不含管家的回合） | **竞品拆解、分镜、合成全部回归为看板上的 Agent Task**；同一套看板引擎在项目外展示全局进展，在项目内聚焦单项目冲刺交付 |
| **第 3 层：执行环境与检视**<br>（独占「右栏协同副屏」） | 辅助当前主画布 | 1. **`🌍 账号隔离浏览器`**<br>2. **`📦 本项目 SKU 与素材`**<br>3. **`🤖 管家配置`**<br>4. **`🎬 蓝图微调检视器`**（按需唤起） | 边聊管家/边看看板任务，边操作 TikTok 沙盒浏览器或微调某条任务的产物蓝图；与中栏严格正交不重复 |

> **零后端改动的全局聚合机制**：前端新增轻量 `useGlobalPortfolioStore`，直接复用现成 IPC（`projects.list()`、`approvals.list()` 及按项目并行拉取 `tasks.list` / `okr.overview` / `bot.status` / `assets.list` / `benchmarks.list`），无需修改 SQLite 表结构即可完整驱动 `📊 全局看板`、`🗂️ 素材与资料库` 和跨项目 `🔔 待你处理`。

### 2.2 整体线框图

```text
┌────────────────────────┬─────────────────────────────────────────────┬──────────────────────────┐
│ TK  [◧]                │ 🌐 全局总览 ▾ / 📊 全局看板 (或 项目/视图) 🔔(2) [◨] │ [🌍][📦][🤖]   ⤢   ─ □ × │ ← 38px 极薄顶栏
├────────────────────────┼─────────────────────────────────────────────┼──────────────────────────┤
│ 【全局总控】            │                                             │ 🌍 验收账号01 · TikTok   │
│ 📊 全局看板        14  │  【中栏主画布：随全局或项目内选中项切换】    │ [养号 ▾] [socks5://...]  │
│ 🗂️ 素材与资料库    28  │                                             │ [←][↻] tiktok.com  前往  │
│                        │  A. 项目外（全局视角）：                     ├──────────────────────────┤
│ ── 项目空间   🔍   [+] │   • 📊 全局看板：各项目 OKR/冲刺进展卡片横评 │                          │
│ ▼ 📁 美区童鞋带货 (US) │     + 跨项目全量任务四列看板（带项目标签）   │  右栏协同副屏（正交工具）│
│     💬 童鞋运营管家  ● │   • 🗂️ 素材与资料库：实拍 / 商品图 / 竞品蓝图│  • 🌍 账号隔离沙盒浏览器 │
│     📋 项目看板 36%  · 9 │     / 成片草稿总库（支持按项目与类型筛选）   │  • 📦 本项目 SKU 与素材  │
│     🧪 Agent 会话       │                                             │  • 🤖 管家与模型绑定配置 │
│   （账号与 SKU 在右栏） │  B. 项目内（单项目铁三角）：                 │  • 🎬 蓝图微调（点产物开）│
│                        │   • 💬 项目管家：无气泡文档流 + 悬浮输入舱   │                          │
│                        │   • 📋 项目看板：本周期目标 + 「任务看板 /   │  * 点 ⤢ 一键铺满主区     │
│                        │     目标与考核」两个页签                     │  * 左侧 4px 拖拽调宽     │
│ ▶ 📁 东南亚美妆 (SEA)● │     （竞品拆解/分镜/合成均作为 Task 流转）   │  * 切中栏视图浏览器不断线│
│ ▶ 📁 英国宠物用品 (UK) │                                             │                          │
│────────────────────────│  ┌───────────────────────────────────────┐  │                          │
│ 🌙 深色       ⚙️ 设置 5│  │ 向项目 Bot 下达目标或提需求...        │  │                          │
│                        │  │ [+]        [🤖 Codex · 默认 ▾]    [↑] │  │                          │
│                        │  └───────────────────────────────────────┘  │                          │
├────────────────────────┴─────────────────────────────────────────────┴──────────────────────────┤
│ ● 本地引擎在线 · CLI: 5 可用   │   美区童鞋带货 (US) · 鞋服 · 日预算 $100 · 账号 1 · SKU 3       │ ← 24px 底部状态栏
└─────────────────────────────────────────────────────────────────────────────────────────────────┘
  240px 左栏 (全局+项目树)                自适应中栏主工作画布                 340~680px 右侧协同副屏
```

### 2.3 导航与页面流转关系

```mermaid
flowchart LR
  subgraph GlobalNav["第 0 层：项目外全局入口"]
    GN1["📊 全局看板 (所有项目进展横评 + 全量任务)"]
    GN2["🗂️ 素材与资料库 (跨项目实拍/商品图/蓝图/成片)"]
    GN3["顶栏 🔔 小铃铛 (跨项目待审批/阻塞抽屉)"]
  end

  subgraph ProjectNav["第 1~2 层：项目内管理铁三角 (Workspace)"]
    PN1["💬 项目管家 (ChatStream + 悬浮输入舱)"]
    PN2["📋 项目看板 (页签：任务看板 / 目标与考核)"]
    PN3["🧪 Agent 会话 (直接调用外部 Agent 的工作会话)"]
    PN4["账号与 SKU：入口在右栏自己的页签里"]
  end

  subgraph RightPane["第 3 层：右栏协同副屏 (跨视图保活)"]
    RP1["🌍 账号隔离浏览器"]
    RP2["📦 本项目 SKU 与素材"]
    RP3["🤖 管家配置"]
    RP4["🎬 分镜蓝图检视/微调 (按需唤起)"]
  end

  GN1 -->|"点击某项目卡片下钻"| PN3
  GN2 -->|"点开某条竞品蓝图微调"| RP4
  PN3 -->|"点击任务产物或补实拍"| RP4
  RP1 -->|"账号切换、添加账号在右栏内完成"| RP2
```

### 2.4 各区域详细规格

#### 区域 1：左栏（「全局双入口 + 手风琴项目工作空间树」，默认 `240px`, 拖拽范围 `210px–360px`）
* **上部：全局总控区（参考 ZCode `ProjectSidebarNavigation`）**：
  1. `📊 全局看板`（`mainView = 'global-board'`）：查看所有项目的进展汇总与跨项目任务看板，右侧显示全盘进行中/待处理任务总数。
  2. `🗂️ 素材与资料库`（`mainView = 'asset-library'`）：查看与管理跨所有项目的实拍素材、商品图、竞品参考蓝图及 Agent 生成成片。
* **中部：项目空间树（`Workspaces`）**：
  * 标题行带实时搜索框 + `+` 新建项目按钮（触发 `CreateEntityModal('project')`）。
  * **手风琴防膨胀策略**：默认**仅展开当前选中的活跃项目**；其他非活跃项目保持 `34px` 单行折叠态（右侧透出 Bot 状态呼吸灯与该项目待办数），点击即切换并展开。
  * **活跃项目展开子树（只放导航到中栏的入口）**：
    1. `💬 <管家名字>`（右侧带运行/等待状态点，及小齿轮快捷打开右栏 `🤖 管家配置`）
    2. `📋 项目看板`（右侧带当前周期 O 得分/达成率微标与该项目活跃任务数；中栏打开**锁定该项目**的看板：顶部一条本周期目标与关键结果进度，页签 `任务看板 | 目标与考核`——录入平台数据、看评分和复盘都在后一个页签里）
    3. `🧪 Agent 会话`（项目内直接调用外部 Agent 的工作会话；与顶栏视图菜单是同一个入口）
    * **账号与 SKU 不在左栏列出**（2026-12-14 调整，Bear：左栏不应控制最右边的内容）。它们属于第 3 层右栏：账号隔离浏览器页签里有自己的账号切换，`本项目选品与资产` 页签里有账号轨道、`打开沙盒浏览器`、`添加账号` 与 `添加 SKU`；左栏搜索框只搜项目。
* **下部：固定底栏（`38px`）**：左侧 `🌙 / ☀️` 主题切换，右侧 `⚙️ 全局设置`（带可用外部 CLI 数量微标）。

#### 区域 2：顶部极薄全局与上下文栏（`WorkspaceTopBar`, 高 `38px`）
* **取消旧 `52px` 品牌顶栏**，空白区设置 `-webkit-app-region: drag` 支持窗口拖拽。
* **左侧（折叠与智能面包屑）**：
  * `TK` 紧凑徽标 + 左栏折叠开关 `[◧]`（快捷键 `Ctrl+B`）；
  * **双下拉面包屑**：
    * 处于全局视图时显示：`🌐 全局总控 ▾ / 📊 全局看板 (或 🗂️ 素材与资料库)`；
    * 处于具体项目视图时显示：`📁 美区童鞋带货 (US) ▾ / 📋 项目看板 ▾`（收起左栏全屏办公时，点面包屑即可一键切回全局视图、切其他项目或切铁三角工作面）。
* **右侧（跨项目待办铃铛 + 右副屏控制 + 窗控）**：
  * **🔔 待你处理小铃铛**（常驻顶栏）：聚合**所有项目**的待审批、缺素材阻塞、待验收与失败任务，每条事项带 `[项目名]` 标签，点击可原地批准或一键跳转到对应项目任务。
  * **右副屏快捷图标组**（`🌍` / `📦` / `🤖`）与折叠开关 `[◨]`；
  * **Windows/Linux 自绘窗控 `— □ ×`**（开启无边框模式后启用）。

#### 区域 3：中央主工作画布（`MainCanvas`）
* **全局看板视图（`mainView === 'global-board'`，新增 `GlobalPortfolioBoard.tsx` 复用 `BoardCard` 引擎）**：
  * **上半区（项目进展横评卡片带）**：每个项目一张紧凑健康卡，展示 `项目名/市场`、`Bot 运行状态`、`当前 OKR 评分`、`任务完成进度条 (已完成/总数)`、`待你处理数`，点击卡片直接下钻进入该项目的 `📋 项目看板`。
  * **下半区（跨项目全量任务四列看板）**：支持按 `项目 / Agent 角色 / 状态` 筛选，卡片头部显示所属 `[项目名]` 徽标。
* **全局素材与资料库视图（`mainView === 'asset-library'`，新增 `GlobalAssetLibrary.tsx`）**：
  * 统一检索与管理全量资料，顶部提供 `[全部项目 / 指定项目]` × `[全部类型 | 工厂实拍 | 商品图 | 竞品与分镜蓝图 | 生成成片与剪映草稿]` 筛选栏与 `+ 导入资料` 按钮；
  * 点击任意「竞品分镜蓝图」或成片卡片，可在抽屉/右栏打开蓝图详情与微调器（复用原 `ReplicationStudio` 核心分镜编辑能力），而日常竞品拆解与合成均回归项目看板由 Agent Task 自动完成。
* **项目内 · 管家对话视图（`mainView === 'chat'`，`ChatStream`）**：
  * 移除顶部独立 `AgentSwitcher` 横条；Bot 回复去深色气泡框改为阅读宽无边框文档流；用户消息使用 `--color-user-bubble` 弱底胶囊；
  * 底部采用 `rounded-2xl` 一体化悬浮输入舱 `ConversationComposer`（左 `+` 导入素材，右内嵌向上弹出的 `AgentSwitcher` 与发送/暂停圆钮）。
* **项目内 · 项目看板视图（`mainView === 'project-board'`，`ProjectBoardView`）**：锁定当前项目。顶部是本周期目标条（目标标题、周期、O 得分徽标，与左栏徽标同源）和页签 `任务看板 | 目标与考核`：
  * **任务看板页签（`BoardView`）**：目标条下带一行关键结果进度，下面是冲刺任务四列看板与账号/负责人筛选；
  * **目标与考核页签（`OkrPanel`）**：该项目 30 天 OKR 周期、指标录入、周评分与期末复盘（2026-12-14 起由独立视图并到此页签；旧的 `setCenterView('okr')` 入口落到这里）。

#### 区域 4：右侧正交协同副屏（`RightPanel`, 默认 `380px`, 浏览器自动拓宽至 `520px`, 支持 `320px–720px` 拖拽 + `⤢` 一键铺满）
* **左侧 `4px` 透明拖拽条**：hover / 拖动时显现 `2px` 宽圆头指示线（`--color-resize-handle`）。
* **顶部紧凑 Icon Tab Bar**：`🌍 浏览器 (browser)` | `📦 项目选品与资产 (assets)` | `🤖 管家配置 (bot)`（当从任务卡或资料库点开某份蓝图微调时，动态激活 `🎬 蓝图微调 (blueprint)` 页签）+ 右侧 `⤢` 一键铺满与 `[◨]` 收起。
* **跨视图保活**：中栏在全局看板、资料库与项目铁三角间任意切换时，右栏已登录的账号浏览器保持挂载不断线。

#### 区域 5：底部系统状态栏（`StatusBar`, 高 `24px`, 参考 Orca `StatusBarSurface`）
* **左段**：`● 本地引擎在线 / 引擎未就绪`（点击打开设置 `diagnostics`）· `CLI: N 可用`（点击打开设置 `engine`）。
* **右段**：当前项目运营摘要（`市场 · 类目 · 日预算 $X · 账号 N · SKU N`）或全局汇总统计。

---

## 3. 设计系统与双主题 Token 规范（对齐 ZCode）

将 [src/renderer/src/index.css](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/index.css) 升级为语义变量驱动的 Tailwind v4 `@theme inline` 体系，**默认启用 `Zai Dark`，一键可切换 `Zai Light`**。组件层禁止新增硬编码 `bg-slate-950` / `border-slate-800` / `bg-indigo-600`。

### 3.1 核心语义色板对照表

| 语义 Token | Tailwind 工具类 | Zai Dark（默认深色） | Zai Light（清爽浅色） | 用途边界 |
| :--- | :--- | :--- | :--- | :--- |
| `--color-shell-frame` | `bg-shell-frame` | `#202020` | `#ececee` | AppRail、底栏、外层窗口壳底 |
| `--color-sidebar` | `bg-sidebar` | `#191919` | `#f3f3f4` | 左侧项目/Bot 列表栏底色 |
| `--color-background` | `bg-background` | `#141414` | `#f8f8f8` | 中栏主画布、右栏面板主底色 |
| `--color-card` | `bg-card` | `#1e1e1e` | `#ffffff` | 计划卡片、任务卡片、内容卡片 |
| `--color-surface` | `bg-surface` | `rgba(255,255,255,0.04)` | `rgba(13,13,13,0.03)` | 低层级内嵌块、次级容器 |
| `--color-popover` | `bg-popover` | `#242424` | `#ffffff` | 菜单、浮层、Modal、小铃铛抽屉 |
| `--color-input` | `bg-input` | `#1f1f1f` | `#ffffff` | 悬浮输入舱与表单输入底色 |
| `--color-user-bubble` | `bg-user-bubble` | `rgba(255,255,255,0.08)` | `rgba(13,13,13,0.06)` | 用户消息胶囊底色 |
| `--color-hover` | `bg-hover` | `rgba(255,255,255,0.05)` | `rgba(13,13,13,0.05)` | 通用悬停态 |
| `--color-selected` | `bg-selected` | `rgba(255,255,255,0.10)` | `rgba(13,13,13,0.08)` | 激活 Tab、选中列表项 |
| `--color-border` | `border-border` | `rgba(255,255,255,0.09)` | `rgba(13,13,13,0.09)` | 默认 1px 分割线与弱边框 |
| `--color-border-hover` | `border-border-hover` | `rgba(255,255,255,0.16)` | `rgba(13,13,13,0.16)` | 悬停/聚焦边框 |
| `--color-foreground` | `text-foreground` | `#f2f2f2` | `#171717` | 主阅读文字 |
| `--color-fg-subtle` | `text-fg-subtle` | `rgba(255,255,255,0.68)` | `rgba(13,13,13,0.68)` | 次级说明、副标题 |
| `--color-fg-muted` | `text-fg-muted` | `rgba(255,255,255,0.42)` | `rgba(13,13,13,0.45)` | 弱元数据、placeholder、时间戳 |
| `--color-primary` | `bg-primary` | `#ffffff` | `#111111` | 主按钮（黑白克制反色） |
| `--color-primary-fg` | `text-primary-fg` | `#111111` | `#ffffff` | 主按钮文字 |
| `--color-resize-handle` | `bg-resize-handle` | `#38bdf8` | `#0ea5e9` | 拖拽分隔线指示色 |
| `--color-success-surface` | `bg-success-surface` | `rgba(70,191,114,0.15)` | `#eaf7ee` | 在线 / 达标 / 通过语义徽标底 |
| `--color-warning-surface` | `bg-warning-surface` | `rgba(245,158,11,0.15)` | `#fff7ed` | 待你处理 / 审批 / 警告底 |
| `--color-danger-surface` | `bg-danger-surface` | `rgba(239,68,68,0.15)` | `#fef2f2` | 失败 / 驳回 / 危险操作底 |

### 3.2 间距、字号与圆角硬性规范

* **间距网格**：统一遵循 `4px` 倍数（`gap-1` / `gap-2` / `gap-3` / `p-3` / `p-4`）。
* **圆角递减法则**：弹窗与悬浮输入舱 `rounded-2xl`；一级内容卡片 `rounded-xl`；常规按钮/输入框/下拉面板 `rounded-lg`；菜单行与微标 `rounded-md`；仅圆形图标钮与状态点使用 `rounded-full`。
* **溢出防抖**：所有嵌套滚动 Flex 面板严格标注 `min-h-0` 与 `min-w-0`。

---

## 4. 状态管理设计与既有 API 兼容映射

### 4.1 新增纯 UI 壳层 Store：`src/renderer/src/store/useUiShellStore.ts`

将纯界面布局状态从业务 `useAdeStore` 中解耦，避免界面交互触发无关业务重渲染，并持久化用户偏好到 `localStorage`（key: `tk-money:ui-shell:v1`）：

```ts
export type ThemeMode = 'dark' | 'light'
export type MainWorkspaceView =
  | 'global-board'
  | 'asset-library'
  | 'chat'
  | 'okr'
  | 'project-board'
export type InspectorTab = 'browser' | 'assets' | 'bot' | 'blueprint'
export type CreateModalKind = 'project' | 'account' | 'sku' | null

export interface UiShellState {
  theme: ThemeMode
  mainView: MainWorkspaceView
  leftSidebarOpen: boolean
  leftSidebarWidth: number
  rightPanelOpen: boolean
  rightPanelTab: InspectorTab
  rightPanelWidth: number
  rightPanelExpanded: boolean
  needsYouOpen: boolean
  activeCreateModal: CreateModalKind
  isResizingSplit: boolean
  agentMenuOpen: boolean

  setTheme: (theme: ThemeMode) => void
  toggleTheme: () => void
  setMainView: (view: MainWorkspaceView) => void
  toggleLeftSidebar: () => void
  setLeftSidebarWidth: (width: number) => void
  openRightPanel: (tab: InspectorTab) => void
  closeRightPanel: () => void
  toggleRightPanel: () => void
  setRightPanelWidth: (width: number) => void
  toggleRightPanelExpanded: () => void
  setNeedsYouOpen: (open: boolean) => void
  toggleNeedsYouOpen: () => void
  openCreateModal: (kind: CreateModalKind) => void
  setResizingSplit: (resizing: boolean) => void
  setAgentMenuOpen: (open: boolean) => void
}
```

> **浏览器自动拓宽体验规则**：当调用 `openRightPanel('browser')` 且当前 `rightPanelWidth < 480` 时，自动将 `rightPanelWidth` 调整为 `520`，确保 TikTok / YouTube 页面开箱可读。

### 4.2 `useAdeStore` 兼容桥接表（零断链）

经全局代码检索，现有渲染层仅以下调用点依赖旧导航 API；在 [useAdeStore.ts](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/store/useAdeStore.ts#L638-L642) 中保留原有方法名并同步驱动 `useUiShellStore`：

| 现有调用方式 | 涉及文件 | 新布局下的兼容映射行为 |
| :--- | :--- | :--- |
| `setCenterView('chat')` | `BoardView.tsx`, `OkrPanel.tsx`, `LeftSidebar.tsx` | `mainView = 'chat'`，关闭小铃铛抽屉 |
| `setCenterView('board')` | 导航 / 快捷键 | `mainView = 'project-board'`（当前项目看板；未选项目时退回 `'global-board'`） |
| `setCenterView('needs-you')` | 通知触发点 | `needsYouOpen = true`（弹出顶栏跨项目 🔔 小铃铛抽屉） |
| `setPrimaryView('studio')` | `TaskDetailDrawer.tsx`, `needs-you-items.ts`, `useAdeStore.ts:521`, `LeftSidebar.tsx` | 打开 `mainView = 'asset-library'`（若当前有选中蓝图/任务产物则同步展开右栏 `'blueprint'` 微调器），**维持 `needs-you-items.test.ts` 断言通过** |
| `setPrimaryView('okr')` | `LeftSidebar.tsx` | `mainView = 'okr'`（中栏全宽打开当前项目目标与考核页） |
| `setPrimaryView('browser')` | `LeftSidebar.tsx` | `openRightPanel('browser')`（右栏打开隔离账号浏览器） |
| `setPrimaryView('bot')` | `AgentSwitcher.tsx`, `LeftSidebar.tsx` | `openRightPanel('bot')`（右栏打开管家配置） |
| `closeRightPanel()` | `RightPanel.tsx` | `closeRightPanel()`（同时同步 `rightPanel: null`） |

---

## 5. Electron 原生视图安全矩阵与无边框窗控设计

### 5.1 原生 `WebContentsView` 遮挡与拖拽守卫（关键防 Bug 项）

在 [BrowserWorkspaceView.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/components/BrowserWorkspaceView.tsx#L75-L85) 中，原生 Chromium 视图始终绘制在 DOM 顶层。重构后必须统一由壳层计算 `nativeViewSuppressed`：

```ts
const nativeViewSuppressed =
  settingsOpen ||
  Boolean(selectedTaskId) ||
  needsYouOpen ||
  activeCreateModal !== null ||
  isResizingSplit
```

* **遮挡保护**：打开设置、任务详情抽屉、🔔 小铃铛抽屉、或新建项目/账号/SKU 弹窗时，立即调用 `window.ade.browser.hide()` 并显示柔和占位提示，杜绝原生浏览器盖住浮层按钮。
* **拖拽丝滑保护**：拖拽左右分隔条期间 `isResizingSplit = true`（配合全屏透明 `pointer-events` 捕获层），避免鼠标滑入原生 WebView 丢失 `pointermove` 事件；松手后 `ResizeObserver` 立即按新尺寸重新 `attach / resize`。
* **面板切换保护**：当 `rightPanelOpen === false` 或 `rightPanelTab !== 'browser'` 时，立即隐藏原生视图。

### 5.2 无边框自绘窗控（Phase 5 可选独立提交）

如需与 ZCode / Orca 一致消除 Windows 原生大标题栏，仅需新增极简窗控 IPC（约 40 行代码，不触碰任何业务通道）：

* **[src/shared/ipc.ts](file:///c:/Users/gold3/Code/tk-money/src/shared/ipc.ts)**：新增 `WINDOW_MINIMIZE`、`WINDOW_TOGGLE_MAXIMIZE`、`WINDOW_CLOSE`、`WINDOW_GET_STATE`、`EVENT_WINDOW_STATE`。
* **[src/main/index.ts](file:///c:/Users/gold3/Code/tk-money/src/main/index.ts#L52-L66)**：Windows/Linux 下 `BrowserWindow` 启用 `frame: false`（macOS 使用 `titleBarStyle: 'hiddenInset'`），注册上述 4 个 handler 并监听 `maximize` / `unmaximize` 广播状态。
* **[src/preload/index.ts](file:///c:/Users/gold3/Code/tk-money/src/preload/index.ts)**：在 `window.ade.window` 下暴露最小化、最大化/还原、关闭、状态订阅方法。
* **渲染层**：新增 `DesktopWindowControls.tsx`（`28×28` 按钮、`16px` 图标、关闭 hover 红底白字），放于最右侧顶栏末尾。

---

## 6. 分阶段实施路线图与文件变更清单

建议按以下 **5 个独立可验证阶段** 依次实施，每阶段完成后运行 `pnpm run typecheck && pnpm test` 确保绿灯：

### Phase 1：设计系统 Token 与 UI Shell Store
* **改动文件**：
  * 修改 [src/renderer/src/index.css](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/index.css)：建立 Tailwind v4 `@theme inline` 语义变量、`theme-dark`（默认）与 `theme-light` 两套 ZCode 风格中性灰双主题、无边框拖拽区工具类（`.app-drag` / `.app-no-drag`）。
  * 新增 `src/renderer/src/store/useUiShellStore.ts`（含单元测试 `useUiShellStore.test.ts`）：管理五区显隐、拖拽宽度、主题切换与 `localStorage` 持久化。
  * 修改 [src/renderer/src/store/useAdeStore.ts](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/store/useAdeStore.ts)：将 `setCenterView` / `setPrimaryView` / `closeRightPanel` 桥接到 `useUiShellStore`。

### Phase 2：四区正交 AppShell、全局聚合 Store、全局看板 & 全局资料库、顶栏 🔔 小铃铛
* **改动文件**：
  * 新增 `src/renderer/src/store/useGlobalPortfolioStore.ts`：并行汇总所有项目的 `tasks`、`okr.overview`、`bot.status`、`approvals`、`assets`、`benchmarks`（零后端改动实现全局视角）。
  * 新增 `src/renderer/src/components/board/GlobalPortfolioBoard.tsx`：上半区「各项目进展健康横评卡片（点击下钻进项目）」，下半区复用看板卡片渲染跨项目全量四列任务。
  * 新增 `src/renderer/src/components/library/GlobalAssetLibrary.tsx`：跨项目素材与资料库（实拍、商品图、竞品蓝图、成片草稿筛选与导入；点开蓝图唤起微调检视器）。
  * 新增 `src/renderer/src/components/shell/WorkspaceTopBar.tsx`、`StatusBar.tsx`、`NeedsYouDrawer.tsx`（跨项目全局小铃铛抽屉）、`ResizeHandle.tsx`。
  * 重构 [src/renderer/src/App.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/App.tsx)：按 `mainView` 分发 `GlobalPortfolioBoard` / `GlobalAssetLibrary` / `ChatStream` / `OkrPanel` / `BoardView`。

### Phase 3：手风琴项目树左栏 + 右栏正交协同副屏 + 独立创建弹窗
* **改动文件**：
  * 新增 `src/renderer/src/components/shell/CreateEntityModal.tsx`：收纳原左栏的「新建项目」「添加账号」「添加 SKU」三个表单（100% 复用既有提交逻辑与校验）。
  * 新增 `src/renderer/src/components/right-panel/ProjectAssetsPanel.tsx`：承载当前项目的「账号轨道列表」与「SKU 选品池 & 素材库入口」。
  * 重构 [src/renderer/src/components/LeftSidebar.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/components/LeftSidebar.tsx)：改为搜索框 + 手风琴多项目树（展开活跃项目的四大主工作面与账号/资产入口）+ 底角主题切换与设置。
  * 重构 [src/renderer/src/components/right-panel/RightPanel.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/components/right-panel/RightPanel.tsx)：顶部新增正交 `🌍 浏览器 / 📦 资产 / 🤖 管家配置` 图标 Tab 栏、`⤢` 一键铺满按钮、左侧 `ResizeHandle` 拖拽调宽。
  * 适配 [src/renderer/src/components/BrowserWorkspaceView.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/components/BrowserWorkspaceView.tsx)：接入完整 `nativeViewSuppressed` 条件（涵盖小铃铛、新建弹窗与分隔条拖拽）。

### Phase 4：去气泡文档流、ZCode 悬浮输入舱与内嵌 AgentSwitcher
* **改动文件**：
  * 新增 `src/renderer/src/components/chat/ConversationComposer.tsx`：`rounded-2xl` 悬浮输入舱，左侧快捷素材入口，右侧内嵌 `AgentSwitcher` 与圆形发送/暂停钮。
  * 改造 [src/renderer/src/components/chat/AgentSwitcher.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/components/chat/AgentSwitcher.tsx) 与 `AgentSwitcherMenu.tsx`：支持 `placement="top"` 向上弹出，去除顶部独立横条外壳，作为紧凑 ghost 胶囊嵌入输入舱底栏。
  * 改造 [src/renderer/src/components/chat/ChatMessage.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/components/chat/ChatMessage.tsx) 与 `chat-helpers.ts`：Bot 回复去外层气泡框、增强表格与段落排版；用户消息改用 `--color-user-bubble` 弱底胶囊。
  * 改造 [src/renderer/src/components/chat/ChatEmptyState.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/components/chat/ChatEmptyState.tsx) 与 [ChatStream.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/components/chat/ChatStream.tsx)：对齐 ZCode 居中沉静空态与无边框阅读流。

### Phase 5：全量业务面板双主题 Token 对齐 + 无边框自绘窗控（可选）
* **改动文件**：
  * 语义 Token 替换（支持 Dark/Light 双主题无违和）：
    * [BoardView.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/components/board/BoardView.tsx)、`BoardColumnShell.tsx`、`BoardCard.tsx`
    * [NeedsYouPanel.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/components/NeedsYouPanel.tsx)
    * [ReplicationStudio.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/components/ReplicationStudio.tsx)
    * [OkrPanel.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/components/okr/OkrPanel.tsx) 及子组件
    * [BotSettingsPanel.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/components/bot/BotSettingsPanel.tsx) 及子组件
    * [TaskDetailDrawer.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/components/TaskDetailDrawer.tsx)、[SettingsModal.tsx](file:///c:/Users/gold3/Code/tk-money/src/renderer/src/components/SettingsModal.tsx)
  * 无边框自绘窗控（若确认开启）：[src/shared/ipc.ts](file:///c:/Users/gold3/Code/tk-money/src/shared/ipc.ts)、[src/main/index.ts](file:///c:/Users/gold3/Code/tk-money/src/main/index.ts)、[src/preload/index.ts](file:///c:/Users/gold3/Code/tk-money/src/preload/index.ts)、新增 `DesktopWindowControls.tsx`。

---

## 7. 验证与验收标准

### 7.1 自动化检查（每阶段必跑）
1. `pnpm run typecheck`（`tsconfig.node.json` 与 `tsconfig.web.json` 零报错）
2. `pnpm test`（全量 Vitest 单测通过，含既有 `needs-you-items.test.ts`、`chat-helpers.test.ts`、`agent-switcher-helpers.test.ts` 与新增 `useUiShellStore.test.ts`）
3. `pnpm run build`（`electron-vite build` 生产构建零报错）

### 7.2 桌面端视觉与功能验收清单

| 编号 | 验收项 | 预期结果 |
| :--- | :--- | :--- |
| V-01 | 壳层折叠与拖拽 | 左栏可收起/拖宽；右栏可收起/拖宽/一键铺满 `⤢`；重启后宽度与主题偏好保留 |
| V-02 | 四大工作面与面包屑兜底 | 左栏点击 `管家 / OKR / 看板 / 素材工坊` 在中栏全宽切换；收起左栏全屏办公时，顶栏双下拉面包屑可直接秒切项目与工作面 |
| V-03 | 🔔 顶栏小铃铛抽屉 | `needsYouCount > 0` 时顶栏铃铛始终可见（不受左栏收起影响）；点击滑出抽屉可正常审批/驳回/跳任务详情/跳工坊 |
| V-04 | 原生浏览器防穿透 | 右栏打开 TikTok 账号浏览器期间，依次打开 🔔 小铃铛、设置弹窗、任务详情、新建项目弹窗、拖拽分隔条——原生视图自动隐藏且不遮挡 DOM 按钮，关闭后自动恢复原页面 |
| V-05 | 对话流与悬浮输入舱 | Bot 回复无深色气泡外框，计划卡片与审批按钮清晰可点；`AgentSwitcher` 嵌在输入舱右下角且向上弹出，切换模型/Agent 对下一条消息生效 |
| V-06 | 多项目切换与创建 | 左栏平铺展示所有项目；切换项目同步更新管家 Bot、OKR、账号轨道与看板；弹窗创建项目/账号/SKU 正常落库 |
| V-07 | 双主题可读性 | 切换 `Zai Dark` / `Zai Light` 后，对话、看板、工坊、OKR、小铃铛抽屉与设置弹窗均无白字白底或黑字黑底对比度缺陷 |
| V-08 | 无边框窗控（若开启） | 顶栏空白区域可拖拽移动窗口，双击最大化/还原，`— □ ×` 按钮在普通态/最大化态与右栏开关状态下行为正确 |

---

## 8. 参考源码位置索引

方便实施阶段（或其他协作 Agent）直接对照参考具体实现细节，以下为本地已核验的参考源码路径：

### 8.1 Orca 参考源码（骨架、左轨小铃铛、右检视栏与底部状态栏）

* **本地目录**：`C:\Users\gold3\Code\orca`（开源仓库：`https://github.com/stablyai/orca`）

| 借鉴模块 | 参考源码文件 | 关注要点 |
| :--- | :--- | :--- |
| 五区整体工作台壳 | `C:\Users\gold3\Code\orca\src\renderer\src\app-shell\AppWorkspaceShell.tsx` | 左轨、左栏、中栏、右栏衔接关系及 `[data-shell-card]` 布局 |
| 根壳与窗口控制变量 | `C:\Users\gold3\Code\orca\src\renderer\src\App.tsx` | `--window-controls-width` 动态预留与顶层 Overlay 挂载顺序 |
| 最左 `44px` 活动轨 | `C:\Users\gold3\Code\orca\src\renderer\src\components\app-rail\AppRail.tsx` | 一级图标轨排布、焦点与键盘导航 |
| 左轨页面路由注册 | `C:\Users\gold3\Code\orca\src\renderer\src\components\app-rail\app-rail-destinations.ts` | `tasks` / `artifacts` 等一级全宽页面注册模式 |
| 🔔 小铃铛与未读圆点 | `C:\Users\gold3\Code\orca\src\renderer\src\components\app-rail\ActivityRailButton.tsx` | 常驻 `<Bell />` + `7px` 未读圆点（列表收起时依然可见） |
| 切全宽页自动隐藏左栏 | `C:\Users\gold3\Code\orca\src\renderer\src\components\sidebar\index.tsx` | `selectRailPageHidesWorkspaceList` 机制（隐藏但保留挂载态） |
| 左栏 Bots / Projects 双段 | `C:\Users\gold3\Code\orca\src\renderer\src\components\sidebar\SidebarBotsSplit.tsx` | 管家 Bot 区与项目区的上下分段与分隔控制 |
| 右栏顶图标检视副屏 | `C:\Users\gold3\Code\orca\src\renderer\src\components\right-sidebar\RightSidebar.tsx` | 顶部 Icon ActivityBar 切换与可调宽逻辑 |
| 右栏内容面板分发 | `C:\Users\gold3\Code\orca\src\renderer\src\components\right-sidebar\right-sidebar-panel-content.tsx` | 各检视视图组件分发与可见性传递 |
| 底部 `24px` 状态栏 | `C:\Users\gold3\Code\orca\src\renderer\src\components\status-bar\StatusBarSurface.tsx` | `h-6` 单行溢出裁切、左右状态段排布 |
| Tailwind v4 变量声明 | `C:\Users\gold3\Code\orca\src\renderer\src\assets\main.css` | `@theme inline` 语义色映射写法 |

### 8.2 ZCode 参考源码（双主题色板、拖拽分隔线、悬浮输入舱与无边框窗控）

* **开源仓库**：`https://github.com/zai-org/ZCode`
* **本次研究本地克隆路径**：`C:\Users\gold3\.gemini\antigravity\brain\a2805bb9-be27-481e-a613-5d295978fcb3\scratch\ZCode`（若需长期归档，建议自行 `git clone` 到 `C:\Users\gold3\Code\ZCode`）

| 借鉴模块 | 参考源码文件（相对 ZCode 根目录） | 关注要点 |
| :--- | :--- | :--- |
| 设计系统总规范 | `DESIGN.md` | 中性灰表面分层、`4px` 间距网格、圆角逐级递减与浮层阴影规则 |
| 独立面板与窗控规范 | `docs\design\workspace-independent-panels.md` | `4px` 透明拖拽热区 + `2px` 指示线、Windows 自绘窗控归属与边距 |
| Zai Dark / Light 色板 | `packages\ui\src\styles.css`（第 638–900 行） | `.theme-zai-light` 与 `.theme-zai-dark` 精确语义 CSS 变量值 |
| 桌面外壳与自绘窗控 | `packages\ui\src\DesktopWindowFrame.tsx`<br>`packages\ui\src\DesktopWindowControls.tsx`<br>`packages\ui\src\DesktopTopOverlay.tsx` | 无边框外框、Windows `28px` 自绘 `— □ ×`、Logo 悬停渐变为侧栏开关 |
| 三栏布局与浏览器保活 | `packages\ui\src\app-shell\WorkspaceShellLayout.tsx` | 拖拽分隔条样式（L2550–L2655）、主视图切换与右栏浏览器解耦（L2971） |
| 右栏副屏与一键全屏 | `packages\ui\src\app-shell\AnimatedSidePanePanel.tsx`<br>`packages\ui\src\side-pane-full-view\` | 右栏 `SidePaneFullView` 一键铺满与恢复状态管理 |
| 沉静空态与悬浮输入舱 | `packages\ui\src\v4\ConversationDraftEmptyState.tsx`<br>`packages\ui\src\v4\ConversationComposer.tsx` | 居中微水印问候、底部 `rounded-2xl` 悬浮输入舱与底栏工具条 |
| 侧栏主导航与底栏 | `packages\ui\src\project-sidebar\ProjectSidebarNavigation.tsx`<br>`packages\ui\src\WorkspaceSidebarFooter.tsx` | 极简 ghost 主导航行、底部主题与设置交互 |

